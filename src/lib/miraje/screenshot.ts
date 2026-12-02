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

import { ensureXvfb, findBrowserExecutable, loadPlaywright } from "./cloudflare";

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

const g = globalThis as typeof globalThis & {
  __shots?: { cache: Map<string, { id: string; at: number }>; inflight: Map<string, Promise<string | null>>; lock: Promise<unknown> };
};

function state() {
  if (!g.__shots) {
    g.__shots = { cache: new Map(), inflight: new Map(), lock: Promise.resolve() };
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

/** Serialize captures — one chromium rendering at a time keeps memory sane. */
async function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const st = state();
  const prev = st.lock;
  let release: () => void = () => {};
  st.lock = new Promise<void>((r) => (release = r));
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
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

  // Cache hit (fresh) — same page within the TTL.
  const hit = st.cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    try {
      if (fs.existsSync(shotPath(hit.id))) return `/api/chat/screenshot?id=${hit.id}`;
    } catch {
      /* fall through to a re-capture */
    }
  }

  // In-flight dedupe — one capture per URL even across concurrent rounds.
  const running = st.inflight.get(key);
  if (running) return running;

  const job = serialized<string | null>(async () => {
    const id = createHash("sha1").update(key).digest("hex").slice(0, 24);
    try {
      const pw = (await loadPlaywright()) as ShotModule | null;
      const exe = findBrowserExecutable();
      if (!pw || !exe) return null;
      const display = await ensureXvfb();
      let browser: ShotBrowser | null = null;
      try {
        browser = await pw.launch({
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
        await browser?.close().catch(() => {});
      }
    } catch {
      return null; // never fail a task over a screenshot
    }
  }).finally(() => st.inflight.delete(key));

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
