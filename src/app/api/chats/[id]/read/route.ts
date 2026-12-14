import { NextResponse } from "next/server";
import { requireChat } from "@/lib/session";
import { hasHistory } from "@/lib/hidden";
import { decodeParam } from "@/lib/params";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { user, acct, deny } = await requireChat(decodeParam((await params).id));
  if (deny) return deny;
  const chatId = decodeParam((await params).id);
  // A hidden chat isn't read while its messages aren't shown (secret not typed into it yet).
  if (acct.repo.isHiddenChat(chatId) && !(await hasHistory(user?.email, acct.id, chatId))) return NextResponse.json({ ok: true, locked: true });
  await acct.wa.markRead(chatId);
  return NextResponse.json({ ok: true });
}
