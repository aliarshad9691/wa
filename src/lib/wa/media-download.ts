import "server-only";
import crypto from "node:crypto";
import https from "node:https";
import { Boom } from "@hapi/boom";
import {
  DEFAULT_ORIGIN,
  downloadMediaMessage,
  extractMessageContent,
  getContentType,
  getMediaKeys,
  getUrlFromDirectPath,
  type WAMessage,
} from "baileys";

/**
 * Download and decrypt a message's media into a Buffer.
 *
 * Baileys' own downloader streams the file through fetch() and a Transform, in small chunks. Inside
 * Next.js every chunk costs several promises plus AsyncLocalStorage bookkeeping, so a 10 MB video kept
 * the main thread busy for seconds and every page request waited behind it. Here the encrypted file
 * comes in with one plain HTTPS request, its MAC is checked, and it's decrypted in a single call: same
 * bytes, a few milliseconds of blocking. Anything unusual (no URL, thumbnail-only media, a MAC
 * mismatch) goes through Baileys as before.
 */
export async function fetchMedia(msg: WAMessage, timeoutMs: number): Promise<Buffer> {
  const content = msg.message ? extractMessageContent(msg.message) : undefined;
  const type = content ? getContentType(content) : undefined;
  const media = type ? (content![type] as { mediaKey?: Uint8Array | null; directPath?: string | null; url?: string | null }) : undefined;
  if (!type || !media?.mediaKey || !(media.directPath || media.url)) return downloadMediaMessage(msg, "buffer", {});

  const keys = await getMediaKeys(media.mediaKey, type.replace("Message", "") as Parameters<typeof getMediaKeys>[1]);
  if (!keys.macKey) return downloadMediaMessage(msg, "buffer", {});
  // Same URL choice as Baileys: the direct path on the host the message's URL names (default mmg.whatsapp.net).
  const url = media.directPath ? getUrlFromDirectPath(media.directPath, hostOf(media.url)) : media.url!;
  const enc = await fetchBuffer(url, timeoutMs);
  if (enc.length <= 10) throw new Boom("Empty media file", { statusCode: 404 });

  const file = enc.subarray(0, enc.length - 10);
  const mac = enc.subarray(enc.length - 10);
  const want = crypto.createHmac("sha256", keys.macKey).update(keys.iv).update(file).digest().subarray(0, 10);
  if (!want.equals(mac)) return downloadMediaMessage(msg, "buffer", {}); // let Baileys decide, as before

  const decipher = crypto.createDecipheriv("aes-256-cbc", keys.cipherKey, keys.iv);
  return Buffer.concat([decipher.update(file), decipher.final()]);
}

function hostOf(url: string | null | undefined) {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/** GET a URL into a Buffer. HTTP errors become Boom errors with the status (the re-upload logic reads it). */
function fetchBuffer(url: string, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { Origin: DEFAULT_ORIGIN }, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Boom(`Failed to fetch media (HTTP ${res.statusCode})`, { statusCode: res.statusCode || 500 }));
        return;
      }
      const parts: Buffer[] = [];
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("end", () => resolve(Buffer.concat(parts)));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`media download timed out after ${Math.round(timeoutMs / 1000)}s`)));
    req.on("error", reject);
  });
}
