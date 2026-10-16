import fs from "node:fs";
import path from "node:path";
import { modelsDir } from "./workspace";
import { scanHardware } from "./cookbook";

/* ------------------------------------------------------------------ */
/* HuggingFace model catalog                                           */
/*                                                                     */
/* Powers the Cookbook's browse sections:                              */
/*   - Compatible   (curated HF queries filtered by this machine)      */
/*   - New & updated (sorted by lastModified)                          */
/*   - Search       (free-text across every kind, chat → image)        */
/* Every model carries type tags (chat / vision / text-to-image /      */
/* image edit / …) and, on selection, its quantized variants.          */
/* ------------------------------------------------------------------ */

export type ModelKind =
  | "chat"
  | "vision"
  | "text-to-image"
  | "image-to-image"
  | "image-edit"
  | "audio"
  | "embeddings"
  | "video"
  | "tools"
  | "other";

export interface CatalogFile {
  name: string;
  sizeGB: number;
  /** for sharded checkpoints: the other files that complete the set */
  shards?: string[];
}

export interface CatalogModel {
  repo: string;
  author: string;
  name: string;
  downloads: number;
  likes: number;
  lastModified: string; // ISO
  createdAt: string; // ISO
  kinds: ModelKind[];
  isGGUF: boolean;
  files: CatalogFile[]; // downloadable weights (gguf / safetensors), best first
  bestFile: CatalogFile | null;
  fits: boolean | null; // null → hardware unknown
  installed: boolean; // any weight file already on disk?
}

export interface QuantVariant {
  repo: string;
  file: string;
  sizeGB: number;
  quant: string; // "Q4_K_M", "F16", "safetensors", …
  installed: boolean;
  /** for sharded checkpoints: the other files that complete the set */
  shards?: string[];
}

export interface CatalogModelDetail {
  repo: string;
  kinds: ModelKind[];
  files: CatalogFile[];
  quants: QuantVariant[];
  note: string | null; // e.g. Flux multi-file companion hint
}

/* ------------------------------------------------------------------ */
/* HF plumbing                                                         */
/* ------------------------------------------------------------------ */

const HF = "https://huggingface.co/api";
const UA = { "User-Agent": "Miraje/1.0 (self-hosted workspace)" };

interface HfApiModel {
  id?: string;
  likes?: number;
  downloads?: number;
  pipeline_tag?: string;
  tags?: string[];
  lastModified?: string;
  createdAt?: string;
  siblings?: Array<{ rfilename?: string }>;
}

interface HfTreeEntry {
  path?: string;
  size?: number;
  type?: string;
  lfs?: { size?: number } | null;
}

