/* ------------------------------------------------------------------ */
/* Miraje Mail — real IMAP/SMTP mailbox + automation engine.           */
/*                                                                     */
/* Providers: Gmail (app password), Proton Mail (Bridge), any IMAP.    */
/* Connections are stateless: every operation opens, acts, closes.     */
/*                                                                     */
/* Automation safety gates (all code-enforced, in order):              */
/*   1. never reply to self / empty senders                            */
/*   2. never reply to no-reply / mailer-daemon / bounce senders       */
/*   3. never reply to automated mail (List-Unsubscribe,               */
/*      Auto-Submitted, Precedence: bulk/junk/list headers)            */
/*   4. never reply to job-related mail (LLM classification)          */
/*   5. never reply to important/sensitive mail (LLM classification)  */
/*   6. no reply without a valid classifier verdict                    */
/*   7. daily reply cap + per-message dedupe + full audit log          */
/* ------------------------------------------------------------------ */

import { existsSync } from "node:fs";
import { db } from "@/lib/db";
import { llmComplete } from "./server";

export type MailProvider = "gmail" | "proton" | "other";

export interface MailServerConfig {
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
}

export interface ProviderPreset extends MailServerConfig {
  id: MailProvider;
  label: string;
  /** Extra host used instead of 127.0.0.1 when Miraje runs inside Docker. */
  dockerHost?: string;
  help: string;
}

export function runningInDocker(): boolean {
  return existsSync("/.dockerenv") || process.env.MIRAJE_DOCKER === "1";
}

export const PROVIDER_PRESETS: Record<MailProvider, ProviderPreset> = {
  gmail: {
    id: "gmail",
    label: "Gmail",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpSecure: true,
    help:
      "1) Gmail → Settings ⚙ → “See all settings” → “Forwarding and POP/IMAP” → enable IMAP. " +
      "2) Google Account → Security → turn on 2-Step Verification → App passwords → create one. " +
      "3) Sign in here with your Gmail address and that 16-character app password (NOT your normal password).",
  },
  proton: {
    id: "proton",
    label: "Proton Mail",
    imapHost: "127.0.0.1",
    imapPort: 1143,
    imapSecure: false,
    smtpHost: "127.0.0.1",
    smtpPort: 1025,
    smtpSecure: false,
    dockerHost: "host.docker.internal",
    help:
      "Proton Mail requires the Proton Mail Bridge app (proton.me/mail/bridge) running on this machine. " +
      "Sign in with the address + password shown inside Bridge (not your Proton password). " +
      "IMAP 127.0.0.1:1143 · SMTP 127.0.0.1:1025.",
  },
  other: {
    id: "other",
    label: "Other (IMAP / SMTP)",
    imapHost: "",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "",
    smtpPort: 587,
    smtpSecure: false,
    help:
      "Any provider with IMAP + SMTP: fill in your server details under Advanced. " +
      "Prefer an app password over your main account password whenever your provider offers one.",
  },
};

export function isMailProvider(v: unknown): v is MailProvider {
  return v === "gmail" || v === "proton" || v === "other";
}

/** Effective server config for a provider, aware of Docker (Bridge lives on the host). */
export function presetConfigFor(provider: MailProvider, overrides?: Partial<MailServerConfig>): MailServerConfig {
  const preset = PROVIDER_PRESETS[provider];
  const docker = runningInDocker();
  const base: MailServerConfig = {
    imapHost: preset.imapHost,
    imapPort: preset.imapPort,
    imapSecure: preset.imapSecure,
    smtpHost: preset.smtpHost,
    smtpPort: preset.smtpPort,
    smtpSecure: preset.smtpSecure,
  };
  if (docker && preset.dockerHost) {
    if (base.imapHost === "127.0.0.1") base.imapHost = preset.dockerHost;
    if (base.smtpHost === "127.0.0.1") base.smtpHost = preset.dockerHost;
  }
  return { ...base, ...overrides };
}

/* ------------------------------------------------------------------ */
/* Account                                                             */
/* ------------------------------------------------------------------ */

