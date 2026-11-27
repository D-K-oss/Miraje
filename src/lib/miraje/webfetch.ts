import { downloadUrl, type DownloadResult } from "./download";
import { decodeBodyBytes, isValidUtf8 } from "./charset";

/**
 * Smart web fetching + page analysis for the agent's webfetch tool family.
 *
 * The problem it solves: users ask for "the video on this page" or "download
 * that 3D model" and the direct URL is a web PAGE, not the file. A plain
 * fetch saves useless HTML. Instead, webfetch:
 *   1. fetches the URL with browser-like headers (referer-aware) and, when
 *      the site blocks server-side clients that fake a browser identity
 *      (Wikimedia-style UA blocks), transparently retries once with an
 *      honest agent User-Agent,
 *   2. if the response is itself a file → the caller can download it directly,
 *   3. if it is HTML → parses the markup the way a browser would see it and
 *      extracts EVERY plausible downloadable asset (videos, 3D models,
 *      archives, documents, images, audio), plus the readable page text,
 *      meta og: media, JSON-embedded URLs and lazy-loaded (data-*) sources,
 *      honoring <base href>, full srcset candidates and meta-refresh
 *      redirects,
 *   4. JSON / plain-text responses (API endpoints) are returned AS DATA —
 *      they are never mis-saved as junk binary files,
 *   5. bodies are decoded with the charset a browser would pick (BOM →
 *      Content-Type → <meta charset> → UTF-8 validation → windows-1252),
 *      so legacy-encoding pages (koi8-r, windows-125x, CJK…) come out
 *      readable instead of mojibake,
 *   6. returns a structured report the LLM uses to decide what to download
 *      next (via download_file) — i.e. it "analyzes what it needs to do".
 */

export type AssetKind =
  | "video" | "audio" | "image" | "model" | "archive" | "document" | "data" | "other";

export interface PageAsset {
  url: string;
  kind: AssetKind;
  ext: string;
  label?: string; // link text / attribute context
}

export interface WebPageAnalysis {
  ok: boolean;
  finalUrl: string;
  status: number;
  contentType: string;
  kind: "html" | "binary" | "json" | "text" | "error";
  title?: string;
  description?: string;
  assets: PageAsset[];
  textPreview?: string;
  error?: string;
  /** Set when a Cloudflare challenge was detected and bypassed — short badge
      for the chat tool summary (e.g. "cloudflare solved (browser 8s)"). */
  cfBadge?: string;
}

const FETCH_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
/** Honest identity for the anti-spoofing retry — Wikimedia & friends allow
    descriptive bot UAs but hard-block fake Chrome from server runtimes. */
const BOT_UA =
  "Mozilla/5.0 (compatible; MirajeAgent/2.0; self-hosted Miraje workspace; +https://github.com/Dark4331/Miraje)";

const ANALYZE_TIMEOUT_MS = 45_000;
const MAX_HTML_BYTES = 3 * 1024 * 1024; // only parse the first 3 MB of markup
const MAX_TEXT_PREVIEW = 3200;
const MAX_TEXT_PREVIEW_WANTTEXT = 6000;

const EXT_KIND: Record<string, AssetKind> = {};
const register = (kind: AssetKind, exts: string) => {
  for (const e of exts.split(" ")) EXT_KIND[e] = kind;
};
register("video", "mp4 webm mkv mov avi m4v flv ts mpg mpeg 3gp");
register("audio", "mp3 m4a wav ogg opus flac aac wma");
register("image", "jpg jpeg png gif webp svg bmp ico avif heic tiff");
register("model", "stl obj glb gltf fbx dae blend 3ds ply usdz step stp iges igs skp x3d amf 3mf abc usda usdc");
register("archive", "zip rar 7z tar gz tgz bz2 xz zst iso dmg apk deb rpm exe msi");
register("document", "pdf doc docx xls xlsx ppt pptx odt ods odp epub mobi txt md rtf csv tsv");
register("data", "json xml yaml yml geojson ndjson");

const FILE_EXT_RE = /\.(mp4|webm|mkv|mov|avi|m4v|flv|ts|mpg|mpeg|3gp|mp3|m4a|wav|ogg|opus|flac|aac|wma|jpg|jpeg|png|gif|webp|svg|bmp|ico|avif|heic|tiff|stl|obj|glb|gltf|fbx|dae|blend|3ds|ply|usdz|step|stp|iges|igs|skp|x3d|amf|3mf|abc|usda|usdc|zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso|dmg|apk|deb|rpm|exe|msi|pdf|doc|docx|xls|xlsx|ppt|pptx|odt|ods|odp|epub|mobi|txt|md|rtf|csv|tsv|json|xml|yaml|yml|geojson|ndjson)$/i;

