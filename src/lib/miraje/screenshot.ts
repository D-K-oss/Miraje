/**
 * Miraje — page screenshots for live activity cards.
 *
 * When the agent reads a web page, a real Chromium screenshot of that page is
 * captured and attached to the web activity card in the chat — the user SEES
 * what the agent is looking at, as it works. Best-effort by design: no browser
 * available, a bot-walled site or a slow page just means the card renders
 * without a screenshot — a capture may NEVER fail a task.
 *
 * Machinery is shared with the Cloudflare bypass (rebrowser-playwright-core,
 * chromium discovery, Xvfb singleton for headful rendering, which passes far
 * more bot checks than headless mode). Captures are serialized (one browser at
 * a time), deduplicated per URL, cached on disk under
 * data/workspace/screenshots/ and pruned to the newest files.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ensureXvfb, findBrowserExecutable, loadPlaywright, acquireBrowserSlot, closeBrowserWatchdog, launchBrowserWatchdog } from "./cloudflare";

/* Minimal structural types (kept local — no playwright types dependency). */
interface ShotPage {
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  title(): Promise<string>;
  waitForTimeout(ms: number): Promise<void>;
  screenshot(opts?: Record<string, unknown>): Promise<Buffer>;
  close(): Promise<void>;
}
interface ShotContext {
  addInitScript(script: string): Promise<unknown>;
  newPage(): Promise<ShotPage>;
  close(): Promise<void>;
}
interface ShotBrowser {
  newContext(opts?: Record<string, unknown>): Promise<ShotContext>;
  close(): Promise<void>;
}
interface ShotModule {
  launch(opts: Record<string, unknown>): Promise<ShotBrowser>;
}

const SHOT_DIR = path.join(process.cwd(), "data", "workspace", "screenshots");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
/** Keep the newest captures on disk — screenshots are ephemeral decoration. */
const KEEP_FILES = 40;
const CACHE_TTL_MS = 30 * 60_000;
/** Hard ceiling per capture (launch + navigate + shot + close) — a wedged
 *  page or browser must never queue screenshots forever (container freeze). */
const SHOT_HARD_TIMEOUT_MS = 50_000;
/** Skip new captures when this many are already waiting — the queue must
 *  stay bounded on fast agent loops (screenshots are decoration, not work). */
const SHOT_MAX_PENDING = 6;
/** Circuit breaker: after this many consecutive failed captures the whole
 *  screenshot feature pauses for a cooldown — a broken browser environment
 *  (no chromium, OOM host) must not relaunch a browser every round. */
const SHOT_FAIL_STREAK = 4;
const SHOT_COOLDOWN_MS = 10 * 60_000;

const g = globalThis as typeof globalThis & {
  __shots?: {
    cache: Map<string, { id: string; at: number }>;
    inflight: Map<string, Promise<string | null>>;
    failStreak: number;
    cooldownUntil: number;
  };
};

function state() {
  if (!g.__shots) {
    g.__shots = { cache: new Map(), inflight: new Map(), failStreak: 0, cooldownUntil: 0 };
    try {
      fs.mkdirSync(SHOT_DIR, { recursive: true });
    } catch {
      /* read-only fs — captures will just fail quietly */
    }
  }
  return g.__shots;
}

function shotPath(id: string): string {
  return path.join(SHOT_DIR, `${id}.jpg`);
}

