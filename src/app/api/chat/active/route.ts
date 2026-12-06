import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  activeRuns,
  touchRunWatch,
  RUN_HEARTBEAT_STALE_MS,
  type RunSnapshot,
} from "@/lib/miraje/agent-config";
import type { TaskStep } from "@/lib/miraje/types";

export const dynamic = "force-dynamic";

/**
 * Live agent runs — the re-attach anchor for the chat UI.
 *
 * The SSE stream is tied to the page that started it: on a reload (or a
 * browser crash) the connection dies while the SERVER-side agent loop keeps
 * working. This endpoint exposes every live run (to-do list, current phase,
 * round count, answer tail) so a freshly loaded UI can show the running task
 * and keep it alive by polling (each poll counts as "watching" — see the
 * send route's client-gone watchdog).
 */

/** JSON shape of one live run (safe to expose — no provider keys, no prompt). */
interface RunInfo {
  sessionId: string;
  runId: string;
  startedAt: number;
  updatedAt: number;
  rounds: number;
  phase: string;
  detail: string;
  steps: TaskStep[];
  streamTail: string;
  lastToolName: string;
  lastToolOk: boolean | null;
}

function toInfo(r: RunSnapshot): RunInfo {
  return {
    sessionId: r.sessionId,
    runId: r.runId,
    startedAt: r.startedAt,
    updatedAt: r.updatedAt,
    rounds: r.rounds,
    phase: r.phase,
    detail: r.detail,
    steps: r.steps.slice(0, 120),
    streamTail: r.streamTail,
    lastToolName: r.lastToolName,
    lastToolOk: r.lastToolOk,
  };
}

/** AgentRun rows left "running" by a server restart are corpses: mark them
 *  stopped so the UI offers "Continue task" with the saved transcript. */
async function reapOrphanRows(): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - Math.max(RUN_HEARTBEAT_STALE_MS, 60_000));
    const rows = await db.agentRun.findMany({
      where: { status: "running", updatedAt: { lt: cutoff } },
      select: { id: true },
      take: 10,
    });
    if (!rows.length) return;
    await db.agentRun.updateMany({
      where: { id: { in: rows.map((r) => r.id) }, status: "running" },
      data: { status: "stopped", error: "interrupted — the server restarted while this task was running" },
    });
  } catch {
    /* best-effort cleanup */
  }
}

export async function GET() {
  await reapOrphanRows();
  const runs = activeRuns().map(toInfo);
  return NextResponse.json({ runs });
}

/** A client watches one session's run (polling after a reload / from another
 *  tab): bumps the watch heartbeat — this is what keeps a clientless-but-
 *  watched run alive — and returns the run's current snapshot. When no run
 *  is live, the session's latest AgentRun row is returned too so the UI can
 *  offer "Continue task" for a run that was interrupted while the page was
 *  away. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const snap = touchRunWatch(sessionId);
  if (snap) return NextResponse.json({ run: toInfo(snap), lastRun: null });
  let lastRun: { status: string; error: string } | null = null;
  try {
    const row = await db.agentRun.findFirst({
      where: { sessionId },
      orderBy: { createdAt: "desc" },
      select: { status: true, error: true, updatedAt: true },
    });
    if (row && (row.status === "error" || row.status === "stopped") && Date.now() - row.updatedAt.getTime() < 15 * 60_000) {
      lastRun = { status: row.status, error: row.error ?? "" };
    }
  } catch {
    /* best-effort */
  }
  return NextResponse.json({ run: null, lastRun });
}