const DOWNLOAD_TEXT_RE = /\b(download|herunterladen|t[ée]l[ée]charger|descargar|scarica|scaricare|baixar|скачать|下载|get it|save as|direct link)\b/i;

// Protocol-relative ("//host/x") URLs are VALID and resolved by absUrl.
const BAD_URL_RE = /^javascript:|^data:|^mailto:|^tel:|^about:|^blob:|^vbscript:|^#/i;

function kindOfUrl(url: string): { kind: AssetKind; ext: string } {
  let pathname = "";
  try {
    pathname = decodeURIComponent(new URL(url).pathname);
  } catch {
    /* keep empty */
  }
  const m = pathname.match(/\.(\w{1,8})$/);
  const ext = (m?.[1] ?? "").toLowerCase();
  if (ext && EXT_KIND[ext]) return { kind: EXT_KIND[ext], ext };
  return { kind: "other", ext };
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&#x2?7;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function absUrl(href: string, base: string): string | null {
  const raw = decodeEntities(href.trim());
  if (!raw || BAD_URL_RE.test(raw)) return null;
  try {
    const u = new URL(raw, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    // Strip tracking noise/fragments — the same file shouldn't appear twice.
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

/** Pick the highest-quality candidate out of a srcset list. */
function bestFromSrcset(value: string): string | null {
  let best: string | null = null;
  let bestScore = -1;
  for (const part of value.split(",")) {
    const p = part.trim();
    if (!p) continue;
    const m = p.match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)([xw]))?$/i);
    if (!m) continue;
    const n = m[2] ? parseFloat(m[2]) : 1;
    // "640w" width descriptors vs "2x" density are not directly comparable —
    // normalize widths by ~640px per 1x so bigger always wins.
    const score = m[3]?.toLowerCase() === "w" ? n / 640 : n;
    if (score > bestScore) {
      bestScore = score;
      best = m[1];
    }
  }
  return best;
}

/** Pull src-ish attributes out of a single tag string. */
function srcsFromTag(tag: string): string[] {
  const out: string[] = [];
  const attrRe = /(?:^|\s)(src|data-src|data-srcset|data-original|data-video|data-video-src|data-mp4|data-url|data-href|data-download|data-lazy-src|data-lazy|data-bg|data-background|data-large|data-full|data-hi-res|content|srcset|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tag))) {
    const name = m[1].toLowerCase();
    const v = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (!v) continue;
    if (name.includes("srcset")) {
      const best = bestFromSrcset(v);
      if (best) out.push(best);
    } else if (!v.includes(",")) {
      out.push(v);
    } else {
      // Some sites pack candidate lists into single attributes; take the first.
      out.push(v.split(",")[0].trim());
    }
  }
  return out;
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/h[1-6]>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

/** <meta http-equiv="refresh" content="0; url=…"> → the redirect target. */
function parseMetaRefreshTarget(html: string): string | null {
  const re = /<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh\s*["']?[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const content = m[0].match(/content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const v = content?.[1] ?? content?.[2] ?? content?.[3];
    if (!v) continue;
    const r = v.match(/^\s*\d+(?:\.\d+)?\s*;\s*url\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/i);
    if (r) return r[1] ?? r[2] ?? r[3] ?? null;
  }
  return null;
}

