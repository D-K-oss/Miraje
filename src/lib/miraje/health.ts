/**
 * Miraje — server health / freeze monitor.
 *
 * The self-hosted container has one failure mode the user cannot act on from
 * the UI: the Node process stays alive (Docker shows "healthy", the TCP port
 * accepts) but the event loop is starved — a heap that is nearly full makes
 * V8 spend almost all its time in garbage collection, a sync operation pins
 * the loop, or a resource leak (browsers, sockets, pending DB writes) grows
 * until everything crawls. From the browser this looks identical to a dead
 * server: every section hangs on its first fetch.
 *
 * This module measures the three signals that predict/explain that state:
 *   - event-loop lag (a 250 ms self-timer's drift: how late the loop ran it)
 *   - heap pressure (heapUsed / heapLimit from v8.getHeapStatistics) + RSS
 *   - what the app is doing (active agent runs, live browsers)
 * and exposes them through GET /api/health. The in-container supervisor
 * (scripts/supervisor.mjs) polls the same endpoint and restarts the server
 * process when it stops answering — the "anti-freeze" self-heal.
 *
 * Why a self-timer and not perf_hooks.monitorEventLoopDelay: on some
 * kernels/runtimes (observed: Node 24 in a container) the histogram reports
 * multi-second p99 delays on an idle loop that answers HTTP in <10 ms — a
 * fake "freeze" signal. A plain setInterval drift check measures exactly
 * what the user experiences.
 *
 * The monitor never holds the process open (timers are unref'd).
 */

import { getHeapStatistics } from "node:v8";

export interface HealthSample {
  at: number;
  p99: number;
  max: number;
  heapRatio: number;
  rssMb: number;
}

export interface HealthReport {
  ok: boolean;
  /** why ok is false (empty string when healthy) */
  reasons: string[];
  uptimeSec: number;
  pid: number;
  heapUsedMb: number;
  heapLimitMb: number;
  heapRatio: number;
  rssMb: number;
  externalMb: number;
  /** event-loop lag: p99 over the last ~2 min, max over the last sample window (ms) */
  loopP99Ms: number;
  loopMaxMs: number;
  /** ring of the last samples (oldest first) */
  samples: HealthSample[];
  activeRuns: number;
  runs: { sessionId: string; rounds: number; phase: string; ageSec: number }[];
  browsers: { live: number; launched: number; leaked: number };
  node: string;
  /** the process is guarded by scripts/supervisor.mjs (auto-restart on hang) */
  supervised: boolean;
}

const PROBE_MS = 250;
const SAMPLE_MS = 10_000;
const SAMPLE_KEEP = 36; // 6 minutes of history
const LAG_KEEP = 480; // ~2 minutes of probe lags
/** Loop lag above this (p99) means the server is starved. */
const LOOP_P99_UNHEALTHY_MS = 1_000;
/** Heap this close to its V8 limit → GC thrash territory (the classic freeze). */
const HEAP_UNHEALTHY = 0.92;

interface HealthState {
  startedAt: number;
  lags: number[];
  windowMax: number;
  samples: HealthSample[];
  probeTimer: NodeJS.Timeout | null;
  sampleTimer: NodeJS.Timeout | null;
  lastTick: number;
}

const g = globalThis as typeof globalThis & { __mirajeHealth?: HealthState };

