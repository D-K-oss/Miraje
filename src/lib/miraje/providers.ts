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
  mode: "openai",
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
      // "builtin" (the old bundled cloud engine) was removed — treat it and any
      // unset value as the OpenAI-compatible engine so saved settings survive.
      mode: mode === "local" ? "local" : "openai",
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

interface OpenAIMessage {
  content?: string | null;
  reasoning_content?: string | null;
}
interface OpenAIChoice {
  message?: OpenAIMessage;
  text?: string;
  finish_reason?: string | null;
}
interface OpenAIResponse {
  choices?: OpenAIChoice[];
  error?: { message?: string } | string;
}

/* ---- Rate-limit resilient request layer --------------------------- */
/* Providers like LiteRouter's free tier enforce a hard cooldown between
   messages ("7 seconds between messages"). Every outbound call to the
   endpoint is funneled through openaiFetch(), which:
   1. queues per baseUrl on a promise-chain tail (one instance survives
      dev-server hot reloads via globalThis, like the llama runtime cache),
   2. spaces request STARTS by an adaptive minIntervalMs (initially 0),
   3. detects 429s / rate-limit payloads, parses the cooldown (Retry-After
      header, then "Ns" in the body, then a 7s default), widens the spacing
      and retries the same request — up to 4 total attempts,
   4. only after all attempts are spent throws a friendly error that the
      existing chat error surface displays.                                */

interface OpenaiRateState {
  minIntervalMs: number; // adaptive spacing between request starts
  lastStartAt: number; // timestamp of the last request start on the wire
  tail: Promise<void>; // tail of the per-endpoint request queue
}

// Survives dev-server hot reloads.
const gRate = globalThis as unknown as { __mirajeOpenaiRate?: Map<string, OpenaiRateState> };
const rateStates: Map<string, OpenaiRateState> = (gRate.__mirajeOpenaiRate ??= new Map());

const MAX_ATTEMPTS = 4;
const DEFAULT_COOLDOWN_S = 7;
const RATE_LIMIT_RE = /rate limit|too many requests|seconds between messages/i;
const COOLDOWN_RE = /(\d+(?:\.\d+)?)\s*seconds/i;

function rateStateFor(baseUrl: string): OpenaiRateState {
  const key = baseUrl.replace(/\/+$/, "").toLowerCase();
  let st = rateStates.get(key);
  if (!st) {
    st = { minIntervalMs: 0, lastStartAt: 0, tail: Promise.resolve() };
    rateStates.set(key, st);
  }
  return st;
}

function endpointHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
}

function abortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

/** Cancellable sleep — rejects with AbortError as soon as the signal fires. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort);
  });
}

/** Per-endpoint queue: once the previous task settles, the next one runs. */
function enqueueOn<T>(st: OpenaiRateState, task: () => Promise<T>): Promise<T> {
  const next = st.tail.then(task);
  st.tail = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/** Per-request timeout signal, optionally combined with a caller signal. */
function requestSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  if (timeout.aborted) controller.abort();
  else timeout.addEventListener("abort", () => controller.abort(), { once: true });
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}