/** Extract http(s) URLs pointing at downloadable files from free text (JSON, RSS, link lists…). */
function looseFileUrls(text: string, cap = 25): string[] {
  const cleaned = text.replace(/\\u002[fF]/g, "/").replace(/\\\//g, "/");
  const found = cleaned.match(/https?:\/\/[^\s"'\\)\]}<>]+/g) ?? [];
  return [...new Set(found.filter((u) => FILE_EXT_RE.test(u.split("?")[0])))].slice(0, cap);
}

/* --------------------------- HTML asset extraction --------------------------- */

export function extractAssets(html: string, baseUrl: string): PageAsset[] {
  // <base href> changes how every relative URL resolves — honor it.
  const baseTag = html.match(/<base\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  if (baseTag) {
    const resolved = absUrl(baseTag[1] ?? baseTag[2] ?? baseTag[3] ?? "", baseUrl);
    if (resolved) baseUrl = resolved;
  }

  const byUrl = new Map<string, PageAsset>();
  const add = (rawUrl: string | null | undefined, label?: string) => {
    if (!rawUrl) return;
    const url = absUrl(rawUrl, baseUrl);
    if (!url) return;
    const { kind, ext } = kindOfUrl(url);
    const prev = byUrl.get(url);
    if (prev) {
      if (!prev.label && label) prev.label = label.slice(0, 120);
      return;
    }
    byUrl.set(url, { url, kind, ext, label: label?.replace(/\s+/g, " ").trim().slice(0, 120) });
  };

  // 1) Anchors — with link text, download attribute, or download-ish text.
  const anchorRe = /<a\b([^>]*)>([\s\S]{0,300}?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html))) {
    const attrs = m[1];
    const text = htmlToText(m[2]).slice(0, 120);
    const hrefMatch = attrs.match(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3];
    const explicitDownload = /\bdownload\b/i.test(attrs);
    const dlName = attrs.match(/download\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const textualDownload = DOWNLOAD_TEXT_RE.test(text);
    if (!href) continue;
    const isFile = FILE_EXT_RE.test(absUrl(href, baseUrl)?.split("?")[0] ?? "");
    if (isFile || explicitDownload || textualDownload) {
      const dl = dlName?.[1] ?? dlName?.[2] ?? dlName?.[3];
      add(href, dl ? `[download: ${dl}]` : text || "[download link]");
    }
  }

  // 2) Media / embed elements.
  const tagRe = /<(video|audio|source|img|embed|iframe|object|track)\b[^>]*>/gi;
  while ((m = tagRe.exec(html))) {
    for (const s of srcsFromTag(m[0])) add(s, `<${m[1].toLowerCase()}>`);
  }

  // 3) Open Graph / twitter meta media.
  const metaRe = /<meta\b[^>]*(?:property|name)\s*=\s*["'](og:video(?::url|:secure_url)?|og:video:width|og:image(?::secure_url)?|twitter:player:stream|twitter:image(?::src)?)["'][^>]*>/gi;
  while ((m = metaRe.exec(html))) {
    for (const s of srcsFromTag(m[0])) add(s, "[og/twitter meta]");
  }

  // 4) JSON-embedded URLs (players, config blobs, Next.js/Nuxt data…).
  const scripts = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/gi) ?? [];
  let scriptBudget = 0;
  for (const block of scripts) {
    if (scriptBudget > 1_500_000) break;
    scriptBudget += block.length;
    const unescaped = block.replace(/\\\//g, "/").replace(/\\u002F/gi, "/");
    const urlRe = /https?:\/\/[^\s"'<>\\)\]}]+/g;
    let um: RegExpExecArray | null;
    while ((um = urlRe.exec(unescaped))) {
      if (FILE_EXT_RE.test(um[0].split("?")[0])) add(um[0], "[embedded in page JSON]");
    }
  }

  // 5) Lazy-loaded data-* attributes anywhere in the document.
  const dataRe = /\sdata-(?:src|srcset|url|href|video|video-src|mp4|original|download|poster|lazy-src|lazy|bg|background|large|full|hi-res)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  while ((m = dataRe.exec(html))) {
    const v = m[1] ?? m[2];
    if (v?.includes(",")) {
      const best = bestFromSrcset(v);
      if (best) add(best, "[lazy data attribute]");
    } else add(v, "[lazy data attribute]");
  }

  // Rank: models & archives & videos first — the usually-hard-to-find things.
  const rank: Record<AssetKind, number> = { model: 0, archive: 1, video: 2, document: 3, audio: 4, data: 5, image: 6, other: 7 };
  return [...byUrl.values()].sort((a, b) => rank[a.kind] - rank[b.kind]);
}

/* ------------------------------ page analysis ------------------------------ */

function browserHeaders(referer?: string, cookie?: string): Record<string, string> {
  const h: Record<string, string> = {
    "User-Agent": FETCH_UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
  };
  if (referer) h.Referer = referer;
  if (cookie) h.Cookie = cookie;
  return h;
}

function botHeaders(referer?: string, cookie?: string): Record<string, string> {
  const h: Record<string, string> = {
    "User-Agent": BOT_UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };
  if (referer) h.Referer = referer;
  if (cookie) h.Cookie = cookie;
  return h;
}

/** Statuses where a different User-Agent genuinely changes the outcome. */
const RETRY_STATUSES = new Set([403, 429, 503]);

type FetchOutcome =
  | { ok: true; res: Response; preRead: Uint8Array | null; note?: string }
  | { ok: false; error: string };

/**
 * Fetch with browser headers; when the site answers 403/429/503 with a plain
 * block page (NOT a bot challenge), retry once with an honest agent UA.
 * The first response's body is kept in `preRead` so nothing is consumed twice.
 */
async function fetchAdaptive(url: string, referer?: string, cookie?: string): Promise<FetchOutcome> {
  const once = async (headers: Record<string, string>): Promise<Response> =>
    fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(ANALYZE_TIMEOUT_MS) });

  let res: Response;
  try {
    res = await once(browserHeaders(referer, cookie));
  } catch (err) {
    return { ok: false, error: `Could not reach ${url}: ${err instanceof Error ? err.message : err}` };
  }
  if (res.ok || !RETRY_STATUSES.has(res.status)) return { ok: true, res, preRead: null };

  // Blocked. Peek the body to tell a bot-challenge wall from a plain UA block.
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  let preRead: Uint8Array | null = null;
  let headText = "";
  if (ct.includes("html") || ct.includes("text") || !ct) {
    try {
      preRead = new Uint8Array(await res.arrayBuffer());
      headText = new TextDecoder("windows-1252").decode(preRead.subarray(0, 60_000));
    } catch {
      /* body unavailable — proceed with the retry decision anyway */
    }
  }
  const { looksLikeAnubis } = await import("./anubis");
  const { isCloudflareChallenge } = await import("./cloudflare");
  if (looksLikeAnubis(headText) || isCloudflareChallenge({ status: res.status, headers: res.headers, body: headText })) {
    // A challenge wall — the caller solves it; a UA swap will not help.
    return { ok: true, res, preRead };
  }
  // Plain UA/TLS block (Wikimedia-style): retry once with the honest agent UA.
  try {
    const res2 = await once(botHeaders(referer, cookie));
    if (res2.ok) {
      return { ok: true, res: res2, preRead: null, note: "The site blocked the browser-like request; a retry with an honest agent User-Agent succeeded." };
    }
    try { await res2.body?.cancel(); } catch { /* ignore */ }
  } catch {
    /* retry failed — report the original response below */
  }
  return { ok: true, res, preRead };
}

/** Naive check whether raw bytes look like text (for responses without a Content-Type). */
function looksLikeTextBytes(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4000));
  let printable = 0;
  for (const b of sample) if (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127) || b >= 160) printable++;
  return sample.length === 0 || printable / sample.length > 0.9;
}

