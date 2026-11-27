import crypto from "node:crypto";

/**
 * Anubis anti-bot wall bypass ("Making sure you're not a bot!").
 *
 * Anubis (https://github.com/TecharoHQ/anubis) protects sites like Codeberg
 * and many Gitea/GitLab instances — including hosts that serve 3D models
 * (.blend/.stl). It serves a JavaScript proof-of-work challenge; without a
 * browser the download never happens and the user gets a useless HTML page.
 *
 * This module solves the challenge server-side (protocol verified against
 * Anubis v1.27):
 *   1. GET the URL → challenge page embeds
 *      <script id="anubis_challenge" type="application/json">
 *        {"rules":{"difficulty":N,"algorithm":"fast"},
 *         "challenge":{"id":"<uuid/jwt>","randomData":"<hex>"}}
 *      (older 1.6–1.26 deployments instead expose the make-challenge API)
 *   2. find nonce where sha256_hex(randomData + nonce) starts with N zeros
 *   3. GET /.within.website/x/cmd/anubis/api/pass-challenge
 *        ?id&response=<hash>&nonce&redir=<url>&elapsedTime=<ms>
 *      — MUST echo the challenge page's cookies (anubis-cookie-verification)
 *        and the SAME User-Agent, or Anubis reports "cookies disabled"
 *   4. the 302 response sets the *-anubis-auth JWT cookie → replay it on the
 *      real request and the wall is gone.
 */

const ANUBIS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const FETCH_TIMEOUT_MS = 25_000;
const MAX_HTML_BYTES = 1_500_000;
const POW_TIME_BUDGET_MS = 30_000;
/** Cache solved auth cookies per origin so follow-up downloads skip the PoW. */
const COOKIE_TTL_MS = 6 * 60 * 60 * 1000;

export interface AnubisSolveResult {
  ok: boolean;
  /** Cookie header value to send with subsequent requests (auth + verification). */
  cookie?: string;
  difficulty?: number;
  solveMs?: number;
  /** Anubis page was detected but the challenge could not be passed. */
  reason?: "denied" | "no-challenge" | "pow-failed" | "pass-failed" | "no-auth-cookie";
  detail?: string;
  /** Set when the wall is a different one (e.g. Cloudflare) we cannot solve. */
  otherWall?: "cloudflare";
}

interface ChallengeInfo {
  seed: string;
  difficulty: number;
  id?: string;
  basePrefix: string;
}

/* ------------------------------ detection --------------------------------- */

