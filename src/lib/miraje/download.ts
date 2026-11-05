import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { downloadsDir, ensureDir } from "./workspace";

/**
 * File downloads for the agent's download_file tool.
 *
 * Two paths:
 *  1. Direct binary download — streams any http(s) file (pdf, zip, mp4, img…)
 *     into <workspace>/downloads with browser-like headers. There is NO
 *     artificial size cap: files of any size stream straight to disk and the
 *     only real limit is free disk space (optionally capped via the
 *     MIRAJE_MAX_DOWNLOAD_MB env var).
 *  2. yt-dlp — when the URL points at a video page (YouTube, TikTok, …) and
 *     the yt-dlp binary exists, it is used instead so those sites actually
 *     work. The Docker image ships yt-dlp; bare-metal users can install it
 *     with `apt install yt-dlp` or `pip install yt-dlp`.
 */

const DOWNLOAD_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/* Size cap — UNLIMITED by default. Downloads stream straight to disk so
   memory is never an issue; the only real limit is free disk space.
   Set MIRAJE_MAX_DOWNLOAD_MB (e.g. 512) to restore a per-file cap. */
const MAX_BYTES = (() => {
  const raw = (process.env.MIRAJE_MAX_DOWNLOAD_MB ?? "").trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? Math.round(n * 1024 * 1024) : 0; // 0 = no cap
})();

/* Timeouts: a fixed wall-clock timer (the old 10 min) killed large downloads
   mid-stream on slow links. Downloads now abort only when the connection
   STALLS (no bytes for 90 s) or at a 6 h absolute safety ceiling. */
const STALL_TIMEOUT_MS = 90 * 1000;
const DIRECT_ABS_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const YTDLP_TIMEOUT_MS = 60 * 60 * 1000;
const DISK_CHECK_EVERY = 256 * 1024 * 1024; // re-check free space every 256 MB received
const DISK_HEADROOM = 128 * 1024 * 1024; // stop before the disk is truly full

const MEDIA_EXT_RE = /\.(mp4|webm|mkv|mov|avi|m4v|mp3|m4a|wav|ogg|opus|flac)$/i;

/* Extensions worth recognising for filenames & smart decisions — includes
   3D models, archives and documents so downloads land with proper names. */
export const KNOWN_FILE_EXT_RE =
  /\.(mp4|webm|mkv|mov|avi|m4v|flv|ts|mpg|mpeg|3gp|mp3|m4a|wav|ogg|opus|flac|aac|wma|jpg|jpeg|png|gif|webp|svg|bmp|ico|avif|heic|tiff|stl|obj|glb|gltf|fbx|dae|blend|3ds|ply|usdz|step|stp|iges|igs|skp|x3d|amf|3mf|abc|usda|usdc|zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso|dmg|apk|deb|rpm|exe|msi|pdf|doc|docx|xls|xlsx|ppt|pptx|odt|ods|odp|epub|mobi|txt|md|rtf|csv|tsv|json|xml|yaml|yml)$/i;

/** Extra headers some sites (3D model hubs, CDNs) require to allow downloads. */
function strictHeaders(referer?: string): Record<string, string> {
  return {
    "User-Agent": DOWNLOAD_UA,
    Accept: "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": referer ? "same-origin" : "none",
    ...(referer ? { Referer: referer } : {}),
  };
}

export interface DownloadOptions {
  /** Page URL that led here — sent as Referer (defeats many hotlink blocks). */
  referer?: string;
  /** Cookie header value (e.g. a solved Anubis auth cookie) sent on every attempt. */
  cookie?: string;
}

export const VIDEO_SITE_RE =
  /(youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|dailymotion\.com|twitch\.tv|soundcloud\.com|x\.com|twitter\.com|instagram\.com|facebook\.com|reddit\.com|bild\.de|spiegel\.de)/i;

/* ---------------------------- yt-dlp detection ---------------------------- */

let ytDlpAvailable: boolean | null = null;

export async function hasYtDlp(): Promise<boolean> {
  if (ytDlpAvailable !== null) return ytDlpAvailable;
  ytDlpAvailable = await new Promise<boolean>((resolve) => {
    try {
      const child = spawn("yt-dlp", ["--version"], { stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        resolve(false);
      }, 5000);
    } catch {
      resolve(false);
    }
  });
  return ytDlpAvailable;
}

/* ------------------------------- helpers ---------------------------------- */

function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  return cleaned.slice(0, 120) || "";
}

