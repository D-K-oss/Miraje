import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { dataDir } from "@/lib/miraje/workspace";

export const dynamic = "force-dynamic";

/**
 * Miraje usage — what the Home dashboard needs to be adaptive.
 *
 * POST { view, action? }  → record that a section was opened / used.
 * GET                     → per-section visit counts + the latest action in
 *                           each section + 14-day chat activity.
 */

const VALID_VIEWS = new Set([
  "home", "chat", "research", "explore", "github", "notes", "tasks",
  "calendar", "gallery", "brain", "skills", "cookbook", "mail", "prompts",
]);

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const b = (body ?? {}) as Record<string, unknown>;
  const view = typeof b.view === "string" ? b.view : "";
  if (!VALID_VIEWS.has(view)) return NextResponse.json({ ok: false }, { status: 400 });
  const action = typeof b.action === "string" ? b.action.slice(0, 120) : "";
  try {
    await db.usageEvent.create({ data: { view, action } });
  } catch {
    /* table missing pre-migration — tracking is optional, never break the UI */
  }
  return NextResponse.json({ ok: true });
}

interface LatestAction {
  label: string;
  detail?: string;
  at: string;
  refUrl?: string;
}

export async function GET() {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  // 1) visit counts per section (last 30 days).
  const counts: Record<string, number> = {};
  try {
    const grouped = await db.usageEvent.groupBy({
      by: ["view"],
      where: { createdAt: { gte: since } },
      _count: { _all: true },
    });
    for (const g of grouped) counts[g.view] = g._count._all;
  } catch {
    /* pre-migration DB */
  }

  // 2) latest activity per section (parallel, each best-effort).
  const [ghActivity, lastMsg, nextEvent, lastTask, lastResearch, lastImage, lastNote, lastMail, agentRuns, runStats, downloadsCount, workspace] =
    await Promise.all([
      db.githubActivity.findFirst({ orderBy: { createdAt: "desc" } }).catch(() => null),
      db.message.findFirst({ where: { role: "user" }, orderBy: { createdAt: "desc" }, include: { session: true } }).catch(() => null),
      db.event.findFirst({ where: { date: { gte: new Date().toISOString().slice(0, 10) } }, orderBy: { date: "asc" } }).catch(() => null),
      db.task.findFirst({ orderBy: { createdAt: "desc" } }).catch(() => null),
      db.research.findFirst({ orderBy: { updatedAt: "desc" } }).catch(() => null),
      db.galleryImage.findFirst({ orderBy: { createdAt: "desc" } }).catch(() => null),
      db.note.findFirst({ orderBy: { updatedAt: "desc" } }).catch(() => null),
      db.mailDraft.findFirst({ orderBy: { updatedAt: "desc" } }).catch(() => null),
      db.agentRun.findMany({ orderBy: { createdAt: "desc" }, take: 50, select: { status: true, rounds: true, createdAt: true } }).catch(() => []),
      db.agentRun.aggregate({ _count: { _all: true }, _sum: { rounds: true } }).catch(() => null),
      db.attachment.count().catch(() => 0),
      import("node:fs").then((fs) => {
        try {
          const dir = dataDir();
          const walk = (d: string, depth: number): { path: string; mtime: Date }[] => {
            if (depth > 3) return [];
            const out: { path: string; mtime: Date }[] = [];
            for (const name of fs.readdirSync(d)) {
              if (name.startsWith(".")) continue;
              const p = `${d}/${name}`;
              const st = fs.statSync(p);
              if (st.isDirectory()) out.push(...walk(p, depth + 1));
              else out.push({ path: p, mtime: st.mtime });
            }
            return out;
          };
          const files = walk(dir, 0);
          const latest = files.sort((a, b) => b.mtime.getTime() - a.mtime.getTime())[0];
          let bytes = 0;
          for (const f of files) bytes += fs.statSync(f.path).size;
          return { files: files.length, bytes, latest: latest ? { path: latest.path.slice(dir.length + 1), mtime: latest.mtime.toISOString() } : null };
        } catch {
          return { files: 0, bytes: 0, latest: null };
        }
      }),
    ]);

  const latest: Partial<Record<string, LatestAction>> = {};
  if (ghActivity) {
    latest.github = {
      label: ghActivity.title,
      detail: `${ghActivity.kind.replace("_", " ")} · ${ghActivity.status}`,
      at: ghActivity.createdAt.toISOString(),
      refUrl: ghActivity.refUrl || undefined,
    };
  }
  if (lastMsg) {
    latest.chat = {
      label: lastMsg.session?.title || "Conversation",
      detail: lastMsg.content.slice(0, 100),
      at: lastMsg.createdAt.toISOString(),
    };
  }
  if (nextEvent) {
    latest.calendar = { label: nextEvent.title, detail: nextEvent.time || "all-day", at: nextEvent.date };
  }
  if (lastTask) {
    latest.tasks = { label: lastTask.title, detail: lastTask.done ? "completed" : "open", at: lastTask.createdAt.toISOString() };
  }
  if (lastResearch) {
    latest.research = { label: lastResearch.query, detail: lastResearch.status, at: lastResearch.updatedAt.toISOString() };
  }
  if (lastImage) {
    latest.gallery = { label: lastImage.prompt?.slice(0, 80) || "Generated image", at: lastImage.createdAt.toISOString() };
  }
  if (lastNote) {
    latest.notes = { label: lastNote.title || "Note", at: lastNote.updatedAt.toISOString() };
  }
  if (lastMail) {
    latest.mail = { label: lastMail.subject || "Draft", detail: lastMail.folder, at: lastMail.updatedAt.toISOString() };
  }
  if (workspace.latest) {
    latest.explore = { label: workspace.latest.path, at: workspace.latest.mtime };
  }

  // 3) 14-day activity — user messages per day (drives the chart).
  const activity: { day: string; count: number }[] = [];
  try {
    const msgs = await db.message.findMany({
      where: { role: "user", createdAt: { gte: new Date(Date.now() - 13 * 86400000) } },
      select: { createdAt: true },
    });
    const byDay = new Map<string, number>();
    for (const m of msgs) {
      const day = m.createdAt.toISOString().slice(0, 10);
      byDay.set(day, (byDay.get(day) ?? 0) + 1);
    }
    for (let i = 13; i >= 0; i--) {
      const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      activity.push({ day, count: byDay.get(day) ?? 0 });
    }
  } catch {
    /* activity chart is optional */
  }

  return NextResponse.json({
    counts,
    latest,
    activity,
    totals: {
      agentRuns: runStats?._count._all ?? agentRuns.length,
      toolCalls: runStats?._sum.rounds ?? 0,
      workspaceFiles: workspace.files,
      workspaceBytes: workspace.bytes,
      attachments: downloadsCount,
    },
  });
}