export async function getMailAccount() {
  try {
    return await db.mailAccount.findFirst();
  } catch {
    return null;
  }
}

export async function requireMailAccount() {
  const acct = await getMailAccount();
  if (!acct) throw new Error("No mail account connected. Open the Mail tab and connect one first.");
  return acct;
}

export function accountInfo(a: { address: string; name: string; provider: string; imapHost: string; imapPort: number; smtpHost: string; smtpPort: number }) {
  return {
    address: a.address,
    name: a.name,
    provider: a.provider,
    imapHost: a.imapHost,
    imapPort: a.imapPort,
    smtpHost: a.smtpHost,
    smtpPort: a.smtpPort,
  };
}

/* ------------------------------------------------------------------ */
/* IMAP (stateless)                                                    */
/* ------------------------------------------------------------------ */

import { ImapFlow } from "imapflow";
import type { MailAccount } from "@prisma/client";

/** Proton Bridge uses a self-signed certificate → TLS must not be verified there. */
function imapOptions(cfg: { imapHost: string; imapPort: number; imapSecure: boolean; provider?: string }, user: string, pass: string) {
  return {
    host: cfg.imapHost,
    port: cfg.imapPort,
    secure: cfg.imapSecure,
    auth: { user, pass },
    logger: false,
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    tls: cfg.provider === "proton" ? { rejectUnauthorized: false } : undefined,
  } as const;
}

async function withImap<T>(acct: MailAccount, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow(
    imapOptions(acct, acct.user || acct.address, acct.password) as ConstructorParameters<typeof ImapFlow>[0]
  );
  await client.connect();
  try {
    return await fn(client);
  } finally {
    try {
      await client.logout();
    } catch {
      try {
        client.close();
      } catch {
        /* already gone */
      }
    }
  }
}

export interface InboxEnvelope {
  uid: number;
  fromName: string;
  fromAddr: string;
  subject: string;
  date: string;
  seen: boolean;
  size: number;
  hasAttachments: boolean;
}

function walkAttachments(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as { disposition?: string; name?: string; childNodes?: unknown[]; part?: string };
  if ((n.disposition && String(n.disposition).toLowerCase() === "attachment") || (n.name && n.part && !n.childNodes)) return true;
  return (n.childNodes ?? []).some((c) => walkAttachments(c));
}

export async function fetchInbox(limit = 60): Promise<InboxEnvelope[]> {
  const acct = await requireMailAccount();
  return withImap(acct, async (client) => {
    const box = await client.mailboxOpen("INBOX");
    const total = box.exists ?? 0;
    if (!total) return [];
    const start = Math.max(1, total - limit + 1);
    const out: InboxEnvelope[] = [];
    for await (const m of client.fetch(`${start}:*`, {
      uid: true,
      envelope: true,
      flags: true,
      size: true,
      bodyStructure: true,
    })) {
      const from = m.envelope?.from?.[0];
      const envDate = m.envelope?.date;
      out.push({
        uid: m.uid,
        fromName: from?.name ?? "",
        fromAddr: from?.address ?? "",
        subject: m.envelope?.subject ?? "(no subject)",
        date: (envDate instanceof Date ? envDate : envDate ? new Date(envDate) : new Date()).toISOString(),
        seen: m.flags ? m.flags.has("\\Seen") : false,
        size: m.size ?? 0,
        hasAttachments: walkAttachments(m.bodyStructure),
      });
    }
    return out.reverse(); // newest first
  });
}

export interface ParsedMail {
  uid: number;
  fromName: string;
  fromAddr: string;
  to: string;
  subject: string;
  date: string;
  text: string;
  hasAttachments: boolean;
  attachmentNames: string[];
  listUnsubscribe: boolean;
  autoSubmitted: boolean;
}