function state(): HealthState {
  const fresh = (): HealthState => ({
    startedAt: Date.now(),
    lags: [],
    windowMax: 0,
    samples: [],
    probeTimer: null,
    sampleTimer: null,
    lastTick: 0,
  });
  // Shape check: a hot reload (dev) can leave an older layout on globalThis —
  // stop its timers/histogram so the old closure cannot keep firing.
  const old = g.__mirajeHealth as unknown as
    | { lags?: unknown; samples?: unknown; probeTimer?: NodeJS.Timeout | null; sampleTimer?: NodeJS.Timeout | null; timer?: NodeJS.Timeout | null; hist?: { disable?: () => void } | null }
    | undefined;
  if (!old || !Array.isArray(old.lags) || !Array.isArray(old.samples)) {
    for (const t of [old?.probeTimer, old?.sampleTimer, old?.timer]) {
      if (t) clearInterval(t);
    }
    try {
      old?.hist?.disable?.();
    } catch {
      /* already gone */
    }
    g.__mirajeHealth = fresh();
  }
  return g.__mirajeHealth as HealthState;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/** Start sampling (idempotent). Safe to call from any route/module. */
export function startHealthMonitor(): void {
  const st = state();
  if (st.probeTimer) return;
  st.lastTick = Date.now();
  // Lag probe: a 250 ms timer measures how late the loop actually ran it.
  st.probeTimer = setInterval(() => {
    const now = Date.now();
    const lag = Math.max(0, now - st.lastTick - PROBE_MS);
    st.lastTick = now;
    st.lags.push(lag);
    if (st.lags.length > LAG_KEEP) st.lags.splice(0, st.lags.length - LAG_KEEP);
    if (lag > st.windowMax) st.windowMax = lag;
  }, PROBE_MS);
  st.probeTimer.unref?.();
  // Window sample: heap + lag distribution for the last window.
  const sample = () => {
    try {
      const hs = getHeapStatistics();
      const heapLimit = hs.heap_size_limit || 1;
      st.samples.push({
        at: Date.now(),
        p99: percentile([...st.lags].sort((a, b) => a - b), 0.99),
        max: st.windowMax,
        heapRatio: Number((hs.used_heap_size / heapLimit).toFixed(3)),
        rssMb: Math.round(process.memoryUsage().rss / 1_048_576),
      });
      if (st.samples.length > SAMPLE_KEEP) st.samples.splice(0, st.samples.length - SAMPLE_KEEP);
      st.windowMax = 0;
    } catch {
      /* sampling is decoration — never throw into the timer */
    }
  };
  st.sampleTimer = setInterval(sample, SAMPLE_MS);
  st.sampleTimer.unref?.();
  sample();
}

/** Memory numbers right now (not from the sampled ring). */
function memoryNow() {
  const hs = getHeapStatistics();
  const mu = process.memoryUsage();
  const heapLimit = hs.heap_size_limit || 1;
  return {
    heapUsedMb: Math.round(hs.used_heap_size / 1_048_576),
    heapLimitMb: Math.round(heapLimit / 1_048_576),
    heapRatio: Number((hs.used_heap_size / heapLimit).toFixed(3)),
    rssMb: Math.round(mu.rss / 1_048_576),
    externalMb: Math.round(mu.external / 1_048_576),
  };
}

/** Loop lag right now: p99 of the recent probe lags + the last window's max. */
function loopNow(): { p99: number; max: number } {
  const st = state();
  const recent = st.lags.slice(-40); // last ~10 s
  return {
    p99: percentile([...recent].sort((a, b) => a - b), 0.99),
    max: Math.max(0, ...recent),
  };
}

/** Cheap liveness answer for the supervisor probe: the loop is alive if this
 *  runs at all; heap pressure and loop lag are the conditions worth failing on. */
export function healthProbe(): { ok: boolean; reasons: string[]; heapRatio: number; loopP99Ms: number; rssMb: number } {
  const st = state();
  if (!st.probeTimer) startHealthMonitor();
  const mem = memoryNow();
  const lag = st.lags.length ? loopNow() : { p99: 0, max: 0 };
  const reasons: string[] = [];
  if (mem.heapRatio >= HEAP_UNHEALTHY) reasons.push(`heap ${Math.round(mem.heapRatio * 100)}% of V8 limit`);
  if (lag.p99 >= LOOP_P99_UNHEALTHY_MS) reasons.push(`event loop p99 ${lag.p99}ms`);
  return { ok: reasons.length === 0, reasons, heapRatio: mem.heapRatio, loopP99Ms: lag.p99, rssMb: mem.rssMb };
}

/** Full report (GET /api/health). */
export async function healthReport(): Promise<HealthReport> {
  startHealthMonitor();
  const st = state();
  const mem = memoryNow();
  const probe = healthProbe();
  let runs: HealthReport["runs"] = [];
  let browsers = { live: 0, launched: 0, leaked: 0 };
  try {
    const [{ activeRuns }, cf] = await Promise.all([
      import("./agent-config"),
      import("./cloudflare").catch(() => null),
    ]);
    const now = Date.now();
    runs = activeRuns().map((r) => ({
      sessionId: r.sessionId,
      rounds: r.rounds,
      phase: r.phase,
      ageSec: Math.round((now - r.startedAt) / 1000),
    }));
    browsers = cf?.browserStats?.() ?? browsers;
  } catch {
    /* optional detail — the core numbers still report */
  }
  const lag = loopNow();
  return {
    ok: probe.ok,
    reasons: probe.reasons,
    uptimeSec: Math.round((Date.now() - st.startedAt) / 1000),
    pid: process.pid,
    ...mem,
    loopP99Ms: lag.p99,
    loopMaxMs: lag.max,
    samples: st.samples.slice(-SAMPLE_KEEP),
    activeRuns: runs.length,
    runs,
    browsers,
    node: process.version,
    supervised: process.env.MIRAJE_SUPERVISOR === "1",
  };
}

/** Event-loop responsiveness measured directly: resolves with the ms a
 *  trivial timer needed to fire (used by tests/scripts). */
export function loopLagMs(): Promise<number> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    setTimeout(() => resolve(Date.now() - t0), 0);
  });
}
