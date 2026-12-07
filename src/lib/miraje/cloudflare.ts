import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { db } from "../db";

/**
 * Cloudflare challenge bypass ("Just a moment…").
 *
 * When a fetch or download answers with Cloudflare's managed challenge, the
 * plain request can never see the real content. This module goes around the
 * wall in several ways, tried in order:
 *
 *   1. CLEARANCE CACHE — a previously solved cf_clearance cookie for the
 *      origin (replayed with the User-Agent it was issued for; cf_clearance
 *      is bound to UA + client IP, and our server shares the browser's IP).
 *   2. MANUAL CLEARANCE — the user opened the page once in their normal
 *      browser and pasted the site's cf_clearance cookie + their User-Agent
 *      in Settings → Cloudflare bypass (persisted in the DB). Works from any
 *      IP; this is the guaranteed path on datacenter-hosted servers where
 *      Cloudflare scores automated browsers harshly.
 *   3. FLARESOLVERR — an external solving service (docker compose profile
 *      "flaresolverr"), configured via FLARESOLVERR_URL. It runs a patched
 *      browser on the user's own machine/IP and hands back solved cookies.
 *   4. HEADLESS-BROWSER SOLVER — a real Chromium (system install, Playwright
 *      cache or CF_BROWSER_PATH), headful under a virtual X display when
 *      possible, with anti-detection patches. It waits for the passive
 *   challenge to pass and, when Cloudflare shows the interactive Turnstile
 *   checkbox, it pierces the challenge's closed shadow DOM, locates the
 *   widget and clicks it with humanised mouse movement. Solved clearances
 *   are cached per origin.
 *
 * Pass rate honesty: from clean/residential IPs the browser solver passes
 * most managed challenges; from heavily-scored datacenter IPs Cloudflare
 * often refuses to honour even a clicked clearance — then layers 1–3 are the
 * reliable route, and the failure message points the user at them instead of
 * pretending the page is unreachable.
 *
 * Kill switch: MIRAJE_CF_BYPASS=0 disables everything (detection keeps
 * working — callers fall back to a clear error).
 */

/* --------------------------------- config --------------------------------- */

/** Must stay in sync with download.ts's DOWNLOAD_UA so clearance cookies
    replayed through downloadUrl (which fixes this UA) validate. */
export const DOWNLOAD_UA_MATCH =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/** Default solve identity — matches webfetch's FETCH_UA family. */
const DEFAULT_SOLVE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const DEFAULT_SOLVE_BUDGET_MS = 70_000;
const CACHE_TTL_MS = 25 * 60 * 1000; // cf_clearance typically lives ~30 min
const MANUAL_TTL_MS = 45 * 60 * 1000; // pasted cookies: generous window
const PROBE_TIMEOUT_MS = 12_000;
const CLEAN_ORIGIN_TTL_MS = 10 * 60 * 1000;

export function cfBypassEnabled(): boolean {
  return (process.env.MIRAJE_CF_BYPASS ?? "").trim() !== "0";
}

function solveBudgetMs(): number {
  const raw = (process.env.CF_BYPASS_TIMEOUT_MS ?? "").trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 10_000 ? Math.round(n) : DEFAULT_SOLVE_BUDGET_MS;
}

/* ------------------------------- detection -------------------------------- */

const CF_INTERSTITIAL_MARKERS = [
  "just a moment",
  "checking your browser before accessing",
  "checking if the site connection is secure",
  "verify you are human",
  "enable javascript and cookies to continue",
  "cf-challenge",
  "/cdn-cgi/challenge-platform/",
  "cf_chl_opt",
  "__cf_chl_jschl_tk",
  "cf-chl-widget",
];

function headerValue(headers: Headers | Record<string, string> | undefined, name: string): string {
  if (!headers) return "";
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? "";
  const rec = (headers as Record<string, string>) ?? {};
  for (const k of Object.keys(rec)) {
    if (k.toLowerCase() === name.toLowerCase()) return rec[k] ?? "";
  }
  return "";
}

/**
 * Strict Cloudflare-challenge detection. The `cf-mitigated: challenge`
 * response header is definitive (Cloudflare sends it on JS/managed
 * challenges); body markers are only trusted on Cloudflare-served or
 * blocked-status responses, so WAF block pages (cf-mitigated: block, error
 * 1020) and pages merely MENTIONING Cloudflare never count.
 */
export function isCloudflareChallenge(opts: {
  status?: number;
  headers?: Headers | Record<string, string>;
  body?: string;
}): boolean {
  const mitigated = headerValue(opts.headers, "cf-mitigated").toLowerCase();
  if (mitigated === "challenge") return true;
  if (mitigated) return false; // "block" and friends are not solvable challenges
  const body = (opts.body ?? "").slice(0, 200_000).toLowerCase();
  if (!body || !CF_INTERSTITIAL_MARKERS.some((m) => body.includes(m))) return false;
  const isCf =
    headerValue(opts.headers, "server").toLowerCase().includes("cloudflare") ||
    Boolean(headerValue(opts.headers, "cf-ray"));
  const blocked = opts.status === 403 || opts.status === 429 || opts.status === 503;
  return isCf || blocked;
}

/* ------------------------- in-page stealth script ------------------------- */

/**
 * Injected before any site script runs. Hides the automation signals
 * Playwright/CDP leave behind, keeps navigator.userAgentData consistent with
 * the spoofed User-Agent (a mismatch is itself a bot marker), and forces
 * every shadow root open so the Turnstile widget inside Cloudflare's closed
 * shadow DOM becomes queryable.
 */
