import { NextRequest, NextResponse } from "next/server";
import { ensureMailEngine, getAutomateStatus, getMailAccount, setAutomateEnabled } from "@/lib/miraje/mail";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  ensureMailEngine();
  return NextResponse.json(await getAutomateStatus());
}

export async function POST(req: NextRequest) {
  const acct = await getMailAccount();
  if (!acct) {
    return NextResponse.json({ error: "Connect a mail account before enabling automation." }, { status: 400 });
  }
  const body = await req.json().catch(() => ({}));
  if (typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled (boolean) is required." }, { status: 400 });
  }
  await setAutomateEnabled(body.enabled);
  return NextResponse.json(await getAutomateStatus());
}