async function hfJson<T>(url: string, timeoutMs = 15000): Promise<T> {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HuggingFace API error (HTTP ${res.status})`);
  return (await res.json()) as T;
}

const WEIGHT_RE = /\.(gguf|safetensors)$/i;
/** One shard of a sharded checkpoint — the others download alongside it. */
const SHARD_RE = /-000\d+-of-\d+\.(safetensors|gguf)$/i;

function parseSize(entry: HfTreeEntry): number {
  const bytes = entry.lfs?.size ?? entry.size ?? 0;
  return Math.round(((bytes || 0) / 1024 ** 3) * 10) / 10;
}

/**
 * List weight files (gguf + safetensors) of a repo, ascending size.
 * Sharded checkpoints are collapsed into a single entry carrying the total
 * size and the remaining shard names (so one Install downloads them all).
 */
export async function fetchRepoWeights(repo: string): Promise<CatalogFile[]> {
  try {
    const tree = await hfJson<HfTreeEntry[]>(
      `${HF}/models/${repo}/tree/main?recursive=true`,
      12000
    );
    const files = tree
      .filter((e) => e.type === "file" && WEIGHT_RE.test(e.path ?? ""))
      .map((e) => ({ path: e.path ?? "", sizeGB: parseSize(e) }))
      .filter((f) => f.path);

    const singles: CatalogFile[] = [];
    const shardGroups = new Map<string, Array<{ path: string; sizeGB: number }>>();
    for (const f of files) {
      if (SHARD_RE.test(f.path)) {
        // collapse "model-00001-of-00003.safetensors" style shards into one group
        const group = f.path.replace(/-000\d+-of-\d+\.(safetensors|gguf)$/i, "-shards.$1");
        const list = shardGroups.get(group) ?? [];
        list.push(f);
        shardGroups.set(group, list);
      } else {
        singles.push({ name: f.path, sizeGB: f.sizeGB });
      }
    }
    for (const [, shards] of shardGroups) {
      shards.sort((a, b) => a.path.localeCompare(b.path));
      const total = Math.round(shards.reduce((n, s) => n + s.sizeGB, 0) * 10) / 10;
      singles.push({
        name: shards[0].path,
        sizeGB: total,
        shards: shards.slice(1).map((s) => s.path),
      });
    }
    return singles.sort((a, b) => a.sizeGB - b.sizeGB);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* Type tags                                                           */
/* ------------------------------------------------------------------ */

const PIPELINE_KINDS: Record<string, ModelKind[]> = {
  "text-generation": ["chat"],
  "text2text-generation": ["chat"],
  conversational: ["chat"],
  "fill-mask": ["other"],
  "token-classification": ["other"],
  "question-answering": ["chat"],
  summarization: ["chat"],
  translation: ["chat"],
  "image-text-to-text": ["vision", "chat"],
  "visual-question-answering": ["vision"],
  "any-to-any": ["vision", "chat"],
  "text-to-image": ["text-to-image"],
  "image-to-image": ["image-to-image"],
  "image-editing": ["image-edit"],
  "text-to-video": ["video"],
  "unconditional-image-generation": ["text-to-image"],
  "automatic-speech-recognition": ["audio"],
  "text-to-speech": ["audio"],
  "audio-text-to-text": ["audio", "chat"],
  "sentence-similarity": ["embeddings"],
  "feature-extraction": ["embeddings"],
};

function kindsOf(m: HfApiModel): ModelKind[] {
  const kinds = new Set<ModelKind>();
  const pt = m.pipeline_tag ?? "";
  for (const k of PIPELINE_KINDS[pt] ?? []) kinds.add(k);
  const tags = (m.tags ?? []).map((t) => t.toLowerCase());
  if (tags.some((t) => /tool|agentic|function-?calling/.test(t))) kinds.add("tools");
  const name = (m.id ?? "").toLowerCase();
  // Popular GGUF image repos are often untagged — infer from the name.
  if (/diffusion|sdxl|sd3|sd-?15|sd-?2|flux|pixart|lumina|aurora|chroma|animagine|pony|illustrious|noobai|dreamshaper|juggernaut|realvis|playground-?v|sdx?l/.test(name)) {
    if (/img2img|inpaint|edit/.test(name)) kinds.add("image-to-image");
    else kinds.add("text-to-image");
  }
  if (kinds.size === 0) kinds.add("other");
  return [...kinds];
}

/* ------------------------------------------------------------------ */
/* Hardware budget + installed files (cached)                          */
/* ------------------------------------------------------------------ */

const g = globalThis as unknown as {
  __mirajeBudget?: { at: number; budgetGB: number | null };
  __mirajeLocalFiles?: { at: number; files: Set<string> };
  __mirajeCatalogCache?: Map<string, { at: number; models: CatalogModel[] }>;
};

async function budgetGB(): Promise<number | null> {
  const c = g.__mirajeBudget;
  if (c && Date.now() - c.at < 5 * 60_000) return c.budgetGB;
  let budget: number | null = null;
  try {
    const hw = await scanHardware();
    budget = hw.budgetGB;
  } catch {
    budget = null;
  }
  g.__mirajeBudget = { at: Date.now(), budgetGB: budget };
  return budget;
}

function localWeightFiles(): Set<string> {
  const c = g.__mirajeLocalFiles;
  if (c && Date.now() - c.at < 30_000) return c.files;
  const files = new Set<string>();
  try {
    for (const f of fs.readdirSync(modelsDir())) {
      if (WEIGHT_RE.test(f) && !f.endsWith(".part")) files.add(f);
    }
  } catch {
    /* ignore */
  }
  g.__mirajeLocalFiles = { at: Date.now(), files };
  return files;
}

function fileInstalled(name: string): boolean {
  return localWeightFiles().has(path.basename(name));
}

/* ------------------------------------------------------------------ */
/* Mapping + enrichment                                                */
/* ------------------------------------------------------------------ */

function toCatalogModel(m: HfApiModel, files: CatalogFile[], budget: number | null): CatalogModel | null {
  if (!m.id) return null;
  const [author, ...rest] = m.id.split("/");
  const bestFile = files[0] ?? null;
  // Size 0 = not yet enriched → "unknown" (null); a known size is compared
  // against the machine budget when the hardware scan succeeded.
  const fits: boolean | null = !bestFile
    ? null
    : bestFile.sizeGB > 0
      ? budget !== null
        ? bestFile.sizeGB <= budget
        : null
      : null;
  return {
    repo: m.id,
    author: author ?? "",
    name: rest.join("/") || m.id,
    downloads: m.downloads ?? 0,
    likes: m.likes ?? 0,
    lastModified: m.lastModified ?? "",
    createdAt: m.createdAt ?? "",
    kinds: kindsOf(m),
    isGGUF: files.some((f) => f.name.toLowerCase().endsWith(".gguf")) ||
      (m.siblings ?? []).some((s) => (s.rfilename ?? "").toLowerCase().endsWith(".gguf")),
    files: files.slice(0, 14),
    bestFile,
    fits,
    installed: files.some((f) => fileInstalled(f.name)),
  };
}

const hasSize = (f: CatalogFile | null | undefined): f is CatalogFile => !!f && f.sizeGB > 0;

function fitsOf(sizeGB: number, budget: number | null): boolean | null {
  if (budget === null || sizeGB <= 0) return null;
  return sizeGB <= budget;
}

/** Enrich the top candidates with real file listings (parallel, capped). */
async function enrich(models: CatalogModel[], cap = 10): Promise<void> {
  const targets = models.slice(0, cap).filter((m) => !m.files.some(hasSize));
  const CONCURRENCY = 4;
  let i = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, targets.length) }, async () => {
    while (i < targets.length) {
      const m = targets[i++];
      const files = await fetchRepoWeights(m.repo);
      if (files.length) {
        m.files = files.slice(0, 14);
        m.bestFile = files[0];
        m.isGGUF = files.some((f) => f.name.toLowerCase().endsWith(".gguf"));
        m.fits = fitsOf(m.bestFile?.sizeGB ?? 0, g.__mirajeBudget?.budgetGB ?? null);
        m.installed = files.some((f) => fileInstalled(f.name) && (!f.shards || f.shards.every((s) => fileInstalled(s))));
      }
    }
  });
  await Promise.all(workers);
  // keep the list sorted with models that have real sizes first
  models.sort((a, b) => Number(hasSize(b.bestFile)) - Number(hasSize(a.bestFile)));
}

async function queryHf(params: URLSearchParams): Promise<HfApiModel[]> {
  try {
    return await hfJson<HfApiModel[]>(`${HF}/models?${params.toString()}`);
  } catch {
    return [];
  }
}

function baseParams(filter: string, sort: string, limit: number): URLSearchParams {
  const p = new URLSearchParams({
    filter,
    sort,
    direction: "-1",
    limit: String(limit),
    full: "true",
    config: "false",
  });
  return p;
}

/* ------------------------------------------------------------------ */
/* Sections                                                            */
/* ------------------------------------------------------------------ */

/** Filters per browse kind — empty array means "no filter" (all kinds). */
const KIND_FILTERS: Record<string, string[]> = {
  all: ["text-generation", "image-text-to-text", "text-to-image", "image-to-image"],
  chat: ["text-generation"],
  vision: ["image-text-to-text"],
  "text-to-image": ["text-to-image"],
  "image-to-image": ["image-to-image", "image-editing"],
  image: ["text-to-image", "image-to-image", "image-editing"],
  audio: ["automatic-speech-recognition", "text-to-speech"],
};

function relevant(m: HfApiModel): boolean {
  const name = (m.id ?? "").toLowerCase();
  // LoRA / adapter repos are not runnable checkpoints — keep them out.
  if (/(^|[-_. ])lora([-_. ]|$)|(^|[-_. ])adapter([-_. ]|$)/.test(name)) return false;
  const kinds = kindsOf(m);
  if (!kinds.some((k) => k !== "other" && k !== "embeddings")) {
    const tags = (m.tags ?? []).join(" ").toLowerCase();
    if (/\bgguf\b/.test(tags) && kinds.some((k) => k.startsWith("image"))) return true;
    return /\bgguf\b/.test(tags) ? true : false;
  }
  return true;
}

/**
 * Curated compatible + newest catalogs. Several HF queries run in parallel
 * (one per pipeline filter), results are merged + de-duplicated, the top
 * candidates get real file listings, and everything is cached for 10 min.
 */
export async function catalogSection(
  section: "compatible" | "new",
  kind: string = "all",
  limit = 24
): Promise<CatalogModel[]> {
  const filters = KIND_FILTERS[kind] ?? KIND_FILTERS.all;
  const cacheKey = `catalog:${section}:${kind}`;
  const cache = (g.__mirajeCatalogCache ??= new Map<string, { at: number; models: CatalogModel[] }>());
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.models;

  const budget = await budgetGB();
  const sort = section === "new" ? "lastModified" : "downloads";
  const perFilter = Math.max(10, Math.ceil(limit / Math.max(1, filters.length)) + 6);

  const batches = await Promise.all(
    filters.map((f) => queryHf(baseParams(f, sort, perFilter)))
  );

  const totalRaw = batches.reduce((n, b) => n + b.length, 0);

  const byRepo = new Map<string, HfApiModel>();
  for (const batch of batches) {
    for (const m of batch) {
      if (!m.id || byRepo.has(m.id)) continue;
      if (!relevant(m)) continue;
      byRepo.set(m.id, m);
    }
  }

  // pre-fill file names from siblings (sizes unknown until enrichment)
  let models: CatalogModel[] = [];
  for (const m of byRepo.values()) {
    const siblings = (m.siblings ?? [])
      .map((s) => s.rfilename ?? "")
      .filter((n) => WEIGHT_RE.test(n) && !SHARD_RE.test(n))
      .map((name) => ({ name, sizeGB: 0 }));
    const cm = toCatalogModel(m, siblings, budget);
    if (cm) models.push(cm);
  }

  if (section === "compatible") {
    // only keep models that plausibly fit; unknown-size ones stay until enrichment
    models = models.filter((m) => m.fits !== false);
  }
  models = models.slice(0, Math.max(limit, 12));
  await enrich(models, section === "compatible" ? 12 : 8);

  if (section === "compatible") {
    models = models.filter((m) => m.fits !== false);
    models.sort((a, b) => b.downloads - a.downloads);
  } else {
    models.sort((a, b) => (b.lastModified || "").localeCompare(a.lastModified || ""));
  }
  models = models.slice(0, limit);

  // Only cache meaningful results — an all-queries-failed pass (network
  // hiccup, rate limit) must be retried on the next request, not served
  // as an "empty catalog" for 10 minutes.
  if (models.length > 0 || totalRaw > 0) {
    cache.set(cacheKey, { at: Date.now(), models });
  }
  return models;
}

/** Free-text search across all kinds (chat + vision + image + …). */
export async function catalogSearch(query: string, kind = "all", limit = 20): Promise<CatalogModel[]> {
  const q = query.trim();
  if (!q) return [];
  const budget = await budgetGB();
  const wantsImage = /diffus|sdxl|sd3|sd15|flux|image|img|stable|checkpoint|edit|inpaint/i.test(q);
  const filters = KIND_FILTERS[kind] ?? KIND_FILTERS.all;

  const searches: Promise<HfApiModel[]>[] = [];
  // GGUF chat models keep their classic behaviour
  searches.push(queryHf(new URLSearchParams({ search: /gguf/i.test(q) ? q : `${q} gguf`, limit: String(limit), sort: "downloads", direction: "-1", full: "true" })));
  // image / checkpoint repos: search without the gguf suffix
  if (wantsImage || kind === "image" || kind === "text-to-image" || kind === "image-to-image") {
    searches.push(queryHf(new URLSearchParams({ search: q, limit: String(limit), sort: "downloads", direction: "-1", full: "true" })));
  }

  const batches = await Promise.all(searches);
  const byRepo = new Map<string, HfApiModel>();
  outer: for (const batch of batches) {
    for (const m of batch) {
      if (!m.id || byRepo.has(m.id)) continue;
      if (kind === "all" || filters.length === 0) {
        byRepo.set(m.id, m);
        continue;
      }
      const kinds = kindsOf(m);
      if (kinds.some((k) => filters.includes(k === "image-edit" ? "image-to-image" : k))) byRepo.set(m.id, m);
      // plain GGUF repos that match the text stay visible too
      else if ((m.tags ?? []).some((t) => /gguf/i.test(t))) byRepo.set(m.id, m);
      if (byRepo.size >= limit * 2) break outer;
    }
  }

  let models: CatalogModel[] = [];
  for (const m of byRepo.values()) {
    const siblings = (m.siblings ?? [])
      .map((s) => s.rfilename ?? "")
      .filter((n) => WEIGHT_RE.test(n) && !SHARD_RE.test(n))
      .map((name) => ({ name, sizeGB: 0 }));
    const cm = toCatalogModel(m, siblings, budget);
    if (cm) models.push(cm);
  }
  models.sort((a, b) => b.downloads - a.downloads);
  models = models.slice(0, Math.max(limit, 12));
  await enrich(models, 10);
  models = models.slice(0, limit);
  return models;
}

/* ------------------------------------------------------------------ */
/* Detail: quantized variants                                          */
/* ------------------------------------------------------------------ */

const QUANT_RE = /(?:^|[.\-_ ])(IQ?\d+[A-Z0-9_]*|Q\d_[A-Za-z0-9_]+|F16|F32|BF16|FP16|FP32)(?:\.gguf)?$/i;

function quantOf(fileName: string): string {
  const base = path.basename(fileName);
  const m = base.match(QUANT_RE);
  if (m?.[1]) return m[1].toUpperCase();
  if (/\.safetensors$/i.test(base)) return /-000\d+-of/.test(base) ? "sharded safetensors" : "safetensors";
  return "full";
}

/**
 * Everything needed when the user selects a model: its weight files and —
 * for chat/vision models without GGUF siblings — the GGUF quantized repos
 * that exist for it (bartowski-style mirrors). For image models the
 * checkpoint files themselves are the variants.
 */
export async function catalogModelDetail(repo: string): Promise<CatalogModelDetail> {
  const files = await fetchRepoWeights(repo);
  const budget = await budgetGB();

  const meta = await hfJson<HfApiModel>(`${HF}/models/${repo}?full=true&config=false`, 12000).catch(() => null);
  const kinds = meta ? kindsOf(meta) : (["other"] as ModelKind[]);
  const isImageKind = kinds.some((k) => k === "text-to-image" || k === "image-to-image" || k === "image-edit" || k === "video");

  const quants: QuantVariant[] = [];
  const seen = new Set<string>();

  for (const f of files) {
    if (SHARD_RE.test(f.name)) continue;
    const key = f.name;
    if (seen.has(key)) continue;
    seen.add(key);
    const isShardGroup = !!f.shards?.length;
    quants.push({
      repo,
      file: f.name,
      sizeGB: f.sizeGB,
      quant: isShardGroup ? `sharded (${(f.shards?.length ?? 0) + 1} files)` : quantOf(f.name),
      installed: fileInstalled(f.name) && (!f.shards || f.shards.every((s) => fileInstalled(s))),
      shards: f.shards,
    });
  }

  // Chat/vision repos (safetensors-only) → find their GGUF mirrors.
  const hasGguf = files.some((f) => f.name.toLowerCase().endsWith(".gguf"));
  if (!hasGguf && !isImageKind) {
    const shortName = repo.split("/").pop() ?? repo;
    const mirrors = await hfJson<HfApiModel[]>(
      `${HF}/models?search=${encodeURIComponent(`${shortName} gguf`)}&limit=6&sort=downloads&direction=-1`,
      12000
    ).catch(() => [] as HfApiModel[]);
    const goodMirrors = mirrors
      .filter((m) => m.id && m.id !== repo && /gguf/i.test(m.id))
      .slice(0, 3);
    const found = await Promise.all(
      goodMirrors.map(async (m) => ({ id: m.id as string, files: await fetchRepoWeights(m.id as string) }))
    );
    for (const { id, files: mf } of found) {
      for (const f of mf) {
        if (SHARD_RE.test(f.name)) continue;
        const key = `${id}::${f.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        quants.push({ repo: id, file: f.name, sizeGB: f.sizeGB, quant: quantOf(f.name), installed: fileInstalled(f.name) });
      }
    }
  }

  quants.sort((a, b) => a.sizeGB - b.sizeGB);

  // Companions needed for Flux-style multi-file models.
  let note: string | null = null;
  if (/flux/i.test(repo) && !/merged|all-in-one/i.test(repo)) {
    note =
      "Flux models run as a set: the diffusion model plus a CLIP text encoder, a T5 encoder and the VAE. Install this file, then also download clip_l.safetensors, t5xxl and the VAE/ae.safetensors from a Flux companion repo — the Gallery detects them automatically once they sit in the models folder.";
  } else if (isImageKind && !hasGguf) {
    note =
      "Single-file checkpoints (.safetensors) run directly in the Gallery. Look for GGUF variants of this model if you want a smaller, quantized download.";
  }

  return { repo, kinds, files, quants, note };
}

/** Does this on-disk file look like an image-model checkpoint? */
export function looksLikeImageModel(file: string): boolean {
  const n = file.toLowerCase();
  if (/\.safetensors$/.test(n)) return true;
  return /sd3|sdxl|sd-?xl|sd15|sd-?1[.-]?5|sd-?2|stable-?diffusion|flux|schnell|dev|juggernaut|dreamshaper|realvis|epic|animagine|pony|illustrious|noobai|pixart|hunyuan-?diag|wan|qwen-?image|chroma|lumina|aurora|marin|tiny-?sd|img2img|inpaint|checkpoint/.test(n);
}
