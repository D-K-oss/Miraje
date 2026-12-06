/**
 * Miraje — live remote browser (EXPERIMENTAL).
 *
 * A single, persistent, user-driven Chromium session that powers the
 * "Browser" section: the user browses the web inside Miraje (server-side
 * Chromium renders the page, the client shows the screenshot and forwards
 * clicks / keys / scrolls). While browsing, the "AI learning" switch records
 * every action (navigation, click with element context, typed text, keys,
 * scroll) — the trace can then be turned into a reusable LEARNED skill the
 * AI replicates (browser_replay runs the recorded steps live).
 *
 * Freeze-safety (this app has a history of container freezes — this module
 * is built like the rest of the browser machinery):
 * - ONE live browser at most, lazily launched, idle-closed after 5 minutes
 *   without a client poll/action (switching sections stops the polls → the
 *   browser closes on its own; nothing accumulates in the background).
 * - The live session deliberately does NOT hold the global browser slot
 *   (screenshots / Cloudflare solves keep working while the user browses);
 *   the singleton + idle reaper bound it to exactly one extra browser.
 * - Every operation is timeout-bounded (Promise.race) — a wedged page can
 *   never hang a request, the action queue, or the reaper.
 * - All page operations are serialized through one action queue (concurrent
 *   protocol calls on the same page are the classic corruption source).
 * - Recording is memory-only and capped (500 events) — a runaway recording
 *   can never eat the container.
 */

import fs from "node:fs";
import path from "node:path";
import {
  findBrowserExecutable,
  loadPlaywright,
  launchBrowserWatchdog,
  closeBrowserWatchdog,
  ensureXvfb,
} from "./cloudflare";
import { getSearchConfig } from "./search";
import { llmComplete } from "./server";
import { skillsDir, ensureWorkspace } from "./workspace";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export interface BrowserElementInfo {
  tag: string;
  id?: string;
  classes?: string;
  text?: string;
  ariaLabel?: string;
  role?: string;
  href?: string;
  inputType?: string;
  name?: string;
  placeholder?: string;
}

export type BrowserActionKind =
  | "navigate"
  | "search"
  | "click"
  | "type"
  | "press"
  | "scroll"
  | "back"
  | "forward"
  | "reload"
  | "home";

export interface BrowserRecordEvent {
  t: number;
  kind: BrowserActionKind | "truncated";
  url?: string;
  title?: string;
  query?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  dx?: number;
  dy?: number;
  element?: BrowserElementInfo;
}

export interface ReplayProgress {
  active: boolean;
  skill: string;
  step: number;
  total: number;
}

export interface LastReplay {
  skill: string;
  ok: boolean;
  steps: number;
  at: number;
  error?: string;
}

export interface LiveBrowserState {
  available: boolean; // chromium + playwright found on this machine
  running: boolean; // live browser process alive
  starting: boolean; // launch in progress
  url: string;
  title: string;
  canBack: boolean;
  canForward: boolean;
  version: number; // bumped on every action / page change
  shotVersion: number; // version of the last captured screenshot
  recording: boolean;
  recordedEvents: number;
  replay: ReplayProgress | null;
  lastReplay: LastReplay | null;
  viewport: { width: number; height: number };
  lastError?: string;
}

/* Minimal structural playwright types (no hard type dependency). */
interface RbPage {
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  goBack(opts?: Record<string, unknown>): Promise<unknown>;
  goForward(opts?: Record<string, unknown>): Promise<unknown>;
  reload(opts?: Record<string, unknown>): Promise<unknown>;
  title(): Promise<string>;
  url(): string;
  evaluate<T>(fn: unknown, ...args: unknown[]): Promise<T>;
  waitForTimeout(ms: number): Promise<void>;
  screenshot(opts?: Record<string, unknown>): Promise<Buffer>;
  close(): Promise<void>;
  on(event: string, fn: (...args: unknown[]) => void): void;
  mouse: {
    click(x: number, y: number, opts?: Record<string, unknown>): Promise<void>;
    wheel(dx: number, dy: number): Promise<void>;
  };
  keyboard: {
    insertText(text: string): Promise<void>;
    press(key: string, opts?: Record<string, unknown>): Promise<void>;
  };
}
interface RbContext {
  addInitScript(script: string): Promise<unknown>;
  newPage(): Promise<RbPage>;
  close(): Promise<void>;
}
interface RbBrowser {
  newContext(opts?: Record<string, unknown>): Promise<RbContext>;
  close(): Promise<void>;
}
interface RbModule {
  launch(opts: Record<string, unknown>): Promise<RbBrowser>;
}

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const VIEWPORT = { width: 1280, height: 800 };
/** User asked for a Mozilla-style browser — a genuine Firefox UA (the
 *  rendering engine stays Chromium; only the identifying UA is Mozilla). */
