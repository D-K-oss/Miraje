import fs from "node:fs";
import { db } from "@/lib/db";
import type { LlmMessage } from "./server";
import { llmCompleteZai } from "./zai-engine";
import { modelsDir, ensureDir } from "./workspace";

/* ------------------------------------------------------------------ */
/* Provider settings                                                   */
/* ------------------------------------------------------------------ */

export interface ProviderSettings {
  mode: "builtin" | "openai" | "local";
  baseUrl: string;
  apiKey: string;
  model: string; // model name for openai mode
  localFile: string; // gguf file name inside modelsDir
  contextSize: number;
  maxTokens: number;
}

const PKEYS = [
  "provider.mode",
  "provider.openai.baseUrl",
  "provider.openai.key",
  "provider.openai.model",
  "provider.local.file",
  "provider.local.contextSize",
  "provider.local.maxTokens",
] as const;

export const DEFAULT_PROVIDER: ProviderSettings = {
  mode: "builtin",
  baseUrl: "",
  apiKey: "",
  model: "",
  localFile: "",
  contextSize: 4096,
  maxTokens: 1024,
};

export async function getProviderSettings(): Promise<ProviderSettings> {
  try {
    const rows = await db.setting.findMany({ where: { key: { in: [...PKEYS] } } });
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const mode = map["provider.mode"];
    return {
      mode: mode === "openai" || mode === "local" ? mode : "builtin",
      baseUrl: (map["provider.openai.baseUrl"] || "").trim(),
      apiKey: map["provider.openai.key"] || "",
      model: map["provider.openai.model"] || "",
      localFile: map["provider.local.file"] || "",
      contextSize: Math.max(512, Math.min(32768, Number(map["provider.local.contextSize"]) || 4096)),
      maxTokens: Math.max(128, Math.min(8192, Number(map["provider.local.maxTokens"]) || 1024)),
    };
  } catch {
    return { ...DEFAULT_PROVIDER };
  }
}

export async function saveProviderSettings(patch: Partial<ProviderSettings>): Promise<void> {
  const pairs: Array<[string, string]> = [];
  if (patch.mode !== undefined) pairs.push(["provider.mode", patch.mode]);
  if (patch.baseUrl !== undefined) pairs.push(["provider.openai.baseUrl", patch.baseUrl.trim()]);
  if (patch.apiKey !== undefined) pairs.push(["provider.openai.key", patch.apiKey]);
  if (patch.model !== undefined) pairs.push(["provider.openai.model", patch.model]);
  if (patch.localFile !== undefined) pairs.push(["provider.local.file", patch.localFile]);
  if (patch.contextSize !== undefined) pairs.push(["provider.local.contextSize", String(patch.contextSize)]);
  if (patch.maxTokens !== undefined) pairs.push(["provider.local.maxTokens", String(patch.maxTokens)]);
  for (const [key, value] of pairs) {
    await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } });
  }
}

/* ------------------------------------------------------------------ */
/* OpenAI-compatible client                                            */
/* ------------------------------------------------------------------ */

interface OpenAIChoice {
  message?: { content?: string | null };
  text?: string;
}
interface OpenAIResponse {
  choices?: OpenAIChoice[];
  error?: { message?: string } | string;
}