function uniqueTarget(dir: string, filename: string): string {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  let candidate = path.join(dir, filename);
  let i = 1;
  for (;;) {
    if (!fs.existsSync(candidate)) return candidate;
    candidate = path.join(dir, `${stem}-${i}${ext}`);
    i++;
  }
}

function filenameFromHeaders(res: Response): string {
  const cd = res.headers.get("content-disposition") ?? "";
  const star = cd.match(/filename\*=(?:UTF-8''|utf-8'')([^;]+)/);
  if (star) {
    try {
      return sanitizeFilename(decodeURIComponent(star[1].replace(/^["']|["']$/g, "")));
    } catch {
      /* fall through */
    }
  }
  const plain = cd.match(/filename="?([^";]+)"?/i);
  if (plain) return sanitizeFilename(plain[1]);
  return "";
}

function filenameFromUrl(url: string): string {
  try {
    const pathname = decodeURIComponent(new URL(url).pathname);
    const base = pathname.split("/").filter(Boolean).pop() ?? "";
    return sanitizeFilename(base);
  } catch {
    return "";
  }
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Free bytes on the filesystem holding `dir`, or null when unsupported. */
async function freeDiskBytes(dir: string): Promise<number | null> {
  try {
    const st = await fs.promises.statfs(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null; // platform without statfs — skip the guard
  }
}

export interface DownloadResult {
  ok: boolean;
  filename?: string;
  relPath?: string; // relative to the workspace root (nice for the user)
  size?: number;
  contentType?: string;
  via?: "direct" | "yt-dlp";
  preview?: string; // first bytes for text-like files
  note?: string;
  error?: string;
}

/* ------------------------------ direct path ------------------------------- */

async function directDownload(
  url: string,
  filenameHint: string,
  isVideoPage = false,
  referer?: string,
  cookie?: string,
  _retriedAnubis = false
): Promise<DownloadResult> {
  // Abort wiring: downloads no longer die after a fixed wall-clock time.
  // They abort only when the connection STALLS (no bytes for 90 s) or at the
  // 6 h safety ceiling — so multi-GB files over slow links actually finish.
  const controller = new AbortController();
  let abortReason = "";
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      abortReason =
        `Download stalled — no data received for ${Math.round(STALL_TIMEOUT_MS / 1000)}s. ` +
        `The connection was interrupted; retrying usually works.`;
      try {
        controller.abort();
      } catch {
        /* already aborted */
      }
    }, STALL_TIMEOUT_MS);
  };
  const absTimer = setTimeout(() => {
    abortReason = `Download aborted after the ${DIRECT_ABS_TIMEOUT_MS / (60 * 60 * 1000)}h safety ceiling.`;
    try {
      controller.abort();
    } catch {
      /* already aborted */
    }
  }, DIRECT_ABS_TIMEOUT_MS);

  try {
    let res: Response;
    try {
      // First attempt: normal headers. If the site answers 403/401/429 (typical
      // hotlink protection on file CDNs / 3D model sites), retry once with the
      // full browser-like header set + Referer before giving up.
      armStall();
      res = await fetch(url, {
        headers: {
          "User-Agent": DOWNLOAD_UA,
          Accept: "*/*",
          "Accept-Language": "en-US,en;q=0.9",
          ...(cookie ? { Cookie: cookie } : {}),
          ...(referer ? { Referer: referer } : {}),
        },
        redirect: "follow",
        signal: controller.signal,
      });
      if ((res.status === 403 || res.status === 401 || res.status === 429) && res.body) {
        await res.body.cancel().catch(() => {});
        armStall();
        res = await fetch(url, {
          headers: { ...strictHeaders(referer), ...(cookie ? { Cookie: cookie } : {}) },
          redirect: "follow",
          signal: controller.signal,
        });
      }
    } catch (err) {
      return { ok: false, error: abortReason || `Could not reach ${url}: ${err instanceof Error ? err.message : err}` };
    }
    if (!res.ok || !res.body) {
      return {
        ok: false,
        error:
          `The server answered HTTP ${res.status} for ${url}. ` +
          (res.status === 403 || res.status === 401
            ? `The site is blocking the download — retry passing "referer": "<the page you found this link on>" (webfetch gives you one). If the site shows a bot-check / Anubis page ("Making sure you're not a bot"), use anubis_fetch on this URL — it solves the wall. Otherwise use webfetch on the page to find a different link.`
            : `If this is a page rather than the file itself, call webfetch on it to analyze the HTML and find the real file link.`),
      };
    }

    const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (MAX_BYTES > 0 && declared > MAX_BYTES) {
      return {
        ok: false,
        error:
          `File is ${humanSize(declared)} — larger than the configured per-file cap of ${humanSize(MAX_BYTES)} ` +
          `(raise or remove the MIRAJE_MAX_DOWNLOAD_MB setting).`,
      };
    }

    const dir = downloadsDir();
    ensureDir(dir);
    // The only honest limit left: can the disk actually hold the file?
    if (declared > 0) {
      const free = await freeDiskBytes(dir);
      if (free !== null && declared > free - DISK_HEADROOM) {
        return {
          ok: false,
          error:
            `Not enough disk space: the file is ${humanSize(declared)} but only ${humanSize(free)} is free ` +
            `on the workspace volume. Free some space and retry.`,
        };
      }
    }

    const filename =
      sanitizeFilename(filenameHint) ||
      filenameFromHeaders(res) ||
      filenameFromUrl(url) ||
      `download-${Date.now()}${contentType === "application/pdf" ? ".pdf" : ""}`;
    if (!filename) return { ok: false, error: "Could not determine a filename — pass one explicitly." };

    const target = uniqueTarget(dir, filename);
    const partPath = target + ".part";

    let received = 0;
    let lastDiskCheck = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        received += chunk.length;
        armStall(); // bytes are flowing — reset the stall timer
        if (MAX_BYTES > 0 && received > MAX_BYTES) {
          cb(new Error(`Download exceeded the configured per-file cap of ${humanSize(MAX_BYTES)} (MIRAJE_MAX_DOWNLOAD_MB).`));
          return;
        }
        if (received - lastDiskCheck >= DISK_CHECK_EVERY) {
          lastDiskCheck = received;
          freeDiskBytes(dir)
            .then((free) => {
              if (free !== null && free < DISK_HEADROOM) {
                abortReason = `Ran out of disk space mid-download (less than ${humanSize(DISK_HEADROOM)} left). Free space and retry.`;
                cb(new Error(abortReason));
              } else {
                cb(null, chunk);
              }
            })
            .catch(() => cb(null, chunk));
          return;
        }
        cb(null, chunk);
      },
    });

    try {
      await pipeline(
        Readable.fromWeb(res.body as import("node:stream/web").ReadableStream),
        counter,
        fs.createWriteStream(partPath)
      );
      if (received === 0) {
        fs.rmSync(partPath, { force: true });
        return { ok: false, error: "The server returned an empty body for this URL." };
      }
      fs.renameSync(partPath, target);
    } catch (err) {
      try {
        fs.rmSync(partPath, { force: true });
      } catch {
        /* best effort */
      }
      return { ok: false, error: abortReason || `Download failed: ${err instanceof Error ? err.message : err}` };
    }

  const isHtml = /text\/html/i.test(contentType) || /\.html?$/i.test(target);
  if (isHtml && isVideoPage) {
    // A video-site URL that came back as HTML without yt-dlp — saving the
    // page would be useless; give the model an actionable error instead.
    try {
      fs.rmSync(target, { force: true });
    } catch {
      /* best effort */
    }
    return {
      ok: false,
      error:
        `This looks like a video-page URL and the server returned a web page, not the video. ` +
        `Video sites need yt-dlp: install it with "apt install yt-dlp" (Docker image ships it) or "pip install yt-dlp", ` +
        `or find the direct file link with read_page / web_search and call download_file on that.`,
    };
  }
  if (isHtml && !_retriedAnubis) {
    // Bot-wall check: an Anubis-protected site serves a proof-of-work HTML
    // page instead of the file. Detect it, solve the wall, retry once.
    let head = "";
    try {
      head = fs.readFileSync(target).slice(0, 400_000).toString("utf-8");
    } catch {
      /* best effort */
    }
    const { looksLikeAnubis, looksLikeCloudflare, solveAnubisCookies } = await import("./anubis");
    if (looksLikeAnubis(head)) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        /* best effort */
      }
      if (looksLikeCloudflare(head)) {
        return {
          ok: false,
          error:
            `This site is behind a Cloudflare challenge ("Just a moment…") instead of the file. ` +
            `Cloudflare walls cannot be bypassed automatically — use web_search for a mirror/direct link.`,
        };
      }
      const solved = await solveAnubisCookies(url, referer);
      if (solved.ok && solved.cookie) {
        return directDownload(url, filenameHint, isVideoPage, referer, solved.cookie, true);
      }
      return {
        ok: false,
        error:
          `The download hit the Anubis anti-bot wall ("Making sure you're not a bot") and the automatic bypass failed` +
          `${solved.reason ? ` (${solved.reason})` : ""}${solved.detail ? `: ${solved.detail}` : "."} ` +
          `Try the anubis_fetch tool on this URL (it retries with fresh challenges), or use web_search for a mirror.`,
      };
    }
  }
  const result: DownloadResult = {
    ok: true,
    filename: path.basename(target),
    relPath: `downloads/${path.basename(target)}`,
    size: received,
    contentType: contentType || undefined,
    via: "direct",
  };
  if (isHtml) {
    result.note =
      "The downloaded file is a web page (HTML), not the actual file. Use read_page on the URL to find the real download link, then call download_file on that link.";
  } else if (/^text\/|json|csv|xml|markdown/i.test(contentType) && received <= 2 * 1024 * 1024) {
    try {
      result.preview = fs.readFileSync(target, "utf-8").slice(0, 2000);
    } catch {
      /* preview optional */
    }
  }
    return result;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    clearTimeout(absTimer);
  }
}