const FIREFOX_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; Gecko/20100101 Firefox/143.0";
/** Close the live browser after this much inactivity (no poll, no action). */
const IDLE_CLOSE_MS = 5 * 60_000;
const REAPER_INTERVAL_MS = 60_000;
/** Hard ceilings — nothing in this module may wait forever. */
const OP_TIMEOUT_MS = {
  goto: 25_000,
  title: 3_000,
  evaluate: 4_000,
  screenshot: 7_000,
  settle: 6_000,
  action: 20_000,
};
/** Recording cap (events) — oldest are dropped with a `truncated` marker. */
const RECORD_CAP = 500;
/** Replay ceilings. */
const REPLAY_MAX_STEPS = 300;
const REPLAY_DEADLINE_MS = 3 * 60_000;

const STEALTH_INIT = `(() => {
  try {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  } catch (e) {}
  try {
    var orig = Element.prototype.attachShadow;
    if (orig) {
      Element.prototype.attachShadow = function (init) {
        var forced = init && init.mode === "closed" ? Object.assign({}, init, { mode: "open" }) : init;
        var root = orig.call(this, forced);
        (window.__cfShadowRoots = window.__cfShadowRoots || []).push(root);
        return root;
      };
    }
  } catch (e) {}
})();`;

/* ------------------------------------------------------------------ */
/* Session state (globalThis singleton)                                */
/* ------------------------------------------------------------------ */

interface LiveSession {
  browser: RbBrowser | null;
  context: RbContext | null;
  page: RbPage | null;
  starting: boolean;
  version: number;
  shotVersion: number;
  shot: Buffer | null;
  navCount: number;
  canForward: boolean;
  lastAt: number;
  lastError?: string;
  lastActionAt?: number;
  lastActionMs?: number;
  recording: boolean;
  recordingEvents: BrowserRecordEvent[];
  recordingStartedAt: number | null;
  replay: ReplayProgress | null;
  replayDone: Promise<LastReplay> | null;
  lastReplay: LastReplay | null;
  /** Replay suppression: replay steps must never leak into the user's
   *  fresh "AI learning" recording. */
  suppressRecord: boolean;
  reaper: ReturnType<typeof setInterval> | null;
  queue: Promise<unknown>;
  closing: boolean;
}

const g = globalThis as typeof globalThis & { __mirajeLiveBrowser?: LiveSession };

function sess(): LiveSession {
  if (!g.__mirajeLiveBrowser) {
    g.__mirajeLiveBrowser = {
      browser: null,
      context: null,
      page: null,
      starting: false,
      version: 0,
      shotVersion: 0,
      shot: null,
      navCount: 0,
      canForward: false,
      lastAt: Date.now(),
      lastError: undefined,
      recording: false,
      recordingEvents: [],
      recordingStartedAt: null,
      replay: null,
      replayDone: null,
      lastReplay: null,
      suppressRecord: false,
      reaper: null,
      queue: Promise.resolve(),
      closing: false,
    };
  }
  return g.__mirajeLiveBrowser;
}

/** Serialize every page operation — one action at a time on the live page. */
function queue<T>(fn: () => Promise<T>): Promise<T> {
  const s = sess();
  const run = s.queue.then(fn, fn);
  // Keep the chain alive even if an action rejects.
  s.queue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]).catch(() => fallback);
}

function bump(s: LiveSession) {
  s.version += 1;
  s.lastAt = Date.now();
}

/** Record one event (password inputs are redacted before this is called;
 *  replay steps are suppressed). */
function record(s: LiveSession, ev: Omit<BrowserRecordEvent, "t"> & { t?: number }) {
  if (!s.recording || s.suppressRecord) return;
  const last = s.recordingEvents[s.recordingEvents.length - 1];
  // Coalesce rapid single-character typing into one "type" event.
  if (
    last &&
    last.kind === "type" &&
    ev.kind === "type" &&
    typeof last.text === "string" &&
    typeof ev.text === "string" &&
    Date.now() - last.t < 2500
  ) {
    last.text += ev.text;
    last.t = Date.now();
    return;
  }
  if (s.recordingEvents.length >= RECORD_CAP) {
    if (s.recordingEvents.length === RECORD_CAP) {
      s.recordingEvents.push({ t: Date.now(), kind: "truncated" });
    }
    return;
  }
  s.recordingEvents.push({ t: Date.now(), ...ev } as BrowserRecordEvent);
}

/* ------------------------------------------------------------------ */
/* Idle reaper                                                         */
/* ------------------------------------------------------------------ */

function ensureReaper() {
  const s = sess();
  if (s.reaper) return;
  s.reaper = setInterval(() => {
    const st = sess();
    // Keep the interval itself from pinning anything after a close.
    if (!st.browser && !st.page && !st.context) return;
    if (st.replay?.active) return; // a replay keeps the browser alive
    if (Date.now() - st.lastAt > IDLE_CLOSE_MS) {
      void closeLiveBrowser("idle");
    }
  }, REAPER_INTERVAL_MS);
  // Never keep the process alive just for the reaper.
  (s.reaper as unknown as { unref?: () => void }).unref?.();
}