export async function openaiComplete(
  messages: LlmMessage[],
  cfg: ProviderSettings,
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number } = {}
): Promise<string> {
  if (!cfg.baseUrl) throw new Error("No base URL configured for the OpenAI-compatible provider.");
  const url = cfg.baseUrl.replace(/\/+$/, "") + "/chat/completions";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: cfg.model || "default",
      messages,
      stream: false,
      max_tokens: opts.maxTokens ?? cfg.maxTokens,
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 180000),
  });
  const text = await res.text();
  let data: OpenAIResponse;
  try {
    data = JSON.parse(text) as OpenAIResponse;
  } catch {
    throw new Error(`Provider returned non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok || data.error) {
    const msg = typeof data.error === "string" ? data.error : data.error?.message;
    throw new Error(msg || `Provider request failed (HTTP ${res.status})`);
  }
  const content = data.choices?.[0]?.message?.content ?? data.choices?.[0]?.text ?? "";
  if (!content) throw new Error("Provider returned an empty completion.");
  return content;
}

/** List models exposed by an OpenAI-compatible endpoint (best effort). */
export async function openaiListModels(baseUrl: string, apiKey: string): Promise<string[]> {
  if (!baseUrl) return [];
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(baseUrl.replace(/\/+$/, "") + "/models", {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    return (data.data ?? []).map((m) => m.id ?? "").filter(Boolean).slice(0, 60);
  } catch {
    return [];
  }
}

export async function testOpenaiProvider(cfg: {
  baseUrl: string;
  apiKey: string;
  model: string;
}): Promise<{ ok: boolean; message: string; models?: string[] }> {
  try {
    const reply = await openaiComplete(
      [{ role: "user", content: "Reply with the single word: ok" }],
      { ...DEFAULT_PROVIDER, ...cfg, maxTokens: 12 },
      { maxTokens: 12, temperature: 0, timeoutMs: 30000 }
    );
    return { ok: true, message: `Connected — model replied: "${reply.trim().slice(0, 60)}"` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Connection failed" };
  }
}

/* ------------------------------------------------------------------ */
/* Local GGUF runtime (node-llama-cpp, dynamically imported)           */
/* ------------------------------------------------------------------ */

interface LocalLlamaState {
  loadError: string | null;
  llama: unknown | null;
  model: unknown | null;
  modelPath: string | null;
  contextSize: number | null;
}

// Survives dev-server hot reloads.
const g = globalThis as unknown as { __mirajeLlama?: LocalLlamaState };
const llamaState: LocalLlamaState = (g.__mirajeLlama ??= {
  loadError: null,
  llama: null,
  model: null,
  modelPath: null,
  contextSize: null,
});

let runtimeAvailable: boolean | null = null;

export async function llamaRuntimeAvailable(): Promise<boolean> {
  if (runtimeAvailable !== null) return runtimeAvailable;
  try {
    await import("node-llama-cpp");
    runtimeAvailable = true;
  } catch (err) {
    llamaState.loadError = err instanceof Error ? err.message.slice(0, 300) : "import failed";
    runtimeAvailable = false;
  }
  return runtimeAvailable;
}

export interface LocalModelInfo {
  file: string;
  sizeBytes: number;
  sizeGB: number;
  loaded: boolean;
}

export async function listLocalModels(): Promise<LocalModelInfo[]> {
  ensureDir(modelsDir());
  let files: string[];
  try {
    files = fs.readdirSync(modelsDir());
  } catch {
    return [];
  }
  return files
    .filter((f) => f.toLowerCase().endsWith(".gguf"))
    .map((file) => {
      let sizeBytes = 0;
      try {
        sizeBytes = fs.statSync(modelsDir() + "/" + file).size;
      } catch {
        /* ignore */
      }
      return {
        file,
        sizeBytes,
        sizeGB: Math.round((sizeBytes / 1024 ** 3) * 10) / 10,
        loaded: llamaState.modelPath === modelsDir() + "/" + file,
      };
    })
    .sort((a, b) => b.sizeBytes - a.sizeBytes);
}

/** Serialize local inference — one request at a time on the loaded model. */
let inferenceQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = inferenceQueue.then(task, task);
  inferenceQueue = next.catch(() => {});
  return next;
}

async function loadLocalModel(filePath: string, contextSize: number): Promise<void> {
  if (llamaState.modelPath === filePath && llamaState.model) return;
  const mod = (await import("node-llama-cpp")) as unknown as LlamaModule;
  const llama = await mod.getLlama();
  if (llamaState.model && llamaState.modelPath !== filePath) {
    await disposeLocalBinding();
  }
  const model = await llama.loadModel({ modelPath: filePath });
  llamaState.llama = llama;
  llamaState.model = model;
  llamaState.modelPath = filePath;
  llamaState.contextSize = contextSize;
}

async function disposeLocalBinding(): Promise<void> {
  const model = llamaState.model as LlamaModelBinding | null;
  try {
    await model?.dispose?.();
  } catch {
    /* ignore */
  }
  llamaState.model = null;
  llamaState.modelPath = null;
}

interface LlamaModelBinding {
  dispose?: () => Promise<void>;
  createContext: (opts?: { contextSize?: number }) => Promise<LlamaContextBinding>;
}
interface LlamaContextBinding {
  getSequence: () => unknown;
  dispose?: () => Promise<void> | void;
}
interface LlamaChatSessionBinding {
  setChatHistory: (history: unknown[]) => void;
  getChatHistory: () => unknown[];
  prompt: (text: string, opts?: Record<string, unknown>) => Promise<string>;
}
interface LlamaBinding {
  gpu: string | false;
  loadModel: (opts: { modelPath: string }) => Promise<LlamaModelBinding>;
}
interface LlamaModule {
  getLlama: (opts?: unknown) => Promise<LlamaBinding>;
  LlamaChatSession: new (opts: Record<string, unknown>) => LlamaChatSessionBinding;
}

export async function localComplete(
  messages: LlmMessage[],
  cfg: ProviderSettings
): Promise<string> {
  const available = await llamaRuntimeAvailable();
  if (!available) {
    throw new Error(
      "The local model runtime is not available on this machine. " +
        (llamaState.loadError ? `Reason: ${llamaState.loadError}` : "")
    );
  }
  const file = cfg.localFile;
  if (!file) throw new Error("No local model selected. Pick one in the Cookbook.");
  const filePath = modelsDir() + "/" + file;
  if (!fs.existsSync(filePath)) throw new Error(`Model file not found: ${file}`);

  return enqueue(async () => {
    await loadLocalModel(filePath, cfg.contextSize);
    const mod = (await import("node-llama-cpp")) as unknown as LlamaModule;
    const model = llamaState.model as LlamaModelBinding;
    // Fresh context per request — cheap to create, immune to exhausted
    // sequences from aborted generations. The model itself stays loaded.
    const context = await model.createContext({ contextSize: cfg.contextSize });
    try {
      const session = new mod.LlamaChatSession({
        contextSequence: context.getSequence(),
      });
      // Rebuild the full conversation history in llama.cpp chat format.
      const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const turns = messages.filter((m) => m.role !== "system");
      const history: unknown[] = [];
      if (system) history.push({ system });
      for (const t of turns.slice(0, -1)) {
        history.push({ role: t.role, content: t.content });
      }
      session.setChatHistory(history);
      const lastUser = turns.length ? turns[turns.length - 1].content : "Hello";
      const text = await session.prompt(lastUser, {
        maxTokens: cfg.maxTokens,
        temperature: 0.7,
      });
      return String(text).trim();
    } finally {
      try {
        await context.dispose?.();
      } catch {
        /* ignore */
      }
    }
  });
}

export async function localRuntimeStatus(): Promise<{
  available: boolean;
  gpu: string | false;
  loaded: string | null;
  error: string | null;
}> {
  const available = await llamaRuntimeAvailable();
  let gpu: string | false = false;
  if (available) {
    try {
      const mod = (await import("node-llama-cpp")) as unknown as { getLlama: (o?: unknown) => Promise<LlamaBinding> };
      const llama = await mod.getLlama();
      gpu = llama.gpu;
    } catch {
      /* ignore */
    }
  }
  return {
    available,
    gpu,
    loaded: llamaState.modelPath ? llamaState.modelPath.split("/").pop() ?? null : null,
    error: llamaState.loadError,
  };
}

export async function unloadLocalModel(): Promise<void> {
  await disposeLocalBinding();
}

/* ------------------------------------------------------------------ */
/* Unified completion — the single entry point used everywhere         */
/* ------------------------------------------------------------------ */

export async function llmCompleteUnified(
  messages: LlmMessage[],
  opts: { thinking?: boolean; temperature?: number; maxTokens?: number } = {}
): Promise<string> {
  const cfg = await getProviderSettings();
  if (cfg.mode === "openai") {
    return openaiComplete(messages, cfg, {
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
    });
  }
  if (cfg.mode === "local") {
    return localComplete(messages, {
      ...cfg,
      maxTokens: opts.maxTokens ? Math.min(opts.maxTokens, cfg.maxTokens) : cfg.maxTokens,
    });
  }
  // builtin — z.ai engine with thinking fallback
  return llmCompleteZai(messages, { thinking: opts.thinking ?? false });
}