export function looksLikeAnubis(html: string): boolean {
  // Strong markers — only present on actual Anubis challenge pages.
  if (html.toLowerCase().includes("within.website")) return true;
  if (/<[^>]+id\s*=\s*["']?anubis_/i.test(html)) return true;
  // Old versions inline the challenge seed in a script tag — unambiguous.
  if (/const\s+challenge\s*=\s*["'][A-Za-z0-9_\-+/=.]{16,}["']/i.test(html)) return true;
  // Weak heuristic — pages that merely MENTION Anubis (e.g. the Wikipedia
  // article about anti-bot countermeasures) must not count. Real challenge
  // pages are tiny shells carrying the wall's UI phrases.
  const h = html.slice(0, 300_000).toLowerCase();
  if (!h.includes("anubis")) return false;
  if (h.length > 100_000) return false; // actual challenge shells are a few KB
  return /(making sure you('| a)re not a (bot|robot)|oh noes|anubis is checking)/.test(h);
}

/** Cloudflare's managed challenge ("Just a moment...") — different wall, no bypass. */
export function looksLikeCloudflare(html: string): boolean {
  const h = html.slice(0, 200_000).toLowerCase();
  return h.includes("just a moment") || h.includes("cf-mitigated") || h.includes("challenge-platform");
}

function parseBasePrefix(html: string): string {
  const m = html.match(/<script[^>]*id="anubis_base_prefix"[^>]*>([\s\S]*?)<\/script>/i);
  if (m) {
    try {
      const v = JSON.parse(m[1].trim());
      if (typeof v === "string") return v;
    } catch {
      /* tolerate */
    }
  }
  return "";
}

/** Extract the challenge from the page HTML (v1.27 embedded style, or pre-1.6 inline). */
function parseChallengeFromHtml(html: string): ChallengeInfo | null {
  const m = html.match(/<script[^>]*id="anubis_challenge"[^>]*>([\s\S]*?)<\/script>/i);
  if (m) {
    try {
      const j = JSON.parse(m[1].trim());
      const rules = j?.rules ?? j?.challenge?.rules ?? {};
      const challenge = j?.challenge ?? {};
      const seed =
        challenge.randomData ?? challenge.challenge ?? (typeof challenge === "string" ? challenge : "");
      const id = challenge.id ?? j?.id;
      if (seed && typeof seed === "string") {
        return {
          seed,
          difficulty: Math.max(0, Math.min(8, Number(rules.difficulty ?? 4) || 0)),
          id: id ? String(id) : undefined,
          basePrefix: parseBasePrefix(html),
        };
      }
    } catch {
      /* fall through to legacy parsing */
    }
  }
  // Pre-1.6 style: inline `const challenge = "…"` (+ optional difficulty).
  const legacy = html.match(/const\s+challenge\s*=\s*["']([A-Za-z0-9_\-+/=.]{16,})["']/i);
  if (legacy) {
    const diff =
      html.match(/const\s+difficulty\s*=\s*(\d+)/i) ?? html.match(/"difficulty"\s*:\s*(\d+)/);
    return {
      seed: legacy[1],
      difficulty: Math.max(0, Math.min(8, Number(diff?.[1] ?? 4) || 0)),
      id: undefined,
      basePrefix: parseBasePrefix(html),
    };
  }
  return null;
}

/* ------------------------------ cookie jar -------------------------------- */

function setCookiesOf(res: Response): string[] {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  const one = res.headers.get("set-cookie");
  return one ? [one] : [];
}

function mergeSetCookies(jar: Record<string, string>, res: Response): void {
  for (const c of setCookiesOf(res)) {
    const first = c.split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (val) jar[name] = val;
    else delete jar[name];
  }
}

function jarHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/* ------------------------------ proof of work ----------------------------- */

async function solvePow(
  seed: string,
  difficulty: number
): Promise<{ nonce: number; hash: string; ms: number }> {
  const started = Date.now();
  const prefix = "0".repeat(difficulty);
  let nonce = 0;
  for (;;) {
    for (let i = 0; i < 100_000; i++, nonce++) {
      const hash = crypto.createHash("sha256").update(seed + nonce).digest("hex");
      if (hash.startsWith(prefix)) return { nonce, hash, ms: Date.now() - started };
    }
    if (Date.now() - started > POW_TIME_BUDGET_MS) {
      throw new Error(
        `proof-of-work took too long (difficulty ${difficulty}) — the site raised its difficulty too high to bypass automatically`
      );
    }
    // Yield to the event loop so the server stays responsive while crunching.
    await new Promise((r) => setImmediate(r));
  }
}

/* ------------------------------ per-origin cache -------------------------- */

const g = globalThis as typeof globalThis & {
  __anubisCookieCache?: Map<string, { cookie: string; exp: number; difficulty?: number }>;
};
g.__anubisCookieCache ??= new Map();

function cacheGet(origin: string): { cookie: string; difficulty?: number } | null {
  const hit = g.__anubisCookieCache!.get(origin);
  if (hit && hit.exp > Date.now()) return { cookie: hit.cookie, difficulty: hit.difficulty };
  if (hit) g.__anubisCookieCache!.delete(origin);
  return null;
}

function cacheSet(origin: string, cookie: string, difficulty?: number): void {
  g.__anubisCookieCache!.set(origin, { cookie, exp: Date.now() + COOKIE_TTL_MS, difficulty });
}

export function anubisCookieFor(origin: string): string | null {
  return cacheGet(origin)?.cookie ?? null;
}

export function anubisCacheStore(origin: string, cookie: string): void {
  cacheSet(origin, cookie);
}

/* ------------------------------ the solver -------------------------------- */

function baseHeaders(referer?: string): Record<string, string> {
  const h: Record<string, string> = {
    "User-Agent": ANUBIS_UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };
  if (referer) h.Referer = referer;
  return h;
}

async function readBounded(res: Response): Promise<string> {
  const buf = await res.arrayBuffer();
  const slice = buf.byteLength > MAX_HTML_BYTES ? buf.slice(0, MAX_HTML_BYTES) : buf;
  return new TextDecoder("utf-8", { fatal: false }).decode(slice);
}

/**
 * Run the full Anubis flow for `url` and return the auth cookie header value.
 * Safe to call even when the site has NO Anubis wall — then reason="no-challenge"
 * is only reported when the wall was positively detected but not passed; a
 * clean response returns ok=false with reason undefined… so prefer checking
 * `cookie` presence. (Kept explicit for the caller's error reporting.)
 */
export async function solveAnubisCookies(
  url: string,
  referer?: string
): Promise<AnubisSolveResult> {
  const cached = cacheGet(new URL(url).origin);
  if (cached) return { ok: true, cookie: cached.cookie, difficulty: cached.difficulty };

  for (let round = 0; round < 2; round++) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: baseHeaders(referer),
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      return {
        ok: false,
        reason: "no-challenge",
        detail: `could not reach ${url}: ${err instanceof Error ? err.message : err}`,
      };
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("html") && res.ok) {
      // Direct non-HTML answer — no wall in play.
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: "no-challenge", detail: "target did not serve a challenge page" };
    }

    const html = await readBounded(res).catch(() => "");
    if (!looksLikeAnubis(html)) {
      if (looksLikeCloudflare(html)) {
        return {
          ok: false,
          reason: "denied",
          otherWall: "cloudflare",
          detail: "the site uses a Cloudflare challenge (\"Just a moment…\"), which cannot be bypassed by a proof-of-work solver",
        };
      }
      return { ok: false, reason: "no-challenge", detail: "no Anubis markers on the page" };
    }

    const challenge = parseChallengeFromHtml(html);
    if (!challenge) {
      return {
        ok: false,
        reason: html.includes("Access Denied") || html.includes("error code") ? "denied" : "no-challenge",
        detail:
          "an Anubis page was detected but it carries no solvable challenge " +
          "(the site denies this client outright — its policy blocklists datacenter IPs or unknown bots)",
      };
    }

    try {
      const { nonce, hash, ms } = await solvePow(challenge.seed, challenge.difficulty);
      const base = new URL(url);
      const prefix = challenge.basePrefix ?? "";
      const pc = new URL(`${base.origin}${prefix}/.within.website/x/cmd/anubis/api/pass-challenge`);
      pc.searchParams.set("response", hash);
      pc.searchParams.set("nonce", String(nonce));
      pc.searchParams.set("redir", url);
      pc.searchParams.set("elapsedTime", String(Math.max(ms, 50)));
      if (challenge.id) pc.searchParams.set("id", challenge.id);
      else pc.searchParams.set("challenge", challenge.seed);

      const jar: Record<string, string> = {};
      // The challenge response itself set the verification cookie — replay it.
      mergeSetCookies(jar, res);

      const pcRes = await fetch(pc, {
        headers: { ...baseHeaders(referer), Cookie: jarHeader(jar) },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      mergeSetCookies(jar, pcRes);
      const errText = pcRes.status >= 400 ? (await readBounded(pcRes).catch(() => "")).slice(0, 300) : "";
      await pcRes.body?.cancel().catch(() => {});

      const auth = Object.keys(jar).find(
        (k) => k.toLowerCase().includes("anubis") && k.toLowerCase().includes("auth") && jar[k]
      );
      if (auth && jar[auth]) {
        const cookie = jarHeader(jar);
        cacheSet(base.origin, cookie, challenge.difficulty);
        return { ok: true, cookie, difficulty: challenge.difficulty, solveMs: ms };
      }

      if (round === 0) {
        // One retry with a fresh challenge (handles rotated/too-fast rejections).
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      return {
        ok: false,
        reason: "pass-failed",
        detail: `pass-challenge answered HTTP ${pcRes.status} without an auth cookie${errText ? `: ${errText}` : ""}`,
      };
    } catch (err) {
      return {
        ok: false,
        reason: "pow-failed",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { ok: false, reason: "pass-failed", detail: "challenge could not be passed after retries" };
}

/**
 * Fetch a URL, transparently passing the Anubis wall when one is detected.
 * Used by webfetch/read paths: returns the final (post-wall) response.
 */
export async function fetchWithAnubis(
  url: string,
  opts: { referer?: string; timeoutMs?: number; headers?: Record<string, string> } = {}
): Promise<{ res: Response; bypassed: boolean; note?: string; otherWall?: "cloudflare" }> {
  const headers = { ...baseHeaders(opts.referer), ...(opts.headers ?? {}) };
  const res = await fetch(url, {
    headers,
    redirect: "follow",
    signal: AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS),
  });
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("html")) return { res, bypassed: false };

  const html = await readBounded(res).catch(() => "");
  if (!looksLikeAnubis(html)) {
    // Rebuild the response from the buffered body so the caller can read it.
    const clean = new Headers(res.headers);
    clean.delete("content-encoding");
    clean.delete("content-length");
    clean.delete("transfer-encoding");
    return {
      res: new Response(html, { status: res.status, statusText: res.statusText, headers: clean }),
      bypassed: false,
    };
  }

  const solved = await solveAnubisCookies(url, opts.referer);
  if (!solved.ok || !solved.cookie) {
    return {
      res: new Response(html, { status: res.status, statusText: res.statusText, headers: res.headers }),
      bypassed: false,
      note: `Anubis wall detected but the bypass failed (${solved.reason ?? "unknown"}): ${solved.detail ?? ""}`,
      otherWall: solved.otherWall,
    };
  }
  const res2 = await fetch(url, {
    headers: { ...headers, Cookie: solved.cookie },
    redirect: "follow",
    signal: AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS),
  });
  return {
    res: res2,
    bypassed: true,
    note: solved.difficulty !== undefined ? `Anubis wall bypassed (difficulty ${solved.difficulty})` : "Anubis wall bypassed",
  };
}