export async function fetchMessageByUid(uid: number, opts: { markSeen?: boolean } = {}): Promise<ParsedMail> {
  const acct = await requireMailAccount();
  return withImap(acct, async (client) => {
    await client.mailboxOpen("INBOX");
    const msg = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
    if (!msg || !msg.source) throw new Error(`Message ${uid} not found on the server.`);
    const { simpleParser } = await import("mailparser");
    const parsed = await simpleParser(msg.source);
    let text = (parsed.text ?? "").trim();
    if (!text && parsed.html) {
      try {
        const { convert } = await import("html-to-text");
        text = convert(parsed.html, { wordwrap: 100 }).trim();
      } catch {
        text = String(parsed.html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 4000);
      }
    }
    if (opts.markSeen) {
      try {
        await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
      } catch {
        /* flag update is best-effort */
      }
    }
    const headers = parsed.headers as unknown as Map<string, string>;
    const header = (k: string) => {
      const v = headers.get?.(k);
      return typeof v === "string" ? v.toLowerCase() : "";
    };
    const toObj = Array.isArray(parsed.to) ? parsed.to[0] : parsed.to;
    return {
      uid,
      fromName: parsed.from?.value?.[0]?.name ?? "",
      fromAddr: parsed.from?.value?.[0]?.address ?? "",
      to: toObj?.value?.[0]?.address ?? "",
      subject: parsed.subject ?? "(no subject)",
      date: (parsed.date ?? new Date()).toISOString(),
      text: text.slice(0, 200_000),
      hasAttachments: (parsed.attachments ?? []).length > 0,
      attachmentNames: (parsed.attachments ?? []).map((a) => a.filename || "attachment").slice(0, 10),
      listUnsubscribe: Boolean(header("list-unsubscribe")),
      autoSubmitted: Boolean(header("auto-submitted")) && header("auto-submitted") !== "no",
    };
  });
}

/* ------------------------------------------------------------------ */
/* SMTP (stateless)                                                    */
/* ------------------------------------------------------------------ */

export async function sendMail(opts: {
  to: string;
  subject: string;
  body: string;
  draftId?: string;
  inReplyTo?: string;
}) {
  const acct = await requireMailAccount();
  const to = opts.to.trim();
  const subject = opts.subject.trim() || "(no subject)";
  const body = opts.body;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error(`Invalid recipient address: "${to}"`);
  if (!body.trim()) throw new Error("Email body is empty.");

  const nodemailer = (await import("nodemailer")).default;
  const transport = nodemailer.createTransport({
    host: acct.smtpHost,
    port: acct.smtpPort,
    secure: acct.smtpSecure,
    auth: { user: acct.user || acct.address, pass: acct.password },
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 30000,
    tls: acct.provider === "proton" ? { rejectUnauthorized: false } : undefined,
  });
  await transport.sendMail({
    from: acct.name ? `"${acct.name}" <${acct.address}>` : acct.address,
    to,
    subject,
    text: body,
    ...(opts.inReplyTo ? { inReplyTo: opts.inReplyTo, references: opts.inReplyTo } : {}),
  });

  // Record in the local Sent folder (Gmail/Proton also keep their own copy).
  if (opts.draftId) {
    return db.mailDraft.update({ where: { id: opts.draftId }, data: { to, subject, body, folder: "sent" } });
  }
  return db.mailDraft.create({ data: { to, subject, body, folder: "sent" } });
}

/** Try IMAP + SMTP logins. Returns null per side when it works, an error message when not. */
export async function testMailConnection(cfg: MailServerConfig & { provider: MailProvider; user: string; password: string }): Promise<{ imap: string | null; smtp: string | null }> {
  let imap: string | null = null;
  let smtp: string | null = null;
  try {
    const client = new ImapFlow(imapOptions(cfg, cfg.user, cfg.password) as ConstructorParameters<typeof ImapFlow>[0]);
    await client.connect();
    try {
      await client.logout();
    } catch {
      client.close();
    }
  } catch (err) {
    imap = err instanceof Error ? err.message : String(err);
  }
  try {
    const nodemailer = (await import("nodemailer")).default;
    const transport = nodemailer.createTransport({
      host: cfg.smtpHost,
      port: cfg.smtpPort,
      secure: cfg.smtpSecure,
      auth: { user: cfg.user, pass: cfg.password },
      connectionTimeout: 20000,
      greetingTimeout: 20000,
      socketTimeout: 20000,
      tls: cfg.provider === "proton" ? { rejectUnauthorized: false } : undefined,
    });
    await transport.verify();
  } catch (err) {
    smtp = err instanceof Error ? err.message : String(err);
  }
  return { imap, smtp };
}