const STEALTH_SCRIPT = (ua: string): string => `(function(){
  try {
    Object.defineProperty(navigator, "webdriver", { get: function () { return undefined; }, configurable: true });
    if (!window.chrome) window.chrome = { runtime: {} };
    Object.defineProperty(navigator, "languages", { get: function () { return ["en-US", "en"]; }, configurable: true });
    var m = /Chrome\\/(\\d+)/.exec(${JSON.stringify(ua)});
    var v = m ? m[1] : "131";
    var isWin = /Windows/.test(${JSON.stringify(ua)});
    var pad = navigator.userAgentData ? navigator.userAgentData : null;
    if (pad) {
      Object.defineProperty(navigator, "userAgentData", {
        configurable: true,
        value: {
          brands: [
            { brand: "Not A(Brand", version: "24" },
            { brand: "Chromium", version: v },
            { brand: "Google Chrome", version: v },
          ],
          mobile: false,
          platform: isWin ? "Windows" : "Linux",
          getHighEntropyValues: function () {
            return Promise.resolve({
              platform: isWin ? "Windows" : "Linux",
              platformVersion: isWin ? "15.0.0" : "6.5.0",
              uaFullVersion: v + ".0.0.0",
              architecture: "x86",
              bitness: "64",
            });
          },
        },
      });
    }
    var orig = Element.prototype.attachShadow;
    if (orig) {
      Element.prototype.attachShadow = function (init) {
        var forced = init && init.mode === "closed" ? Object.assign({}, init, { mode: "open" }) : init;
        var root = orig.call(this, forced);
        (window.__cfShadowRoots = window.__cfShadowRoots || []).push(root);
        return root;
      };
    }
  } catch (e) { /* never break the page */ }
})();`;

/* --------------------------- browser infrastructure ----------------------- */

export function findBrowserExecutable(): string | null {
  const env = (process.env.CF_BROWSER_PATH ?? process.env.CHROME_PATH ?? "").trim();
  if (env && fs.existsSync(env)) return env;
  const candidates = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/snap/bin/chromium",
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(os.homedir(), ".cache", "ms-playwright")].filter(
    Boolean
  ) as string[];
  for (const root of roots) {
    try {
      const entries = fs
        .readdirSync(root)
        .filter((e) => /^chromium-\d+/.test(e))
        .sort()
        .reverse();
      for (const e of entries) {
        for (const sub of ["chrome-linux/chrome", "chrome-linux64/chrome"]) {
          const p = path.join(root, e, sub);
          if (fs.existsSync(p)) return p;
        }
      }
    } catch {
      /* try the next root */
    }
  }
  return null;
}

/** Minimal structural types — keeps the module compilable without a hard
    dependency on the playwright package's type definitions. */
interface CookieLike {
  name: string;
  value: string;
  expires?: number;
  domain?: string;
}
interface PageLike {
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  reload(opts?: Record<string, unknown>): Promise<unknown>;
  title(): Promise<string>;
  content(): Promise<string>;
  url(): string;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<T>(fn: string): Promise<T>;
  mouse: { move(x: number, y: number): Promise<void>; click(x: number, y: number): Promise<void> };
  close(): Promise<void>;
}
interface ContextLike {
  addInitScript(script: string): Promise<unknown>;
  newPage(): Promise<PageLike>;
  cookies(): Promise<CookieLike[]>;
  close(): Promise<void>;
}
interface BrowserLike {
  newContext(opts?: Record<string, unknown>): Promise<ContextLike>;
  close(): Promise<void>;
}
interface ChromiumModule {
  launch(opts: Record<string, unknown>): Promise<BrowserLike>;
}

let playwrightMod: ChromiumModule | null | undefined;

export async function loadPlaywright(): Promise<ChromiumModule | null> {
  if (playwrightMod !== undefined) return playwrightMod;
  const names = ["rebrowser-playwright-core", "rebrowser-playwright", "playwright-core"];
  for (const name of names) {
    try {
      // Runtime-resolved: the bundler must not try to trace this dependency.
      const mod = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ name)) as unknown as {
        chromium?: ChromiumModule;
      };
      if (mod?.chromium) {
        playwrightMod = mod.chromium;
        return playwrightMod;
      }
    } catch {
      /* not installed — try the next candidate */
    }
  }
  playwrightMod = null;
  return null;
}

/* --------------------- global browser slot (cross-module) ------------------
 * ONE Chromium at a time across the WHOLE app (screenshots + Cloudflare
 * solves): every launch is a ~150-300 MB process tree, and a crashed browser
 * orphans its children (re-parented to PID 1 — reaped only when the
 * container runs an init). A shared semaphore keeps long agent runs from
 * piling up browsers — the "container freezes after a few iterations" bug.
 * Watchdogs around launch()/close() make a wedged Chromium fail fast instead
 * of holding the slot (and the caller) hostage forever. */

const gb = globalThis as typeof globalThis & { __mirajeBrowserLock?: Promise<unknown> };

/** Wait for the single global browser slot. Returns a release fn — ALWAYS
 *  call it (a missing release deadlocks every future launch). */
export async function acquireBrowserSlot(): Promise<() => void> {
  const prev = gb.__mirajeBrowserLock ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  gb.__mirajeBrowserLock = gate;
  await prev.catch(() => {});
  return release;
}

/** Close a browser but never wait forever — a hung close (zombie renderer)
 *  must not hold the browser slot / the solver lock hostage. */
