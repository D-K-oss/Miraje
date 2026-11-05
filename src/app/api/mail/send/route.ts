import { NextRequest, NextResponse } from "next/server";
import { getMailAccount, sendMail } from "@/lib/miraje/mail";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const acct = await getMailAccount();
  if (!acct) {
    return NextResponse.json({ error: "No mail account connected. Connect one in the Mail tab first." }, { status: 400 });
  }
  const body = await req.json().catch(() => ({}));
  const to = String(body.to ?? "").trim();
  const subject = String(body.subject ?? "").trim();
  const bodyText = String(body.body ?? "");
  const draftId = typeof body.draftId === "string" ? body.draftId : undefined;

  if (!to) return NextResponse.json({ error: "Recipient (to) is required." }, { status: 400 });

  try {
    const record = await sendMail({ to, subject, body: bodyText, draftId });
    return NextResponse.json({ ok: true, sent: record });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Sending failed." },
      { status: 502 }
    );
  }
}
