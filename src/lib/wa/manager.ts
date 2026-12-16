import "server-only";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { Boom } from "@hapi/boom";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  proto,
  useMultiFileAuthState as multiFileAuthState,
  type AnyMessageContent,
  type WAMessage,
  type WASocket,
} from "baileys";
import type Database from "better-sqlite3";
import type { Kv, MessageRow } from "../db";
import { savePreview } from "../previews";
import { extFromMime, putMedia } from "../storage";
import { fetchMedia } from "./media-download";
import { parseMessage } from "./parse";
import type { Repo } from "./repo";

export type WAStatus = "disconnected" | "connecting" | "qr" | "open";

export interface WAState {
  status: WAStatus;
  qr: string | null; // data URL
  pairingCode: string | null;
  me: { id: string; name: string | null } | null;
  lastError: string | null;
  sync: { active: boolean; progress: number | null; chats: number; messages: number; lastAt: number | null };
  media: { queued: number; active: number; failed: number };
}

export type WAEvent =
  | { type: "state"; state: WAState }
  | { type: "message"; chatId: string; messageId: string; isNew: boolean }
  | { type: "chats" }
  | { type: "history"; chatIds: string[] };

/** Id of the most recently created app-state sync key the phone has shared with us (by its own timestamp). */
function newestAppStateKeyId(authDir: string): string | null {
  let best: { id: string; ts: number } | null = null;
  let files: string[] = [];
  try {
    files = fs.readdirSync(authDir).filter((f) => f.startsWith("app-state-sync-key-") && f.endsWith(".json"));
  } catch {
    return null;
  }
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(authDir, f), "utf8")) as { timestamp?: number | string | { low: number; high: number } };
      const t = j.timestamp;
      const ts = typeof t === "object" && t ? t.high * 2 ** 32 + (t.low >>> 0) : Number(t ?? 0);
      // file names encode ids filesystem-safely ("/" -> "__"); undo that
      const id = f.slice("app-state-sync-key-".length, -".json".length).replace(/__/g, "/").replace(/-/g, ":");
      if (!best || ts > best.ts) best = { id, ts };
    } catch {
      /* unreadable key file */
    }
  }
  return best?.id ?? null;
}

/** Baileys' media download has no timeout; a stalled CDN connection would hold a queue slot forever. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`media download timed out after ${Math.round(ms / 1000)}s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** 2 minutes, plus a minute per 20 MB for large files. */
function downloadTimeoutMs(size: number | null) {
  return 120_000 + Math.ceil((size || 0) / (20 * 1024 * 1024)) * 60_000;
}
/**
 * Media older than this many days is not downloaded automatically (status "skipped"); it can still
 * be fetched on demand from the chat. 0 downloads everything.
 */
const MEDIA_AUTO_DAYS = Number(process.env.MEDIA_AUTO_DAYS ?? 30);
function mediaCutoffTs() {
  return MEDIA_AUTO_DAYS > 0 ? Math.floor(Date.now() / 1000) - MEDIA_AUTO_DAYS * 86400 : 0;
}
/** Pull the phone's entire history on link. Off by default: the phone then sends only recent chats. */
const SYNC_FULL_HISTORY = process.env.SYNC_FULL_HISTORY === "1";

const logger = pino({ level: process.env.WA_LOG_LEVEL || "warn" });

/** One delete-for-me action, as WhatsApp indexes it. */
interface DeleteForMeTarget {
  jid: string;
  id: string;
  fromMe: boolean;
  participant: string;
  ts: number;
}
/**
 * Delete-for-me schedule: right away, then repeated after 5 s, 10 s, 1 min and 30 min. The phone ignores a
 * delete for a message it hasn't received yet, and repeating the same action later is harmless, so the
 * repeats cover a phone that is asleep or slow to get the message.
 */
const DELETE_FIRST_DELAY_MS = 0;
/** When to repeat a delete-for-me after the first one (see scheduleDeleteRetries). */
const DELETE_RETRY_DELAYS_MS = [5_000, 10_000, 60_000, 30 * 60_000];
/** After a reconnect, deletes for messages removed within this window are sent again (timers were lost). */
const DELETE_RESEND_WINDOW_S = 35 * 60;
/** Cap on deletes re-sent after a reconnect. */
const DELETE_RESEND_MAX = 20;
/** Wait this long after rejecting a call before clearing its traces, so the call has ended everywhere. */
const CALL_TRACE_DELAY_MS = 3_000;

/**
 * WhatsApp Web version to announce. WhatsApp refuses outdated ones (connection failure 405), and the
 * Baileys project's published number can lag behind, so read the live one from web.whatsapp.com first.
 */
async function waVersion(): Promise<[number, number, number] | undefined> {
  // Neither lookup may hold up the connection for long.
  const within = <T,>(p: Promise<T>) =>
    Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 10_000).unref?.())]);
  try {
    const live = await within(fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) }));
    if (live.isLatest) return live.version as [number, number, number];
  } catch {
    /* try the next source */
  }
  try {
    const published = await within(fetchLatestBaileysVersion());
    if (published.isLatest) return published.version as [number, number, number];
  } catch {
    /* use the bundled default */
  }
  return undefined;
}

/** What one WhatsApp account (one linked phone number) needs: its own database, settings and auth keys. */
export interface AccountContext {
  id: string;
  /** Folder holding app.db and wa-auth/. */
  dir: string;
  db: Database.Database;
  kv: Kv;
  repo: Repo;
}

export class WhatsAppManager {
  readonly id: string;
  private readonly db: Database.Database;
  private readonly kv: Kv;
  private readonly repo: Repo;
  /** Folder holding app.db, wa-auth/ and previews/. */
  private readonly dir: string;
  private readonly authDir: string;
  private readonly log: pino.Logger;
  sock: WASocket | null = null;
  bus = new EventEmitter();
  state: WAState;
  private starting: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private retries = 0;
  private generation = 0;
  private chatsDirty = false;
  private chatsTimer: NodeJS.Timeout | null = null;
  private outgoingMedia = new Map<string, { buffer: Buffer; mime: string }>();
  private storingOwn = new Set<string>();
  private mediaQueue: { chatId: string; id: string }[] = [];
  private mediaQueued = new Set<string>();
  private mediaActive = 0;
  private wantPairingFor: string | null = null;
  /** Filtered phone-number JID -> when it was added (unix seconds). Only later messages are removed. */
  private filtered: Map<string, number>;
  /** Filtered numbers whose calls are rejected automatically. */
  private blockCalls: Set<string>;
  private autoRemoved = new Set<string>();
  /** Ids of messages sent from this app (not the phone); only these of my own messages are auto-removed. */
  private sentHere = new Set<string>();
  private lastAlertAt = 0;
  private rejectedCalls = new Set<string>();
  /** Call ids whose call-history record from the phone has already been removed. */
  private removedCallLogs = new Set<string>();

