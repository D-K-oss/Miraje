import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  accountInfo,
  getMailAccount,
  isMailProvider,
  presetConfigFor,
  runningInDocker,
  setAutomateEnabled,
  testMailConnection,
  type MailServerConfig,
} from "@/lib/miraje/mail";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  const acct = await getMailAccount();
  return NextResponse.json({
    connected: Boolean(acct),
    account: acct ? accountInfo(acct) : null,
    docker: runningInDocker(),
  });
}

function intOr(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n < 65536 ? Math.trunc(n) : fallback;
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const provider = isMailProvider(body.provider) ? body.provider : "other";
  const address = String(body.address ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  const name = String(body.name ?? "").trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  }
  if (password.length < 4) {
    return NextResponse.json({ error: "Enter the password (app password / Bridge password)." }, { status: 400 });
  }

  // Overrides (Advanced fields) — anything blank falls back to the provider preset
  // (already Docker-aware for Proton Bridge).
  const overrides: Partial<MailServerConfig> = {};
  if (typeof body.imapHost === "string" && body.imapHost.trim()) overrides.imapHost = body.imapHost.trim();
  if (typeof body.smtpHost === "string" && body.smtpHost.trim()) overrides.smtpHost = body.smtpHost.trim();
  if (body.imapPort !== undefined) overrides.imapPort = intOr(body.imapPort, 993);
  if (body.smtpPort !== undefined) overrides.smtpPort = intOr(body.smtpPort, 465);
  if (typeof body.imapSecure === "boolean") overrides.imapSecure = body.imapSecure;
  if (typeof body.smtpSecure === "boolean") overrides.smtpSecure = body.smtpSecure;
  const cfg = { ...presetConfigFor(provider, overrides), provider, user: address, password };

  const result = await testMailConnection(cfg);
  if (result.imap || result.smtp) {
    const parts: string[] = [];
    if (result.imap) parts.push(`IMAP login failed: ${result.imap}`);
    if (result.smtp) parts.push(`SMTP login failed: ${result.smtp}`);
    return NextResponse.json({ error: parts.join(" · ") }, { status: 400 });
  }

  // Single-account design: replace any previous connection.
  const existing = await db.mailAccount.findFirst();
  if (existing) {
    await db.mailAccount.delete({ where: { id: existing.id } });
  }
  const acct = await db.mailAccount.create({
    data: {
      address,
      name,
      provider,
      imapHost: cfg.imapHost,
      imapPort: cfg.imapPort,
      imapSecure: cfg.imapSecure,
      smtpHost: cfg.smtpHost,
      smtpPort: cfg.smtpPort,
      smtpSecure: cfg.smtpSecure,
      user: address,
      password,
    },
  });
  return NextResponse.json({ connected: true, account: accountInfo(acct) });
}

export async function DELETE() {
  const existing = await db.mailAccount.findFirst();
  if (existing) {
    await db.mailAccount.delete({ where: { id: existing.id } });
  }
  await setAutomateEnabled(false);
  return NextResponse.json({ connected: false, account: null });
}