/* ------------------------------------------------------------------ */
/* Launch / close                                                       */
/* ------------------------------------------------------------------ */

export function browserAvailable(): boolean {
  return !!findBrowserExecutable();
}

async function ensureSession(): Promise<RbPage | null> {
  const s = sess();
  ensureReaper();
  s.lastAt = Date.now();
  if (s.page && s.browser && !s.closing) {
    return s.page;
  }
  if (s.starting) {
    // Wait for the in-flight launch (bounded — launch itself is watchdogged).
    for (let i = 0; i < 100 && s.starting; i++) await sleep(150);
    return s.page;
  }
  s.starting = true;
  try {
    const pw = (await loadPlaywright()) as RbModule | null;
    const exe = findBrowserExecutable();
    if (!pw || !exe) {
      s.lastError = !exe
        ? "No Chromium found on this machine. Install chromium (or set CF_BROWSER_PATH) — the Docker image ships with it."
        : "Playwright core is not installed on this machine.";
      return null;
    }
    const display = await ensureXvfb();
    const browser = await launchBrowserWatchdog(pw, {
      executablePath: exe,
      headless: !display,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--window-size=1280,900",
        "--window-position=0,0",
      ],
      ...(display ? { env: { ...process.env, DISPLAY: display } } : {}),
    });
    if (!browser) {
      s.lastError = "Chromium failed to start (launch watchdog hit).";
      return null;
    }
    const context = await browser.newContext({
      userAgent: FIREFOX_UA,
      viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
      locale: "en-US",
      deviceScaleFactor: 1,
    });
    await context.addInitScript(STEALTH_INIT);
    const page = await context.newPage();
    // Track main-frame navigations → history flags + version bumps (the
    // client polls the version to know when to refresh the screenshot).
    page.on("framenavigated", (...args: unknown[]) => {
      const frame = args[0] as { parent?: unknown } | undefined;
      if (frame && frame.parent) return; // sub-frame only
      const st = sess();
      st.navCount += 1;
      st.canForward = false;
      bump(st);
    });
    s.browser = browser;
    s.context = context;
    s.page = page;
    s.closing = false;
    s.lastError = undefined;
    bump(s);
    return page;
  } catch (err) {
    s.lastError = err instanceof Error ? err.message : String(err);
    return null;
  } finally {
    s.starting = false;
  }
}

export async function closeLiveBrowser(reason = "user"): Promise<void> {
  const s = sess();
  if (s.closing) return;
  s.closing = true;
  s.replay = null;
  const { browser, context } = s;
  s.browser = null;
  s.context = null;
  s.page = null;
  s.shot = null;
  bump(s);
  await closeBrowserWatchdog(context);
  await closeBrowserWatchdog(browser);
  s.closing = false;
  s.lastError = reason === "idle" ? "Browser closed after inactivity." : undefined;
}

/* ------------------------------------------------------------------ */
/* Search engine (from Settings) & URL helpers                         */
/* ------------------------------------------------------------------ */

export async function searchUrlFor(query: string): Promise<{ url: string; engine: string }> {
  const cfg = await getSearchConfig();
  const q = encodeURIComponent(query);
  switch (cfg.engine) {
    case "searxng": {
      const base = (cfg.searxngUrl || "").trim().replace(/\/+$/, "");
      if (base) return { url: `${base}/search?q=${q}`, engine: "searxng" };
      return { url: `https://duckduckgo.com/?q=${q}`, engine: "duckduckgo" };
    }
    case "brave":
      return { url: `https://search.brave.com/search?q=${q}`, engine: "brave" };
    case "tavily":
    case "mcp":
    case "duckduckgo":
    default:
      return { url: `https://duckduckgo.com/?q=${q}`, engine: "duckduckgo" };
  }
}

export async function searchHomeUrl(): Promise<string> {
  const cfg = await getSearchConfig();
  if (cfg.engine === "searxng") {
    const base = (cfg.searxngUrl || "").trim().replace(/\/+$/, "");
    if (base) return base;
  }
  if (cfg.engine === "brave") return "https://search.brave.com";
  return "https://duckduckgo.com";
}

