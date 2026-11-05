import { downloadUrl, type DownloadResult } from "./download";

/**
 * Smart web fetching + page analysis for the agent's webfetch tool family.
 *
 * The problem it solves: users ask for "the video on this page" or "download
 * that 3D model" and the direct URL is a web PAGE, not the file. A plain
 * fetch saves useless HTML. Instead, webfetch:
 *   1. fetches the URL with browser-like headers (referer-aware),
 *   2. if the response is itself a file → the caller can download it directly,
 *   3. if it is HTML → parses the markup the way a browser would see it and
 *      extracts EVERY plausible downloadable asset (videos, 3D models,
 *      archives, documents, images, audio), plus the readable page text,
 *      meta og: media, JSON-embedded URLs and lazy-loaded (data-*) sources,
 *   4. returns a structured report the LLM uses to decide what to download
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
}

const FETCH_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ANALYZE_TIMEOUT_MS = 45_000;
const MAX_HTML_BYTES = 3 * 1024 * 1024; // only parse the first 3 MB of markup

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

const BAD_URL_RE = /^javascript:|^data:|^mailto:|^tel:|^#|^about:|^blob:|^\/\//i;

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
  if (ext && FILE_EXT_RE.test(`.${ext}`)) return { kind: "other", ext };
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

/** Pull src-ish attributes out of a single tag string. */
function srcsFromTag(tag: string): string[] {
  const out: string[] = [];
  const attrRe = /(?:^|\s)(?:src|data-src|data-srcset|data-original|data-video|data-video-src|data-mp4|data-url|data-href|data-download|content|srcset|poster)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tag))) {
    const v = (m[2] ?? m[3] ?? m[4] ?? "").split(",")[0].trim();
    if (v) out.push(v);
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

/* --------------------------- HTML asset extraction --------------------------- */

export function extractAssets(html: string, baseUrl: string): PageAsset[] {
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
    const href = (attrs.match(/href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i) ?? [])[2] ?? (attrs.match(/href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i) ?? [])[3] ?? (attrs.match(/href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i) ?? [])[4];
    const explicitDownload = /\bdownload\b/i.test(attrs);
    const textualDownload = DOWNLOAD_TEXT_RE.test(text);
    if (!href) continue;
    const isFile = FILE_EXT_RE.test(absUrl(href, baseUrl)?.split("?")[0] ?? "");
    if (isFile || explicitDownload || textualDownload) {
      add(href, text || (explicitDownload ? "[download attribute]" : "[download link]"));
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
      const cand = um[0];
      if (FILE_EXT_RE.test(cand.split("?")[0])) add(cand, "[embedded in page JSON]");
    }
  }

  // 5) Lazy-loaded data-* attributes anywhere in the document.
  const dataRe = /\sdata-(?:src|url|href|video|video-src|mp4|original|download|poster)\s*=\s*("([^"]*)"|'([^']*)')/gi;
  while ((m = dataRe.exec(html))) add(m[2] ?? m[3], "[lazy data attribute]");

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

