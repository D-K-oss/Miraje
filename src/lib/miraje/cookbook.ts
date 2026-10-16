import os from "node:os";
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { modelsDir, ensureDir } from "./workspace";

/* ------------------------------------------------------------------ */
/* Hardware scan                                                       */
/* ------------------------------------------------------------------ */

export interface HardwareInfo {
  cpuModel: string;
  cores: number;
  ramGB: number;
  ramFreeGB: number;
  gpu: { name: string; vramGB: number } | null;
  gpuKind: "cuda" | "vulkan" | "metal" | "none";
  diskFreeGB: number;
  platform: string;
  budgetGB: number; // usable weight for a gguf file
  maxParams: string; // human verdict e.g. "up to ~8B (Q4_K_M)"
  recommendations: Array<{ label: string; repo: string; file: string; sizeGB: number; note: string }>;
  runtimes: { ollama: boolean; lmstudio: boolean; python: boolean };
}

async function probeNvidia(): Promise<{ name: string; vramGB: number } | null> {
  return new Promise((resolve) => {
    const child = spawn("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      if (code !== 0) return resolve(null);
      const [name, mib] = out.trim().split(/\n/)[0]?.split(",").map((s) => s.trim()) ?? [];
      const vram = Number(mib);
      if (name && Number.isFinite(vram)) resolve({ name, vramGB: Math.round((vram / 1024) * 10) / 10 });
      else resolve(null);
    });
    setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      resolve(null);
    }, 3000);
  });
}

async function diskFreeBytes(dir: string): Promise<number> {
  try {
    const statfs = (fs as unknown as { statfs?: (p: string, cb: (err: Error | null, stats: { bavail: number; bsize: number }) => void) => void }).statfs;
    if (!statfs) return 0;
    return await new Promise((resolve) => {
      statfs.call(fs, dir, (err, stats) => {
        if (err) return resolve(0);
        resolve(stats.bavail * stats.bsize);
      });
    });
  } catch {
    return 0;
  }
}

