import { NextResponse } from "next/server";
import { ensureMailEngine, fetchInbox, getMailAccount } from "@/lib/miraje/mail";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  const acct = await getMailAccount();
  if (!acct) return NextResponse.json({ error: "No mail account connected." }, { status: 400 });
  ensureMailEngine();
  try {
    const messages = await fetchInbox(60);
    return NextResponse.json({ account: acct.address, messages });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not reach the mailbox." },
      { status: 502 }
    );
  }
}
