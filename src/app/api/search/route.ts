import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

function match(text: string | null | undefined, q: string): boolean {
  return (text ?? "").toLowerCase().includes(q);
}

function snippetAround(text: string, q: string, len = 120): string {
  const idx = text.toLowerCase().indexOf(q);
  if (idx === -1) return text.slice(0, len);
  const start = Math.max(0, idx - 40);
  return (start > 0 ? "…" : "") + text.slice(start, start + len).trim() + (start + len < text.length ? "…" : "");
}

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim().toLowerCase();
  if (!q) return NextResponse.json([]);

  const [sessions, messages, documents, notes, tasks, events, research, memories, mail, prompts] =
    await Promise.all([
      db.chatSession.findMany({ where: { title: { contains: q } }, take: 5 }),
      db.message.findMany({ where: { content: { contains: q } }, take: 8, orderBy: { createdAt: "desc" } }),
      db.document.findMany({ where: { OR: [{ title: { contains: q } }, { content: { contains: q } }] }, take: 6 }),
      db.note.findMany({ where: { OR: [{ title: { contains: q } }, { content: { contains: q } }] }, take: 6 }),
      db.task.findMany({ where: { title: { contains: q } }, take: 6 }),
      db.event.findMany({ where: { OR: [{ title: { contains: q } }, { notes: { contains: q } }] }, take: 6 }),
      db.research.findMany({ where: { query: { contains: q } }, take: 5 }),
      db.memoryFact.findMany({ where: { content: { contains: q } }, take: 6 }),
      db.mailDraft.findMany({ where: { OR: [{ subject: { contains: q } }, { body: { contains: q } }] }, take: 5 }),
      db.prompt.findMany({ where: { OR: [{ title: { contains: q } }, { content: { contains: q } }] }, take: 5 }),
    ]);

  const hits = [
    ...sessions.map((s) => ({ type: "chat" as const, id: s.id, title: s.title, snippet: "Conversation", view: "chat" as const, at: s.updatedAt.toISOString() })),
    ...messages.map((m) => ({
      type: "message" as const,
      id: m.sessionId,
      title: "Chat message",
      snippet: snippetAround(m.content, q),
      view: "chat" as const,
      at: m.createdAt.toISOString(),
    })),
    ...documents.map((d) => ({
      type: "document" as const,
      id: d.id,
      title: d.title,
      snippet: snippetAround(d.content, q),
      view: "documents" as const,
      at: d.updatedAt.toISOString(),
    })),
    ...notes.map((n) => ({
      type: "note" as const,
      id: n.id,
      title: n.title || "Note",
      snippet: snippetAround(n.content, q),
      view: "notes" as const,
      at: n.updatedAt.toISOString(),
    })),
    ...tasks.map((t) => ({
      type: "task" as const,
      id: t.id,
      title: t.title,
      snippet: t.done ? "Completed" : "Open task",
      view: "tasks" as const,
      at: t.createdAt.toISOString(),
    })),
    ...events.map((e) => ({
      type: "event" as const,
      id: e.id,
      title: e.title,
      snippet: `${e.date}${e.time ? " " + e.time : ""}`,
      view: "calendar" as const,
      at: e.createdAt.toISOString(),
    })),
    ...research.map((r) => ({
      type: "research" as const,
      id: r.id,
      title: r.query,
      snippet: r.status === "done" ? snippetAround(r.report, q) : r.status,
      view: "research" as const,
      at: r.updatedAt.toISOString(),
    })),
    ...memories.map((m) => ({
      type: "memory" as const,
      id: m.id,
      title: "Memory",
      snippet: snippetAround(m.content, q),
      view: "brain" as const,
      at: m.createdAt.toISOString(),
    })),
    ...mail.map((m) => ({
      type: "mail" as const,
      id: m.id,
      title: m.subject || "(no subject)",
      snippet: snippetAround(m.body, q),
      view: "mail" as const,
      at: m.updatedAt.toISOString(),
    })),
    ...prompts.map((p) => ({
      type: "prompt" as const,
      id: p.id,
      title: p.title,
      snippet: snippetAround(p.content, q),
      view: "prompts" as const,
      at: p.createdAt.toISOString(),
    })),
  ];

  return NextResponse.json(hits.slice(0, 40));
}