/* ------------------------------- yt-dlp path ------------------------------ */

function ytdlpDownload(url: string): Promise<DownloadResult> {
  return new Promise<DownloadResult>((resolve) => {
    const dir = downloadsDir();
    ensureDir(dir);
    const args = [
      "--quiet",
      "--no-playlist",
      "--no-warnings",
      "-P",
      dir,
      "--print",
      "after_move:filepath",
      url,
    ];
    const child = spawn("yt-dlp", args, { cwd: dir });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (r: DownloadResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish({ ok: false, error: `yt-dlp timed out after ${YTDLP_TIMEOUT_MS / 60000} minutes.` });
    }, YTDLP_TIMEOUT_MS);

    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < 20000) stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 20000) stderr += d.toString();
    });
    child.on("error", (err) => {
      finish({ ok: false, error: `yt-dlp failed to start: ${err.message}. Install it with "apt install yt-dlp" or "pip install yt-dlp".` });
    });
    child.on("close", (code) => {
      const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
      const lastPath = [...lines].reverse().find((l) => fs.existsSync(l));
      if (code === 0 && lastPath) {
        let size = 0;
        try {
          size = fs.statSync(lastPath).size;
        } catch {
          /* ignore */
        }
        finish({
          ok: true,
          filename: path.basename(lastPath),
          relPath: `downloads/${path.basename(lastPath)}`,
          size,
          via: "yt-dlp",
        });
        return;
      }
      const tail = (stderr || stdout || "unknown error").trim().split("\n").slice(-4).join(" | ").slice(0, 900);
      finish({
        ok: false,
        error:
          `yt-dlp could not download this media (exit ${code}). Last error: ${tail}. ` +
          `Tip: run "yt-dlp -U" (or update the system package) — video sites change frequently.`,
      });
    });
  });
}