function normalizeUrl(input: string): string | null {
  const t = input.trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) return t;
  if (/^[\w-]+(\.[\w-]+)+([/?#].*)?$/i.test(t) && !t.includes(" ")) return `https://${t}`;
  return null;
}

/* ------------------------------------------------------------------ */
/* Element-at-point & page introspection (for recordings)              */
/* ------------------------------------------------------------------ */

/** Describe the element at a viewport point (click context for recordings).
 *  NOTE: passed as a REAL function with ONE object argument — Playwright
 *  strings are evaluated as arg-less expressions, and multi-arg functions
 *  are rejected ("wrap them in an object"). */
const elementAtPointFn = (pt: { x: number; y: number }) => {
  const { x, y } = pt;
  const MAX_TEXT = 90;
  const clean = (s: unknown) =>
    typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT) : "";
  const desc = (el: Element | null): BrowserElementInfo | null => {
    if (!el || !(el as HTMLElement).tagName) return null;
    const h = el as HTMLElement & {
      id?: string;
      className?: string | SVGAnimatedString;
      innerText?: string;
      textContent?: string | null;
      getAttribute?: (n: string) => string | null;
    };
    const info: BrowserElementInfo = { tag: h.tagName.toLowerCase() };
    if (h.id) info.id = h.id;
    if (typeof h.className === "string" && h.className.trim())
      info.classes = h.className.trim().split(/\s+/).slice(0, 6).join(".");
    if (h.getAttribute) {
      const aria = h.getAttribute("aria-label");
      if (aria) info.ariaLabel = clean(aria);
      const role = h.getAttribute("role");
      if (role) info.role = role;
      const name = h.getAttribute("name");
      if (name) info.name = name;
      const ph = h.getAttribute("placeholder");
      if (ph) info.placeholder = clean(ph);
    }
    const tag = info.tag;
    if (tag === "input" || tag === "textarea" || tag === "select") {
      info.inputType = h.getAttribute?.("type") || (tag === "textarea" ? "textarea" : "text");
    }
    const href = h.getAttribute?.("href");
    if (href) info.href = href.slice(0, 160);
    if (!info.ariaLabel && !info.text) {
      const txt = clean(h.innerText || h.textContent || "");
      if (txt) info.text = txt;
    }
    return info;
  };
  const stack = document.elementsFromPoint(x, y) || [];
  const top = stack.find((el) => el && (el as HTMLElement).tagName);
  const info = desc(top ?? null);
  // Best-effort shadow-DOM pierce: forced-open roots tracked by the init
  // script; surface the shadow text when the host hides the target.
  const host = top as (Element & { shadowRoot?: ShadowRoot | null }) | undefined;
  if (host?.shadowRoot) {
    const innerTxt = (host.shadowRoot.textContent || "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
    if (innerTxt && !info?.text && !info?.ariaLabel) info!.text = innerTxt;
  }
  return info;
};

async function elementAtPoint(page: RbPage, x: number, y: number): Promise<BrowserElementInfo | null> {
  try {
    return await withTimeout(
      page.evaluate<BrowserElementInfo | null>(elementAtPointFn, { x, y }),
      OP_TIMEOUT_MS.evaluate,
      null
    );
  } catch {
    return null;
  }
}

async function activeElementSecret(page: RbPage): Promise<boolean> {
  // Is the focused element a password input? → typed text must be redacted.
  try {
    return await withTimeout(
      page.evaluate<boolean>(() => {
        const el = document.activeElement as HTMLElement | null;
        return !!(
          el &&
          el.tagName === "INPUT" &&
          (el.getAttribute("type") || "").toLowerCase() === "password"
        );
      }),
      OP_TIMEOUT_MS.evaluate,
      false
    );
  } catch {
    return false;
  }
}

async function pageMeta(page: RbPage): Promise<{ url: string; title: string }> {
  const url = page.url() || "";
  const title = await withTimeout(page.title(), OP_TIMEOUT_MS.title, "");
  return { url, title };
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

export function liveBrowserState(): LiveBrowserState {
  const s = sess();
  s.lastAt = Date.now(); // a state read is proof somebody is watching
  return {
    available: browserAvailable(),
    running: !!(s.page && s.browser && !s.closing),
    starting: s.starting,
    url: s.page ? s.page.url() : "",
    title: "",
    canBack: s.navCount > 1,
    canForward: s.canForward,
    version: s.version,
    shotVersion: s.shotVersion,
    recording: s.recording,
    recordedEvents: s.recordingEvents.length,
    replay: s.replay,
    lastReplay: s.lastReplay,
    viewport: VIEWPORT,
    ...(s.lastError ? { lastError: s.lastError } : {}),
  };
}

/** Same, with the live page title (3s-bounded read — used by GET routes). */
export async function liveBrowserStateWithTitle(): Promise<LiveBrowserState> {
  const st = liveBrowserState();
  const s = sess();
  if (s.page) {
    try {
      st.title = await withTimeout(s.page.title(), OP_TIMEOUT_MS.title, "");
    } catch {
      st.title = "";
    }
  }
  return st;
}

/* ------------------------------------------------------------------ */
/* Screenshot                                                           */
/* ------------------------------------------------------------------ */

/**
 * Capture a frame NOW — the caller must ALREADY hold the action queue
 * (never goes through the queue again: a queued action awaiting its own
 * queue slot is a permanent deadlock — the freeze-class bug this app must
 * never regress to).
 */
async function captureNow(): Promise<void> {
  const s = sess();
  if (!s.page) return;
  try {
    const buf = await withTimeout(
      s.page.screenshot({ type: "jpeg", quality: 72 }),
      OP_TIMEOUT_MS.screenshot,
      null
    );
    if (buf && buf.length) {
      s.shot = buf;
      s.shotVersion = s.version;
    }
  } catch {
    /* keep the previous shot — the client keeps rendering it */
  }
}

/** Capture (or serve the current) frame through the action queue. */
export async function liveScreenshot(): Promise<{ buf: Buffer | null; version: number }> {
  const s = sess();
  s.lastAt = Date.now();
  return queue(async () => {
    await captureNow();
    return { buf: s.shot, version: s.shotVersion };
  });
}

/* ------------------------------------------------------------------ */
/* Actions                                                              */
/* ------------------------------------------------------------------ */

export interface BrowserActionResult {
  state: LiveBrowserState;
  element?: BrowserElementInfo | null;
}

async function settle(ms: number) {
  await sleep(Math.min(ms, 1_200));
}

export async function browserNavigate(input: string): Promise<BrowserActionResult> {
  const started = Date.now();
  return queue(async () => {
    const s = sess();
    const url = normalizeUrl(input);
    let target = url;
    let query: string | undefined;
    if (!target) {
      const search = await searchUrlFor(input);
      target = search.url;
      query = input.trim();
    }
    const page = await ensureSession();
    if (!page) return { state: await liveBrowserStateWithTitle() };
    try {
      await withTimeout(
        page.goto(target, { waitUntil: "domcontentloaded", timeout: OP_TIMEOUT_MS.goto }),
        OP_TIMEOUT_MS.goto + 2_000,
        null
      );
      await settle(700);
      // navCount is bumped by the framenavigated listener; a fresh top-level
      // navigation kills any forward history.
      s.canForward = false;
      s.lastError = undefined;
    } catch (err) {
      s.lastError = `Could not load ${target}: ${err instanceof Error ? err.message : "navigation failed"}`;
    }
    bump(s);
    s.lastActionAt = Date.now();
    s.lastActionMs = Date.now() - started;
    const meta = await pageMeta(page);
    record(s, {
      kind: url ? "navigate" : "search",
      url: meta.url,
      title: meta.title,
      ...(url ? {} : { query }),
      text: url ?? query,
    });
    await captureNow();
    return { state: await liveBrowserStateWithTitle() };
  });
}

export async function browserClick(x: number, y: number): Promise<BrowserActionResult> {
  const started = Date.now();
  return queue(async () => {
    const s = sess();
    const page = await ensureSession();
    if (!page) return { state: await liveBrowserStateWithTitle() };
    const element = await elementAtPoint(page, x, y);
    try {
      await withTimeout(page.mouse.click(x, y), OP_TIMEOUT_MS.action, null);
      s.lastError = undefined;
    } catch (err) {
      s.lastError = `Click failed: ${err instanceof Error ? err.message : "unknown"}`;
    }
    await settle(600);
    bump(s);
    s.lastActionAt = Date.now();
    s.lastActionMs = Date.now() - started;
    const meta = await pageMeta(page);
    record(s, {
      kind: "click",
      url: meta.url,
      title: meta.title,
      x,
      y,
      ...(element ? { element } : {}),
    });
    await captureNow();
    return { state: await liveBrowserStateWithTitle(), element };
  });
}

export async function browserType(text: string): Promise<BrowserActionResult> {
  const started = Date.now();
  return queue(async () => {
    const s = sess();
    const page = await ensureSession();
    if (!page) return { state: await liveBrowserStateWithTitle() };
    const secret = await activeElementSecret(page);
    try {
      await withTimeout(page.keyboard.insertText(text), OP_TIMEOUT_MS.action, null);
      s.lastError = undefined;
    } catch (err) {
      s.lastError = `Typing failed: ${err instanceof Error ? err.message : "unknown"}`;
    }
    await settle(280);
    bump(s);
    s.lastActionAt = Date.now();
    s.lastActionMs = Date.now() - started;
    record(s, {
      kind: "type",
      url: page.url(),
      text: secret ? "(redacted password)" : text,
    });
    await captureNow();
    return { state: await liveBrowserStateWithTitle() };
  });
}

export async function browserPress(key: string): Promise<BrowserActionResult> {
  const started = Date.now();
  return queue(async () => {
    const s = sess();
    const page = await ensureSession();
    if (!page) return { state: await liveBrowserStateWithTitle() };
    const secret = await activeElementSecret(page);
    try {
      await withTimeout(page.keyboard.press(key), OP_TIMEOUT_MS.action, null);
      s.lastError = undefined;
    } catch (err) {
      s.lastError = `Key press failed: ${err instanceof Error ? err.message : "unknown"}`;
    }
    await settle(320);
    bump(s);
    s.lastActionAt = Date.now();
    s.lastActionMs = Date.now() - started;
    record(s, {
      kind: "press",
      url: page.url(),
      key,
      ...(secret ? { text: "(redacted input)" } : {}),
    });
    await captureNow();
    return { state: await liveBrowserStateWithTitle() };
  });
}

export async function browserScroll(dx: number, dy: number): Promise<BrowserActionResult> {
  const started = Date.now();
  return queue(async () => {
    const s = sess();
    const page = await ensureSession();
    if (!page) return { state: await liveBrowserStateWithTitle() };
    try {
      await withTimeout(page.mouse.wheel(dx, dy), OP_TIMEOUT_MS.action, null);
      s.lastError = undefined;
    } catch (err) {
      s.lastError = `Scroll failed: ${err instanceof Error ? err.message : "unknown"}`;
    }
    await settle(220);
    bump(s);
    s.lastActionAt = Date.now();
    s.lastActionMs = Date.now() - started;
    record(s, {
      kind: "scroll",
      url: page.url(),
      dx,
      dy,
    });
    await captureNow();
    return { state: await liveBrowserStateWithTitle() };
  });
}

export async function browserHistory(dir: "back" | "forward"): Promise<BrowserActionResult> {
  const started = Date.now();
  return queue(async () => {
    const s = sess();
    const page = await ensureSession();
    if (!page) return { state: await liveBrowserStateWithTitle() };
    try {
      await withTimeout(
        dir === "back" ? page.goBack({ timeout: OP_TIMEOUT_MS.goto }) : page.goForward({ timeout: OP_TIMEOUT_MS.goto }),
        OP_TIMEOUT_MS.goto + 2_000,
        null
      );
      if (dir === "back") s.canForward = true;
      s.lastError = undefined;
    } catch (err) {
      s.lastError = `Could not go ${dir}: ${err instanceof Error ? err.message : "unknown"}`;
    }
    await settle(600);
    bump(s);
    s.lastActionAt = Date.now();
    s.lastActionMs = Date.now() - started;
    const meta = await pageMeta(page);
    record(s, { kind: dir, url: meta.url, title: meta.title });
    await captureNow();
    return { state: await liveBrowserStateWithTitle() };
  });
}

export async function browserReload(): Promise<BrowserActionResult> {
  const started = Date.now();
  return queue(async () => {
    const s = sess();
    const page = await ensureSession();
    if (!page) return { state: await liveBrowserStateWithTitle() };
    try {
      await withTimeout(page.reload({ timeout: OP_TIMEOUT_MS.goto, waitUntil: "domcontentloaded" }), OP_TIMEOUT_MS.goto + 2_000, null);
      s.lastError = undefined;
    } catch (err) {
      s.lastError = `Reload failed: ${err instanceof Error ? err.message : "unknown"}`;
    }
    await settle(700);
    bump(s);
    s.lastActionAt = Date.now();
    s.lastActionMs = Date.now() - started;
    const meta = await pageMeta(page);
    record(s, { kind: "reload", url: meta.url, title: meta.title });
    await captureNow();
    return { state: await liveBrowserStateWithTitle() };
  });
}

export async function browserHome(): Promise<BrowserActionResult> {
  const home = await searchHomeUrl();
  return browserNavigate(home);
}

/* ------------------------------------------------------------------ */
/* Recording ("AI learning")                                           */
/* ------------------------------------------------------------------ */

export function recordingStatus() {
  const s = sess();
  return {
    on: s.recording,
    events: s.recordingEvents.length,
    startedAt: s.recordingStartedAt,
    recording: s.recordingEvents.slice(-500),
  };
}

export function setRecording(on: boolean): { on: boolean; events: number } {
  const s = sess();
  s.recording = on;
  if (on) {
    s.recordingStartedAt = Date.now();
    // A fresh start clears any stale (un-learned) trace.
    s.recordingEvents = [];
  }
  bump(s);
  return { on: s.recording, events: s.recordingEvents.length };
}

export function discardRecording(): { events: number } {
  const s = sess();
  const had = s.recordingEvents.length;
  s.recording = false; // a discarded recording is also stopped
  s.recordingEvents = [];
  s.recordingStartedAt = null;
  bump(s);
  return { events: had };
}

/* ------------------------------------------------------------------ */
/* Learning — turn a recording into a reusable skill                    */
/* ------------------------------------------------------------------ */

export interface LearnedSkillResult {
  ok: boolean;
  skillId?: string;
  skillName?: string;
  via: "llm" | "trace-fallback";
  error?: string;
}

function traceDigest(events: BrowserRecordEvent[]): string {
  const lines: string[] = [];
  let lastUrl = "";
  for (const ev of events) {
    const at = new Date(ev.t).toISOString().slice(11, 19);
    switch (ev.kind) {
      case "navigate":
        lines.push(`- [${at}] NAVIGATE to ${ev.url}`);
        break;
      case "search":
        lines.push(`- [${at}] SEARCH "${ev.query}" → ${ev.url}`);
        break;
      case "click": {
        const el = ev.element;
        const where = el
          ? `${el.tag}${el.id ? `#${el.id}` : ""}${el.classes ? `.${el.classes.split(" ").join(".")}` : ""}${
              el.ariaLabel ? ` (aria="${el.ariaLabel}")` : el.text ? ` text="${el.text}"` : ""
            }`
          : "page";
        lines.push(`- [${at}] CLICK at (${ev.x}, ${ev.y}) on ${where} — page: ${ev.url} "${ev.title ?? ""}"`);
        break;
      }
      case "type":
        lines.push(`- [${at}] TYPE ${ev.text === "(redacted password)" ? "(redacted password)" : `"${ev.text}"`} on ${ev.url}`);
        break;
      case "press":
        lines.push(`- [${at}] PRESS ${ev.key} on ${ev.url}`);
        break;
      case "scroll":
        lines.push(`- [${at}] SCROLL dx=${ev.dx} dy=${ev.dy} on ${ev.url}`);
        break;
      case "back":
      case "forward":
      case "reload":
        lines.push(`- [${at}] ${ev.kind.toUpperCase()} on ${ev.url}`);
        break;
      case "truncated":
        lines.push(`- (recording truncated — oldest steps dropped)`);
        break;
    }
    if (ev.url) lastUrl = ev.url;
  }
  return lines.join("\n") || "(empty recording)";
}

function fallbackInstructions(events: BrowserRecordEvent[]): string {
  const steps: string[] = [];
  let n = 0;
  for (const ev of events) {
    n += 1;
    switch (ev.kind) {
      case "navigate":
        steps.push(`${n}. Open ${ev.url}`);
        break;
      case "search":
        steps.push(`${n}. Search for "${ev.query}" on the search engine`);
        break;
      case "click": {
        const el = ev.element;
        const what = el
          ? `the ${el.tag}${el.ariaLabel ? ` "${el.ariaLabel}"` : el.text ? ` "${el.text}"` : el.id ? ` #${el.id}` : ""} element`
          : `position (${ev.x}, ${ev.y})`;
        steps.push(`${n}. Click ${what} on ${ev.url}`);
        break;
      }
      case "type":
        steps.push(`${n}. Type ${ev.text === "(redacted password)" ? "the password (redacted)" : `"${ev.text}"`}`);
        break;
      case "press":
        steps.push(`${n}. Press ${ev.key}`);
        break;
      case "scroll":
        steps.push(`${n}. Scroll ${ev.dy && ev.dy > 0 ? "down" : "up"}`);
        break;
      case "back":
        steps.push(`${n}. Go back`);
        break;
      case "forward":
        steps.push(`${n}. Go forward`);
        break;
      case "reload":
        steps.push(`${n}. Reload the page`);
        break;
      default:
        break;
    }
  }
  return steps.length
    ? `A browsing workflow learned from a recorded session:\n\n${steps.join("\n")}`
    : "(empty recording)";
}

export async function learnRecording(userName?: string): Promise<LearnedSkillResult> {
  const s = sess();
  const events = [...s.recordingEvents];
  if (!events.length) return { ok: false, via: "trace-fallback", error: "Nothing recorded yet — browse with AI learning ON first." };
  s.recording = false;
  s.recordingEvents = [];
  s.recordingStartedAt = null;
  bump(s);

  // Ask the model to generalize the raw trace into a reusable skill.
  let name = userName?.trim() || "";
  let description = "";
  let instructions = "";
  let via: "llm" | "trace-fallback" = "trace-fallback";
  try {
    const out = await llmComplete(
      [
        {
          role: "user",
          content: `You are given a RECORDING of a user's browsing session in Miraje's internal browser (every click lists the element it landed on, typed text, keys, scrolls). Turn it into a reusable, generalized BROWSING SKILL — a step-by-step guide another operator (or an AI) could follow to replicate the SAME workflow (sign in, download a report, fill a form, ...). Generalize page-specific details into intent ("click the 'Sign in' button", "type the email address", keep exact URLs when they matter). NEVER include real passwords (the recording redacts them as "(redacted password)").

RECORDING (viewport ${VIEWPORT.width}x${VIEWPORT.height}):
${traceDigest(events)}

Answer with ONLY valid JSON, no markdown fence:
{"name": "short memorable name (2-4 words)", "description": "one line — what this workflow does", "instructions": "markdown step-by-step instructions, numbered, generalized so it can be replicated on the same site"}`,
        },
      ],
      { thinking: false }
    );
    const m = out.match(/\{[\s\S]*\}/);
    if (m) {
      const parsed = JSON.parse(m[0]) as { name?: string; description?: string; instructions?: string };
      if (parsed.name || parsed.instructions) {
        name = name || (parsed.name || "").trim().slice(0, 48);
        description = (parsed.description || "").trim().slice(0, 200);
        instructions = (parsed.instructions || "").trim();
        if (instructions.length > 30) via = "llm";
      }
    }
  } catch {
    /* fall through to the deterministic trace */
  }
  if (!instructions) instructions = fallbackInstructions(events);
  if (!name) name = `learned-browsing-${new Date().toISOString().slice(5, 16).replace(/[-:T]/g, "")}`;
  if (!description) description = `Browsing workflow learned from a recorded session (${events.length} steps).`;

  // Persist: skills/<slug>/skill.md (+ frontmatter source: learned) + recording.json
  try {
    ensureWorkspace();
    const slugBase = name
      .toLowerCase()
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 48) || "learned-browsing";
    let slug = slugBase;
    let i = 2;
    while (fs.existsSync(path.join(skillsDir(), slug))) slug = `${slugBase}-${i++}`;
    const dir = path.join(skillsDir(), slug);
    fs.mkdirSync(dir, { recursive: true });
    const doc =
      `---\nname: ${name}\ndescription: ${description}\nsource: learned\n---\n\n` +
      `# ${name} — learned browsing workflow\n\n` +
      `${instructions}\n\n` +
      `## Replaying this skill\n\n` +
      `This workflow was recorded live in the **Browser** section. It can be replicated automatically:\n` +
      `- in Miraje: **Browser → Learned skills → Replay** (watch it run live)\n` +
      `- by the AI: call \`browser_replay\` with \`"id": "${slug}"\`\n\n` +
      `The exact recorded steps (machine-readable, used by the replayer) are in \`recording.json\`.`;
    fs.writeFileSync(path.join(dir, "skill.md"), doc, "utf-8");
    fs.writeFileSync(
      path.join(dir, "recording.json"),
      JSON.stringify(
        {
          version: 1,
          recordedAt: new Date().toISOString(),
          viewport: VIEWPORT,
          userAgent: FIREFOX_UA,
          events,
        },
        null,
        1
      ),
      "utf-8"
    );
    return { ok: true, skillId: slug, skillName: name, via };
  } catch (err) {
    return { ok: false, via, error: err instanceof Error ? err.message : "Could not save the skill" };
  }
}

/* ------------------------------------------------------------------ */
/* Replay — replicate a learned skill in the live browser              */
/* ------------------------------------------------------------------ */

function readRecordingFor(skillId: string): BrowserRecordEvent[] | null {
  try {
    const dir = path.join(skillsDir(), skillId);
    const raw = fs.readFileSync(path.join(dir, "recording.json"), "utf-8");
    const parsed = JSON.parse(raw) as { events?: BrowserRecordEvent[] };
    return Array.isArray(parsed.events) ? parsed.events.slice(0, REPLAY_MAX_STEPS) : null;
  } catch {
    return null;
  }
}

export async function startReplay(skillId: string): Promise<{ ok: boolean; started?: boolean; error?: string }> {
  const s = sess();
  if (s.replay?.active) return { ok: false, error: "A replay is already running — let it finish first." };
  const events = readRecordingFor(skillId);
  if (!events || !events.length) {
    return { ok: false, error: `Skill "${skillId}" has no browser recording to replay.` };
  }
  const page = await ensureSession();
  if (!page) return { ok: false, error: s.lastError || "Could not start the live browser." };

  s.replay = { active: true, skill: skillId, step: 0, total: events.length };
  bump(s);
  const started = Date.now();

  // Replay runs OUTSIDE the queue and every step goes through the SAME
  // action functions a user click uses — one battle-tested, queued,
  // timeout-bounded code path. Recording is suppressed while it runs.
  const done = (async (): Promise<LastReplay> => {
    let ok = true;
    let error: string | undefined;
    const st = sess();
    st.suppressRecord = true;
    try {
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (Date.now() - started > REPLAY_DEADLINE_MS) {
          ok = false;
          error = "Replay hit its time limit and was stopped.";
          break;
        }
        const cur = sess();
        if (!cur.replay?.active) break; // user closed the browser / aborted
        cur.replay.step = i + 1;
        bump(cur);
        switch (ev.kind) {
          case "navigate":
          case "search":
            if (ev.url) await browserNavigate(ev.url);
            break;
          case "click":
            if (typeof ev.x === "number" && typeof ev.y === "number") await browserClick(ev.x, ev.y);
            break;
          case "type":
            if (ev.text && ev.text !== "(redacted password)") await browserType(ev.text);
            break;
          case "press":
            if (ev.key) await browserPress(ev.key);
            break;
          case "scroll":
            await browserScroll(ev.dx ?? 0, ev.dy ?? 0);
            break;
          case "back":
            await browserHistory("back");
            break;
          case "forward":
            await browserHistory("forward");
            break;
          case "reload":
            await browserReload();
            break;
          default:
            break;
        }
      }
    } catch (err) {
      ok = false;
      error = err instanceof Error ? err.message : "replay failed";
    } finally {
      sess().suppressRecord = false;
    }
    const st2 = sess();
    const last: LastReplay = {
      skill: skillId,
      ok,
      steps: st2.replay?.step ?? 0,
      at: Date.now(),
      ...(error ? { error } : {}),
    };
    st2.replay = null;
    st2.lastReplay = last;
    bump(st2);
    return last;
  })();

  s.replayDone = done;
  done.catch(() => {});
  return { ok: true, started: true };
}

/** Await an in-flight replay (used by the agent tool). */
export async function awaitReplay(timeoutMs = REPLAY_DEADLINE_MS + 10_000): Promise<LastReplay | null> {
  const s = sess();
  if (!s.replayDone) return s.lastReplay;
  return withTimeout(s.replayDone, timeoutMs, s.lastReplay);
}
