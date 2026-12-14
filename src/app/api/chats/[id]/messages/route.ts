import { NextResponse } from "next/server";
import { requireChat } from "@/lib/session";
import { hasHistory } from "@/lib/hidden";
import { decodeParam } from "@/lib/params";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { user, acct, deny } = await requireChat(decodeParam((await params).id));
  if (deny) return deny;
  const id = decodeParam((await params).id);
  const url = new URL(req.url);
  const before = Number(url.searchParams.get("before")) || undefined;
  const after = Number(url.searchParams.get("after")) || undefined;
  const limit = Number(url.searchParams.get("limit")) || 50;
  const onlyDeleted = url.searchParams.get("deleted") === "1";
  // Hidden chats show no messages until the secret is typed into this chat's message box.
  const hidden = acct.repo.isHiddenChat(id);
  const revealAll = hidden && (await hasHistory(user?.email, acct.id, id));
  if (hidden && !revealAll) return NextResponse.json({ messages: [], hasMore: false, hidden, revealAll });
  const messages = acct.repo.listMessages(id, { before, after, limit, onlyDeleted });
  const pending = messages.filter((m) => m.media?.status === "pending").map((m) => m.id);
  if (pending.length) acct.wa.prioritizeMedia(id, pending);
  return NextResponse.json({ messages, hasMore: messages.length >= limit, hidden, revealAll });
}