/* ------------------------------- entry point ------------------------------ */

export async function downloadUrl(
  url: string,
  filenameHint = "",
  opts: DownloadOptions = {}
): Promise<DownloadResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: `"${url}" is not a valid URL.` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http(s) URLs can be downloaded." };
  }

  const isVideoPage = VIDEO_SITE_RE.test(parsed.hostname) && !MEDIA_EXT_RE.test(parsed.pathname);
  if (isVideoPage && (await hasYtDlp())) {
    const r = await ytdlpDownload(url);
    return r.ok && filenameHint && r.filename ? { ...r } : r;
  }
  // If a solved Anubis cookie already exists for this origin (previous call
  // solved the wall), use it right away instead of downloading a challenge page.
  let cookie = opts.cookie;
  if (!cookie) {
    try {
      const { anubisCookieFor } = await import("./anubis");
      cookie = anubisCookieFor(parsed.origin) ?? undefined;
    } catch {
      /* anubis module unavailable — plain path */
    }
  }
  return directDownload(url, filenameHint, isVideoPage, opts.referer, cookie);
}

/** Live download limits for tool descriptions / status pages. */
export const DOWNLOAD_LIMITS = {
  maxBytes: MAX_BYTES, // 0 = unlimited
  unlimited: MAX_BYTES === 0,
  maxBytesLabel: MAX_BYTES > 0 ? humanSize(MAX_BYTES) : "unlimited (only free disk space)",
  stallTimeoutMs: STALL_TIMEOUT_MS,
  directTimeoutMs: DIRECT_ABS_TIMEOUT_MS,
};