/** Fetch a URL and analyze what it is + what can be downloaded from it. */
export async function analyzeUrl(
  url: string,
  referer?: string,
  cookie?: string
): Promise<WebPageAnalysis & { anubisNote?: string }> {
  const fail = (error: string): WebPageAnalysis => ({
    ok: false, finalUrl: url, status: 0, contentType: "", kind: "error", assets: [], error,
  });
  let res: Response;
  try {
    res = await fetch(url, {
      headers: browserHeaders(referer, cookie),
      redirect: "follow",
      signal: AbortSignal.timeout(ANALYZE_TIMEOUT_MS),
    });
  } catch (err) {
    return fail(`Could not reach ${url}: ${err instanceof Error ? err.message : err}`);
  }

  // Read HTML bodies once here (needed for both the Anubis check and parsing).
  const contentTypeEarly = (res.headers.get("content-type") ?? "").toLowerCase();
  let earlyBody: string | null = null;
  let anubisNote: string | undefined;
  if (contentTypeEarly.includes("html")) {
    try {
      const buf = await res.arrayBuffer();
      const slice = buf.byteLength > MAX_HTML_BYTES ? buf.slice(0, MAX_HTML_BYTES) : buf;
      earlyBody = new TextDecoder("utf-8", { fatal: false }).decode(slice);
    } catch {
      earlyBody = "";
    }
    const { looksLikeAnubis } = await import("./anubis");
    if (earlyBody !== null && looksLikeAnubis(earlyBody) && !cookie) {
      // Transparent bypass: solve the wall, then re-fetch the real page.
      const { solveAnubisCookies, looksLikeCloudflare } = await import("./anubis");
      if (!looksLikeCloudflare(earlyBody)) {
        const solved = await solveAnubisCookies(url, referer);
        if (solved.ok && solved.cookie) {
          try {
            const res2 = await fetch(url, {
              headers: browserHeaders(referer, solved.cookie),
              redirect: "follow",
              signal: AbortSignal.timeout(ANALYZE_TIMEOUT_MS),
            });
            res = res2;
            earlyBody = null; // re-read the real body below
            anubisNote = `Anubis anti-bot wall detected and bypassed (proof-of-work difficulty ${solved.difficulty ?? "?"}). Re-fetched the real page.`;
          } catch {
            /* keep the challenge response */
          }
        }
      }
    }
  } else {
    earlyBody = null;
  }

  const finalUrl = res.url || url;
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const base: Omit<WebPageAnalysis, "kind"> = {
    ok: res.ok,
    finalUrl,
    status: res.status,
    contentType,
    assets: [],
  };

  if (!res.ok) {
    return {
      ...base, kind: "error",
      error: `The server answered HTTP ${res.status}. Try web_search to find an alternative URL, or download_file with a Referer. If the site shows a bot-check/Anubis page, use anubis_fetch.`,
    };
  }

  // A file, not a page → tell the caller it can download it directly.
  const urlKind = kindOfUrl(finalUrl.split("?")[0]);
  const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml");
  if (!isHtml && (contentType && !contentType.startsWith("text/") || urlKind.kind !== "other")) {
    return { ...base, kind: "binary" };
  }

  // HTML / text/json — read (bounded) and analyze.
  let body: string;
  try {
    if (earlyBody !== null) {
      body = earlyBody;
    } else {
      const buf = await res.arrayBuffer();
      const slice = buf.byteLength > MAX_HTML_BYTES ? buf.slice(0, MAX_HTML_BYTES) : buf;
      body = new TextDecoder("utf-8", { fatal: false }).decode(slice);
    }
  } catch (err) {
    return fail(`Could not read the response body: ${err instanceof Error ? err.message : err}`);
  }

  // Did we get a challenge page anyway (e.g. cookie expired mid-session)?
  {
    const { looksLikeAnubis } = await import("./anubis");
    if (looksLikeAnubis(body)) {
      const { solveAnubisCookies, looksLikeCloudflare } = await import("./anubis");
      if (looksLikeCloudflare(body)) {
        return {
          ...base, kind: "error",
          error: `This page is a Cloudflare challenge ("Just a moment…") — it cannot be bypassed automatically. Try web_search for a mirror or a direct file link.`,
        };
      }
      const solved = await solveAnubisCookies(url, referer);
      if (solved.ok && solved.cookie) {
        try {
          const res2 = await fetch(url, {
            headers: browserHeaders(referer, solved.cookie),
            redirect: "follow",
            signal: AbortSignal.timeout(ANALYZE_TIMEOUT_MS),
          });
          const buf = await res2.arrayBuffer();
          const slice = buf.byteLength > MAX_HTML_BYTES ? buf.slice(0, MAX_HTML_BYTES) : buf;
          body = new TextDecoder("utf-8", { fatal: false }).decode(slice);
          anubisNote = `Anubis anti-bot wall detected and bypassed (proof-of-work difficulty ${solved.difficulty ?? "?"}). Re-fetched the real page.`;
        } catch {
          anubisNote = "Anubis wall bypassed but the re-fetch failed.";
        }
      } else {
        return {
          ...base, kind: "error",
          error: `This page is behind the Anubis anti-bot wall and the automatic bypass failed (${solved.reason ?? "unknown"}): ${solved.detail ?? ""}. If the site denies bots outright (e.g. datacenter blocklist), the user must open it in a browser once.`,
        };
      }
    }
  }

  if (contentType.includes("application/json")) {
    const urls = [...new Set(
      (body.replace(/\\\//g, "/").match(/https?:\/\/[^\s"'\\)\]}]+/g) ?? [])
        .filter((u) => FILE_EXT_RE.test(u.split("?")[0]))
    )];
    return {
      ...base, kind: "json",
      assets: urls.slice(0, 25).map((u) => ({ url: u, ...kindOfUrl(u.split("?")[0]) || { kind: "other" as AssetKind, ext: "" }, label: "[in JSON response]" })),
      textPreview: body.slice(0, 2500),
    };
  }

  const title = decodeEntities((body.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i)?.[1] ?? "").replace(/\s+/g, " ").trim());
  const description = decodeEntities(
    (body.match(/<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i)?.[0] ?? "").match(/content\s*=\s*("([^"]*)"|'([^']*)')/i)?.[2] ??
    (body.match(/<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i)?.[0] ?? "").match(/content\s*=\s*("([^"]*)"|'([^']*)')/i)?.[3] ??
    ""
  ).slice(0, 300);

  const assets = extractAssets(body, finalUrl);
  return {
    ...base,
    kind: "html",
    title: title || undefined,
    description: description || undefined,
    assets: assets.slice(0, 40),
    textPreview: htmlToText(body).slice(0, 3200),
    anubisNote,
  };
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

  const analysis = await analyzeUrl(url, opts.referer, opts.cookie);

  if (analysis.kind === "error") {
    return { mode: "error", analysis, report: `webfetch failed: ${analysis.error}`, summary: "fetch failed" };
  }

  const anubisLine = opts.viaAnubis
    ? "\n(Anubis anti-bot wall: solved by anubis_fetch — the request went through with the auth cookie.)"
    : analysis.anubisNote
      ? `\n(${analysis.anubisNote})`
      : "";

  // The URL itself IS a file → download immediately (that is what "fetch" means).
  if (analysis.kind === "binary") {
    const dl = await downloadUrl(analysis.finalUrl, opts.filename ?? "", { referer: opts.referer || analysis.finalUrl, cookie: opts.cookie });
    if (dl.ok) {
      const sizeLabel = dl.size !== undefined ? ` (${(dl.size / 1024).toFixed(1)} KB)` : "";
      return {
        mode: "downloaded",
        download: dl,
        analysis,
        summary: `downloaded ${dl.filename ?? "file"}${sizeLabel}`,
        report:
          `The URL pointed directly at a file — it was downloaded and saved.\n` +
          `File: ${dl.filename}${sizeLabel}\nLocation: data/workspace/${dl.relPath ?? `downloads/${dl.filename}`}` +
          anubisLine +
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

  // Page (html/json/text) → report.
  const report = anubisLine + "\n" + buildPageReport(analysis);
  const summary =
    analysis.kind === "json"
      ? `JSON page, ${analysis.assets.length} asset link(s)`
      : `${analysis.assets.length} asset(s), ${analysis.title?.slice(0, 40) ?? "untitled"}`;
  return { mode: "page-report", analysis, report, summary };
}
