import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { fetchMessageByUid, getMailAccount } from "@/lib/miraje/mail";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(_req: NextRequest, ctx: { params: Promise<{ uid: string }> }) {
  const acct = await getMailAccount();
  if (!acct) return NextResponse.json({ error: "No mail account connected." }, { status: 400 });
  const { uid: uidRaw } = await ctx.params;
  const uid = Number(uidRaw);
  if (!Number.isInteger(uid) || uid <= 0) {
    return NextResponse.json({ error: "Invalid message id." }, { status: 400 });
  }
  try {
    const message = await fetchMessageByUid(uid, { markSeen: true });
    let summary = "";
    try {
      const rec = await db.mailMessage.findUnique({ where: { account_uid: { account: acct.address, uid } } });
      summary = rec?.summary ?? "";
    } catch {
      /* optional */
    }
    return NextResponse.json({ message: { ...message, summary } });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not load the message." },
      { status: 502 }
    );
  }
}
