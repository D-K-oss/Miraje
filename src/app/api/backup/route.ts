import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

/** GET — full workspace backup as JSON. */
export async function GET() {
  const backup = {
    app: "miraje",
    version: 1,
    exportedAt: new Date().toISOString(),
    chatSessions: await db.chatSession.findMany({ include: { messages: true } }),
    documents: await db.document.findMany(),
    notes: await db.note.findMany(),
    tasks: await db.task.findMany(),
    events: await db.event.findMany(),
    research: await db.research.findMany(),
    memoryFacts: await db.memoryFact.findMany(),
    mailDrafts: await db.mailDraft.findMany(),
    prompts: await db.prompt.findMany(),
    settings: await db.setting.findMany(),
  };
  return NextResponse.json(backup);
}

interface BackupShape {
  app?: string;
  chatSessions?: Array<{ id?: string; title?: string; pinned?: boolean; persona?: string; systemPrompt?: string; model?: string; webSearch?: boolean; createdAt?: string; messages?: Array<{ role?: string; content?: string; model?: string; createdAt?: string }> }>;
  documents?: Array<{ title?: string; content?: string; tags?: string; pinned?: boolean }>;
  notes?: Array<{ title?: string; content?: string; color?: string; pinned?: boolean }>;
  tasks?: Array<{ title?: string; done?: boolean; priority?: string; dueDate?: string; list?: string }>;
  events?: Array<{ title?: string; date?: string; time?: string; color?: string; location?: string; notes?: string }>;
  research?: Array<{ query?: string; status?: string; depth?: string; progress?: string; report?: string; sources?: string }>;
  memoryFacts?: Array<{ content?: string; tags?: string; source?: string }>;
  mailDrafts?: Array<{ to?: string; subject?: string; body?: string; folder?: string }>;
  prompts?: Array<{ title?: string; content?: string; category?: string }>;
  settings?: Array<{ key?: string; value?: string }>;
}

/** POST — restore a backup (replaces existing content). */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as BackupShape | null;
  if (!body || body.app !== "miraje") {
    return NextResponse.json({ error: "Not a Miraje backup file" }, { status: 400 });
  }

  // Wipe current data (in dependency order)
  await db.message.deleteMany();
  await db.chatSession.deleteMany();
  await db.document.deleteMany();
  await db.note.deleteMany();
  await db.task.deleteMany();
  await db.event.deleteMany();
  await db.research.deleteMany();
  await db.memoryFact.deleteMany();
  await db.mailDraft.deleteMany();
  await db.prompt.deleteMany();

  for (const s of body.chatSessions ?? []) {
    await db.chatSession.create({
      data: {
        title: s.title ?? "Imported chat",
        pinned: Boolean(s.pinned),
        persona: s.persona ?? "assistant",
        systemPrompt: s.systemPrompt ?? "",
        model: s.model ?? "miraje-core",
        webSearch: Boolean(s.webSearch),
        createdAt: s.createdAt ? new Date(s.createdAt) : undefined,
        messages: {
          create: (s.messages ?? []).map((m) => ({
            role: m.role ?? "user",
            content: m.content ?? "",
            model: m.model ?? "",
            ...(m.createdAt ? { createdAt: new Date(m.createdAt) } : {}),
          })),
        },
      },
    });
  }
  for (const d of body.documents ?? []) {
    await db.document.create({ data: { title: d.title ?? "Untitled", content: d.content ?? "", tags: d.tags ?? "", pinned: Boolean(d.pinned) } });
  }
  for (const n of body.notes ?? []) {
    await db.note.create({ data: { title: n.title ?? "", content: n.content ?? "", color: n.color ?? "default", pinned: Boolean(n.pinned) } });
  }
  for (const t of body.tasks ?? []) {
    await db.task.create({ data: { title: t.title ?? "", done: Boolean(t.done), priority: ["low", "medium", "high"].includes(t.priority ?? "") ? (t.priority as string) : "medium", dueDate: t.dueDate ?? "", list: t.list ?? "inbox" } });
  }
  for (const e of body.events ?? []) {
    if (!e.title || !e.date) continue;
    await db.event.create({ data: { title: e.title, date: e.date, time: e.time ?? "", color: e.color ?? "default", location: e.location ?? "", notes: e.notes ?? "" } });
  }
  for (const r of body.research ?? []) {
    if (!r.query) continue;
    await db.research.create({ data: { query: r.query, status: r.status === "done" ? "done" : "error", depth: ["quick", "standard", "deep"].includes(r.depth ?? "") ? (r.depth as string) : "standard", progress: "", report: r.report ?? "", sources: r.sources ?? "[]" } });
  }
  for (const m of body.memoryFacts ?? []) {
    if (!m.content) continue;
    await db.memoryFact.create({ data: { content: m.content, tags: m.tags ?? "", source: m.source ?? "import" } });
  }
  for (const m of body.mailDrafts ?? []) {
    await db.mailDraft.create({ data: { to: m.to ?? "", subject: m.subject ?? "", body: m.body ?? "", folder: ["drafts", "sent", "archive"].includes(m.folder ?? "") ? (m.folder as string) : "drafts" } });
  }
  for (const p of body.prompts ?? []) {
    if (!p.title || !p.content) continue;
    await db.prompt.create({ data: { title: p.title, content: p.content, category: p.category ?? "general" } });
  }
  for (const s of body.settings ?? []) {
    if (!s.key) continue;
    await db.setting.upsert({ where: { key: s.key }, update: { value: s.value ?? "" }, create: { key: s.key, value: s.value ?? "" } });
  }

  return NextResponse.json({ ok: true });
}