async function readBody(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

/** Rebuild a response whose body was consumed while probing for rate limits. */
function rebuildResponse(res: Response, bodyText: string): Response {
  const headers = new Headers(res.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return new Response(bodyText, { status: res.status, statusText: res.statusText, headers });
}

/** Retry-After header (seconds) first, then "Ns" in the body, else default. */
function cooldownSeconds(res: Response, bodyText: string): number {
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) {
    const n = Number.parseFloat(retryAfter);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const m = COOLDOWN_RE.exec(bodyText);
  if (m) {
    const n = Number.parseFloat(m[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_COOLDOWN_S;
}

interface OpenaiFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Single funnel for every OpenAI-compatible HTTP call (chat completions,
 * model listing, test pings): serializes requests per baseUrl, spaces
 * request starts by the adaptive interval, and transparently retries
 * rate-limited attempts before surfacing a friendly error.
 */
async function openaiFetch(
  baseUrl: string,
  path: string,
  init: OpenaiFetchInit,
  apiKey: string
): Promise<Response> {
  const url = baseUrl.replace(/\/+$/, "") + path;
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const signal = requestSignal(init.timeoutMs ?? 180000, init.signal);
  const st = rateStateFor(baseUrl);

  return enqueueOn(st, async () => {
    // Hold the slot until this request's start respects the learned spacing.
    const waitMs = Math.max(0, st.lastStartAt + st.minIntervalMs - Date.now());
    if (waitMs > 0) await sleep(waitMs, signal);
    st.lastStartAt = Date.now();

    let attempt = 0;
    while (true) {
      attempt++;
      const res = await fetch(url, {
        method: init.method ?? "GET",
        headers,
        body: init.body,
        signal,
      });
      // Response bodies are one-shot: read once, decide, rebuild for callers.
      const bodyText = await readBody(res);

      let limited = res.status === 429 || RATE_LIMIT_RE.test(res.statusText);
      if (!limited && !res.ok) limited = RATE_LIMIT_RE.test(bodyText);
      if (!limited && res.ok) {
        // Some gateways answer 200 with an error payload — only trust it when
        // the JSON is error-shaped (a normal completion may discuss limits).
        try {
          const parsed = JSON.parse(bodyText) as OpenAIResponse;
          const msg = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
          limited = Boolean(msg && RATE_LIMIT_RE.test(msg));
        } catch {
          /* regular completion body */
        }
      }

      if (!limited) return rebuildResponse(res, bodyText);

      const seconds = cooldownSeconds(res, bodyText);
      st.minIntervalMs = Math.round(seconds * 1000) + 250;

      if (attempt >= MAX_ATTEMPTS) {
        throw new Error(
          `Provider cooldown: ${endpointHost(baseUrl)} enforces ~${Math.ceil(seconds)}s between requests. ` +
            `Miraje retried ${MAX_ATTEMPTS - 1} times automatically — please try again in a few seconds, ` +
            `or reduce Miraje's request frequency (disable passive learning) or upgrade your provider tier.`
        );
      }
      // Keep it quiet: a single warn per retry, never console.error.
      console.warn(
        `[miraje] ${endpointHost(baseUrl)} is rate limiting — retry ${attempt}/${MAX_ATTEMPTS - 1} in ~${seconds}s`
      );
      await sleep(seconds * 1000 + Math.round(Math.random() * 250), signal);
      st.lastStartAt = Date.now(); // the retry counts as a fresh request start
    }
  });
}

export async function openaiComplete(
  messages: LlmMessage[],
  cfg: ProviderSettings,
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number } = {}
): Promise<string> {
  if (!cfg.baseUrl) throw new Error("No base URL configured for the OpenAI-compatible provider.");

  let maxTokens = Math.min(opts.maxTokens ?? cfg.maxTokens, 8192);
  let lastFinish = "";

  // Empty completions happen for real reasons: the model put everything into
  // reasoning_content, hit the token ceiling before answering (finish=length),
  // or the endpoint hiccuped. Handle each instead of surfacing a raw error.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await openaiFetch(
      cfg.baseUrl,
      "/chat/completions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: cfg.model || "default",
          messages,
          stream: false,
          max_tokens: maxTokens,
          ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        }),
        timeoutMs: opts.timeoutMs ?? 180000,
      },
      cfg.apiKey
    );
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

    const choice = data.choices?.[0];
    lastFinish = choice?.finish_reason ?? "";
    const content = choice?.message?.content ?? choice?.text ?? "";
    if (content && content.trim()) return content;

    // 1) Reasoning models (deepseek-r1 style) sometimes answer only in
    //    reasoning_content — that text is still the model's reply.
    const reasoning = choice?.message?.reasoning_content ?? "";
    if (reasoning && reasoning.trim()) return reasoning.trim();

    // 2) finish=length → the answer was cut off before any content; double
    //    the budget and try again.
    if (lastFinish === "length" && attempt < 3) {
      maxTokens = Math.min(maxTokens * 2, 8192);
      continue;
    }

    // 3) Transient empty — plain retry (the rate-limit queue spaces it out).
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 600 * attempt));
      continue;
    }
  }

  throw new Error(
    `Provider returned an empty completion${lastFinish ? ` (finish_reason: ${lastFinish})` : ""}. ` +
      `Miraje retried with a larger token budget — the model may be overloaded or refusing. ` +
      `Try again, pick another model, or raise "Max tokens" in Settings → Provider.`
  );
}

