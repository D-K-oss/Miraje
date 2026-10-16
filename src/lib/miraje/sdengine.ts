import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db } from "@/lib/db";
import { binDir, dataDir, ensureDir, galleryDir, modelsDir, resolveStoredPath } from "./workspace";
import { looksLikeImageModel } from "./catalog";

/* ------------------------------------------------------------------ */
/* Miraje image engine — stable-diffusion.cpp                          */
/*                                                                     */
/* Local image generation for the Gallery, using the same quantized    */
/* checkpoints the Cookbook installs (SD 1.5 / SDXL / Flux GGUF).      */
/* The `sd` binary is fetched on demand from the stable-diffusion.cpp  */
/* GitHub releases (like yt-dlp in the Docker image), so the base      */
/* image stays small and CPU-only machines work out of the box.        */
/* ------------------------------------------------------------------ */

const SD_REPO = "leejet/stable-diffusion.cpp";
export const SD_VERSION_TIMEOUT = 8_000;
const GEN_TIMEOUT_MS = 30 * 60_000;
export interface ImageModelInfo {
  file: string;
  sizeGB: number;
  isFlux: boolean;
  missingCompanions: string[]; // Flux only: clip / t5xxl / vae that must be added
}

export interface GenParams {
  modelFile: string;
  prompt: string;
  negative: string;
  width: number;
  height: number;
  steps: number;
  cfgScale: number;
  sampler: string;
  seed: number; // -1 = random
  strength: number; // img2img
  sourcePath: string | null; // absolute path of the init image
  guidance: number; // Flux distillation guidance
}

export const SAMPLERS = [
  "euler_a",
  "euler",
  "heun",
  "dpm2",
  "dpm++2s_a",
  "dpm++2m",
  "dpm++2mv2",
  "ipndm",
  "lcm",
] as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function sanitizeParams(raw: Partial<GenParams>): GenParams {
  const round64 = (v: number) => clamp(Math.round(v / 64) * 64, 128, 2048);
  const sampler = (SAMPLERS as readonly string[]).includes(String(raw.sampler)) ? String(raw.sampler) : "euler_a";
  return {
    modelFile: path.basename(String(raw.modelFile ?? "")),
    prompt: String(raw.prompt ?? "").slice(0, 2000),
    negative: String(raw.negative ?? "").slice(0, 2000),
    width: round64(Number(raw.width) || 512),
    height: round64(Number(raw.height) || 512),
    steps: clamp(Math.round(Number(raw.steps) || 20), 1, 150),
    cfgScale: clamp(Number(raw.cfgScale ?? 7), 0, 30),
    sampler,
    seed: Number.isFinite(Number(raw.seed)) ? Math.trunc(Number(raw.seed)) : -1,
    strength: clamp(Number(raw.strength ?? 0.75), 0.05, 1),
    sourcePath: raw.sourcePath && fs.existsSync(raw.sourcePath) ? raw.sourcePath : null,
    guidance: clamp(Number(raw.guidance ?? 3.5), 0, 30),
  };
}

/* ------------------------------------------------------------------ */
/* Binary management                                                   */
/* ------------------------------------------------------------------ */

/** Install root: the binary AND its shared libs live here (dynamic build). */
export function sdHomeDir(): string {
  return path.join(binDir(), "sd");
}