/* ------------------------------------------------------------------ */
/* AI helpers on received mail                                         */
/* ------------------------------------------------------------------ */

export async function summarizeMail(uid: number): Promise<string> {
  const acct = await requireMailAccount();
  const msg = await fetchMessageByUid(uid);
  const answer = await llmComplete(
    [
      {
        role: "system",
        content:
          "You summarize emails for the user. Reply in the language of the email. " +
          "Produce a condensed version: the essentials in at most 90 words — who wrote it, what they want, any deadline or action item. Return only the summary.",
      },
      { role: "user", content: `From: ${msg.fromName} <${msg.fromAddr}>\nSubject: ${msg.subject}\nDate: ${msg.date}\n\n${msg.text.slice(0, 6000)}` },
    ],
    { thinking: false }
  );
  const summary = answer.trim();
  await upsertMailMessage(acct.address, uid, { fromAddr: msg.fromAddr, fromName: msg.fromName, subject: msg.subject }, { summary });
  return summary;
}

export async function draftReplyForMail(uid: number): Promise<{ to: string; subject: string; body: string }> {
  const msg = await fetchMessageByUid(uid);
  const answer = await llmComplete(
    [
      {
        role: "system",
        content:
          "You write email replies on behalf of the user. Reply in the language of the original email. " +
          "Be direct and warm, 3–8 sentences. Answer the request when it is answerable from the email itself; otherwise acknowledge and promise a proper follow-up. " +
          "Do not invent facts, dates or commitments. No placeholder brackets unless a name is truly unknown. No signature block. " +
          'Format exactly:\nSubject: <subject line>\n\n<body>. Return only that.',
      },
      {
        role: "user",
        content: `Original email:\nFrom: ${msg.fromName} <${msg.fromAddr}>\nSubject: ${msg.subject}\nDate: ${msg.date}\n\n${msg.text.slice(0, 6000)}`,
      },
    ],
    { thinking: false }
  );
  const m = answer.match(/^\s*Subject:\s*(.+?)\s*\n([\s\S]*)$/);
  let subject = m ? m[1].trim() : `Re: ${msg.subject}`;
  let body = (m ? m[2] : answer).trim();
  if (!/^re:/i.test(subject)) subject = `Re: ${msg.subject}`;
  if (!body) body = answer.trim();
  return { to: msg.fromAddr, subject, body };
}

