import { NextResponse } from "next/server";
import { healthReport, healthProbe, loopLagMs } from "@/lib/miraje/health";

export const dynamic = "force-dynamic";

/**
 * GET /api/health — server liveness + freeze signals.
 *
 * Two modes:
 *   ?probe=1  — the supervisor's cheap heartbeat. Answers the moment the
 *               event loop is alive and reports heap pressure / loop lag so
 *               the supervisor can restart a GC-thrashing process BEFORE it
 *               looks dead from the browser.
 *   (default) — the full report: heap/RSS/external, event-loop p99/max, a
 *               6-minute sample ring, live agent runs and live browsers.
 *
 * Used by scripts/supervisor.mjs (in-container self-heal), the Docker
 * healthcheck, and Settings → System → Server health.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  if (url.searchParams.get("probe") === "1") {
    const probe = healthProbe();
    return NextResponse.json(
      { ok: probe.ok, reasons: probe.reasons, heapRatio: probe.heapRatio, loopP99Ms: probe.loopP99Ms, rssMb: probe.rssMb, t: Date.now() },
      { status: probe.ok ? 200 : 503, headers: { "cache-control": "no-store" } }
    );
  }
  const [report, lag] = await Promise.all([healthReport(), loopLagMs()]);
  return NextResponse.json(
    { ...report, loopNowMs: lag },
    { status: report.ok ? 200 : 503, headers: { "cache-control": "no-store" } }
  );
}