function findSdBinary(): string | null {
  const override = process.env.MIRAJE_SD_BIN;
  if (override && fs.existsSync(override)) return override;
  const names = ["sd-cli", "sd", "sd-cli.exe", "sd.exe"];
  try {
    const entries = fs.readdirSync(sdHomeDir());
    for (const n of names) if (entries.includes(n)) return path.join(sdHomeDir(), n);
    // some archives nest everything in a subfolder
    for (const e of entries) {
      const p = path.join(sdHomeDir(), e);
      try {
        if (fs.statSync(p).isDirectory()) {
          const inner = fs.readdirSync(p);
          for (const n of names) if (inner.includes(n)) return path.join(p, n);
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* not installed */
  }
  return null;
}

export function sdBinaryPath(): string {
  return findSdBinary() ?? path.join(sdHomeDir(), process.platform === "win32" ? "sd-cli.exe" : "sd-cli");
}

export function sdBinaryReady(): boolean {
  const p = findSdBinary();
  if (!p) return false;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Shared-library env so the dynamic build finds its ggml/webp libs. */
function sdEnv(): NodeJS.ProcessEnv {
  const libDir = path.dirname(sdBinaryPath());
  const env = { ...process.env };
  if (process.platform === "win32") {
    env.PATH = `${libDir};${env.PATH ?? ""}`;
  } else {
    const key = process.platform === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH";
    env[key] = env[key] ? `${libDir}:${env[key]}` : libDir;
  }
  return env;
}

export function sdVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(sdBinaryPath(), ["--version"], { timeout: SD_VERSION_TIMEOUT, env: sdEnv() }, (err, stdout) => {
      resolve(err ? null : String(stdout ?? "").trim().split(/\r?\n/)[0] || "stable-diffusion.cpp");
    });
  });
}

function cpuHasAvx2(): boolean {
  if (process.platform === "darwin") return os.arch() === "x64"; // Rosetta handles avx2 builds
  if (process.platform !== "linux") return true; // Windows: assume a modern CPU
  try {
    const info = fs.readFileSync("/proc/cpuinfo", "utf-8");
    return /\bavx2\b/.test(info);
  } catch {
    return true;
  }
}

interface GhRelease {
  tag_name?: string;
  assets?: Array<{ name?: string; browser_download_url?: string }>;
}

function pickAsset(assets: Array<{ name?: string; browser_download_url?: string }>): string | null {
  const override = process.env.MIRAJE_SD_ASSET;
  if (override) {
    const hit = assets.find((a) => a.name && a.browser_download_url && new RegExp(override, "i").test(a.name));
    if (hit?.browser_download_url) return hit.browser_download_url;
  }
  // New layout (2025-10+): sd-<sha>-bin-<OS>-<build>-<arch>.zip — CPU build is
  // the plain name; vulkan/rocm/cuda variants carry an explicit suffix.
  // Old layout: bin-linux-avx2-x64.zip style. CPU builds are preferred.
  const avx2 = cpuHasAvx2();
  const prefs: RegExp[] =
    process.platform === "darwin"
      ? os.arch() === "arm64"
        ? [/bin-Darwin.*arm64\.zip$/i, /bin-macos-arm64\.zip$/i, /bin-macos-x64\.zip$/i]
        : [/bin-Darwin.*x86_64\.zip$/i, /bin-Darwin.*arm64\.zip$/i, /bin-macos-x64\.zip$/i]
      : process.platform === "win32"
        ? avx2
          ? [/bin-win-cpu-x64\.zip$/i, /bin-win-avx2-x64\.zip$/i, /bin-win-x64\.zip$/i]
          : [/bin-win-noavx-x64\.zip$/i, /bin-win-avx-x64\.zip$/i, /bin-win-cpu-x64\.zip$/i]
        : os.arch() === "arm64"
          ? [/bin-linux.*aarch64\.zip$/i, /bin-linux.*arm64\.zip$/i, /bin-linux-arm64\.zip$/i]
          : avx2
            ? [/bin-Linux[^/]*x86_64\.zip$/i, /bin-linux-avx2-x64\.zip$/i, /bin-linux-x64\.zip$/i, /bin-linux-avx-x64\.zip$/i]
            : [/bin-linux-noavx-x64\.zip$/i, /bin-linux-avx-x64\.zip$/i, /bin-Linux[^/]*x86_64\.zip$/i];
  for (const re of prefs) {
    const hit = assets.find((a) => a.name && re.test(a.name) && a.browser_download_url);
    if (hit?.browser_download_url) return hit.browser_download_url;
  }
  return null;
}

/** Release assets via the GitHub API, with an HTML-scrape fallback (rate limits). */
async function latestReleaseAssets(log: (line: string) => void): Promise<string | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${SD_REPO}/releases/latest`, {
      headers: { "User-Agent": "Miraje/1.0", Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const rel = (await res.json()) as GhRelease;
      const url = pickAsset(rel.assets ?? []);
      if (url) return url;
      log(`! No suitable prebuilt asset in release ${rel.tag_name ?? "?"}`);
    } else {
      log(`! GitHub API responded ${res.status} — falling back to the releases page`);
    }
  } catch {
    log("! GitHub API unreachable — falling back to the releases page");
  }

  // Fallback: follow the /releases/latest redirect, then scrape the asset list.
  try {
    const head = await fetch(`https://github.com/${SD_REPO}/releases/latest`, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    const loc = head.headers.get("location") ?? "";
    const tag = loc.split("/tag/")[1]?.split(/[?#]/)[0];
    if (!tag) throw new Error("could not resolve the latest release tag");
    const page = await fetch(`https://github.com/${SD_REPO}/releases/expanded_assets/${tag}`, {
      headers: { "User-Agent": "Miraje/1.0" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!page.ok) throw new Error(`asset listing failed (HTTP ${page.status})`);
    const html = await page.text();
    const urls = [...html.matchAll(/href="(\/[^"]+\/releases\/download\/[^"]+\.zip)"/g)].map((m) => `https://github.com${m[1].replace(/&amp;/g, "&")}`);
    return pickAsset(urls.map((u) => ({ name: u.split("/").pop() ?? "", browser_download_url: u })));
  } catch {
    return null;
  }
}

function extractZip(zipPath: string, destDir: string): Promise<void> {
  const attempts: Array<[string, string[]]> = [
    ["unzip", ["-o", zipPath, "-d", destDir]],
    ["python3", ["-m", "zipfile", "-e", zipPath, destDir]],
    ["bsdtar", ["-xf", zipPath, "-C", destDir]],
  ];
  return new Promise((resolve, reject) => {
    const tryNext = (i: number) => {
      if (i >= attempts.length) return reject(new Error("no unzip tool available (tried unzip, python3, bsdtar)"));
      const [cmd, args] = attempts[i];
      execFile(cmd, args, { timeout: 120_000 }, (err) => {
        if (!err) return resolve();
        tryNext(i + 1);
      });
    };
    tryNext(0);
  });
}

/* ------------------------------------------------------------------ */
/* Image model discovery                                               */
/* ------------------------------------------------------------------ */

function findCompanion(re: RegExp): string | null {
  try {
    const hit = fs
      .readdirSync(modelsDir())
      .find((f) => re.test(f) && !f.endsWith(".part"));
    return hit ?? null;
  } catch {
    return null;
  }
}

export function listImageModels(): ImageModelInfo[] {
  ensureDir(modelsDir());
  let files: string[] = [];
  try {
    files = fs.readdirSync(modelsDir());
  } catch {
    return [];
  }
  const out: ImageModelInfo[] = [];
  for (const f of files) {
    if (!/\.(gguf|safetensors)$/i.test(f) || f.endsWith(".part")) continue;
    if (!looksLikeImageModel(f)) continue;
    let sizeGB = 0;
    try {
      sizeGB = Math.round((fs.statSync(path.join(modelsDir(), f)).size / 1024 ** 3) * 10) / 10;
    } catch {
      /* ignore */
    }
    const isFlux = /flux/i.test(f) && !/merged|all-?in-?one/i.test(f);
    const missingCompanions: string[] = [];
    if (isFlux) {
      if (!findCompanion(/^clip[_-]?l.*\.(safetensors|gguf)$/i)) missingCompanions.push("clip_l.safetensors");
      if (!findCompanion(/^t5xxl.*\.(safetensors|gguf)$/i)) missingCompanions.push("t5xxl (fp16 or Q4 gguf)");
      if (!findCompanion(/^(ae|.*[.-])?vae.*\.(safetensors|gguf)$/i) && !findCompanion(/^ae\.safetensors$/i)) missingCompanions.push("ae.safetensors (Flux VAE)");
    }
    out.push({ file: f, sizeGB, isFlux, missingCompanions });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/* ------------------------------------------------------------------ */
/* Generation job manager (survives dev hot reload via globalThis)     */
/* ------------------------------------------------------------------ */

export interface GalleryJob {
  id: string;
  type: "install" | "generate";
  status: "queued" | "running" | "done" | "error";
  stage: string;
  progress: number; // 0..100
  logs: string[];
  error: string | null;
  imageId: string | null;
  startedAt: number;
}

const g = globalThis as unknown as {
  __mirajeGalleryJobs?: Map<string, GalleryJob>;
  __mirajeGalleryQueue?: Promise<unknown>;
  __mirajeSdInstall?: Promise<{ ok: boolean; error?: string }>;
};
const jobs: Map<string, GalleryJob> = (g.__mirajeGalleryJobs ??= new Map());

export function getGalleryJob(id: string): GalleryJob | null {
  return jobs.get(id) ?? null;
}

export function latestGalleryJob(): GalleryJob | null {
  const all = [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  return all.find((j) => j.status === "running" || j.status === "queued") ?? all[0] ?? null;
}

function newJob(type: GalleryJob["type"], stage: string): GalleryJob {
  const job: GalleryJob = {
    id: Math.random().toString(36).slice(2, 10),
    type,
    status: "queued",
    stage,
    progress: 0,
    logs: [],
    error: null,
    imageId: null,
    startedAt: Date.now(),
  };
  jobs.set(job.id, job);
  // keep the map bounded
  if (jobs.size > 12) {
    const oldest = [...jobs.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
    if (oldest && oldest.status !== "running") jobs.delete(oldest.id);
  }
  return job;
}

function pushLog(job: GalleryJob, line: string) {
  const l = line.trim();
  if (!l) return;
  if (job.logs.length >= 300) job.logs.shift();
  job.logs.push(l.slice(0, 500));
}

/** Heavy engine work runs one at a time. */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const prev = g.__mirajeGalleryQueue ?? Promise.resolve();
  const next = prev.then(task, task);
  g.__mirajeGalleryQueue = next.catch(() => {});
  return next;
}

/* ------------------------------------------------------------------ */
/* Engine install                                                      */
/* ------------------------------------------------------------------ */

export function ensureSdBinary(log: (line: string) => void): Promise<{ ok: boolean; error?: string }> {
  if (sdBinaryReady()) return Promise.resolve({ ok: true });
  if (g.__mirajeSdInstall) return g.__mirajeSdInstall;

  const task = (async () => {
    ensureDir(binDir());
    log("Fetching the stable-diffusion.cpp release for this platform…");
    const assetUrl = await latestReleaseAssets(log);
    if (!assetUrl) {
      const msg = "Could not find a prebuilt stable-diffusion.cpp build for this platform. You can set MIRAJE_SD_ASSET to a release-asset name regex, or MIRAJE_SD_BIN to an existing binary.";
      log(`✗ ${msg}`);
      return { ok: false, error: msg };
    }
    const name = assetUrl.split("/").pop() ?? "sd.zip";
    log(`Downloading ${name}…`);
    const tmpRoot = path.join(binDir(), `tmp-${Date.now().toString(36)}`);
    const zipPath = path.join(tmpRoot, name);
    try {
      ensureDir(tmpRoot);
      const res = await fetch(assetUrl, { redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} while downloading the engine`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(zipPath, buf);
      log(`Downloaded ${(buf.byteLength / 1024 / 1024).toFixed(1)} MB — extracting…`);
      // fresh install dir: the dynamic builds ship shared libs next to the binary
      try {
        fs.rmSync(sdHomeDir(), { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      ensureDir(sdHomeDir());
      await extractZip(zipPath, sdHomeDir());
      const found = findSdBinary();
      if (!found) throw new Error("the `sd`/`sd-cli` binary was not found inside the archive");
      fs.chmodSync(found, 0o755);
      const version = await sdVersion();
      log(version ? `✓ Image engine ready — ${version}` : "✓ Image engine installed");
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`✗ Engine install failed: ${msg}`);
      return { ok: false, error: msg };
    } finally {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  })();

  g.__mirajeSdInstall = task.then(
    (r) => {
      g.__mirajeSdInstall = undefined;
      return r;
    },
    (e) => {
      g.__mirajeSdInstall = undefined;
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  );
  return g.__mirajeSdInstall;
}

export function startEngineInstall(): GalleryJob {
  const job = newJob("install", "Installing image engine…");
  job.status = "running";
  void enqueue(async () => {
    const r = await ensureSdBinary((line) => pushLog(job, line));
    if (r.ok) {
      job.status = "done";
      job.stage = "Engine installed";
      job.progress = 100;
    } else {
      job.status = "error";
      job.error = r.error ?? "Engine install failed";
    }
  });
  return job;
}

/* ------------------------------------------------------------------ */
/* Generation                                                          */
/* ------------------------------------------------------------------ */

function buildArgs(p: GenParams, modelPath: string, outPath: string): { args: string[]; missing: string[] } {
  const isFlux = /flux/i.test(p.modelFile) && !/merged|all-?in-?one/i.test(p.modelFile);
  const missing: string[] = [];
  const args: string[] = [];

  if (isFlux) {
    const clip = findCompanion(/^clip[_-]?l.*\.(safetensors|gguf)$/i);
    const t5 = findCompanion(/^t5xxl.*\.(safetensors|gguf)$/i);
    const vae = findCompanion(/^(ae|.*[.-])?vae.*\.(safetensors|gguf)$/i) ?? findCompanion(/^ae\.safetensors$/i);
    if (!clip) missing.push("clip_l.safetensors");
    if (!t5) missing.push("t5xxl (fp16 or Q4 gguf)");
    if (!vae) missing.push("ae.safetensors (Flux VAE)");
    if (missing.length) return { args, missing };
    args.push("--diffusion-model", modelPath, "--clip", path.join(modelsDir(), clip!), "--t5xxl", path.join(modelsDir(), t5!), "--vae", path.join(modelsDir(), vae!));
    args.push("--guidance", String(p.guidance));
    args.push("--cfg-scale", "1");
  } else {
    args.push("-m", modelPath);
    args.push("--cfg-scale", String(p.cfgScale));
  }

  args.push("-p", p.prompt);
  if (p.negative.trim() && !isFlux) args.push("-n", p.negative);
  args.push("-W", String(p.width), "-H", String(p.height));
  args.push("--steps", String(p.steps));
  args.push("--sampling-method", p.sampler);
  args.push("--seed", String(p.seed));
  if (p.sourcePath) {
    args.push("--init-img", p.sourcePath);
    args.push("--strength", String(p.strength));
  }
  args.push("-o", outPath);
  return { args, missing };
}

export function startGeneration(raw: Partial<GenParams>): { job: GalleryJob } | { error: string } {
  const params = sanitizeParams(raw);
  if (!params.modelFile) return { error: "Pick an image model first" };
  if (!params.prompt.trim()) return { error: "Describe the image you want" };
  const modelPath = path.join(modelsDir(), params.modelFile);
  if (!fs.existsSync(modelPath)) return { error: `Model "${params.modelFile}" is not installed — install it from the Cookbook` };

  const mode = params.sourcePath ? "img2img" : "txt2img";
  const job = newJob("generate", mode === "img2img" ? "Preparing reference image…" : "Loading model…");
  job.status = "running";

  void enqueue(async () => {
    const t0 = Date.now();
    try {
      if (!sdBinaryReady()) {
        job.stage = "Installing image engine…";
        const inst = await ensureSdBinary((line) => pushLog(job, line));
        if (!inst.ok) throw new Error(inst.error ?? "Image engine could not be installed");
      }

      ensureDir(galleryDir());
      const outToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const outPath = path.join(galleryDir(), `${outToken}.png`);
      const { args, missing } = buildArgs(params, modelPath, outPath);
      if (missing.length) {
        throw new Error(
          `Flux needs companion files next to the model in data/workspace/models: ${missing.join(", ")}. Download them from any Flux companion repo via the Cookbook.`
        );
      }

      pushLog(job, `$ sd ${args.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ").slice(0, 400)}`);
      job.stage = mode === "img2img" ? "Painting over your reference…" : "Generating…";

      const actualSeed = await new Promise<number>((resolve, reject) => {
        const child = spawn(sdBinaryPath(), args, { stdio: ["ignore", "ignore", "pipe"], env: sdEnv() });
        let seedSeen = params.seed;
        let stderrTail = "";
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
          reject(new Error("Generation timed out"));
        }, GEN_TIMEOUT_MS);

        child.stderr.on("data", (d: Buffer) => {
          for (const line of d.toString().split(/\r?\n/)) {
            const l = line.trim();
            if (!l) continue;
            pushLog(job, l);
            const pm = l.match(/(\d+)\s*\/\s*(\d+)/);
            if (pm && /step|it\/s|sampling|denois/i.test(l)) {
              const total = Number(pm[2]);
              if (total > 0) {
                job.progress = Math.min(99, Math.round((Number(pm[1]) / total) * 100));
              }
            }
            const sm = l.match(/seed[=:\s]+(\d+)/i);
            if (sm) seedSeen = Number(sm[1]);
            stderrTail = (stderrTail + "\n" + l).slice(-2000);
          }
        });
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0 && fs.existsSync(outPath)) return resolve(seedSeen);
          const m = stderrTail.split("\n").filter(Boolean).slice(-2).join(" · ");
          reject(new Error(m || `Image engine exited with code ${code ?? "?"}`));
        });
      });

      const durationMs = Date.now() - t0;
      const row = await db.galleryImage.create({
        data: {
          prompt: params.prompt,
          negative: params.negative,
          model: params.modelFile,
          mode,
          size: `${params.width}x${params.height}`,
          steps: params.steps,
          cfgScale: params.cfgScale,
          sampler: params.sampler,
          seed: actualSeed,
          strength: params.strength,
          sourceId: "",
          durationMs,
          path: outPath,
        },
      });
      job.imageId = row.id;
      job.progress = 100;
      job.status = "done";
      job.stage = `Done in ${(durationMs / 1000).toFixed(1)}s`;
    } catch (err) {
      job.status = "error";
      job.error = err instanceof Error ? err.message.slice(0, 400) : String(err);
      job.stage = "Failed";
    }
  });

  return { job };
}

/** Absolute path of a stored gallery file (for img2img source + downloads). */
export function galleryFilePath(storedPath: string): string {
  return resolveStoredPath(storedPath);
}

export { dataDir };