export async function closeBrowserWatchdog(browser: { close(): Promise<void> } | null): Promise<void> {
  if (!browser) return;
  const stats = browserStatsState();
  try {
    await Promise.race([
      browser.close(),
      new Promise<void>((resolve) => setTimeout(resolve, 8000)),
    ]);
    stats.live = Math.max(0, stats.live - 1);
  } catch {
    stats.live = Math.max(0, stats.live - 1);
    /* best effort — the process tree dies with the container or gets
     * reaped by the init process */
  }
}

/* Live-browser accounting — surfaced by /api/health so a leak is VISIBLE
 * (the user can see "live: 7" climbing while the container dies) instead of
 * being deduced from a freeze. */
const gbs = globalThis as typeof globalThis & {
  __mirajeBrowserStats?: { live: number; launched: number; leaked: number };
};
function browserStatsState() {
  gbs.__mirajeBrowserStats ??= { live: 0, launched: 0, leaked: 0 };
  return gbs.__mirajeBrowserStats;
}
export function browserStats(): { live: number; launched: number; leaked: number } {
  const s = browserStatsState();
  return { live: s.live, launched: s.launched, leaked: s.leaked };
}

/** Launch with a hard timeout — a wedged Chromium startup (resource
 *  exhaustion, zombie pile-up) fails fast as null instead of hanging the
 *  caller (and its lock) forever. Generic over the browser type so both the
 *  Cloudflare solver and the screenshot module can use it.
 *
 * LEAK FIX: the timeout only gives up WAITING — the launch itself keeps
 *  running underneath, and a Chromium that comes up late used to stay alive
 *  forever with nobody holding a reference (one leaked browser per timed-out
 *  launch: hundreds of MB each, the "freezes after a few iterations" leak).
 *  The late browser is now closed the moment it resolves. */
