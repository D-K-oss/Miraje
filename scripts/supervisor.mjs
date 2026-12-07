#!/usr/bin/env node
/**
 * Miraje supervisor — the container's anti-freeze self-heal.
 *
 * Why: a self-hosted Next.js server can end up alive but useless — the event
 * loop starved by a near-full heap (GC thrash), a pinned synchronous
 * operation, or memory pressure from the host (Chromium screenshots, long
 * agent runs). Docker only restarts EXITED processes, so from the user's
 * chair the whole workspace "freezes" until the container is restarted by
 * hand. Every section hangs on its first request.
 *
 * What: this script is the container's main process. It runs `next start` as
 * a child and probes GET /api/health?probe=1 every 15 s (8 s timeout):
 *   - 3 consecutive failed probes (no answer / 503)  → the server is restarted
 *   - 3 consecutive probes with heap ≥ 92% of the V8 limit → restarted before
 *     the GC death spiral makes it look dead
 *   - RSS above MIRAJE_MAX_RSS_MB (0 = off) for 3 probes → restarted (small
 *     hosts: a restart is better than the OOM killer choosing Chromium or
 *     the whole container)
 * A restart costs at most the in-flight agent run — its transcript is saved
 * (status "stopped") and the chat offers "Continue task" with full context.
 *
 * Configuration (environment):
 *   PORT                  server port (default 8000, matches the Dockerfile)
 *   SUPERVISOR_INTERVAL_MS probe interval (default 15000)
 *   SUPERVISOR_FAILS      consecutive failed probes before a restart (default 3)
 *   SUPERVISOR_START_GRACE_MS  probes start this long after a (re)start (default 20000)
 *   MIRAJE_MAX_RSS_MB     RSS ceiling in MB, 0 = off (default 0)
 *   MIRAJE_HEAP_MB        V8 old-space limit in MB passed to the server
 *                         (--max-old-space-size), 0 = Node default
 *   MIRAJE_NO_SUPERVISOR  =1 → plain `next start` without probing (escape hatch)
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const nextBin = require.resolve("next/dist/bin/next");

const PORT = Number(process.env.PORT || 8000);
const INTERVAL_MS = Number(process.env.SUPERVISOR_INTERVAL_MS || 15_000);
const FAILS_BEFORE_RESTART = Math.max(1, Number(process.env.SUPERVISOR_FAILS || 3));
const PROBE_TIMEOUT_MS = 8_000;
const START_GRACE_MS = Number(process.env.SUPERVISOR_START_GRACE_MS || 20_000);
const MAX_RSS_MB = Number(process.env.MIRAJE_MAX_RSS_MB || 0);
const HEAP_MB = Number(process.env.MIRAJE_HEAP_MB || 0);
const HEALTH_URL = `http://127.0.0.1:${PORT}/api/health?probe=1`;

const log = (msg) => console.log(`[supervisor ${new Date().toISOString()}] ${msg}`);

let child = null;
let childStartedAt = 0;
let restarts = 0;
let probeFailures = 0;
let heapFailures = 0;
let rssFailures = 0;
let lastHeapPct = 0;
let lastRssMb = 0;
let shuttingDown = false;
let restarting = false;
/** one probe at a time (a hanging probe must not pile up behind itself) */
let probing = false;
/** bumped on every (re)start — results from probes that started before a
 *  restart are stale and must not count against the new process */
let generation = 0;

function startServer() {
  const nodeArgs = [];
  if (HEAP_MB > 0) nodeArgs.push(`--max-old-space-size=${HEAP_MB}`);
  nodeArgs.push(nextBin, "start", "-p", String(PORT), "-H", "0.0.0.0");
  childStartedAt = Date.now();
  generation++;
  restarting = false;
  child = spawn(process.execPath, nodeArgs, {
    stdio: "inherit",
    // MIRAJE_SUPERVISOR=1 lets /api/health (Settings → Server health) show
    // that self-heal is active for this process.
    env: { ...process.env, MIRAJE_SUPERVISOR: "1" },
  });
  child.on("exit", (code, signal) => {
    const uptimeSec = Math.round((Date.now() - childStartedAt) / 1000);
    log(`server exited (code ${code ?? "-"}, signal ${signal ?? "-"}) after ${uptimeSec}s`);
    child = null;
    generation++;
    if (shuttingDown) return;
    // Crash-loop protection: a server that dies within 30s waits before
    // the next attempt so a broken build cannot spin the CPU.
    const delay = uptimeSec < 30 ? 10_000 : 2_000;
    setTimeout(() => {
      if (!shuttingDown) {
        restarts++;
        log(`starting server (restart ${restarts})`);
        startServer();
      }
    }, delay); // ref'd: the supervisor must outlive its child to restart it
  });
}

