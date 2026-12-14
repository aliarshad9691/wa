import { NextResponse } from "next/server";
import { requireUser } from "@/lib/session";
import { phoneToJid } from "@/lib/wa/repo";

/**
 * Numbers whose new messages are archived then removed from the phone, and whose calls are
 * rejected automatically when their "block calls" option is on.
 */
export async function GET() {
  const { acct, deny } = await requireUser();
  if (deny) return deny;
  return NextResponse.json({ numbers: acct.repo.listFiltered() });
}

export async function POST(req: Request) {
  const { acct, deny } = await requireUser();
  if (deny) return deny;
  const body = (await req.json().catch(() => ({}))) as { phone?: string; label?: string; blockCalls?: boolean };
  const pn = phoneToJid(String(body.phone || ""));
  if (!pn) return NextResponse.json({ error: "Enter a full phone number with country code." }, { status: 400 });
  acct.repo.addFiltered(pn, body.label?.trim() || null, body.blockCalls !== false);
  acct.wa.reloadFiltered();
  return NextResponse.json({ numbers: acct.repo.listFiltered() });
}

/** Change one number's options: { pn, blockCalls }. */
export async function PATCH(req: Request) {
  const { acct, deny } = await requireUser();
  if (deny) return deny;
  const body = (await req.json().catch(() => ({}))) as { pn?: unknown; blockCalls?: unknown };
  if (typeof body.pn !== "string" || typeof body.blockCalls !== "boolean") {
    return NextResponse.json({ error: "pn and blockCalls are required" }, { status: 400 });
  }
  if (!acct.repo.setFilteredBlockCalls(body.pn, body.blockCalls)) return NextResponse.json({ error: "not found" }, { status: 404 });
  acct.wa.reloadFiltered();
  return NextResponse.json({ numbers: acct.repo.listFiltered() });
}

export async function DELETE(req: Request) {
  const { acct, deny } = await requireUser();
  if (deny) return deny;
  const pn = new URL(req.url).searchParams.get("pn") || "";
  acct.repo.removeFiltered(pn);
  acct.wa.reloadFiltered();
  return NextResponse.json({ numbers: acct.repo.listFiltered() });
}