/** Detect markup inside unlabeled/plain-text bodies so mislabeled pages still parse. */
const MARKUP_HINT_RE = /<!doctype\s+html|<html[\s>]|<body[\s>]|<a\s+href|<img\s|<iframe\s/i;

/** Parse a fetched HTML document into the html-kind analysis. */
function finishHtml(
  html: string,
  base: Omit<WebPageAnalysis, "kind">,
  wantText: boolean,
  fetchNote: string | undefined
): WebPageAnalysis & { fetchNote?: string } {
  const title = decodeEntities((html.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i)?.[1] ?? "").replace(/\s+/g, " ").trim());
  const description = decodeEntities(
    (html.match(/<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i)?.[0] ?? "").match(/content\s*=\s*(?:"([^"]*)"|'([^']*)')/i)?.[1] ??
    (html.match(/<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i)?.[0] ?? "").match(/content\s*=\s*(?:"([^"]*)"|'([^']*)')/i)?.[2] ??
    ""
  ).slice(0, 300);

  const assets = extractAssets(html, base.finalUrl);
  return {
    ...base,
    kind: "html",
    title: title || undefined,
    description: description || undefined,
    assets: assets.slice(0, 40),
    textPreview: htmlToText(html).slice(0, wantText ? MAX_TEXT_PREVIEW_WANTTEXT : MAX_TEXT_PREVIEW),
    fetchNote,
  };
}