async function upsertMailMessage(
  account: string,
  uid: number,
  ids: { fromAddr?: string; fromName?: string; subject?: string },
  data: { action?: string; reason?: string; summary?: string; replySubject?: string; replyBody?: string }
) {
  try {
    return await db.mailMessage.upsert({
      where: { account_uid: { account, uid } },
      update: data,
      create: { account, uid, fromAddr: ids.fromAddr ?? "", fromName: ids.fromName ?? "", subject: ids.subject ?? "", ...data },
    });
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Automation engine                                                   */
/* ------------------------------------------------------------------ */

export const AUTOMATE_SETTING = "mail.automate";
const LAST_RUN_SETTING = "mail.automate.lastrun";
const AUTOMATE_INTERVAL_MS = 2 * 60_000; // poll every 2 minutes
const DAILY_REPLY_CAP = 25;
const PER_PASS_LIMIT = 15;
const AUTO_SIGNATURE =
  "\n\n— This reply was sent automatically by Miraje (the owner's self-hosted assistant). They will follow up personally if needed.";

const NOREPLY_RE = /(no-?reply|no_?reply|donotreply|do-?not-?reply|mailer-?daemon|postmaster|bounces?@|bounce-|no_reply)/i;

export async function getAutomateEnabled(): Promise<boolean> {
  try {
    const row = await db.setting.findUnique({ where: { key: AUTOMATE_SETTING } });
    return row?.value === "1";
  } catch {
    return false;
  }
}

export async function setAutomateEnabled(enabled: boolean): Promise<void> {
  await db.setting.upsert({
    where: { key: AUTOMATE_SETTING },
    update: { value: enabled ? "1" : "0" },
    create: { key: AUTOMATE_SETTING, value: enabled ? "1" : "0" },
  });
  ensureMailEngine();
  if (enabled) {
    void runAutomationPass().catch(() => {});
  }
}

export async function getAutomateStatus() {
  const acct = await getMailAccount();
  const enabled = await getAutomateEnabled();
  let lastRunAt: string | null = null;
  try {
    const row = await db.setting.findUnique({ where: { key: LAST_RUN_SETTING } });
    lastRunAt = row?.value || null;
  } catch {
    /* optional */
  }
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const log = acct
    ? await db.mailMessage.findMany({
        where: { account: acct.address, action: { in: ["replied", "skipped"] } },
        orderBy: { createdAt: "desc" },
        take: 40,
      })
    : [];
  const replied = acct
    ? await db.mailMessage.count({ where: { account: acct.address, action: "replied", createdAt: { gte: since } } })
    : 0;
  return {
    enabled,
    account: acct?.address ?? null,
    lastRunAt,
    today: { replied, skipped: Math.max(0, log.filter((l) => l.action === "skipped" && l.createdAt >= since).length) },
    cap: DAILY_REPLY_CAP,
    log: log.map((l) => ({
      id: l.id,
      fromAddr: l.fromAddr,
      fromName: l.fromName,
      subject: l.subject,
      action: l.action,
      reason: l.reason,
      replySubject: l.replySubject,
      replyBody: l.replyBody,
      createdAt: l.createdAt.toISOString(),
    })),
  };
}

interface ClassifierVerdict {
  reply: boolean;
  category: "job" | "personal" | "business" | "newsletter" | "notification" | "other";
  importance: "high" | "normal" | "low";
  reason: string;
  draft_subject?: string;
  draft_body?: string;
}

const CLASSIFIER_SYSTEM = `You decide whether an automatic reply should be sent to an email, on behalf of the owner of a personal mailbox.

HARD RULES — never reply when the mail is:
- JOB-RELATED: job applications, recruiters, hiring managers, interviews, offers, references — the owner handles career mail personally. Category must be "job".
- AUTOMATED: newsletters, marketing, promotions, notifications, receipts, shipping updates, social-media alerts, bot-generated messages, anything with an unsubscribe. Category "newsletter" or "notification".
- IMPORTANT OR SENSITIVE: legal, financial (invoices, payments, banking), security codes/logins, medical, emergencies, contracts, anything where a wrong automatic reply could cause harm. importance must be "high".

Reply ONLY to ordinary personal or business mail where a brief, polite, useful reply from the owner's assistant is clearly appropriate — a simple question you can answer, an invitation you can warmly accept or decline, a request you can acknowledge. When in doubt, reply=false.

Respond with STRICT JSON only, no markdown fences:
{"reply": true|false, "category": "job"|"personal"|"business"|"newsletter"|"notification"|"other", "importance": "high"|"normal"|"low", "reason": "short reason", "draft_subject": "subject for the reply", "draft_body": "the reply text"}
draft_subject and draft_body are REQUIRED when reply=true. draft_body: 3–6 sentences, warm, professional, in the same language as the email, answering what can be answered. No signature.`;

function parseVerdict(raw: string): ClassifierVerdict | null {
  const cleaned = raw.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const v = JSON.parse(cleaned.slice(start, end + 1)) as Partial<ClassifierVerdict>;
    if (typeof v.reply !== "boolean") return null;
    return {
      reply: v.reply,
      category: (["job", "personal", "business", "newsletter", "notification", "other"].includes(String(v.category)) ? v.category : "other") as ClassifierVerdict["category"],
      importance: (["high", "normal", "low"].includes(String(v.importance)) ? v.importance : "normal") as ClassifierVerdict["importance"],
      reason: String(v.reason ?? "").slice(0, 200),
      draft_subject: v.draft_subject ? String(v.draft_subject) : undefined,
      draft_body: v.draft_body ? String(v.draft_body) : undefined,
    };
  } catch {
    return null;
  }
}

export interface AutomationRunResult {
  ran: boolean;
  replied: number;
  skipped: number;
  note?: string;
}

export async function runAutomationPass(opts: { force?: boolean } = {}): Promise<AutomationRunResult> {
  const acct = await getMailAccount();
  if (!acct) return { ran: false, replied: 0, skipped: 0, note: "no account" };
  if (!opts.force && !(await getAutomateEnabled())) return { ran: false, replied: 0, skipped: 0, note: "disabled" };
  const state = (globalThis as { __mirajeMailPass?: boolean }).__mirajeMailPass;
  if (state) return { ran: false, replied: 0, skipped: 0, note: "already running" };
  (globalThis as { __mirajeMailPass?: boolean }).__mirajeMailPass = true;

  try {
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const repliedToday = await db.mailMessage.count({ where: { account: acct.address, action: "replied", createdAt: { gte: since } } });
    if (repliedToday >= DAILY_REPLY_CAP) {
      await recordLastRun({ ran: true, replied: 0, skipped: 0, note: "daily cap reached" });
      return { ran: true, replied: 0, skipped: 0, note: "daily cap reached" };
    }

    let replied = 0;
    let skipped = 0;

    await withImap(acct, async (client) => {
      const box = await client.mailboxOpen("INBOX");
      if (!box.exists) return;
      let uids: number[] = [];
      try {
        uids = ((await client.search({ seen: false }, { uid: true })) ?? []) as number[];
      } catch {
        /* search unsupported — fall back to recent envelopes below */
      }
      if (!uids.length) return;
      const recent = uids.slice(-PER_PASS_LIMIT);

      for (const uid of recent) {
        if (repliedToday + replied >= DAILY_REPLY_CAP) break;
        try {
          const existing = await db.mailMessage.findUnique({ where: { account_uid: { account: acct.address, uid } } });
          if (existing) continue;

          // Envelope first — cheap heuristics before any body download.
          const env = await client.fetchOne(
            String(uid),
            { uid: true, envelope: true, headers: ["list-unsubscribe", "auto-submitted", "precedence"] },
            { uid: true }
          );
          if (!env || !env.envelope) {
            await upsertMailMessage(acct.address, uid, {}, { action: "skipped", reason: "unreadable on the server" });
            skipped++;
            continue;
          }
          const from = env.envelope.from?.[0];
          const fromAddr = (from?.address ?? "").toLowerCase();
          const fromName = from?.name ?? "";
          const subject = env.envelope.subject ?? "(no subject)";
          const rawHeaders = (env.headers ?? {}) as Record<string, Buffer | string>;
          const header = (k: string) => {
            for (const [key, v] of Object.entries(rawHeaders)) {
              if (key.toLowerCase() === k) return v.toString().toLowerCase();
            }
            return "";
          };

          let skipReason = "";
          if (!fromAddr) skipReason = "empty sender";
          else if (fromAddr === acct.address.toLowerCase()) skipReason = "own address";
          else if (NOREPLY_RE.test(fromAddr) || NOREPLY_RE.test(fromName)) skipReason = "no-reply sender";
          else if (header("list-unsubscribe")) skipReason = "automated mail (unsubscribe header)";
          else if (header("auto-submitted") && header("auto-submitted") !== "no") skipReason = "automated mail (auto-submitted)";
          else if (/bulk|junk|list/i.test(header("precedence"))) skipReason = "automated mail (bulk/list)";

          if (skipReason) {
            await upsertMailMessage(acct.address, uid, { fromAddr, fromName, subject }, { action: "skipped", reason: skipReason });
            skipped++;
            continue;
          }

          // Full body + classifier.
          const msg = await fetchMessageByUid(uid);
          const raw = await llmComplete(
            [
              { role: "system", content: CLASSIFIER_SYSTEM },
              {
                role: "user",
                content: `From: ${msg.fromName} <${msg.fromAddr}>\nSubject: ${msg.subject}\nDate: ${msg.date}\n\n${msg.text.slice(0, 4000)}`,
              },
            ],
            { thinking: false }
          );
          const verdict = parseVerdict(raw);

          if (!verdict) {
            await upsertMailMessage(acct.address, uid, { fromAddr: msg.fromAddr, fromName: msg.fromName, subject: msg.subject }, { action: "skipped", reason: "no valid classifier verdict — left unread" });
            skipped++;
            continue;
          }
          if (verdict.category === "job") {
            await upsertMailMessage(acct.address, uid, { fromAddr: msg.fromAddr, fromName: msg.fromName, subject: msg.subject }, { action: "skipped", reason: `job-related mail — left for the owner (${verdict.reason})` });
            skipped++;
            continue;
          }
          if (verdict.importance === "high") {
            await upsertMailMessage(acct.address, uid, { fromAddr: msg.fromAddr, fromName: msg.fromName, subject: msg.subject }, { action: "skipped", reason: `important mail — left for the owner (${verdict.reason})` });
            skipped++;
            continue;
          }
          if (!verdict.reply || !verdict.draft_subject?.trim() || !verdict.draft_body?.trim()) {
            await upsertMailMessage(acct.address, uid, { fromAddr: msg.fromAddr, fromName: msg.fromName, subject: msg.subject }, { action: "skipped", reason: verdict.reason || "classifier said do not reply" });
            skipped++;
            continue;
          }

          // Hard gate passed → send.
          let replySubject = verdict.draft_subject.trim();
          if (!/^re:/i.test(replySubject)) replySubject = `Re: ${msg.subject}`;
          const replyBody = `${verdict.draft_body.trim()}${AUTO_SIGNATURE}`;
          try {
            const nodemailer = (await import("nodemailer")).default;
            const transport = nodemailer.createTransport({
              host: acct.smtpHost,
              port: acct.smtpPort,
              secure: acct.smtpSecure,
              auth: { user: acct.user || acct.address, pass: acct.password },
              connectionTimeout: 20000,
              greetingTimeout: 20000,
              socketTimeout: 30000,
              tls: acct.provider === "proton" ? { rejectUnauthorized: false } : undefined,
            });
            await transport.sendMail({
              from: acct.name ? `"${acct.name}" <${acct.address}>` : acct.address,
              to: msg.fromAddr,
              subject: replySubject,
              text: replyBody,
            });
            await db.mailDraft.create({ data: { to: msg.fromAddr, subject: replySubject, body: replyBody, folder: "sent" } });
            await upsertMailMessage(acct.address, uid, { fromAddr: msg.fromAddr, fromName: msg.fromName, subject: msg.subject }, { action: "replied", reason: verdict.reason, replySubject, replyBody });
            try {
              await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
            } catch {
              /* best effort */
            }
            replied++;
          } catch (err) {
            await upsertMailMessage(acct.address, uid, { fromAddr: msg.fromAddr, fromName: msg.fromName, subject: msg.subject }, { action: "skipped", reason: `send failed — left for the owner (${err instanceof Error ? err.message : String(err)})` });
            skipped++;
          }
        } catch {
          /* individual message failure — never abort the whole pass */
        }
      }
    });

    const result = { ran: true, replied, skipped };
    await recordLastRun(result);
    return result;
  } finally {
    (globalThis as { __mirajeMailPass?: boolean }).__mirajeMailPass = false;
  }
}

async function recordLastRun(result: AutomationRunResult) {
  try {
    await db.setting.upsert({
      where: { key: LAST_RUN_SETTING },
      update: { value: new Date().toISOString() },
      create: { key: LAST_RUN_SETTING, value: new Date().toISOString() },
    });
  } catch {
    /* optional */
  }
  void result;
}

/** Background loop — survives dev HMR via globalThis; interval is unref'd. */
declare global {
  var __mirajeMailEngine: { timer: ReturnType<typeof setInterval> } | undefined;
}

export function ensureMailEngine() {
  if (globalThis.__mirajeMailEngine?.timer) return;
  const timer = setInterval(() => {
    void runAutomationPass().catch(() => {});
  }, AUTOMATE_INTERVAL_MS);
  timer.unref?.();
  globalThis.__mirajeMailEngine = { timer };
}