function restartServer(reason) {
  if (!child || restarting) return;
  restarting = true;
  log(`${reason} — restarting the server`);
  const target = child;
  try {
    target.kill("SIGTERM");
  } catch {
    /* already gone */
  }
  // A wedged process ignores SIGTERM: escalate after 5s.
  setTimeout(() => {
    try {
      target.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }, 5_000);
  // The exit handler restarts it; reset the probe counters for the new process.
  probeFailures = 0;
  heapFailures = 0;
  rssFailures = 0;
}

async function probe() {
  if (!child || restarting || probing) return;
  // Give a fresh process time to bind and compile before judging it.
  if (Date.now() - childStartedAt < START_GRACE_MS) return;
  probing = true;
  const gen = generation;
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const body = await res.json().catch(() => ({}));
    const alive = res.ok && body?.ok !== false;
    const ratio = Number(body?.heapRatio ?? 0);
    const rss = Number(body?.rssMb ?? 0);
    const heapBad = ratio >= 0.92;
    const rssBad = MAX_RSS_MB > 0 && rss > MAX_RSS_MB;
    if (heapBad) {
      heapFailures++;
      lastHeapPct = Math.round(ratio * 100);
    } else heapFailures = 0;
    if (rssBad) {
      rssFailures++;
      lastRssMb = Math.round(rss);
    } else rssFailures = 0;
    if (alive) probeFailures = 0;
    else probeFailures++;
    if (!alive || heapBad || rssBad) {
      log(
        `probe unhealthy (no-answer ${probeFailures}/${FAILS_BEFORE_RESTART}, heap ${heapFailures}/${FAILS_BEFORE_RESTART}, rss ${rssFailures}/${FAILS_BEFORE_RESTART}): ` +
          `${JSON.stringify(body?.reasons ?? res.status)}${rss ? ` rss ${Math.round(rss)}MB` : ""}`
      );
    }
  } catch (err) {
    probeFailures++;
    heapFailures = 0;
    rssFailures = 0;
    log(`probe failed (${probeFailures}/${FAILS_BEFORE_RESTART}): ${err?.name ?? "error"} — ${err?.message ?? ""}`);
  } finally {
    probing = false;
  }
  if (gen !== generation) return; // restarted while this probe ran — stale
  if (heapFailures >= FAILS_BEFORE_RESTART) {
    restartServer(`heap at ${lastHeapPct}% of the V8 limit (GC thrash)`);
  } else if (rssFailures >= FAILS_BEFORE_RESTART) {
    restartServer(`RSS above ${MAX_RSS_MB} MB (last ${lastRssMb} MB)`);
  } else if (probeFailures >= FAILS_BEFORE_RESTART) {
    restartServer("server unresponsive");
  }
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received — stopping the server`);
  if (child) {
    try {
      child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      try {
        child?.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      process.exit(0);
    }, 8_000).unref();
  } else {
    process.exit(0);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

if (process.env.MIRAJE_NO_SUPERVISOR === "1") {
  log("supervisor disabled (MIRAJE_NO_SUPERVISOR=1) — plain next start");
  const args = [...(HEAP_MB > 0 ? [`--max-old-space-size=${HEAP_MB}`] : []), nextBin, "start", "-p", String(PORT), "-H", "0.0.0.0"];
  const p = spawn(process.execPath, args, { stdio: "inherit", env: process.env });
  p.on("exit", (code) => process.exit(code ?? 0));
} else {
  log(`guarding next start on port ${PORT} — probe every ${INTERVAL_MS / 1000}s, restart after ${FAILS_BEFORE_RESTART} failed probes${MAX_RSS_MB ? `, RSS ceiling ${MAX_RSS_MB} MB` : ""}`);
  startServer();
  setInterval(() => {
    void probe();
  }, INTERVAL_MS);
}