/* ------------------------------------------------------------------ */
/* Streaming (SSE) — real token-by-token generation for chat           */
/* ------------------------------------------------------------------ */

interface OpenAIDelta {
  content?: string | null;
  reasoning_content?: string | null;
}
interface OpenAIStreamChoice {
  delta?: OpenAIDelta;
  message?: OpenAIMessage;
  finish_reason?: string | null;
}
interface OpenAIStreamEvent {
  choices?: OpenAIStreamChoice[];
  error?: { message?: string } | string;
  usage?: unknown;
}

export interface StreamHandlers {
  /** Called with each incremental content token. */
  onContent: (delta: string) => void;
  /** Called with each incremental reasoning token (reasoning models). */
  onReasoning?: (delta: string) => void;
}

export interface StreamResult {
  text: string;
  reasoning: string;
  /** true when the provider actually streamed (vs a fallback chunk-feed). */
  streamed: boolean;
}

/**
 * Streaming chat completion for OpenAI-compatible endpoints. Keeps the
 * rate-limit protections (adaptive spacing, cooldown retries) but — unlike
 * openaiFetch — does NOT hold the per-endpoint queue for the whole stream
 * (a minutes-long stream would starve short calls like title generation).
 * Returns the full text and reasoning it streamed.
 */
export async function openaiStream(
  messages: LlmMessage[],
  cfg: ProviderSettings,
  handlers: StreamHandlers,
  signal?: AbortSignal
): Promise<StreamResult> {
  if (!cfg.baseUrl) throw new Error("No base URL configured for the OpenAI-compatible provider.");
  const st = rateStateFor(cfg.baseUrl);

  // Respect the learned spacing without holding the queue.
  const waitMs = Math.max(0, st.lastStartAt + st.minIntervalMs - Date.now());
  if (waitMs > 0) await sleep(waitMs, signal);

  let attempt = 0;
  for (;;) {
    attempt++;
    st.lastStartAt = Date.now();
    let res: Response;
    try {
      res = await fetch(cfg.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: cfg.model || "default",
          messages,
          stream: true,
          max_tokens: cfg.maxTokens,
        }),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= MAX_ATTEMPTS) throw err;
      await sleep(1200 * attempt, signal).catch(() => {});
      continue;
    }

    if (!res.ok) {
      const bodyText = await readBody(res);
      const limited = res.status === 429 || RATE_LIMIT_RE.test(bodyText) || RATE_LIMIT_RE.test(res.statusText);
      if (limited) {
        const seconds = cooldownSeconds(res, bodyText);
        st.minIntervalMs = Math.round(seconds * 1000) + 250;
        if (attempt >= MAX_ATTEMPTS) {
          throw new Error(
            `Provider cooldown: ${endpointHost(cfg.baseUrl)} enforces ~${Math.ceil(seconds)}s between requests. ` +
              `Miraje retried ${MAX_ATTEMPTS - 1} times automatically — please try again in a few seconds.`
          );
        }
        console.warn(`[miraje] ${endpointHost(cfg.baseUrl)} is rate limiting — retry ${attempt}/${MAX_ATTEMPTS - 1} in ~${seconds}s`);
        await sleep(seconds * 1000 + Math.round(Math.random() * 250), signal);
        continue;
      }
      throw new Error(`Provider request failed (HTTP ${res.status}): ${bodyText.slice(0, 200)}`);
    }

    // Happy path: consume the SSE body line by line.
    const body = res.body;
    if (!body) throw new Error("Provider returned an empty stream.");
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let reasoning = "";
    let errorMsg = "";

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const raw of lines) {
          const line = raw.trim();
          if (!line || line.startsWith(":") || line.startsWith("event:")) continue;
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") continue;
          let evt: OpenAIStreamEvent;
          try {
            evt = JSON.parse(payload) as OpenAIStreamEvent;
          } catch {
            continue;
          }
          const errText = typeof evt.error === "string" ? evt.error : evt.error?.message;
          if (errText) errorMsg = errText;
          const delta = evt.choices?.[0]?.delta;
          if (!delta) continue;
          const r = delta.reasoning_content;
          if (r) {
            reasoning += r;
            handlers.onReasoning?.(r);
          }
          const c = delta.content;
          if (c) {
            text += c;
            handlers.onContent(c);
          }
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* stream already closed */
      }
    }

    if (errorMsg) throw new Error(errorMsg);

    // Reasoning-only models: what the model "thought" IS its reply — surface it.
    if (!text.trim() && reasoning.trim()) {
      text = reasoning.trim();
      handlers.onContent(text);
    }
    if (text.trim()) return { text, reasoning, streamed: true };

    // Empty stream — same recovery ladder as openaiComplete.
    if (attempt < 3) {
      await sleep(600 * attempt, signal).catch(() => {});
      continue;
    }
    throw new Error(
      `Provider returned an empty completion (stream). The model may be overloaded or refusing — try again or pick another model.`
    );
  }
}