async function probeOpenAiEndpoint(url: string): Promise<boolean> {
  try {
    const res = await fetch(url.replace(/\/+$/, "") + "/models", { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

const SHORTLIST: Array<{ label: string; repo: string; file: string; sizeGB: number; note: string; minGB: number }> = [
  { label: "Qwen3 1.7B Q4_K_M", repo: "Qwen/Qwen3-1.7B-GGUF", file: "Qwen3-1.7B-Q4_K_M.gguf", sizeGB: 1.2, note: "snappy little generalist", minGB: 1.5 },
  { label: "Llama 3.2 3B Q4_K_M", repo: "bartowski/Llama-3.2-3B-Instruct-GGUF", file: "Llama-3.2-3B-Instruct-Q4_K_M.gguf", sizeGB: 2.0, note: "great small all-rounder", minGB: 2.5 },
  { label: "Qwen3 4B Q4_K_M", repo: "Qwen/Qwen3-4B-GGUF", file: "Qwen3-4B-Q4_K_M.gguf", sizeGB: 2.5, note: "strong reasoning for its size", minGB: 3.0 },
  { label: "Phi-4-mini 3.8B Q4_K_M", repo: "microsoft/Phi-4-mini-instruct-gguf", file: "phi-4-mini-q4_k_m.gguf", sizeGB: 2.6, note: "excellent at code & math", minGB: 3.2 },
  { label: "Mistral 7B Q4_K_M", repo: "bartowski/Mistral-7B-Instruct-v0.3-GGUF", file: "Mistral-7B-Instruct-v0.3-Q4_K_M.gguf", sizeGB: 4.4, note: "classic 7B workhorse", minGB: 5.0 },
  { label: "Qwen3 8B Q4_K_M", repo: "Qwen/Qwen3-8B-GGUF", file: "Qwen3-8B-Q4_K_M.gguf", sizeGB: 5.0, note: "top-tier 8B quality", minGB: 5.8 },
  { label: "Qwen3 14B Q4_K_M", repo: "Qwen/Qwen3-14B-GGUF", file: "Qwen3-14B-Q4_K_M.gguf", sizeGB: 9.0, note: "near-frontier quality", minGB: 10.5 },
  { label: "Gemma 3 27B Q4_K_M", repo: "google/gemma-3-27b-it-gguf", file: "gemma-3-27b-it-Q4_K_M.gguf", sizeGB: 16.5, note: "heavyweight open model", minGB: 19 },
  { label: "Qwen3 32B Q4_K_M", repo: "Qwen/Qwen3-32B-GGUF", file: "Qwen3-32B-Q4_K_M.gguf", sizeGB: 19.0, note: "max quality, needs RAM", minGB: 22 },
];

export async function scanHardware(): Promise<HardwareInfo> {
  ensureDir(modelsDir());
  const cpus = os.cpus();
  const ramGB = os.totalmem() / 1024 ** 3;
  const ramFreeGB = os.freemem() / 1024 ** 3;
  const diskFreeGB = (await diskFreeBytes(modelsDir())) / 1024 ** 3;

  let gpu: { name: string; vramGB: number } | null = null;
  let gpuKind: HardwareInfo["gpuKind"] = "none";
  if (process.platform === "darwin" && os.arch() !== "x64") {
    gpuKind = "metal";
    gpu = { name: "Apple Silicon GPU (unified memory)", vramGB: Math.round(ramGB * 0.65) };
  } else {
    const nv = await probeNvidia();
    if (nv) {
      gpu = nv;
      gpuKind = "cuda";
    }
  }

  // Weight budget: VRAM if dedicated GPU, else RAM (leave headroom for OS + context)
  const budgetGB = gpu && gpuKind === "cuda" ? Math.min(gpu.vramGB * 0.9, ramGB * 0.75) : ramGB * 0.55;
  const verdict =
    budgetGB >= 22 ? "up to ~32B params (Q4)" :
    budgetGB >= 10.5 ? "up to ~14B params (Q4)" :
    budgetGB >= 5.5 ? "up to ~8B params (Q4)" :
    budgetGB >= 3.2 ? "up to ~4B params (Q4)" :
    budgetGB >= 2.2 ? "up to ~3B params (Q4)" :
    "1-2B params (Q4) — small but useful";

  const recommendations = SHORTLIST.filter((m) => m.minGB <= budgetGB && m.sizeGB <= diskFreeGB + 1)
    .slice(-4)
    .map(({ label, repo, file, sizeGB, note }) => ({ label, repo, file, sizeGB, note }));

  const [ollama, lmstudio] = await Promise.all([
    probeOpenAiEndpoint("http://127.0.0.1:11434/v1"),
    probeOpenAiEndpoint("http://127.0.0.1:1234/v1"),
  ]);
  let python = false;
  try {
    python = await new Promise<boolean>((resolve) => {
      const c = spawn("python3", ["--version"], { stdio: "ignore" });
      c.on("error", () => resolve(false));
      c.on("close", (code) => resolve(code === 0));
    });
  } catch {
    /* ignore */
  }

  return {
    cpuModel: cpus[0]?.model?.replace(/@.*$/, "").trim() ?? "CPU",
    cores: cpus.length,
    ramGB: Math.round(ramGB),
    ramFreeGB: Math.round(ramFreeGB),
    gpu,
    gpuKind,
    diskFreeGB: Math.round(diskFreeGB),
    platform: `${process.platform}/${os.arch()}`,
    budgetGB: Math.round(budgetGB * 10) / 10,
    maxParams: verdict,
    recommendations,
    runtimes: { ollama, lmstudio, python },
  };
}

/* ------------------------------------------------------------------ */
/* HuggingFace search                                                  */
/* ------------------------------------------------------------------ */

export interface HfModel {
  repo: string;
  author: string;
  name: string;
  downloads: number;
  likes: number;
  files: Array<{ name: string; sizeGB: number }>;
  pipelineTag?: string;
  bestFile?: { name: string; sizeGB: number };
}

interface HfApiModel {
  id?: string;
  likes?: number;
  downloads?: number;
  pipeline_tag?: string;
  siblings?: Array<{ rfilename?: string }>;
}

interface HfTreeEntry {
  path?: string;
  size?: number;
  type?: string;
}

async function fetchRepoGgufFiles(repo: string): Promise<Array<{ name: string; sizeGB: number }>> {
  try {
    const res = await fetch(
      `https://huggingface.co/api/models/${repo}/tree/main?recursive=true`,
      { signal: AbortSignal.timeout(12000) }
    );
    if (!res.ok) return [];
    const tree = (await res.json()) as HfTreeEntry[];
    return tree
      .filter((e) => e.type === "file" && e.path?.toLowerCase().endsWith(".gguf"))
      .map((e) => ({ name: e.path ?? "", sizeGB: Math.round(((e.size ?? 0) / 1024 ** 3) * 10) / 10 }))
      .filter((f) => f.name)
      .sort((a, b) => a.sizeGB - b.sizeGB);
  } catch {
    return [];
  }
}

export async function searchHuggingFace(query: string, limit = 20): Promise<HfModel[]> {
  // Make sure GGUF repos surface even if the user didn't type "gguf".
  const term = /gguf/i.test(query) ? query : `${query} gguf`;
  const url =
    `https://huggingface.co/api/models?search=${encodeURIComponent(term)}&limit=${limit}` +
    `&filter=text-generation&sort=downloads&direction=-1&full=true`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HuggingFace search failed (HTTP ${res.status})`);
  const data = (await res.json()) as HfApiModel[];
  const candidates: HfModel[] = [];
  for (const m of data) {
    if (!m.id) continue;
    const ggufNames = (m.siblings ?? [])
      .map((s) => s.rfilename ?? "")
      .filter((n) => n.toLowerCase().endsWith(".gguf"));
    if (!ggufNames.length) continue;
    const [author, ...rest] = m.id.split("/");
    candidates.push({
      repo: m.id,
      author: author ?? "",
      name: rest.join("/") || m.id,
      downloads: m.downloads ?? 0,
      likes: m.likes ?? 0,
      files: ggufNames.slice(0, 12).map((name) => ({ name, sizeGB: 0 })),
      pipelineTag: m.pipeline_tag,
      bestFile: ggufNames.find((f) => /q4_k_m/i.test(f)) ?? ggufNames[0] ? { name: ggufNames.find((f) => /q4_k_m/i.test(f)) ?? ggufNames[0], sizeGB: 0 } : undefined,
    });
  }
  // Enrich the most relevant repos with real file sizes (parallel, capped).
  const top = candidates.slice(0, 12);
  await Promise.all(
    top.map(async (model) => {
      const files = await fetchRepoGgufFiles(model.repo);
      if (files.length) {
        model.files = files.slice(0, 12);
        model.bestFile =
          files.find((f) => /q4_k_m/i.test(f.name)) ?? files[0];
      }
    })
  );
  return candidates;
}

/* ------------------------------------------------------------------ */
/* Download manager (survives dev hot reload via globalThis)           */
/* ------------------------------------------------------------------ */

export interface DownloadJob {
  id: string;
  repo: string;
  /** display name — first file (plus a "+N more" marker when multi-file) */
  file: string;
  destPath: string;
  totalBytes: number;
  loadedBytes: number;
  speedMBs: number;
  status: "downloading" | "done" | "error" | "cancelled";
  error: string | null;
  startedAt: number;
  controller: AbortController | null;
  /** full download list (sharded checkpoints) — single-file jobs have one entry */
  files: string[];
}

const g = globalThis as unknown as { __mirajeDownloads?: Map<string, DownloadJob> };
const jobs: Map<string, DownloadJob> = (g.__mirajeDownloads ??= new Map());

export function getJob(id: string): DownloadJob | null {
  return jobs.get(id) ?? null;
}

export function allJobs(): DownloadJob[] {
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 12);
}

function safeFileName(file: string): string {
  return path.basename(file).replace(/[^\w.@+-]/g, "_");
}

export function startDownload(repo: string, file: string | string[]): DownloadJob {
  const files = (Array.isArray(file) ? file : [file]).map((f) => String(f)).filter(Boolean);
  const first = files[0] ?? "";
  const display = files.length > 1 ? `${path.basename(first)} (+${files.length - 1} more)` : first;
  const id = Math.random().toString(36).slice(2, 10);
  const destPath = path.join(modelsDir(), safeFileName(first));
  ensureDir(modelsDir());

  const job: DownloadJob = {
    id,
    repo,
    file: display,
    destPath,
    totalBytes: 0,
    loadedBytes: 0,
    speedMBs: 0,
    status: "downloading",
    error: null,
    startedAt: Date.now(),
    controller: new AbortController(),
    files,
  };
  jobs.set(id, job);

  (async () => {
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      const destPath = path.join(modelsDir(), safeFileName(file));
      // Skip shards that are already on disk (resume of a sharded install).
      if (fs.existsSync(destPath)) continue;
      const url = `https://huggingface.co/${repo}/resolve/main/${file}`;
      try {
        const res = await fetch(url, {
          redirect: "follow",
          signal: job.controller!.signal,
          headers: { "User-Agent": "Miraje/1.0 (self-hosted workspace)" },
        });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} while fetching model file`);
        const total = Number(res.headers.get("content-length") ?? 0);
        job.totalBytes += total;

        const tmpPath = destPath + ".part";
        const nodeStream = fs.createWriteStream(tmpPath);
        const reader = res.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
        let lastTick = Date.now();
        let lastBytes = job.loadedBytes;

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          nodeStream.write(Buffer.from(value));
          job.loadedBytes += value.byteLength;
          const now = Date.now();
          if (now - lastTick > 700) {
            job.speedMBs = Math.round(((job.loadedBytes - lastBytes) / (now - lastTick) / 1024) * 10) / 10;
            lastTick = now;
            lastBytes = job.loadedBytes;
            if (jobs.get(id)?.status === "cancelled") {
              reader.cancel().catch(() => {});
              return;
            }
          }
        }
        await new Promise<void>((resolve, reject) => {
          nodeStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
        nodeStream.close();

        const current = jobs.get(id);
        if (current?.status === "cancelled") {
          fs.rmSync(tmpPath, { force: true });
          return;
        }
        fs.renameSync(tmpPath, destPath);
        const finished = jobs.get(id);
        if (finished && index === files.length - 1) {
          finished.status = "done";
          finished.loadedBytes = finished.totalBytes || finished.loadedBytes;
        }
      } catch (err) {
        const j = jobs.get(id);
        if (!j) return;
        if (j.status === "cancelled") return;
        j.status = "error";
        j.error = err instanceof Error ? err.message.slice(0, 300) : String(err);
        return;
      }
    }
    const finished = jobs.get(id);
    if (finished && finished.status === "downloading") {
      finished.status = "done";
      finished.loadedBytes = finished.totalBytes || finished.loadedBytes;
    }
  })();

  return job;
}

export function cancelDownload(id: string): boolean {
  const job = jobs.get(id);
  if (!job || job.status !== "downloading") return false;
  job.status = "cancelled";
  job.controller?.abort();
  try {
    fs.rmSync(job.destPath + ".part", { force: true });
  } catch {
    /* ignore */
  }
  return true;
}

export function deleteModel(fileName: string): { ok: boolean; error?: string } {
  const safe = safeFileName(fileName);
  const target = path.join(modelsDir(), safe);
  if (!fs.existsSync(target)) return { ok: false, error: "Model file not found" };
  try {
    fs.rmSync(target, { force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