/** Parse an HTML page, first following a single <meta http-equiv="refresh"> hop. */
async function parseHtmlPage(
  html: string,
  base: Omit<WebPageAnalysis, "kind">,
  wantText: boolean,
  depth: number,
  referer: string | undefined,
  cookie: string | undefined,
  fetchNote: string | undefined
): Promise<WebPageAnalysis & { fetchNote?: string }> {
  if (depth < 1) {
    const target = parseMetaRefreshTarget(html);
    if (target) {
      const abs = absUrl(target, base.finalUrl);
      if (abs && abs.split("#")[0] !== base.finalUrl.split("#")[0]) {
        const sub = await analyzeOnce(abs, referer, cookie, wantText, depth + 1);
        if (sub.ok) {
          return { ...sub, fetchNote: [sub.fetchNote, `Followed a <meta http-equiv="refresh"> redirect to ${abs}.`].filter(Boolean).join(" ") };
        }
        // redirect target failed — fall back to the shell page itself
      }
    }
  }
  return finishHtml(html, base, wantText, fetchNote);
}

/** Fetch a URL and analyze what it is + what can be downloaded from it. */
export async function analyzeUrl(
  url: string,
  referer?: string,
  cookie?: string
): Promise<WebPageAnalysis & { fetchNote?: string }> {
  return analyzeOnce(url, referer, cookie, false, 0);
}