  constructor(ctx: AccountContext) {
    this.id = ctx.id;
    this.db = ctx.db;
    this.kv = ctx.kv;
    this.repo = ctx.repo;
    this.dir = ctx.dir;
    this.authDir = path.join(ctx.dir, "wa-auth");
    this.log = logger.child({ account: ctx.id });
    this.bus.setMaxListeners(100);
    this.filtered = new Map();
    this.blockCalls = new Set();
    this.loadFiltered();
    this.state = {
      status: "disconnected",
      qr: null,
      pairingCode: null,
      me: null,
      lastError: null,
      sync: { active: false, progress: null, chats: 0, messages: 0, lastAt: this.kv.get<number>("lastSyncAt") },
      media: { queued: 0, active: 0, failed: 0 },
    };
  }

  hasSession() {
    return fs.existsSync(path.join(this.authDir, "creds.json"));
  }

  private setState(patch: Partial<WAState>) {
    this.state = { ...this.state, ...patch };
    this.bus.emit("event", { type: "state", state: this.state } satisfies WAEvent);
  }

  private emitMessage(chatId: string, messageId: string, isNew: boolean) {
    this.bus.emit("event", { type: "message", chatId, messageId, isNew } satisfies WAEvent);
    this.markChatsDirty();
  }

  private markChatsDirty() {
    this.chatsDirty = true;
    if (this.chatsTimer) return;
    this.chatsTimer = setTimeout(() => {
      this.chatsTimer = null;
      if (this.chatsDirty) {
        this.chatsDirty = false;
        this.bus.emit("event", { type: "chats" } satisfies WAEvent);
      }
    }, 400);
  }