function pruneOld(): void {
  try {
    const entries = fs
      .readdirSync(SHOT_DIR)
      .filter((f) => f.endsWith(".jpg"))
      .map((f) => ({ f, m: fs.statSync(path.join(SHOT_DIR, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    for (const e of entries.slice(KEEP_FILES)) fs.rmSync(path.join(SHOT_DIR, e.f), { force: true });
  } catch {
    /* best effort */
  }
}

/** Capture a screenshot of a page. Returns a /api/chat/screenshot?id= URL, or null. */
export async function captureScreenshot(url: string): Promise<string | null> {
  if (!/^https?:\/\//i.test(url)) return null;
  const key = url.split("#")[0];
  const st = state();

  // Circuit breaker open — a broken browser environment pauses captures for
  // the cooldown (an agent round must never relaunch a dead chromium).
  if (st.cooldownUntil > Date.now()) return null;

  // Cache hit (fresh) — same page within the TTL.
  const hit = st.cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    try {
      if (fs.existsSync(shotPath(hit.id))) return `/api/chat/screenshot?id=${hit.id}`;
    } catch {
      /* fall through to a re-capture */
    }
  }

  // Queue depth cap — the capture queue must stay bounded (decoration must
  // never outpace the agent loop it decorates).
  if (st.inflight.size >= SHOT_MAX_PENDING) return null;

  // In-flight dedupe — one capture per URL even across concurrent rounds.
  const running = st.inflight.get(key);
  if (running) return running;

  const job = (async (): Promise<string | null> => {
    const id = createHash("sha1").update(key).digest("hex").slice(0, 24);
    // Cross-module browser slot: ONE chromium in the whole process
    // (Cloudflare solves included) + a hard timeout so a wedged capture can
    // never block the agent loop forever.
    const releaseSlot = await acquireBrowserSlot();
    let ok = false;
    const capture = async (): Promise<string | null> => {
      const pw = (await loadPlaywright()) as ShotModule | null;
      const exe = findBrowserExecutable();
      if (!pw || !exe) return null;
      const display = await ensureXvfb();
      let browser: ShotBrowser | null = null;
      try {
        browser = await launchBrowserWatchdog(pw, {
          executablePath: exe,
          headless: !display,
          args: [
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--disable-blink-features=AutomationControlled",
            "--window-size=1280,800",
            "--window-position=0,0",
            "--hide-scrollbars",
          ],
          ...(display ? { env: { ...process.env, DISPLAY: display } } : {}),
        });
        if (!browser) return null;
        const ctx = await browser.newContext({
          userAgent: UA,
          viewport: { width: 1280, height: 800 },
          locale: "en-US",
          deviceScaleFactor: 1,
        });
        await ctx.addInitScript(
          "Object.defineProperty(navigator,'webdriver',{get:()=>undefined});"
        );
        const page = await ctx.newPage();
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12_000 });
        // Small settle: many sites paint client-side right after DOM ready.
        await page.waitForTimeout(900);
        const buf = await page.screenshot({ type: "jpeg", quality: 72, fullPage: false });
        if (!buf || !buf.length) return null;
        fs.mkdirSync(SHOT_DIR, { recursive: true });
        fs.writeFileSync(shotPath(id), buf);
        st.cache.set(key, { id, at: Date.now() });
        pruneOld();
        return `/api/chat/screenshot?id=${id}`;
      } finally {
        await closeBrowserWatchdog(browser);
      }
    };
    const capturePromise = capture();
    try {
      const result = await Promise.race([
        capturePromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), SHOT_HARD_TIMEOUT_MS)),
      ]);
      ok = typeof result === "string";
      return result;
    } catch {
      return null; // never fail a task over a screenshot
    } finally {
      // Hold the slot until the browser is REALLY gone (every step inside
      // capture is timeout-bounded, and the close is watchdogged) — releasing
      // early would let a still-alive browser overlap the next launch.
      await capturePromise.catch(() => {});
      releaseSlot();
      st.inflight.delete(key);
      // Circuit breaker bookkeeping — consecutive failures pause the feature.
      st.failStreak = ok ? 0 : st.failStreak + 1;
      if (st.failStreak >= SHOT_FAIL_STREAK) {
        st.failStreak = 0;
        st.cooldownUntil = Date.now() + SHOT_COOLDOWN_MS;
      }
    }
  })();

  st.inflight.set(key, job);
  return job;
}

/** Serve a stored screenshot by id (validated, traversal-proof). */
export function readScreenshot(id: string): Buffer | null {
  if (!/^[a-f0-9]{8,64}$/.test(id)) return null;
  try {
    const p = shotPath(id);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p);
  } catch {
    return null;
  }
}