async function analyzeOnce(
  url: string,
  referer: string | undefined,
  cookie: string | undefined,
  wantText: boolean,
  depth: number
): Promise<WebPageAnalysis & { fetchNote?: string }> {
  const fail = (error: string): WebPageAnalysis => ({
    ok: false, finalUrl: url, status: 0, contentType: "", kind: "error", assets: [], error,
  });

  const attempt = await fetchAdaptive(url, referer, cookie);
  if (!attempt.ok) return fail(attempt.error);
  let res = attempt.res;
  let preRead = attempt.preRead;
  const uaNote = attempt.note;
  let anubisNote: string | undefined;
  let cfBadge: string | undefined;

  // Read (bounded) + charset-decode the body; every path reuses one read.
  let ctFull = res.headers.get("content-type") ?? "";
  let body: string | null = null;
  let bodyBytes: Uint8Array | null = null;
  const readTextBody = async (): Promise<string> => {
    if (body !== null) return body;
    if (bodyBytes === null) {
      bodyBytes = preRead
        ? preRead
        : new Uint8Array(await res.arrayBuffer());
      if (bodyBytes.byteLength > MAX_HTML_BYTES) bodyBytes = bodyBytes.subarray(0, MAX_HTML_BYTES);
    }
    const dec = decodeBodyBytes(bodyBytes, ctFull, true);
    body = dec.text;
    return body;
  };

  // --- Anti-bot walls (only html-ish responses can be challenge pages) ---
  const ctEarly = ctFull.toLowerCase();
  if (ctEarly.includes("html") || !ctEarly) {
    try {
      await readTextBody();
    } catch {
      body = body ?? "";
    }
    if (body) {
      const { looksLikeAnubis } = await import("./anubis");
      const { isCloudflareChallenge, solveCloudflare, cloudflareHelpText } = await import("./cloudflare");
      if (isCloudflareChallenge({ status: res.status, headers: res.headers, body })) {
        // Cloudflare wall — go around it: clearance cache → pasted cookie →
        // FlareSolverr → headful browser that clicks the Turnstile checkbox.
        const solved = await solveCloudflare(url, { referer, ua: FETCH_UA });
        let adopted = false;
        if (solved.ok && solved.cookie) {
          try {
            const res2 = await fetch(url, {
              headers: { ...browserHeaders(referer, solved.cookie), ...(solved.ua ? { "User-Agent": solved.ua } : {}) },
              redirect: "follow",
              signal: AbortSignal.timeout(ANALYZE_TIMEOUT_MS),
            });
            const ct2 = (res2.headers.get("content-type") ?? "").toLowerCase();
            if (res2.ok && ct2 && !ct2.includes("html")) {
              res = res2; preRead = null; body = null; bodyBytes = null;
              ctFull = res2.headers.get("content-type") ?? "";
              adopted = true;
            } else if (ct2.includes("html") || !ct2) {
              const text2 = await res2.text().catch(() => "");
              if (text2 && !isCloudflareChallenge({ status: res2.status, headers: res2.headers, body: text2 })) {
                const clean = new Headers(res2.headers);
                clean.delete("content-encoding");
                clean.delete("content-length");
                clean.delete("transfer-encoding");
                res = new Response(text2, { status: res2.status, statusText: res2.statusText, headers: clean });
                preRead = null; body = null; bodyBytes = null;
                ctFull = res2.headers.get("content-type") ?? "";
                adopted = true;
              }
            }
          } catch {
            /* replay failed — try the browser-session content below */
          }
        }
        if (!adopted && solved.ok && solved.html) {
          // Direct server requests are re-challenged (TLS fingerprint score),
          // but the browser session rendered the real page — use its content.
          res = new Response(solved.html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
          preRead = null; body = null; bodyBytes = null;
          ctFull = "text/html; charset=utf-8";
          adopted = true;
        }
        if (adopted) {
          const secs = ((solved.ms ?? 0) / 1000).toFixed(1);
          anubisNote =
            `Cloudflare challenge detected and passed via ${solved.via ?? "browser"} (${secs}s) — ` +
            (solved.cookie ? "the solved clearance is cached and reused for this site." : "content taken from the solver session.");
          cfBadge = `cloudflare solved (${solved.via ?? "browser"} ${secs.replace(/\.0$/, "")}s)`;
        } else {
          return {
            ok: false, finalUrl: res.url || url, status: res.status, contentType: ctFull.split(";")[0].trim().toLowerCase(),
            kind: "error", assets: [],
            error: `This page is behind a Cloudflare challenge ("Just a moment…") and the automatic bypass did not pass${solved.detail ? `: ${solved.detail}` : ""}. ${cloudflareHelpText()}`,
          };
        }
      }
      if (body && looksLikeAnubis(body) && !cookie) {
        const { solveAnubisCookies } = await import("./anubis");
        const solved = await solveAnubisCookies(url, referer);
        if (solved.ok && solved.cookie) {
          try {
            const res2 = await fetch(url, {
              headers: browserHeaders(referer, solved.cookie),
              redirect: "follow",
              signal: AbortSignal.timeout(ANALYZE_TIMEOUT_MS),
            });
            res = res2;
            preRead = null; body = null; bodyBytes = null;
            ctFull = res.headers.get("content-type") ?? "";
            anubisNote = `Anubis anti-bot wall detected and bypassed (proof-of-work difficulty ${solved.difficulty ?? "?"}). Re-fetched the real page.`;
            if ((ctFull.toLowerCase().includes("html") || !ctFull)) {
              try { await readTextBody(); } catch { body = body ?? ""; }
            }
          } catch {
            anubisNote = "Anubis wall bypassed but the re-fetch failed.";
          }
        } else {
          return {
            ok: false, finalUrl: res.url || url, status: res.status, contentType: ctFull.split(";")[0].trim().toLowerCase(),
            kind: "error", assets: [],
            error: `This page is behind the Anubis anti-bot wall and the automatic bypass failed (${solved.reason ?? "unknown"}): ${solved.detail ?? ""}. If the site denies bots outright (e.g. datacenter blocklist), the user must open it in a browser once.`,
          };
        }
      }
    }
  }

  // Post-wall response metadata.
  const finalUrl = res.url || url;
  const contentType = ctFull.split(";")[0].trim().toLowerCase();
  const base: Omit<WebPageAnalysis, "kind"> = {
    ok: res.ok,
    finalUrl,
    status: res.status,
    contentType,
    assets: [],
    ...(cfBadge ? { cfBadge } : {}),
  };
  const fetchNote = [uaNote, anubisNote].filter(Boolean).join(" ") || undefined;

  if (!res.ok) {
    return {
      ...base, kind: "error",
      error: `The server answered HTTP ${res.status}. Try web_search to find an alternative URL, or download_file with a Referer. If the site shows a bot-check/Anubis page, use anubis_fetch.`,
      fetchNote,
    };
  }

  // Classification order:
  //   html → parse the page;
  //   known file extension → binary (download);
  //   JSON content → return the data;
  //   text-ish content → return the text + links;
  //   anything else → binary.
  const urlKind = kindOfUrl(finalUrl.split("?")[0]);
  const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml");
  const jsonLike = contentType.includes("json");
  const textLike =
    contentType.startsWith("text/") ||
    /xml|javascript|ecmascript|yaml|csv|rss|atom/i.test(contentType);

  if (isHtml) {
    let html = "";
    try {
      html = await readTextBody();
    } catch (err) {
      return fail(`Could not read the response body: ${err instanceof Error ? err.message : err}`);
    }
    return parseHtmlPage(html, base, wantText, depth, referer, cookie, fetchNote);
  }

  // The URL itself points at a file → the caller downloads it directly.
  if (urlKind.ext && EXT_KIND[urlKind.ext]) {
    return { ...base, kind: "binary", fetchNote };
  }

  // JSON (API endpoints) → data, never a junk "1" file on disk.
  if (jsonLike) {
    let text = "";
    try {
      text = await readTextBody();
    } catch {
      /* report what we have */
    }
    const urls = looseFileUrls(text);
    return {
      ...base,
      kind: "json",
      assets: urls.map((u) => ({ url: u, ...kindOfUrl(u.split("?")[0]), label: "[in JSON response]" })),
      textPreview: text.slice(0, wantText ? 6000 : 4000),
      fetchNote,
    };
  }

  // Text-ish (or untyped) payloads → readable text + any links inside.
  if (textLike || !contentType) {
    let text = "";
    try {
      text = await readTextBody();
    } catch (err) {
      return fail(`Could not read the response body: ${err instanceof Error ? err.message : err}`);
    }
    // No content-type at all: make sure the payload is really text, not a file.
    if (!contentType) {
      const bytes = bodyBytes ?? new Uint8Array();
      if (!looksLikeTextBytes(bytes) || !isValidUtf8(bytes)) {
        return { ...base, kind: "binary", fetchNote };
      }
    }
    // Mislabeled pages (html served as text/plain) still parse as markup.
    if (MARKUP_HINT_RE.test(text.slice(0, 4000))) {
      return finishHtml(text, base, wantText, fetchNote);
    }
    const assets = extractAssets(text, finalUrl);
    for (const u of looseFileUrls(text, 15)) {
      const { kind, ext } = kindOfUrl(u.split("?")[0]);
      if (!assets.some((a) => a.url === u)) assets.push({ url: u, kind, ext, label: "[in text]" });
    }
    return {
      ...base,
      kind: "text",
      title: undefined,
      assets: assets.slice(0, 40),
      textPreview: text.slice(0, wantText ? MAX_TEXT_PREVIEW_WANTTEXT : MAX_TEXT_PREVIEW),
      fetchNote,
    };
  }

  return { ...base, kind: "binary", fetchNote };
}

/* ------------------------------ tool-side glue ------------------------------ */

export interface SmartFetchResult {
  mode: "downloaded" | "page-report" | "error";
  download?: DownloadResult;
  analysis?: WebPageAnalysis;
  report: string; // full payload for the LLM
  summary: string; // short UI summary
}

/** Format the analyzer output into the model-facing report. */
function buildPageReport(a: WebPageAnalysis): string {
  const lines: string[] = [];

  if (a.kind === "json") {
    lines.push(`JSON response: ${a.finalUrl} (HTTP ${a.status}${a.contentType ? `, ${a.contentType}` : ""})`);
    if (a.assets.length) {
      lines.push("", "File links found in the JSON payload:");
      a.assets.forEach((asset, i) => {
        lines.push(`[${i + 1}] (${asset.kind}${asset.ext ? ` .${asset.ext}` : ""}) ${asset.url}`);
      });
      lines.push("", `NEXT STEP: to save one of these, call:`, `{"name": "download_file", "args": {"url": "<asset url>", "referer": "${a.finalUrl}"}}`);
    } else {
      lines.push("No downloadable file links inside the JSON — the data itself is below.");
    }
    if (a.textPreview) lines.push("", "JSON payload:", a.textPreview);
    return lines.join("\n");
  }

  lines.push(`Page: ${a.finalUrl} (HTTP ${a.status}${a.contentType ? `, ${a.contentType}` : ""})`);
  if (a.title) lines.push(`Title: ${a.title}`);
  if (a.description) lines.push(`Description: ${a.description}`);
  if (a.assets.length) {
    lines.push("", "Downloadable assets found in the page HTML:");
    a.assets.forEach((asset, i) => {
      lines.push(`[${i + 1}] (${asset.kind}${asset.ext ? ` .${asset.ext}` : ""}) ${asset.url}${asset.label ? ` — ${asset.label}` : ""}`);
    });
    lines.push(
      "",
      "NEXT STEP: to save one of these, call:",
      `{"name": "download_file", "args": {"url": "<asset url>", "filename": "<optional name>", "referer": "${a.finalUrl}"}}`,
      "The referer matters: many sites (3D model hubs, CDNs) reject downloads without it."
    );
  } else {
    lines.push("", "No direct file links were found in the markup — the content is likely rendered by JavaScript or behind a button/POST flow.");
    lines.push("Options: (1) call download_file on this URL anyway to save the page; (2) use web_search for a direct/mirror link; (3) if the site has an API or a known file URL pattern, construct it and download_file it.");
  }
  if (a.textPreview) lines.push("", "Page text (for context):", a.textPreview);
  return lines.join("\n");
}

/**
 * One entry point for webfetch / fetch / fetch_webpage.
 *  - direct file URL  → downloads it right away
 *  - page URL         → analyzes the HTML and reports assets + next steps
 *  - JSON/text URL    → returns the payload as data (never a junk file)
 */
export async function smartFetch(
  url: string,
  opts: { referer?: string; filename?: string; wantText?: boolean; cookie?: string; viaAnubis?: boolean } = {}
): Promise<SmartFetchResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { mode: "error", report: `"${url}" is not a valid URL.`, summary: "invalid url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { mode: "error", report: "Only http(s) URLs are supported.", summary: "invalid url" };
  }

  const analysis = await analyzeOnce(url, opts.referer, opts.cookie, opts.wantText ?? false, 0);

  if (analysis.kind === "error") {
    return { mode: "error", analysis, report: `webfetch failed: ${analysis.error}`, summary: "fetch failed" };
  }

  const noteLine = opts.viaAnubis
    ? "\n(Anubis anti-bot wall: solved by anubis_fetch — the request went through with the auth cookie.)"
    : analysis.fetchNote
      ? `\n(${analysis.fetchNote})`
      : "";

  // The URL itself IS a file → download immediately (that is what "fetch" means).
  if (analysis.kind === "binary") {
    // A solved/pasted Cloudflare clearance for this origin rides along so
    // CF-guarded direct files download instead of saving a challenge page.
    let dlCookie = opts.cookie;
    let dlUa: string | undefined;
    if (!dlCookie) {
      try {
        const { cloudflareClearanceFor } = await import("./cloudflare");
        const clearance = await cloudflareClearanceFor(new URL(analysis.finalUrl).origin);
        if (clearance) {
          dlCookie = clearance.cookie;
          dlUa = clearance.ua;
        }
      } catch {
        /* cloudflare module unavailable — plain download */
      }
    }
    const dl = await downloadUrl(analysis.finalUrl, opts.filename ?? "", { referer: opts.referer || analysis.finalUrl, cookie: dlCookie, ua: dlUa });
    if (dl.ok) {
      const sizeLabel = dl.size !== undefined ? ` (${(dl.size / 1024).toFixed(1)} KB)` : "";
      return {
        mode: "downloaded",
        download: dl,
        analysis,
        summary: `${analysis.cfBadge ? `${analysis.cfBadge} · ` : ""}downloaded ${dl.filename ?? "file"}${sizeLabel}`,
        report:
          `The URL pointed directly at a file — it was downloaded and saved.\n` +
          `File: ${dl.filename}${sizeLabel}\nLocation: data/workspace/${dl.relPath ?? `downloads/${dl.filename}`}` +
          noteLine +
          (dl.note ? `\nNote: ${dl.note}` : "") +
          (dl.preview ? `\nContent preview:\n${dl.preview}` : "") +
          `\nTell the user the file is in the Downloads folder.`,
      };
    }
    return {
      mode: "error",
      download: dl,
      analysis,
      summary: "direct file download failed",
      report:
        `The URL points at a file, but the download failed:\n${dl.error ?? "unknown error"}\n` +
        `Try again with a Referer: {"name": "download_file", "args": {"url": "${analysis.finalUrl}", "referer": "${opts.referer || analysis.finalUrl}"}}.`,
    };
  }

  // Page / JSON / text → report.
  const report = noteLine + "\n" + buildPageReport(analysis);
  const cfPrefix = analysis.cfBadge ? `${analysis.cfBadge} · ` : "";
  const summary =
    analysis.kind === "json"
      ? `${cfPrefix}JSON page, ${analysis.assets.length} asset link(s)`
      : analysis.kind === "text"
        ? `${cfPrefix}text page, ${analysis.assets.length} asset link(s)`
        : `${cfPrefix}${analysis.assets.length} asset(s), ${analysis.title?.slice(0, 40) ?? "untitled"}`;
  return { mode: "page-report", analysis, report, summary };
}