export async function launchBrowserWatchdog<B>(
  pw: { launch(opts: Record<string, unknown>): Promise<B> },
  opts: Record<string, unknown>,
  timeoutMs = 45_000
): Promise<B | null> {
  const stats = browserStatsState();
  stats.launched++;
  let launch: Promise<B>;
  try {
    launch = pw.launch(opts);
  } catch {
    return null;
  }
  try {
    const browser = await Promise.race([
      launch,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    if (browser) {
      stats.live++;
      return browser;
    }
    stats.leaked++;
    // Nobody will ever use this browser — close it when it finally comes up.
    launch
      .then((late) => closeBrowserWatchdog(late as unknown as { close(): Promise<void> }))
      .catch(() => {});
    return null;
  } catch {
    return null;
  }
}

/* ------------------------------- Xvfb singleton --------------------------- */

interface XvfbState {
  display: string;
  child: ChildProcess;
}
const g = globalThis as typeof globalThis & {
  __cfXvfb?: XvfbState;
  __cfCache?: Map<string, ClearanceEntry>;
  __cfStats?: CfStats;
  __cfSolveLock?: Promise<unknown>;
  __cfCleanOrigins?: Map<string, number>;
  __cfManual?: { list: ManualClearance[]; loadedAt: number; gen: number };
  __cfManualGen?: number;
};

interface ClearanceEntry {
  origin: string;
  cookie: string;
  ua: string;
  source: "browser" | "flaresolverr" | "manual";
  exp: number;
}
interface ManualClearance {
  origin: string;
  cookie: string;
  ua: string;
  savedAt: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A virtual display makes the browser headful — dramatically better
    Cloudflare pass rates than any headless mode. Reused across solves. */
export async function ensureXvfb(): Promise<string | null> {
  if (process.env.DISPLAY) return process.env.DISPLAY;
  if (g.__cfXvfb && g.__cfXvfb.child.exitCode === null && !g.__cfXvfb.child.killed) return g.__cfXvfb.display;
  let xvfbBin: string | null = null;
  for (const c of ["/usr/bin/Xvfb", "/usr/local/bin/Xvfb"]) {
    if (fs.existsSync(c)) {
      xvfbBin = c;
      break;
    }
  }
  if (!xvfbBin) return null;
  for (let n = 99; n <= 130; n++) {
    const sock = `/tmp/.X11-unix/X${n}`;
    try {
      if (fs.existsSync(sock)) continue;
    } catch {
      continue;
    }
    const child = spawn(xvfbBin, [`:${n}`, "-screen", "0", "1366x768x24", "-nolisten", "tcp"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    for (let i = 0; i < 25; i++) {
      if (child.exitCode !== null) break;
      if (fs.existsSync(sock)) {
        g.__cfXvfb = { display: `:${n}`, child };
        return `:${n}`;
      }
      await sleep(100);
    }
  }
  return null;
}

/* ------------------------------- solve stats ------------------------------ */

export interface CfStats {
  solves: number;
  passed: number;
  failed: number;
  lastSolveAt: number | null;
  lastOrigin: string | null;
  lastVia: string | null;
}
g.__cfStats ??= { solves: 0, passed: 0, failed: 0, lastSolveAt: null, lastOrigin: null, lastVia: null };
g.__cfCache ??= new Map<string, ClearanceEntry>();
g.__cfCleanOrigins ??= new Map<string, number>();

function stats(): CfStats {
  return g.__cfStats!;
}

/* ----------------------------- clearance cache ---------------------------- */

function cacheGet(origin: string, ua?: string): ClearanceEntry | null {
  const hit = g.__cfCache!.get(origin);
  if (hit && hit.exp > Date.now()) {
    if (ua && hit.source !== "manual" && hit.ua !== ua) return null; // cf_clearance is UA-bound
    return hit;
  }
  if (hit) g.__cfCache!.delete(origin);
  return null;
}

function cacheSet(origin: string, cookie: string, ua: string, source: ClearanceEntry["source"], ttlMs: number): void {
  g.__cfCache!.set(origin, { origin, cookie, ua, source, exp: Date.now() + ttlMs });
}

/** Cookie header value for a previously solved/pasted clearance (manual wins). */
export async function cloudflareClearanceFor(origin: string): Promise<{ cookie: string; ua: string; source: string } | null> {
  const manual = await manualEntryFor(origin);
  if (manual) return { cookie: manual.cookie, ua: manual.ua, source: "manual" };
  const hit = cacheGet(origin);
  if (hit) return { cookie: hit.cookie, ua: hit.ua, source: hit.source };
  return null;
}

/* --------------------------- manual clearance store ----------------------- */

const SETTING_KEY = "cloudflare.clearances";

async function loadManual(force = false): Promise<ManualClearance[]> {
  g.__cfManual ??= { list: [], loadedAt: 0, gen: 0 };
  const state = g.__cfManual;
  const gen = g.__cfManualGen ?? 0;
  const fresh = Date.now() - state.loadedAt < 5_000;
  if (!force && state.gen === gen && fresh) return state.list;
  try {
    const row = await db.setting.findUnique({ where: { key: SETTING_KEY } });
    const list = row?.value ? (JSON.parse(row.value) as ManualClearance[]) : [];
    state.list = Array.isArray(list) ? list.filter((e) => e && e.origin && e.cookie) : [];
  } catch {
    state.list = [];
  }
  state.loadedAt = Date.now();
  state.gen = gen;
  return state.list;
}

async function manualEntryFor(origin: string): Promise<ManualClearance | null> {
  const list = await loadManual();
  const hit = list.find((e) => e.origin === origin);
  if (!hit) return null;
  if (Date.now() - hit.savedAt > MANUAL_TTL_MS) return null; // stale — cf_clearance is short-lived
  return hit;
}

export async function listManualClearances(): Promise<ManualClearance[]> {
  return (await loadManual(true)).map((e) => ({ ...e }));
}

/**
 * Store a user-pasted clearance. `cookie` may be a bare `cf_clearance=…`
 * value or a full Cookie header (DevTools → request → Cookie: …) — every
 * name=value pair is kept so companion cookies (__cf_bm…) ride along.
 */
export async function addManualClearance(origin: string, cookie: string, ua: string): Promise<{ ok: boolean; error?: string }> {
  let originUrl: URL;
  try {
    originUrl = new URL(/^https?:\/\//i.test(origin) ? origin : `https://${origin}`);
  } catch {
    return { ok: false, error: "Enter a valid site origin, e.g. https://example.com" };
  }
  const normalized = originUrl.origin;
  const pairs: string[] = [];
  for (const part of cookie.split(";")) {
    const p = part.trim();
    if (/^[A-Za-z0-9_.-]+=[^=]*/.test(p) && p.length > 3) pairs.push(p);
  }
  if (!pairs.some((p) => p.toLowerCase().startsWith("cf_clearance="))) {
    return { ok: false, error: 'The cookie must contain cf_clearance=… — copy the whole Cookie header from DevTools (Network tab → any request to the site → Cookie request header).' };
  }
  const list = (await loadManual(true)).filter((e) => e.origin !== normalized);
  list.push({ origin: normalized, cookie: pairs.join("; "), ua: ua.trim() || DEFAULT_SOLVE_UA, savedAt: Date.now() });
  await db.setting.upsert({
    where: { key: SETTING_KEY },
    update: { value: JSON.stringify(list) },
    create: { key: SETTING_KEY, value: JSON.stringify(list) },
  });
  g.__cfManualGen = (g.__cfManualGen ?? 0) + 1;
  return { ok: true };
}

export async function deleteManualClearance(origin: string): Promise<void> {
  const list = (await loadManual(true)).filter((e) => e.origin !== origin);
  await db.setting.upsert({
    where: { key: SETTING_KEY },
    update: { value: JSON.stringify(list) },
    create: { key: SETTING_KEY, value: JSON.stringify(list) },
  });
  g.__cfManualGen = (g.__cfManualGen ?? 0) + 1;
}

/* ------------------------------ FlareSolverr ------------------------------ */

const flaresolverrUrl = (): string => (process.env.FLARESOLVERR_URL ?? "").trim();

async function flaresolverrSolve(url: string, budgetMs: number): Promise<CfSolveResult> {
  const base = flaresolverrUrl();
  if (!base) return { ok: false, reason: "no-solver", detail: "" };
  const started = Date.now();
  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/v1`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmd: "request.get",
        url,
        maxTimeout: Math.max(15_000, Math.min(budgetMs, 90_000)),
      }),
      signal: AbortSignal.timeout(budgetMs + 10_000),
    });
    const j = (await res.json().catch(() => null)) as {
      status?: string;
      message?: string;
      solution?: { status?: number; response?: string; url?: string; cookies?: { name: string; value: string }[]; userAgent?: string };
    } | null;
    if (j?.status === "ok" && j.solution) {
      const cookie = (j.solution.cookies ?? []).map((c) => `${c.name}=${c.value}`).join("; ");
      return {
        ok: true,
        via: "flaresolverr",
        html: j.solution.response,
        cookie: cookie || undefined,
        ua: j.solution.userAgent,
        status: j.solution.status,
        ms: Date.now() - started,
        detail: "solved by FlareSolverr",
      };
    }
    return {
      ok: false,
      reason: "failed",
      ms: Date.now() - started,
      detail: j?.message ? `FlareSolverr failed: ${j.message}` : "FlareSolverr answered without a solution",
    };
  } catch (err) {
    return {
      ok: false,
      reason: "failed",
      ms: Date.now() - started,
      detail: `FlareSolverr unreachable: ${err instanceof Error ? err.message : err}`,
    };
  }
}

/* ------------------------------ browser solver ---------------------------- */

export interface CfSolveResult {
  ok: boolean;
  via?: "cache" | "browser" | "flaresolverr";
  /** Real page HTML when the browser session rendered the target. */
  html?: string;
  /** Cookie header value (cf_clearance + companions) for server-side replays. */
  cookie?: string;
  ua?: string;
  status?: number;
  ms?: number;
  clicks?: number;
  reason?: "disabled" | "no-solver" | "failed" | "timeout";
  detail?: string;
}

export interface CfSolveOpts {
  referer?: string;
  /** UA the replayer will use — the clearance cookie is bound to it. */
  ua?: string;
  timeoutMs?: number;
  /** Skip the cache and force a fresh solve. */
  force?: boolean;
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

const INTERSTITIAL_TITLE_RE = /just a moment|attention required|checking your browser|verifying you are human/i;

function pageIsChallenge(title: string, html: string): boolean {
  if (INTERSTITIAL_TITLE_RE.test(title)) return true;
  const h = html.slice(0, 100_000).toLowerCase();
  return h.includes("/cdn-cgi/challenge-platform/") && h.includes("cf_chl");
}

/** Find the Turnstile widget inside the challenge's (now opened) shadow roots
    and click its checkbox with humanised mouse movement. */
async function clickTurnstile(page: PageLike): Promise<boolean> {
  const rect = await page
    .evaluate<{ x: number; y: number; w: number; h: number } | null>(
      `(function () {
        var scan = function (root) {
          var iframes = root.querySelectorAll ? root.querySelectorAll("iframe") : [];
          for (var i = 0; i < iframes.length; i++) {
            var f = iframes[i];
            var src = f.getAttribute("src") || "";
            if (src.indexOf("challenge-platform") >= 0 || src.indexOf("challenges.cloudflare.com") >= 0 || src.indexOf("turnstile") >= 0) {
              var r = f.getBoundingClientRect();
              if (r.width > 8 && r.height > 8) return { x: r.x, y: r.y, w: r.width, h: r.height };
            }
          }
          return null;
        };
        var out = scan(document);
        if (!out) {
          var roots = window.__cfShadowRoots || [];
          for (var j = 0; j < roots.length; j++) { out = scan(roots[j]); if (out) break; }
        }
        return out;
      })()`
    )
    .catch(() => null);
  if (!rect) return false;
  const cx = rect.x + 28 + (Math.random() - 0.5) * 6;
  const cy = rect.y + Math.min(rect.h / 2, 34) + (Math.random() - 0.5) * 4;
  try {
    await page.mouse.move(cx + (Math.random() - 0.5) * 14, cy + (Math.random() - 0.5) * 8);
    await sleep(150 + Math.random() * 250);
    await page.mouse.click(cx, cy);
    return true;
  } catch {
    return false;
  }
}

async function browserSolve(url: string, opts: CfSolveOpts): Promise<CfSolveResult> {
  const pw = await loadPlaywright();
  const exe = findBrowserExecutable();
  if (!pw || !exe) {
    return {
      ok: false,
      reason: "no-solver",
      detail:
        "no Chromium browser and no FlareSolverr service is available for the Cloudflare bypass — " +
        "install chromium (Docker image ships it) or set FLARESOLVERR_URL, or paste a cf_clearance cookie in Settings",
    };
  }
  const ua = opts.ua ?? DEFAULT_SOLVE_UA;
  const budget = opts.timeoutMs ?? solveBudgetMs();
  const started = Date.now();
  const display = await ensureXvfb();
  // Cross-module slot: ONE chromium at a time in the whole process
  // (screenshots included) — long agent runs must not stack browsers.
  const releaseSlot = await acquireBrowserSlot();
  let browser: BrowserLike | null = null;
  let clicks = 0;
  try {
    browser = await launchBrowserWatchdog(pw, {
      executablePath: exe,
      headless: !display, // headful under Xvfb passes far more challenges
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--window-size=1366,768",
        "--window-position=0,0",
      ],
      ...(display ? { env: { ...process.env, DISPLAY: display } } : {}),
    });
    if (!browser) {
      return {
        ok: false,
        reason: "failed",
        ms: Date.now() - started,
        detail: "chromium failed to start (watchdog timeout) — too many browsers or the host is out of memory",
      };
    }
    const ctx = await browser.newContext({
      userAgent: ua,
      viewport: { width: 1366, height: 768 },
      locale: "en-US",
    });
    await ctx.addInitScript(STEALTH_SCRIPT(ua));
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });

    let passed = false;
    let clearanceSeen = false;
    let html = "";
    const rounds = 3;
    const roundBudget = Math.max(12_000, Math.floor(budget / rounds));
    for (let round = 0; round < rounds && !passed; round++) {
      const roundStart = Date.now();
      let reloadedWithCookie = false;
      let ticksAfterReload = 0;
      while (Date.now() - roundStart < roundBudget && Date.now() - started < budget) {
        await page.waitForTimeout(700).catch(() => {});
        const title = await page.title().catch(() => "");
        html = await page.content().catch(() => "");
        if (!pageIsChallenge(title, html)) {
          passed = true;
          break;
        }
        const hasClearance = (await ctx.cookies().catch(() => [] as CookieLike[])).some((c) => c.name === "cf_clearance");
        if (hasClearance) {
          clearanceSeen = true;
          if (!reloadedWithCookie) {
            // The clearance landed — reload so the site serves the real page.
            // (For FILE urls this triggers a download instead; the loop then
            // breaks with the cookie and the caller replays it server-side.)
            reloadedWithCookie = true;
            await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
            continue;
          }
          ticksAfterReload++;
          if (ticksAfterReload >= 3) break; // cookie acquired — enough for the caller's replay
        } else if (Date.now() - roundStart > 2_500 && clicks < 12) {
          // passive check did not pass → nudge the interactive Turnstile checkbox
          if (await clickTurnstile(page)) clicks++;
        }
      }
      // The clearance cookie is the deliverable — no point re-navigating rounds.
      if (passed || clearanceSeen) break;
      if (round < rounds - 1 && Date.now() - started < budget - 8_000) {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      }
    }

    const cookies = await ctx.cookies().catch(() => [] as CookieLike[]);
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const ms = Date.now() - started;
    if (passed || clearanceSeen) {
      return {
        ok: true,
        via: "browser",
        html: passed ? html : undefined,
        cookie: cookieHeader || undefined,
        ua,
        status: passed ? 200 : undefined,
        ms,
        clicks,
        detail: passed
          ? `challenge passed in a headful browser session (${clicks} widget click${clicks === 1 ? "" : "s"})`
          : "clearance cookie obtained, but the site kept re-challenging the browser session",
      };
    }
    return {
      ok: false,
      reason: "failed",
      ms,
      clicks,
      detail: `the challenge did not pass after ${Math.round(ms / 1000)}s and ${clicks} widget click${clicks === 1 ? "" : "s"} — Cloudflare is scoring this server's IP as a bot`,
    };
  } catch (err) {
    return {
      ok: false,
      reason: "failed",
      ms: Date.now() - started,
      detail: `browser solver error: ${err instanceof Error ? err.message : err}`,
    };
  } finally {
    await closeBrowserWatchdog(browser);
    releaseSlot();
  }
}

/** Serialise solves — one chromium at a time keeps memory sane. */
async function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const prev = g.__cfSolveLock ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  g.__cfSolveLock = gate;
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

/* ------------------------------- orchestrator ----------------------------- */

/**
 * Solve the Cloudflare wall for `url`. Layers: clearance cache → manual
 * cookie → FlareSolverr → headful browser. Never throws.
 */
export async function solveCloudflare(url: string, opts: CfSolveOpts = {}): Promise<CfSolveResult> {
  const origin = safeOrigin(url);
  if (!cfBypassEnabled()) {
    return { ok: false, reason: "disabled", detail: "the Cloudflare bypass is disabled (MIRAJE_CF_BYPASS=0)" };
  }
  if (!origin) return { ok: false, reason: "failed", detail: "invalid URL" };

  // 1+2. cached / manual clearance
  if (!opts.force) {
    const manual = await manualEntryFor(origin);
    if (manual) {
      return { ok: true, via: "cache", cookie: manual.cookie, ua: manual.ua, ms: 0, detail: "using the clearance you pasted in Settings" };
    }
    const hit = cacheGet(origin, opts.ua);
    if (hit) {
      return { ok: true, via: "cache", cookie: hit.cookie, ua: hit.ua, ms: 0, detail: `reusing the clearance solved ${Math.max(1, Math.round((CACHE_TTL_MS - (hit.exp - Date.now())) / 60000))} min ago` };
    }
  }

  stats().solves++;
  stats().lastSolveAt = Date.now();
  stats().lastOrigin = origin;

  // 3. FlareSolverr (external, configured)
  if (flaresolverrUrl()) {
    const fsResult = await flaresolverrSolve(url, solveBudgetMs());
    if (fsResult.ok && (fsResult.cookie || fsResult.html)) {
      if (fsResult.cookie) cacheSet(origin, fsResult.cookie, fsResult.ua ?? opts.ua ?? DEFAULT_SOLVE_UA, "flaresolverr", CACHE_TTL_MS);
      stats().passed++;
      stats().lastVia = "flaresolverr";
      return fsResult;
    }
    if (!fsResult.detail) {
      // fall through to the browser solver
    }
  }

  // 4. local headful browser
  const result = await runSerialized(() => browserSolve(url, opts));
  if (result.ok && result.cookie) {
    cacheSet(origin, result.cookie, result.ua ?? opts.ua ?? DEFAULT_SOLVE_UA, "browser", CACHE_TTL_MS);
  }
  if (result.ok) {
    stats().passed++;
    stats().lastVia = result.via ?? "browser";
  } else {
    stats().failed++;
    stats().lastVia = null;
  }
  return result;
}

/* ------------------------------ fetch wrapper ----------------------------- */

export interface CfFetchResult {
  res: Response;
  via: "direct" | "cache" | "browser" | "flaresolverr" | "browser-content";
  solved: boolean;
  /** Short human note for traces/UI when a wall was involved. */
  note?: string;
  /** Guidance for the user when the wall could not be passed. */
  error?: string;
}

export function cloudflareHelpText(): string {
  return (
    "Cloudflare kept this page behind its challenge and the automatic browser bypass did not pass from this server. " +
    "Reliable fixes: (1) open the page once in your normal browser, then Settings → Cloudflare bypass → paste the site's " +
    "cf_clearance cookie (DevTools → Network → any request → Cookie header) and your browser's User-Agent — fetches will " +
    "reuse it for ~45 min; (2) run the flaresolverr profile in docker compose and set FLARESOLVERR_URL; (3) web_search for a mirror or a direct link."
  );
}

function browserLikeHeaders(ua: string, referer?: string, cookie?: string): Record<string, string> {
  return {
    "User-Agent": ua,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Upgrade-Insecure-Requests": "1",
    ...(referer ? { Referer: referer } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
  };
}

/** Rebuild a buffered response so callers can re-read the body. */
function rebuildResponse(body: string, res: Response): Response {
  const clean = new Headers(res.headers);
  clean.delete("content-encoding");
  clean.delete("content-length");
  clean.delete("transfer-encoding");
  return new Response(body, { status: res.status, statusText: res.statusText, headers: clean });
}

/** Fetch `url`, transparently passing a Cloudflare challenge when one appears. */
export async function fetchWithCloudflareBypass(
  url: string,
  opts: { referer?: string; ua?: string; timeoutMs?: number } = {}
): Promise<CfFetchResult> {
  const ua = opts.ua ?? DEFAULT_SOLVE_UA;
  const origin = safeOrigin(url);

  // Try a cached / manual clearance first — free and instant.
  const cached = origin && cfBypassEnabled() ? await cloudflareClearanceFor(origin) : null;
  if (cached) {
    try {
      const res = await fetch(url, {
        headers: browserLikeHeaders(cached.ua, opts.referer, cached.cookie),
        redirect: "follow",
        signal: AbortSignal.timeout(opts.timeoutMs ?? PROBE_TIMEOUT_MS * 3),
      });
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      if (res.ok && !(ct.includes("html") || !ct)) {
        return { res, via: "cache", solved: true, note: `Cloudflare clearance reused (${cached.source}).` };
      }
      if (ct.includes("html") || !ct) {
        const text = await res.text().catch(() => "");
        if (!isCloudflareChallenge({ status: res.status, headers: res.headers, body: text })) {
          return { res: rebuildResponse(text, res), via: "cache", solved: true, note: `Cloudflare clearance reused (${cached.source}).` };
        }
      }
    } catch {
      /* fall through to a fresh solve */
    }
  }

  // Plain fetch.
  let res: Response;
  try {
    res = await fetch(url, {
      headers: browserLikeHeaders(ua, opts.referer),
      redirect: "follow",
      signal: AbortSignal.timeout(opts.timeoutMs ?? PROBE_TIMEOUT_MS * 3),
    });
  } catch (err) {
    return {
      res: new Response("", { status: 0 }),
      via: "direct",
      solved: false,
      error: `Could not reach ${url}: ${err instanceof Error ? err.message : err}`,
    };
  }
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct && !ct.includes("html") && res.ok) {
    return { res, via: "direct", solved: false };
  }
  let bodyText = "";
  if (ct.includes("html") || !ct) {
    bodyText = await res.text().catch(() => "");
    if (!isCloudflareChallenge({ status: res.status, headers: res.headers, body: bodyText })) {
      return { res: rebuildResponse(bodyText, res), via: "direct", solved: false };
    }
  } else {
    return { res, via: "direct", solved: false };
  }

  // Cloudflare wall → solve it.
  const solved = await solveCloudflare(url, { referer: opts.referer, ua, timeoutMs: opts.timeoutMs });
  if (solved.ok && solved.cookie) {
    try {
      const res2 = await fetch(url, {
        headers: browserLikeHeaders(solved.ua ?? ua, opts.referer, solved.cookie),
        redirect: "follow",
        signal: AbortSignal.timeout(opts.timeoutMs ?? PROBE_TIMEOUT_MS * 3),
      });
      const ct2 = (res2.headers.get("content-type") ?? "").toLowerCase();
      if (res2.ok && !(ct2.includes("html") || !ct2)) {
        return {
          res: res2,
          via: solved.via === "cache" ? "cache" : solved.via ?? "browser",
          solved: true,
          note: `Cloudflare challenge passed via ${solved.via ?? "browser"} (${Math.round((solved.ms ?? 0) / 100) / 10}s).`,
        };
      }
      if (ct2.includes("html") || !ct2) {
        const text2 = await res2.text().catch(() => "");
        if (!isCloudflareChallenge({ status: res2.status, headers: res2.headers, body: text2 })) {
          return {
            res: rebuildResponse(text2, res2),
            via: solved.via === "cache" ? "cache" : solved.via ?? "browser",
            solved: true,
            note: `Cloudflare challenge passed via ${solved.via ?? "browser"} (${Math.round((solved.ms ?? 0) / 100) / 10}s).`,
          };
        }
        // server-side replay re-challenged → browser-session content is the
        // last automatic resort (correct cookies, wrong TLS fingerprint).
        if (solved.html) {
          return {
            res: new Response(solved.html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
            via: "browser-content",
            solved: true,
            note: `Cloudflare challenge passed in the browser session (${Math.round((solved.ms ?? 0) / 100) / 10}s); direct server requests are still re-challenged, so the content came from the browser itself.`,
          };
        }
      }
    } catch {
      /* replay failed — fall through */
    }
  }
  if (solved.ok && solved.html) {
    return {
      res: new Response(solved.html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
      via: solved.via === "flaresolverr" ? "flaresolverr" : "browser-content",
      solved: true,
      note: `Cloudflare challenge passed via ${solved.via ?? "browser"} — content taken from the solver session.`,
    };
  }

  const base = rebuildResponse(bodyText, res);
  return {
    res: base,
    via: "direct",
    solved: false,
    error: `${solved.detail ?? "the Cloudflare challenge could not be passed"}. ${cloudflareHelpText()}`,
  };
}

/* --------------------------- download preparation -------------------------- */

export interface DownloadPrep {
  /** Cookie header to hand to downloadUrl. */
  cookie?: string;
  /** UA that must accompany the cookie (downloadUrl's `ua` option). */
  ua?: string;
  note?: string;
  via?: "manual" | "cache" | "browser" | "flaresolverr";
  /** Set when a wall was detected and could not be passed. */
  failed?: string;
}

function recentlyProbedClean(origin: string): boolean {
  const ts = g.__cfCleanOrigins!.get(origin);
  if (!ts) return false;
  if (Date.now() - ts > CLEAN_ORIGIN_TTL_MS) {
    g.__cfCleanOrigins!.delete(origin);
    return false;
  }
  return true;
}

/**
 * Pre-flight for download_file: detect a Cloudflare wall (cheap header/body
 * probe), solve it, and hand back the cookie+UA the download must replay.
 * Clean origins are remembered so repeated downloads stay fast.
 */
export async function cloudflarePreparedDownload(url: string, referer?: string): Promise<DownloadPrep> {
  const origin = safeOrigin(url);
  if (!origin || !cfBypassEnabled()) return {};

  const manual = await manualEntryFor(origin);
  if (manual) {
    return { cookie: manual.cookie, ua: manual.ua, via: "manual", note: `Using the Cloudflare clearance you pasted for ${new URL(origin).hostname}.` };
  }
  const cached = cacheGet(origin, DOWNLOAD_UA_MATCH);
  if (cached) {
    return { cookie: cached.cookie, ua: cached.ua, via: "cache", note: "Reusing the solved Cloudflare clearance for this site." };
  }
  if (recentlyProbedClean(origin)) return {};

  // Probe with download-style headers; only headers + a small body peek.
  let probe: Response;
  try {
    probe = await fetch(url, {
      headers: {
        "User-Agent": DOWNLOAD_UA_MATCH,
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: "follow",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    return {}; // network issue — let downloadUrl report it properly
  }
  let peek = "";
  const ct = (probe.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("html") || !ct) {
    try {
      const reader = probe.body?.getReader();
      if (reader) {
        const dec = new TextDecoder();
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          peek += dec.decode(value, { stream: true });
          got += value.byteLength;
          if (got > 40_000) break;
        }
        await reader.cancel().catch(() => {});
      }
    } catch {
      /* best effort */
    }
  } else {
    await probe.body?.cancel().catch(() => {});
  }
  if (!isCloudflareChallenge({ status: probe.status, headers: probe.headers, body: peek })) {
    g.__cfCleanOrigins!.set(origin, Date.now());
    return {};
  }

  // Wall detected → solve with the download UA so the replay validates.
  const solved = await solveCloudflare(url, { referer, ua: DOWNLOAD_UA_MATCH, force: true });
  if (solved.ok && solved.cookie) {
    return {
      cookie: solved.cookie,
      ua: solved.ua ?? DOWNLOAD_UA_MATCH,
      via: solved.via === "cache" ? "cache" : solved.via === "flaresolverr" ? "flaresolverr" : "browser",
      note: `Cloudflare challenge detected on the download and passed via ${solved.via ?? "browser"} (${Math.round((solved.ms ?? 0) / 100) / 10}s) — the file is downloading with the solved clearance.`,
    };
  }
  return { failed: `The download hit a Cloudflare challenge and the bypass did not pass: ${solved.detail ?? "unknown"}. ${cloudflareHelpText()}` };
}

/* --------------------------------- status --------------------------------- */

export interface BypassStatus {
  enabled: boolean;
  browser: { available: boolean; path: string | null; headful: boolean; xvfb: boolean };
  flaresolverr: { configured: boolean; url: string };
  stats: CfStats;
  clearances: { origin: string; source: string; ua: string; ageMin: number; expiresMin: number; manual: boolean }[];
}

/** Snapshot for the Settings UI. */
export async function bypassStatus(): Promise<BypassStatus> {
  const exe = findBrowserExecutable();
  const display = Boolean(process.env.DISPLAY) || (g.__cfXvfb?.child.exitCode === null && !g.__cfXvfb.child.killed);
  const manualList = await loadManual();
  const entries: BypassStatus["clearances"] = [];
  for (const e of manualList) {
    entries.push({
      origin: e.origin,
      source: "manual",
      ua: e.ua,
      ageMin: Math.max(0, Math.round((Date.now() - e.savedAt) / 60000)),
      expiresMin: Math.max(0, Math.round((MANUAL_TTL_MS - (Date.now() - e.savedAt)) / 60000)),
      manual: true,
    });
  }
  for (const [origin, e] of g.__cfCache!) {
    if (e.source === "manual") continue;
    if (e.exp <= Date.now()) continue;
    entries.push({
      origin,
      source: e.source,
      ua: e.ua,
      ageMin: 0,
      expiresMin: Math.max(1, Math.round((e.exp - Date.now()) / 60000)),
      manual: false,
    });
  }
  return {
    enabled: cfBypassEnabled(),
    browser: { available: Boolean(exe), path: exe, headful: Boolean(exe) && (display || fs.existsSync("/usr/bin/Xvfb")), xvfb: display || fs.existsSync("/usr/bin/Xvfb") },
    flaresolverr: { configured: Boolean(flaresolverrUrl()), url: flaresolverrUrl() },
    stats: { ...stats() },
    clearances: entries,
  };
}