/** List models exposed by an OpenAI-compatible endpoint (best effort). */
export async function openaiListModels(baseUrl: string, apiKey: string): Promise<string[]> {
  if (!baseUrl) return [];
  try {
    const res = await openaiFetch(
      baseUrl,
      "/models",
      { headers: { Accept: "application/json" }, timeoutMs: 8000 },
      apiKey
    );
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
  kind: "llm" | "image";
}

export async function listLocalModels(): Promise<LocalModelInfo[]> {
  ensureDir(modelsDir());
  let files: string[];
  try {
    files = fs.readdirSync(modelsDir());
  } catch {
    return [];
  }
  const { looksLikeImageModel } = await import("./catalog");
  return files
    .filter((f) => /\.(gguf|safetensors)$/i.test(f) && !f.endsWith(".part"))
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
        kind: (looksLikeImageModel(file) ? "image" : "llm") as "llm" | "image",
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
  // builtin (legacy, kept as a safety net) — z.ai engine with thinking fallback
  return llmCompleteZai(messages, { thinking: opts.thinking ?? false });
}

/* ------------------------------------------------------------------ */
/* Unified streaming — the single streaming entry point                */
/* ------------------------------------------------------------------ */

/** Chunk size when a provider could not stream and we simulate the flow. */
const FALLBACK_CHUNK = 96;

async function chunkFeed(text: string, handlers: StreamHandlers, signal?: AbortSignal): Promise<void> {
  for (let i = 0; i < text.length; i += FALLBACK_CHUNK) {
    if (signal?.aborted) return;
    handlers.onContent(text.slice(i, i + FALLBACK_CHUNK));
    await new Promise((r) => setTimeout(r, 8));
  }
}

/**
 * Stream a chat completion through whichever engine is configured.
 * Every mode ends up calling handlers.onContent with incremental text —
 * providers that cannot stream get an honest simulated feed after the
 * full completion arrives. Resolves with the complete text.
 */
export async function llmStreamUnified(
  messages: LlmMessage[],
  handlers: StreamHandlers,
  opts: { maxTokens?: number; signal?: AbortSignal } = {}
): Promise<StreamResult> {
  const cfg = await getProviderSettings();
  if (cfg.mode === "openai") {
    return openaiStream(messages, { ...cfg, maxTokens: opts.maxTokens ? Math.min(opts.maxTokens, cfg.maxTokens) : cfg.maxTokens }, handlers, opts.signal);
  }
  if (cfg.mode === "local") {
    const text = await localComplete(messages, {
      ...cfg,
      maxTokens: opts.maxTokens ? Math.min(opts.maxTokens, cfg.maxTokens) : cfg.maxTokens,
    });
    await chunkFeed(text, handlers, opts.signal);
    return { text, reasoning: "", streamed: false };
  }
  // builtin (legacy) — z.ai engine streams when it can
  const { llmStreamZai } = await import("./zai-engine");
  return llmStreamZai(messages, handlers, opts.signal);
}