  /** Start (or resume) the WhatsApp connection. Safe to call repeatedly. */
  start(opts: { pairingPhone?: string } = {}): Promise<void> {
    if (opts.pairingPhone) this.wantPairingFor = opts.pairingPhone.replace(/\D/g, "");
    if (this.sock && this.state.status !== "disconnected") {
      if (this.wantPairingFor && this.state.status === "qr") void this.requestPairing();
      return Promise.resolve();
    }
    if (this.starting) return this.starting;
    this.starting = this.connect().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async connect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const gen = ++this.generation;
    this.setState({ status: "connecting", qr: null, pairingCode: null, lastError: null });
    fs.mkdirSync(this.authDir, { recursive: true });
    const { state, saveCreds } = await multiFileAuthState(this.authDir);
    const version = await waVersion();

    // WhatsApp currently rejects the "Desktop" companion identity (HTTP 428), so we link as a browser.
    // Older history can be pulled on demand from a chat ("Load older messages from phone").
    const browserName = process.env.WA_BROWSER || "Chrome";
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      logger: this.socketLogger(),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, this.log) },
      browser: Browsers.macOS(browserName),
      syncFullHistory: SYNC_FULL_HISTORY,
      markOnlineOnConnect: false,
      ...(SYNC_FULL_HISTORY ? { shouldSyncHistoryMessage: () => true } : {}),
      generateHighQualityLinkPreview: false,
      getMessage: async (key) => {
        const row = key.id ? this.repo.findMessageById(key.id) : undefined;
        if (!row?.raw) return undefined;
        try {
          return proto.WebMessageInfo.decode(row.raw).message || undefined;
        } catch {
          return undefined;
        }
      },
    });
    this.sock = sock;
    const alive = () => gen === this.generation;

    sock.ev.on("creds.update", saveCreds);
    // Baileys encrypts app-state patches (delete-for-me, …) with the LAST key of whatever key share the
    // phone sent. A share right after linking contains every key, oldest ones last, so it picked a retired
    // key and the phone silently ignored every patch. Always use the newest key instead.
    const useNewestAppStateKey = () => {
      const newest = newestAppStateKeyId(this.authDir);
      if (newest && state.creds.myAppStateKeyId !== newest) {
        console.info(`[${this.id}] [appstate] using newest app-state key`, { was: state.creds.myAppStateKeyId, now: newest });
        state.creds.myAppStateKeyId = newest;
        void saveCreds();
      }
    };
    useNewestAppStateKey();
    sock.ev.on("creds.update", (u) => {
      if ("myAppStateKeyId" in u) useNewestAppStateKey();
    });

    sock.ev.on("connection.update", async (u) => {
      if (!alive()) return;
      if (u.qr) {
        const qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 280 });
        this.setState({ status: "qr", qr });
        if (this.wantPairingFor) void this.requestPairing();
      }
      if (u.connection === "open") {
        this.retries = 0;
        this.wantPairingFor = null;
        const me = sock.user ? { id: jidNormalizedUser(sock.user.id), name: sock.user.name || null } : null;
        if (me) {
          this.kv.set("meJid", me.id);
          this.kv.set("meName", me.name);
        }
        this.setState({ status: "open", qr: null, pairingCode: null, me, lastError: null });
        // give the initial app-state sync a moment before patching
        setTimeout(() => void this.resendRecentDeletes(), 15_000).unref?.();
        void this.afterOpen(sock);
      }
      if (u.connection === "close") {
        const code = (u.lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        const msg = u.lastDisconnect?.error?.message || null;
        this.sock = null;
        if (code === DisconnectReason.loggedOut) {
          await this.wipeAuth();
          this.setState({ status: "disconnected", qr: null, me: null, lastError: "Logged out from phone" });
          return;
        }
        // `creds.registered` stays false after QR pairing; `creds.me` is set once a phone is linked.
        const paired = Boolean(state.creds.me?.id);
        if (!paired && code === DisconnectReason.timedOut) {
          // QR expired without a scan — don't loop forever; the settings page restarts it.
          this.setState({ status: "disconnected", qr: null, pairingCode: null, lastError: "QR code expired" });
          return;
        }
        const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(30000, 1000 * 2 ** this.retries++);
        this.setState({ status: "connecting", qr: null, lastError: msg });
        this.reconnectTimer = setTimeout(() => void this.start(), delay);
      }
    });

    sock.ev.on("messaging-history.set", (h) => {
      if (!alive()) return;
      try {
        this.ingestHistory(h);
      } catch (e) {
        this.log.error(e, "history ingest failed");
      }
    });

    sock.ev.on("messaging-history.status", (s) => {
      if (s.status === "complete") {
        this.setState({ sync: { ...this.state.sync, active: false, progress: 100, lastAt: Date.now() } });
        this.kv.set("lastSyncAt", Date.now());
      }
    });

    sock.ev.on("lid-mapping.update", (m) => {
      this.repo.learnLid(m.lid, m.pn);
      this.markChatsDirty();
    });

    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (!alive()) return;
      for (const m of messages) {
        try {
          this.ingestMessage(m, { live: type === "notify" });
          // Only brand-new messages are auto-removed: incoming ones, and my own sent from this app
          // (Baileys echoes those as "append"). Messages I send from the phone and history stay.
          if ((type === "notify" && !m.key.fromMe) || (type === "append" && m.key.fromMe)) void this.maybeAutoRemove(m);
        } catch (e) {
          this.log.error(e, "message ingest failed");
        }
      }
    });

    sock.ev.on("call", (calls) => {
      for (const c of calls) {
        if (c.status === "offer" || c.status === "ringing") void this.maybeRejectCall(sock, c);
      }
    });

    sock.ev.on("messages.update", (updates) => {
      for (const { key, update } of updates) {
        if (!key.id) continue;
        const chatId = this.chatIdFor(key.remoteJid, key.remoteJidAlt);
        if (!chatId) continue;
        // Revoked ("deleted for everyone"): keep the content, just flag it.
        if (update.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
          const row = this.repo.markDeleted(chatId, key.id, Math.floor(Date.now() / 1000), {
            from_me: key.fromMe ? 1 : 0,
            sender_jid: key.fromMe ? null : this.senderFor(key.participant, key.participantAlt) || chatId,
          });
          if (row) this.emitMessage(row.chat_id, row.id, false);
          continue;
        }
        const edited = update.message?.editedMessage?.message;
        if (edited) {
          const p = parseMessage({ key, message: edited } as WAMessage);
          const row = this.repo.applyEdit(chatId, key.id, p?.text ?? null, Math.floor(Date.now() / 1000));
          if (row) this.emitMessage(row.chat_id, row.id, false);
        }
        if (typeof update.status === "number") {
          const row = this.repo.setStatus(chatId, key.id, update.status);
          if (row) this.emitMessage(chatId, key.id, false);
        }
      }
    });

    sock.ev.on("messages.reaction", (reactions) => {
      for (const { key, reaction } of reactions) {
        if (!key.id) continue;
        const chatId = this.chatIdFor(key.remoteJid, key.remoteJidAlt);
        const fromMe = reaction.key?.fromMe;
        const sender = fromMe ? "me" : this.senderFor(reaction.key?.participant, null) || chatId || "unknown";
        const row = this.repo.applyReaction(chatId, key.id, sender, reaction.text || "");
        if (row) this.emitMessage(row.chat_id, row.id, false);
      }
    });

    sock.ev.on("chats.upsert", (chats) => {
      for (const c of chats) this.ingestChat(c, true);
      this.markChatsDirty();
    });
    sock.ev.on("chats.update", (chats) => {
      for (const c of chats) this.ingestChat(c, false);
      this.markChatsDirty();
    });

    sock.ev.on("contacts.upsert", (cs) => {
      this.db.transaction(() => cs.forEach((c) => this.ingestContact(c)))();
      this.markChatsDirty();
    });
    sock.ev.on("contacts.update", (cs) => {
      for (const c of cs) if (c.id) this.ingestContact(c as { id: string });
      this.markChatsDirty();
    });

    sock.ev.on("groups.update", (gs) => {
      for (const g of gs) if (g.id && g.subject) this.repo.upsertChatMeta(g.id, { name: g.subject });
      this.markChatsDirty();
    });
    sock.ev.on("groups.upsert", (gs) => {
      for (const g of gs) this.repo.upsertChatMeta(g.id, { name: g.subject });
      this.markChatsDirty();
    });
  }

  private async afterOpen(sock: WASocket) {
    try {
      const groups = await sock.groupFetchAllParticipating();
      this.db.transaction(() => {
        for (const g of Object.values(groups)) this.repo.upsertChatMeta(g.id, { name: g.subject });
      })();
      this.markChatsDirty();
    } catch (e) {
      this.log.warn(e, "group fetch failed");
    }
    // Resume any media that was not yet copied to storage, and give earlier failures one more try.
    const cutoff = mediaCutoffTs();
    this.db.prepare("UPDATE messages SET media_status = 'skipped' WHERE media_status = 'pending' AND ts < ?").run(cutoff);
    this.db.prepare("UPDATE messages SET media_status = 'pending' WHERE media_status = 'failed' AND raw IS NOT NULL AND ts >= ?").run(cutoff);
    this.mediaQueue = this.mediaQueue.filter((j) => {
      const keep = (this.repo.getMessage(j.chatId, j.id)?.ts ?? 0) >= cutoff;
      if (!keep) this.mediaQueued.delete(j.chatId + "|" + j.id);
      return keep;
    });
    for (const r of this.repo.pendingMedia(20000)) this.enqueueMedia(r.chat_id, r.id);
  }

  private async requestPairing() {
    if (!this.sock || !this.wantPairingFor || this.state.pairingCode) return;
    try {
      const code = await this.sock.requestPairingCode(this.wantPairingFor);
      this.setState({ pairingCode: code });
    } catch (e) {
      this.setState({ lastError: "Pairing code failed: " + (e as Error).message });
    }
    this.wantPairingFor = null;
  }

  /* ------------------------------------------------------------ ingest */

  private chatIdFor(remoteJid?: string | null, alt?: string | null): string | null {
    if (!remoteJid) return null;
    if (isJidStatusBroadcast(remoteJid) || isJidBroadcast(remoteJid) || isJidNewsletter(remoteJid)) return null;
    if (isLidUser(remoteJid) && alt && isPnUser(alt)) {
      this.repo.learnLid(remoteJid, alt);
      return jidNormalizedUser(alt);
    }
    if (isPnUser(remoteJid) && alt && isLidUser(alt)) this.repo.learnLid(alt, remoteJid);
    return this.repo.normJid(remoteJid);
  }

  private senderFor(participant?: string | null, alt?: string | null): string | null {
    if (!participant) return null;
    if (isLidUser(participant) && alt && isPnUser(alt)) {
      this.repo.learnLid(participant, alt);
      return jidNormalizedUser(alt);
    }
    return this.repo.normJid(participant);
  }

  private ingestContact(c: { id: string; lid?: string; phoneNumber?: string; name?: string; notify?: string; verifiedName?: string }) {
    if (c.lid && c.phoneNumber) this.repo.learnLid(c.lid, c.phoneNumber);
    if (isLidUser(c.id) && c.phoneNumber) this.repo.learnLid(c.id, c.phoneNumber);
    const id = c.phoneNumber && isPnUser(c.phoneNumber) ? jidNormalizedUser(c.phoneNumber) : this.repo.normJid(c.id);
    if (!id || isJidGroup(id)) return;
    this.repo.upsertContact({ id, name: c.name, notify: c.notify, verifiedName: c.verifiedName });
  }

  private ingestChat(
    c: {
      id?: string | null;
      name?: string | null;
      unreadCount?: number | null;
      conversationTimestamp?: unknown;
      archived?: boolean | null;
      pinned?: number | null;
      muteEndTime?: unknown;
      pnJid?: string | null;
      lidJid?: string | null;
    },
    full: boolean,
  ) {
    if (!c.id) return;
    if (c.pnJid && c.lidJid) this.repo.learnLid(c.lidJid, c.pnJid);
    const id = this.chatIdFor(c.id, c.pnJid);
    if (!id) return;
    const ts = Number((c.conversationTimestamp as { toString(): string } | null | undefined)?.toString() || 0);
    const mute = Number((c.muteEndTime as { toString(): string } | null | undefined)?.toString() || 0);
    this.repo.upsertChatMeta(id, {
      name: isJidGroup(id) ? c.name : c.name || null,
      // Live chats.update can carry relative counts; only trust absolute values from full upserts,
      // or a zero (chat read on the phone).
      unread: full ? (c.unreadCount ?? null) : c.unreadCount === 0 ? 0 : null,
      lastTs: ts || null,
      archived: c.archived ?? null,
      pinned: c.pinned != null ? Number(c.pinned) : null,
      mutedUntil: c.muteEndTime != null ? mute : null,
    });
  }

  private ingestHistory(h: {
    chats: Parameters<WhatsAppManager["ingestChat"]>[0][];
    contacts: { id: string; name?: string; notify?: string; verifiedName?: string }[];
    messages: WAMessage[];
    lidPnMappings?: { lid: string; pn: string }[];
    progress?: number | null;
    isLatest?: boolean;
  }) {
    this.db.transaction(() => {
      for (const m of h.lidPnMappings || []) this.repo.learnLid(m.lid, m.pn);
      for (const c of h.contacts) this.ingestContact(c);
      for (const c of h.chats) this.ingestChat(c, true);
      for (const m of h.messages) this.ingestMessage(m, { live: false, quiet: true });
    })();
    this.setState({
      sync: {
        active: (h.progress ?? 0) < 100,
        progress: h.progress ?? this.state.sync.progress,
        chats: this.state.sync.chats + h.chats.length,
        messages: this.state.sync.messages + h.messages.length,
        lastAt: Date.now(),
      },
    });
    this.kv.set("lastSyncAt", Date.now());
    this.bus.emit("event", { type: "chats" } satisfies WAEvent);
    const chatIds = [...new Set(h.messages.map((m) => this.chatIdFor(m.key?.remoteJid, m.key?.remoteJidAlt)).filter(Boolean))] as string[];
    if (chatIds.length) this.bus.emit("event", { type: "history", chatIds } satisfies WAEvent);
  }

  private ingestMessage(m: WAMessage, opts: { live: boolean; quiet?: boolean }) {
    const key = m.key;
    if (!key?.id) return;
    const chatId = this.chatIdFor(key.remoteJid, key.remoteJidAlt);
    if (!chatId) return;
    const sender = key.fromMe ? null : isJidGroup(chatId) ? this.senderFor(key.participant, key.participantAlt) : chatId;
    if (sender && m.pushName && !key.fromMe) this.repo.upsertContact({ id: sender, notify: m.pushName });

    const p = parseMessage(m);
    if (!p) return;
    p.sender_jid = sender;
    const nowTs = Math.floor(Date.now() / 1000);

    if (p.control) {
      const c = p.control;
      let row: MessageRow | null = null;
      if (c.kind === "revoke") {
        row = this.repo.markDeleted(chatId, c.targetId, p.ts || nowTs, { from_me: p.from_me, sender_jid: sender, ts: p.ts });
      } else if (c.kind === "edit") {
        row = this.repo.applyEdit(chatId, c.targetId, c.text, p.ts || nowTs);
      } else if (c.kind === "reaction" && c.targetId) {
        row = this.repo.applyReaction(chatId, c.targetId, key.fromMe ? "me" : sender || chatId, c.emoji);
      }
      if (row && !opts.quiet) this.emitMessage(row.chat_id, row.id, false);
      return;
    }

    const revokedStub = m.messageStubType === proto.WebMessageInfo.StubType.REVOKE && !m.message;
    let raw: Buffer | null = null;
    // Keep the raw proto for media (re-download) and our own messages (retry receipts / quoting).
    if (p.hasMedia || key.fromMe) {
      try {
        raw = Buffer.from(proto.WebMessageInfo.encode(m).finish());
      } catch {
        raw = null;
      }
    }
    const { row, isNew } = this.repo.upsertMessage(chatId, p, { senderName: m.pushName || null, raw, revokedStub });
    if (isNew && p.type !== "system") {
      this.repo.touchChat(chatId, p.ts, opts.live && !key.fromMe);
    } else if (isNew) {
      this.repo.touchChat(chatId, 0, false);
    }
    if (row.media_status === "pending") {
      const own = this.outgoingMedia.get(row.id);
      if (own) {
        // We already have the bytes (we sent it): upload them once; ignore Baileys' echo meanwhile.
        if (!this.storingOwn.has(row.id)) {
          this.storingOwn.add(row.id);
          void this.storeOwnMedia(row, own.buffer, own.mime).finally(() => {
            this.storingOwn.delete(row.id);
            this.outgoingMedia.delete(row.id);
          });
        }
      } else if (!opts.live && row.ts < mediaCutoffTs()) {
        // Old media from history sync: keep the message, fetch the file only when asked.
        this.repo.setMedia(chatId, row.id, { status: "skipped" });
      } else {
        this.enqueueMedia(chatId, row.id, opts.live);
      }
    }
    if (!opts.quiet) this.emitMessage(chatId, row.id, isNew);
  }

  /* -------------------------------------------------------------- media */

  private mediaKey(row: MessageRow, mime: string) {
    const safeChat = row.chat_id.replace(/[^a-zA-Z0-9@._-]/g, "_");
    // The first account keeps the original layout; later ones get their own prefix.
    const prefix = this.id === "main" ? "" : `accounts/${this.id}/`;
    return `${prefix}media/${safeChat}/${row.id}.${extFromMime(mime)}`;
  }

  private async storeOwnMedia(row: MessageRow, buffer: Buffer, mime: string) {
    try {
      const key = this.mediaKey(row, mime);
      await putMedia(key, buffer, mime);
      this.repo.setMedia(row.chat_id, row.id, { status: "ready", key, mime, size: buffer.length });
    } catch (e) {
      this.log.error(e, "store own media failed");
      this.repo.setMedia(row.chat_id, row.id, { status: "failed" });
    }
    this.emitMessage(row.chat_id, row.id, false);
  }

  /** Move media of the chat being viewed to the front of the queue so it loads first. */
  prioritizeMedia(chatId: string, ids: string[]) {
    const want = new Set(ids);
    const front = this.mediaQueue.filter((j) => j.chatId === chatId && want.has(j.id));
    if (!front.length) return;
    this.mediaQueue = [...front, ...this.mediaQueue.filter((j) => !(j.chatId === chatId && want.has(j.id)))];
  }

  enqueueMedia(chatId: string, id: string, priority = false) {
    const k = chatId + "|" + id;
    if (this.mediaQueued.has(k)) {
      if (priority) this.prioritizeMedia(chatId, [id]);
      return;
    }
    this.mediaQueued.add(k);
    if (priority) this.mediaQueue.unshift({ chatId, id });
    else this.mediaQueue.push({ chatId, id });
    this.pumpMedia();
  }

  private pumpMedia() {
    const concurrency = Number(process.env.MEDIA_CONCURRENCY || 3);
    while (this.mediaActive < concurrency && this.mediaQueue.length) {
      const job = this.mediaQueue.shift()!;
      this.mediaActive++;
      void this.downloadMedia(job.chatId, job.id).finally(() => {
        this.mediaActive--;
        this.mediaQueued.delete(job.chatId + "|" + job.id);
        this.updateMediaState();
        this.pumpMedia();
      });
    }
    this.updateMediaState();
  }

  private mediaStateTimer: NodeJS.Timeout | null = null;
  private updateMediaState() {
    if (this.mediaStateTimer) return;
    this.mediaStateTimer = setTimeout(() => {
      this.mediaStateTimer = null;
      const failed = (this.db.prepare("SELECT COUNT(*) n FROM messages WHERE media_status = 'failed'").get() as { n: number }).n;
      this.setState({ media: { queued: this.mediaQueue.length, active: this.mediaActive, failed } });
    }, 1000);
  }

  async downloadMedia(chatId: string, id: string) {
    const row = this.repo.getMessage(chatId, id);
    if (!row || !row.raw || row.media_status === "ready") return;
    let msg: WAMessage;
    try {
      msg = proto.WebMessageInfo.decode(row.raw) as WAMessage;
    } catch {
      this.repo.setMedia(chatId, id, { status: "failed" });
      return;
    }
    try {
      let buffer: Buffer;
      try {
        buffer = await withTimeout(fetchMedia(msg, downloadTimeoutMs(row.media_size)), downloadTimeoutMs(row.media_size));
      } catch (e) {
        // Expired CDN links answer 403/404/410. Baileys' own retry checks `error.status`, but its Boom
        // errors carry the code in `output.statusCode`, so we ask the phone to re-upload ourselves.
        const code = (e as Boom).output?.statusCode;
        const sock = this.sock;
        if (!sock || this.state.status !== "open" || (code !== 403 && code !== 404 && code !== 410)) throw e;
        // The phone may never answer a re-upload request (media deleted on it, phone offline); without
        // a timeout this would hold a queue slot forever and, once every slot is held, stall all media.
        msg = await withTimeout(sock.updateMediaMessage(msg), 60_000);
        this.db.prepare("UPDATE messages SET raw = ? WHERE chat_id = ? AND id = ?").run(
          Buffer.from(proto.WebMessageInfo.encode(msg).finish()),
          chatId,
          id,
        );
        buffer = await withTimeout(fetchMedia(msg, downloadTimeoutMs(row.media_size)), downloadTimeoutMs(row.media_size));
      }
      const mime = (row.media_mime || "application/octet-stream").split(";")[0];
      const key = this.mediaKey(row, mime);
      await putMedia(key, buffer, row.media_mime || mime);
      if (row.type === "image") await savePreview(this.dir, key, buffer); // chat bubbles load this, not the original
      this.repo.setMedia(chatId, id, { status: "ready", key, size: buffer.length });
    } catch (e) {
      this.log.warn({ err: (e as Error).message, code: (e as Boom).output?.statusCode, chatId, id }, "media download failed");
      this.repo.setMedia(chatId, id, { status: "failed" });
    }
    this.emitMessage(chatId, id, false);
  }

  retryMedia(chatId: string, id: string) {
    const row = this.repo.getMessage(chatId, id);
    if (!row || !row.raw) return false;
    this.repo.setMedia(chatId, id, { status: "pending" });
    this.enqueueMedia(chatId, id, true);
    this.emitMessage(chatId, id, false);
    return true;
  }

  /**
   * Development only: push a synthetic WhatsApp message through the exact same ingest path as
   * live traffic. `media` (if given) is stored as the message's attachment instead of downloading.
   */
  devIngest(m: WAMessage, media?: { buffer: Buffer; mime: string }) {
    if (process.env.NODE_ENV === "production") throw new Error("disabled in production");
    if (media && m.key.id) this.outgoingMedia.set(m.key.id, media);
    this.ingestMessage(m, { live: true });
  }

  /* ------------------------------------------------- filtered numbers */

  private loadFiltered() {
    const list = this.repo.listFiltered();
    this.filtered = new Map(list.map((f) => [f.pn, f.created_at]));
    this.blockCalls = new Set(list.filter((f) => f.block_calls).map((f) => f.pn));
  }

  reloadFiltered() {
    this.loadFiltered();
    this.markChatsDirty(); // filtered chats are hidden from the sidebar
  }

  /** Map any sender id (phone JID, LID, device JID) to its phone-number JID, if we can. */
  private async toPn(jid: string | null | undefined, alt?: string | null): Promise<string | null> {
    if (alt && isPnUser(alt)) return jidNormalizedUser(alt);
    if (!jid) return null;
    const n = jidNormalizedUser(jid);
    if (isPnUser(n)) return n;
    if (isLidUser(n)) {
      const known = this.repo.normJid(n);
      if (known && isPnUser(known)) return known;
      try {
        const pn = await this.sock?.signalRepository.lidMapping.getPNForLID(n);
        if (pn) {
          const p = jidNormalizedUser(pn);
          this.repo.learnLid(n, p);
          return p;
        }
      } catch {
        /* unknown */
      }
    }
    return null;
  }

  private async maybeRejectCall(sock: WASocket, c: { id: string; from: string; callerPn?: string; isVideo?: boolean; date: Date; chatId: string }) {
    if (!this.blockCalls.size || this.rejectedCalls.has(c.id)) return;
    const pn = await this.toPn(c.from, c.callerPn);
    if (!pn || !this.blockCalls.has(pn)) return;
    console.info(`[${this.id}] [filter] rejecting call`, { status: "offer", video: Boolean(c.isVideo) });
    this.rejectedCalls.add(c.id);
    try {
      await sock.rejectCall(c.id, c.from);
    } catch (e) {
      this.rejectedCalls.delete(c.id);
      this.log.error({ err: (e as Error).message, callId: c.id }, "auto-reject call failed");
      return;
    }
    this.repo.bumpFiltered(pn, "calls_rejected");
    const ts = Math.floor((c.date?.getTime?.() || Date.now()) / 1000);
    const row = this.repo.insertSystemMessage(pn, `call-${c.id}`, ts, `📵 ${c.isVideo ? "Video call" : "Voice call"} rejected automatically`);
    this.repo.touchChat(pn, ts, false);
    if (row) this.emitMessage(pn, row.id, true);
    setTimeout(() => void this.clearCallTraces(c.id, c.from, pn, ts), CALL_TRACE_DELAY_MS).unref?.();
  }

  /**
   * A rejected call still leaves a "missed call" line in the phone's chat and an entry in its Calls tab.
   * Remove both, the way WhatsApp's own devices sync such deletes:
   * - Calls tab: a "delete_individual_call_log" action for this caller and call id. If the phone also
   *   syncs its own call record ("call_log"), onSyncAction removes that record as well.
   * - Chat: a delete-for-me of the call line, which WhatsApp keys by the call id. The phone ignores it
   *   when it keys the line differently; nothing else is affected.
   * Neither is confirmed by WhatsApp, so failures are only logged.
   */
  private async clearCallTraces(callId: string, from: string, pn: string, ts: number) {
    if (this.state.status !== "open" || !this.sock) return;
    const caller = jidNormalizedUser(from);
    const lid = isLidUser(caller) ? caller : this.repo.lidForPn(pn);
    const peers = [...new Set([caller, lid, pn].filter((j): j is string => !!j))];
    for (const peer of peers) {
      try {
        await this.sock.appPatch({
          syncAction: { timestamp: Date.now(), deleteIndividualCallLog: { peerJid: peer, isIncoming: true } },
          index: ["delete_individual_call_log", peer, callId, "0"],
          type: "regular",
          apiVersion: 1,
          operation: proto.SyncdMutation.SyncdOperation.SET,
        });
        console.info(`[${this.id}] [filter] call log delete sent`, { peer: peer.split("@")[1] });
      } catch (e) {
        this.log.warn({ err: (e as Error).message }, "call log delete failed");
      }
    }
    const target: DeleteForMeTarget = { jid: lid || pn, id: callId, fromMe: false, participant: "0", ts };
    try {
      await this.sendDeleteForMe(target);
      this.scheduleDeleteRetries(target);
    } catch (e) {
      this.log.warn({ err: (e as Error).message }, "call line delete-for-me failed");
    }
  }

  /**
   * Baileys' logger, plus a hook for the app-state actions Baileys doesn't handle itself (it logs them at
   * debug level as "unprocessable update"), so call-history records synced by the phone can be seen.
   */
  private socketLogger(): pino.Logger {
    const base = this.log;
    const wrapped = Object.create(base) as pino.Logger;
    wrapped.debug = ((obj: unknown, ...rest: unknown[]) => {
      if (rest[0] === "unprocessable update") {
        try {
          this.onSyncAction((obj as { syncAction?: { index?: unknown; syncAction?: { value?: proto.ISyncActionValue | null } } })?.syncAction);
        } catch (e) {
          this.log.warn({ err: (e as Error).message }, "sync action hook failed");
        }
      }
      return (base.debug as (...a: unknown[]) => void).apply(base, [obj, ...rest]);
    }) as pino.LogFn;
    return wrapped;
  }

  /**
   * The phone's call-history record ("call_log", keyed [caller, call id, from me]) for a call this app
   * rejected (its "rejected automatically" line is in the chat): remove it, using the exact key the phone
   * used. Only records Baileys has stored are removed, so the app-state hash stays consistent.
   */
  private onSyncAction(m: { index?: unknown; syncAction?: { value?: proto.ISyncActionValue | null } } | undefined) {
    const index = m?.index;
    if (!Array.isArray(index) || (index[0] !== "call_log" && index[0] !== "delete_individual_call_log")) return;
    const [action, peer, callId, dir] = index as string[];
    if (!peer || !callId || !this.filtered.size) return;
    void (async () => {
      const pn = await this.toPn(peer, null);
      if (!pn || !this.filtered.has(pn)) return;
      const record = m?.syncAction?.value?.callLogAction;
      console.info(`[${this.id}] [filter] call history sync`, { action, peer: peer.split("@")[1], incoming: dir === "0", record: !!record });
      if (action !== "call_log" || dir !== "0" || !record || this.removedCallLogs.has(callId)) return;
      if (!this.repo.getMessage(pn, `call-${callId}`)) return; // not a call this app rejected
      this.removedCallLogs.add(callId);
      await new Promise((r) => setTimeout(r, 1000)); // let Baileys store the record first
      try {
        await this.sock?.appPatch({
          syncAction: { timestamp: Date.now(), callLogAction: record },
          index: index as string[],
          type: "regular",
          apiVersion: 1,
          operation: proto.SyncdMutation.SyncdOperation.REMOVE,
        });
        console.info(`[${this.id}] [filter] call history record removed`, { peer: peer.split("@")[1] });
      } catch (e) {
        this.removedCallLogs.delete(callId);
        this.log.warn({ err: (e as Error).message }, "call history remove failed");
      }
    })();
  }

  /**
   * New message in a chat with a filtered number, either from them or sent by me from this app
   * (not from the phone): make sure it (and its media) is archived here, then "delete for me" on WhatsApp
   * so it disappears from the phone. The other side still has it. Messages from before the number
   * was added are never touched.
   */
  private async maybeAutoRemove(m: WAMessage) {
    if (!this.filtered.size || !m.key.id || !m.key.remoteJid) return;
    const fromMe = Boolean(m.key.fromMe);
    const group = isJidGroup(m.key.remoteJid);
    if (fromMe && (group || !this.sentHere.has(m.key.id))) return; // only my 1:1 messages sent from this app
    const p = parseMessage(m);
    if (!p || p.control || p.type === "system") return; // reactions, edits, revokes, stubs
    const senderPn = group
      ? await this.toPn(m.key.participant, m.key.participantAlt)
      : await this.toPn(m.key.remoteJid, m.key.remoteJidAlt);
    const since = senderPn ? this.filtered.get(senderPn) : undefined;
    if (!senderPn || since === undefined) return;
    const ts = Number(m.messageTimestamp?.toString() || Math.floor(Date.now() / 1000));
    if (ts < since) return;
    const once = m.key.remoteJid + "|" + m.key.id;
    if (this.autoRemoved.has(once)) return;
    this.autoRemoved.add(once);
    if (!fromMe) void this.sendFilterAlert();

    const chatId = this.chatIdFor(m.key.remoteJid, m.key.remoteJidAlt);
    if (!chatId) return;
    // Media must be safely in storage before WhatsApp forgets it.
    let row = this.repo.getMessage(chatId, m.key.id);
    if (row?.media_status === "pending" && (this.storingOwn.has(m.key.id) || this.outgoingMedia.has(m.key.id))) {
      // Sent from this app: the upload of our own bytes is already under way; wait for it.
      for (let i = 0; i < 240 && this.repo.getMessage(chatId, m.key.id)?.media_status === "pending"; i++) {
        await new Promise((res) => setTimeout(res, 500));
      }
      row = this.repo.getMessage(chatId, m.key.id);
    }
    if (row?.media_status === "pending") {
      await this.downloadMedia(chatId, m.key.id);
      row = this.repo.getMessage(chatId, m.key.id);
      if (row?.media_status !== "ready") {
        this.log.warn({ chatId, id: m.key.id }, "auto-remove: media not saved, leaving message on phone");
        return;
      }
    }

    if (row && row.media_status !== "none" && row.media_status !== "ready") {
      this.log.warn({ chatId, id: m.key.id }, "auto-remove: media not saved, leaving message on phone");
      return;
    }

    if (!this.sock) return;
    const target: DeleteForMeTarget = {
      jid: this.deleteIndexJid(m.key.remoteJid, m.key.remoteJidAlt),
      id: m.key.id,
      fromMe,
      participant: group ? m.key.participant || "0" : "0",
      ts,
    };
    if (DELETE_FIRST_DELAY_MS) await new Promise((r) => setTimeout(r, DELETE_FIRST_DELAY_MS));
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.sendDeleteForMe(target);
        const updated = this.repo.markRemovedFromPhone(chatId, m.key.id);
        this.repo.bumpFiltered(senderPn, "removed_count");
        if (updated) this.emitMessage(chatId, m.key.id, false);
        this.scheduleDeleteRetries(target);
        return;
      } catch (e) {
        this.log.warn({ err: (e as Error).message, attempt }, "auto-remove: delete-for-me failed");
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
  }

  /**
   * Chat id for a delete-for-me index. The phone keys LID-migrated 1:1 chats by their LID, for messages in
   * both directions, so use the LID whenever we know it (the phone's own deletes look exactly like this).
   */
  private deleteIndexJid(remoteJid: string, alt?: string | null): string {
    if (isJidGroup(remoteJid)) return remoteJid;
    const n = jidNormalizedUser(remoteJid);
    if (isLidUser(n)) return n;
    if (alt && isLidUser(alt)) return jidNormalizedUser(alt);
    return this.repo.lidForPn(n) || n;
  }

  private async sendDeleteForMe(t: DeleteForMeTarget) {
    const sock = this.sock;
    if (!sock) throw new Error("not connected");
    // Same patch as chatModify({ deleteForMe }), but with the real sender in group chats
    // (Baileys hard-codes "0", which only addresses 1:1 messages).
    await sock.appPatch({
      // `timestamp` (when the action happened) is required: Baileys' chatModify adds it, appPatch doesn't,
      // and the phone silently ignores a delete-for-me action without it.
      syncAction: { timestamp: Date.now(), deleteMessageForMeAction: { deleteMedia: true, messageTimestamp: t.ts } },
      index: ["deleteMessageForMe", t.jid, t.id, t.fromMe ? "1" : "0", t.participant],
      type: "regular_high",
      apiVersion: 3,
      operation: proto.SyncdMutation.SyncdOperation.SET,
    });
    console.info(`[${this.id}] [filter] delete-for-me sent`, {
      chat: t.jid.split("@")[1],
      fromMe: t.fromMe,
      participant: t.participant === "0" ? null : t.participant.split("@")[1],
      messageTs: t.ts,
    });
  }

  /**
   * The phone ignores a delete-for-me for a message it has not received yet (asleep, offline, slow push),
   * and the message then stays when it arrives. Re-sending the same action later fixes that, as the
   * phone's own repeated deletes show, so repeat it over the next hours.
   */
  private scheduleDeleteRetries(t: DeleteForMeTarget) {
    for (const delay of DELETE_RETRY_DELAYS_MS) {
      setTimeout(() => {
        if (this.state.status !== "open") return; // the reconnect sweep covers it
        this.sendDeleteForMe(t).catch((e) => this.log.warn({ err: (e as Error).message }, "auto-remove: retry failed"));
      }, delay).unref?.();
    }
  }

  /** After (re)connecting, re-send delete-for-me for recently removed messages: timers don't survive restarts. */
  private async resendRecentDeletes() {
    if (!this.filtered.size) return;
    const rows = this.repo.recentlyRemovedFromPhone(Math.floor(Date.now() / 1000) - DELETE_RESEND_WINDOW_S, DELETE_RESEND_MAX);
    for (const r of rows) {
      if (this.state.status !== "open") return;
      const group = isJidGroup(r.chat_id);
      const participant = group && r.sender_jid ? this.repo.lidForPn(r.sender_jid) || r.sender_jid : "0";
      try {
        await this.sendDeleteForMe({ jid: this.deleteIndexJid(r.chat_id), id: r.id, fromMe: !!r.from_me, participant, ts: r.ts });
      } catch (e) {
        this.log.warn({ err: (e as Error).message }, "auto-remove: resend after reconnect failed");
      }
    }
    if (rows.length) console.info(`[${this.id}] [filter] re-sent delete-for-me after reconnect`, { count: rows.length });
  }

  /**
   * Tell the alert number (Settings > Alerts) that a hidden number wrote. Sends only the configured
   * generic text, never the received message, and at most once per cooldown.
   */
  private async sendFilterAlert() {
    const a = this.repo.getAlertSettings();
    if (!a.phone) return;
    if (Date.now() - this.lastAlertAt < a.cooldownMin * 60_000) return;
    this.lastAlertAt = Date.now();
    try {
      await this.sendText(a.phone, a.text);
      console.info(`[${this.id}] [filter] alert sent`);
    } catch (e) {
      this.lastAlertAt = 0;
      this.log.warn({ err: (e as Error).message }, "filter alert failed");
    }
  }

  /** Settings > Alerts "Send test": sends the alert text now, ignoring the cooldown. */
  async sendTestAlert() {
    const a = this.repo.getAlertSettings();
    if (!a.phone) throw new Error("Set an alert number first");
    await this.sendText(a.phone, a.text);
  }

  /* ------------------------------------------------------------ actions */

  private requireSock(): WASocket {
    if (!this.sock || this.state.status !== "open") throw new Error("WhatsApp is not connected");
    return this.sock;
  }

  async sendText(chatId: string, text: string, quotedId?: string) {
    const sock = this.requireSock();
    return this.send(sock, chatId, { text }, quotedId);
  }

  async sendMedia(
    chatId: string,
    file: { buffer: Buffer; mime: string; name: string },
    opts: { caption?: string; asDocument?: boolean; voice?: { seconds?: number }; quotedId?: string },
  ) {
    const sock = this.requireSock();
    const { buffer, mime, name } = file;
    let content: AnyMessageContent;
    if (opts.voice) {
      content = { audio: buffer, mimetype: "audio/ogg; codecs=opus", ptt: true, seconds: opts.voice.seconds };
    } else if (opts.asDocument) {
      content = { document: buffer, mimetype: mime, fileName: name, caption: opts.caption };
    } else if (mime.startsWith("image/") && mime !== "image/gif") {
      content = { image: buffer, mimetype: mime, caption: opts.caption };
    } else if (mime.startsWith("video/") || mime === "image/gif") {
      content = { video: buffer, mimetype: mime === "image/gif" ? "video/mp4" : mime, caption: opts.caption, gifPlayback: mime === "image/gif" };
    } else if (mime.startsWith("audio/")) {
      content = { audio: buffer, mimetype: mime, ptt: false };
    } else {
      content = { document: buffer, mimetype: mime, fileName: name, caption: opts.caption };
    }
    const storedMime = opts.voice ? "audio/ogg; codecs=opus" : mime;
    return this.send(sock, chatId, content, opts.quotedId, { buffer, mime: storedMime });
  }

  private async send(
    sock: WASocket,
    chatId: string,
    content: AnyMessageContent,
    quotedId?: string,
    media?: { buffer: Buffer; mime: string },
  ) {
    let quoted: WAMessage | undefined;
    if (quotedId) {
      const q = this.repo.getMessage(chatId, quotedId);
      if (q) {
        quoted = q.raw
          ? (proto.WebMessageInfo.decode(q.raw) as WAMessage)
          : ({
              key: { remoteJid: chatId, id: q.id, fromMe: !!q.from_me, participant: q.sender_jid || undefined },
              message: { conversation: q.text || "" },
            } as WAMessage);
      }
    }
    const messageId = generateMessageIDV2(sock.user?.id);
    this.sentHere.add(messageId);
    setTimeout(() => this.sentHere.delete(messageId), 10 * 60_000);
    if (media) this.outgoingMedia.set(messageId, media);
    let sent: WAMessage | undefined;
    try {
      sent = await sock.sendMessage(chatId, content, { quoted, messageId });
    } catch (e) {
      this.outgoingMedia.delete(messageId);
      throw e;
    }
    // Baileys normally emits our own message through messages.upsert; ingest defensively too.
    if (sent) this.ingestMessage(sent, { live: false });
    return sent?.key.id || messageId;
  }

  /** Ask the phone for messages older than the oldest one we have in this chat (on-demand history sync). */
  async fetchOlder(chatId: string, count = 50) {
    const sock = this.requireSock();
    const oldest = this.db
      .prepare("SELECT id, from_me, ts, sender_jid FROM messages WHERE chat_id = ? ORDER BY ts ASC LIMIT 1")
      .get(chatId) as { id: string; from_me: number; ts: number; sender_jid: string | null } | undefined;
    if (!oldest) throw new Error("No messages in this chat to anchor the request");
    await sock.fetchMessageHistory(
      count,
      { remoteJid: chatId, id: oldest.id, fromMe: !!oldest.from_me, participant: isJidGroup(chatId) ? oldest.sender_jid || undefined : undefined },
      oldest.ts,
    );
  }

  /**
   * Clears the unread badge in this app. Read receipts are sent only for chats whose "Read receipts"
   * switch is on; otherwise reading a chat here never turns the sender's ticks blue (they keep
   * seeing grey "delivered" ticks).
   */
  async markRead(chatId: string) {
    this.repo.upsertChatMeta(chatId, { unread: 0 });
    this.markChatsDirty();
    await this.sendReadReceipts(chatId);
  }

  /** Per-chat read receipts switch (Chat header). Turning it on sends receipts for the open chat now. */
  /** `sendNow: false` (switched from the chat list) waits until the chat is opened to send blue ticks. */
  async setReadReceipts(chatId: string, on: boolean, sendNow = true) {
    this.repo.setReadReceipts(chatId, on);
    this.markChatsDirty();
    if (on && sendNow) await this.sendReadReceipts(chatId);
  }

  private async sendReadReceipts(chatId: string) {
    const chat = this.repo.getChat(chatId);
    if (!chat?.read_receipts) return;
    const sock = this.sock;
    if (!sock || this.state.status !== "open") return;
    const rows = this.repo.pendingReceipts(chatId, chat.receipts_ts);
    if (!rows.length) return;
    const group = isJidGroup(chatId);
    try {
      // Baileys sends "read" (blue ticks) only if WhatsApp's own Read receipts privacy setting is on;
      // otherwise it sends "read-self", which the sender never sees.
      await sock.readMessages(
        rows.map((r) => ({ remoteJid: chatId, id: r.id, fromMe: false, participant: group ? r.sender_jid || undefined : undefined })),
      );
      this.repo.setReceiptsTs(chatId, rows[rows.length - 1].ts);
    } catch (e) {
      this.log.warn({ err: (e as Error).message, chatId }, "sending read receipts failed");
    }
  }

  async react(chatId: string, id: string, emoji: string) {
    const sock = this.requireSock();
    const row = this.repo.getMessage(chatId, id);
    if (!row) throw new Error("message not found");
    await sock.sendMessage(chatId, {
      react: {
        text: emoji,
        key: { remoteJid: chatId, id, fromMe: !!row.from_me, participant: row.from_me ? undefined : row.sender_jid || undefined },
      },
    });
    const updated = this.repo.applyReaction(chatId, id, "me", emoji);
    if (updated) this.emitMessage(chatId, id, false);
  }

  async avatarUrl(jid: string): Promise<string | null> {
    const chat = this.repo.getChat(jid);
    const day = 24 * 3600;
    const now = Math.floor(Date.now() / 1000);
    if (chat && chat.avatar_checked_at > now - day) return chat.avatar_url;
    if (!this.sock || this.state.status !== "open") return chat?.avatar_url ?? null;
    let url: string | null = null;
    try {
      url = (await this.sock.profilePictureUrl(jid, "preview", 5000)) || null;
    } catch {
      url = null;
    }
    if (chat) this.db.prepare("UPDATE chats SET avatar_url = ?, avatar_checked_at = ? WHERE id = ?").run(url, now, jid);
    return url;
  }

  async logout() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const sock = this.sock;
    this.generation++; // detach listeners from the old socket
    this.sock = null;
    try {
      await sock?.logout();
    } catch {
      /* ignore */
    }
    try {
      sock?.end(undefined);
    } catch {
      /* ignore */
    }
    await this.wipeAuth();
    this.setState({ status: "disconnected", qr: null, pairingCode: null, me: null });
  }

  /** Stop media work for an account that is no longer linked (its files can't be re-requested). */
  private clearMediaQueue() {
    this.mediaQueue = [];
    this.mediaQueued.clear();
    this.updateMediaState();
  }

  private async wipeAuth() {
    this.clearMediaQueue();
    await fs.promises.rm(this.authDir, { recursive: true, force: true });
  }
}

