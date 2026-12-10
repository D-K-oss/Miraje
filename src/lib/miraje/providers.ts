import { normalizeUsage, type UsageBreakdown, recordUsage, detectContext, cachedPricing, CHARS_PER_TOKEN } from "./context";
import fs from "node:fs";
import { db } from "@/lib/db";
import { messageHasImages, messageText, stripImages, type LlmMessage } from "./server";
import { llmCompleteZai } from "./zai-engine";
import { getApiPacingMs, getAgentTemperature, getAgentMaxTokensFloor } from "./agent-config";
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
  /** manual context-window override for the API model (0 = auto-detect) */
  contextTokens?: number;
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
  contextTokens: 0,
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
      contextTokens: Math.max(0, Math.round(Number(map["provider.openai.contextTokens"]) || 0)),
      contextSize: Math.max(512, Math.min(4_194_304, Number(map["provider.local.contextSize"]) || 4096)),
      maxTokens: Math.max(128, Math.min(262_144, Number(map["provider.local.maxTokens"]) || 1024)),
    };
  } catch {
    return { ...DEFAULT_PROVIDER };
  }
}

export async function saveProviderSettings(patch: Partial<ProviderSettings>): Promise<void> {
  const pairs: Array<[string, string]> = [];
  if (patch.mode !== undefined) pairs.push(["provider.mode", patch.mode]);
  if (patch.baseUrl !== undefined) pairs.push(["provider.openai.baseUrl", patch.baseUrl.trim()]);
  // An EMPTY string never wipes a saved key — the UI sends "" when the user
  // left the masked field untouched (this was the "API key vanishes" bug).
  if (patch.apiKey !== undefined && patch.apiKey !== "") pairs.push(["provider.openai.key", patch.apiKey]);
  if (patch.model !== undefined) pairs.push(["provider.openai.model", patch.model]);
  if (patch.localFile !== undefined) pairs.push(["provider.local.file", patch.localFile]);
  if (patch.contextSize !== undefined) pairs.push(["provider.local.contextSize", String(patch.contextSize)]);
  if (patch.maxTokens !== undefined) pairs.push(["provider.local.maxTokens", String(patch.maxTokens)]);
  // Manual context-window override for the API model (0 = auto-detect).
  if (patch.contextTokens !== undefined) {
    await db.setting.upsert({ where: { key: "provider.openai.contextTokens" }, update: { value: String(Math.max(0, Math.round(patch.contextTokens))) }, create: { key: "provider.openai.contextTokens", value: String(Math.max(0, Math.round(patch.contextTokens))) } });
  }
  for (const [key, value] of pairs) {
    await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } });
  }
}

/* ------------------------------------------------------------------ */
/* Saved engine profiles (multiple OpenAI-compatible providers)        */
/* ------------------------------------------------------------------ */

export interface ProviderProfileInfo {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  maxTokens: number;
  /** manual context-window override in tokens (0 = auto-detect) */
  contextTokens: number;
  hasKey: boolean;
  createdAt: string;
  updatedAt: string;
}

function profileToInfo(p: {
  id: string; name: string; baseUrl: string; model: string;
  maxTokens: number; contextTokens?: number; apiKey: string; createdAt: Date; updatedAt: Date;
}): ProviderProfileInfo {
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    model: p.model,
    maxTokens: p.maxTokens,
    contextTokens: p.contextTokens ?? 0,
    hasKey: Boolean(p.apiKey),
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

/** List saved engines; the very first call migrates a legacy configured
 *  endpoint (provider.openai.* keys) into a profile so nothing is lost. */
export async function listProviderProfiles(): Promise<ProviderProfileInfo[]> {
  let rows: Array<{ id: string; name: string; baseUrl: string; model: string; maxTokens: number; apiKey: string; createdAt: Date; updatedAt: Date }>;
  try {
    rows = await db.providerProfile.findMany({ orderBy: { createdAt: "asc" } });
  } catch {
    return []; // table missing (pre-migration DB) — treat as "none saved"
  }
  if (rows.length === 0) {
    const legacy = await getProviderSettings();
    if (legacy.mode === "openai" && legacy.baseUrl) {
      try {
        const created = await db.providerProfile.create({
          data: {
            name: "My engine",
            baseUrl: legacy.baseUrl,
            apiKey: legacy.apiKey,
            model: legacy.model,
            maxTokens: legacy.maxTokens,
          },
        });
        await db.setting.upsert({
          where: { key: "provider.profileId" },
          update: { value: created.id },
          create: { key: "provider.profileId", value: created.id },
        });
        rows = [created];
      } catch {
        /* migration is best-effort */
      }
    }
  }
  return rows.map(profileToInfo);
}

/** Create a saved engine. Name must be unique and non-empty. */
export async function createProviderProfile(input: {
  name: string;
  baseUrl: string;
  apiKey?: string;
  model?: string;
  maxTokens?: number;
  contextTokens?: number;
}): Promise<ProviderProfileInfo> {
  const name = input.name.trim();
  if (!name) throw new Error("Give the engine a name");
  const dup = await db.providerProfile.findUnique({ where: { name } });
  if (dup) throw new Error(`An engine named “${name}” already exists`);
  const created = await db.providerProfile.create({
    data: {
      name,
      baseUrl: input.baseUrl.trim(),
      apiKey: input.apiKey?.trim() ?? "",
      model: input.model?.trim() ?? "",
      maxTokens: Math.max(128, Math.min(262_144, Math.round(input.maxTokens ?? 1024))),
      contextTokens: Math.max(0, Math.round(input.contextTokens ?? 0)),
    },
  });
  return profileToInfo(created);
}

/** Update a saved engine. An empty/undefined apiKey keeps the stored one. */
export async function updateProviderProfile(
  id: string,
  input: { name?: string; baseUrl?: string; apiKey?: string; model?: string; maxTokens?: number; contextTokens?: number }
): Promise<ProviderProfileInfo> {
  const existing = await db.providerProfile.findUnique({ where: { id } });
  if (!existing) throw new Error("Engine not found");
  const data: Record<string, string | number> = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw new Error("Give the engine a name");
    if (name !== existing.name) {
      const dup = await db.providerProfile.findUnique({ where: { name } });
      if (dup) throw new Error(`An engine named “${name}” already exists`);
    }
    data.name = name;
  }
  if (input.baseUrl !== undefined) data.baseUrl = input.baseUrl.trim();
  if (input.model !== undefined) data.model = input.model.trim();
  if (input.maxTokens !== undefined) data.maxTokens = Math.max(128, Math.min(262_144, Math.round(input.maxTokens)));
  if (input.contextTokens !== undefined) data.contextTokens = Math.max(0, Math.round(input.contextTokens));
  if (input.apiKey !== undefined && input.apiKey !== "") data.apiKey = input.apiKey.trim();
  const updated = await db.providerProfile.update({ where: { id }, data });
  // Keep the active mirror in sync when the active engine is edited.
  const activeId = (await db.setting.findUnique({ where: { key: "provider.profileId" } }))?.value;
  if (activeId === id && existing.baseUrl) {
    const patch: Partial<ProviderSettings> = {};
    if (data.baseUrl !== undefined) patch.baseUrl = String(data.baseUrl);
    if (data.model !== undefined) patch.model = String(data.model);
    if (data.maxTokens !== undefined) patch.maxTokens = Number(data.maxTokens);
    if (data.contextTokens !== undefined) patch.contextTokens = Number(data.contextTokens);
    if (data.apiKey !== undefined) patch.apiKey = String(data.apiKey);
    await saveProviderSettings(patch);
  }
  return profileToInfo(updated);
}

/** Delete a saved engine (never the active mirror). */
export async function deleteProviderProfile(id: string): Promise<void> {
  await db.providerProfile.delete({ where: { id } }).catch(() => {
    throw new Error("Engine not found");
  });
  const active = await db.setting.findUnique({ where: { key: "provider.profileId" } });
  if (active?.value === id) {
    await db.setting.update({ where: { key: "provider.profileId" }, data: { value: "" } });
  }
}

/** Make a saved engine the active one: mirrors its values into the
 *  provider.* keys every call site reads. */
export async function activateProviderProfile(id: string): Promise<ProviderProfileInfo> {
  const p = await db.providerProfile.findUnique({ where: { id } });
  if (!p) throw new Error("Engine not found");
  await saveProviderSettings({
    mode: "openai",
    baseUrl: p.baseUrl,
    model: p.model,
    maxTokens: p.maxTokens,
    contextTokens: p.contextTokens,
  });
  // The key is written directly (even empty) so switching from a keyed engine
  // to a keyless one truly clears the stored key.
  await db.setting.upsert({
    where: { key: "provider.openai.key" },
    update: { value: p.apiKey },
    create: { key: "provider.openai.key", value: p.apiKey },
  });
  await db.setting.upsert({
    where: { key: "provider.profileId" },
    update: { value: id },
    create: { key: "provider.profileId", value: id },
  });
  return profileToInfo(p);
}

/** id of the engine currently active ("" when the mirror was set manually). */
export async function activeProviderProfileId(): Promise<string> {
  try {
    return (await db.setting.findUnique({ where: { key: "provider.profileId" } }))?.value ?? "";
  } catch {
    return "";
  }
}

/* ------------------------------------------------------------------ */
/* Multimodal (vision) support                                        */
/* ------------------------------------------------------------------ */

/* Errors that mean "this model/endpoint cannot accept image input".
   When we sent image parts and get one of these, we retry once with the
   images stripped (their text descriptions stay in the prompt). */
const NO_VISION_RE =
  /image|vision|multimodal|multi-modal|modalit|not support|unsupported|invalid content type|content must be a string|array/i;

function hasImageParts(messages: LlmMessage[]): boolean {
  return messages.some(messageHasImages);
}

/** Detect "model can't see images" failures worth a text-only retry. */
function isVisionRejection(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (!NO_VISION_RE.test(msg)) return false;
  // A 401/404/429 mentions none of the modality words typically — but be
  // strict: only retry when the error clearly isn't an auth/limit problem.
  if (/unauthorized|invalid api key|quota|billing|rate limit|too many requests|not found/i.test(msg)) return false;
  return true;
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
  usage?: unknown;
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
/** Hard ceiling on the LEARNED spacing. One ugly 429 ("please wait 300
 * seconds") used to poison every future request for the process lifetime —
 * the "third task stuck on thinking for half an hour" failure. The learned
 * value may climb to this at most, and decays back after every clean
 * response (see decaySpacing). */
const MAX_LEARNED_SPACING_MS = 60_000;

function rateStateFor(baseUrl: string): OpenaiRateState {
  const key = baseUrl.replace(/\/+$/, "").toLowerCase();
  let st = rateStates.get(key);
  if (!st) {
    st = { minIntervalMs: 0, lastStartAt: 0, tail: Promise.resolve() };
    rateStates.set(key, st);
  }
  return st;
}

/** A request went through WITHOUT a rate limit — relax the learned spacing
 * (halve it) so a single bad cooldown doesn't tax every later request. */
function decaySpacing(st: OpenaiRateState): void {
  if (st.minIntervalMs > 500) st.minIntervalMs = Math.floor(st.minIntervalMs / 2);
}

/** How long the next request to the active provider would WAIT before it
 * even starts (learned spacing + user pacing, relative to now). Display
 * only — the send route shows it so a spacing pause is never mistaken for
 * a freeze ("stuck on thinking" with zero feedback). */
export async function providerSpacingWaitMs(): Promise<number> {
  try {
    const cfg = await getProviderSettings();
    if (cfg.mode !== "openai" || !cfg.baseUrl) return 0;
    const st = rateStateFor(cfg.baseUrl);
    const pacing = await getApiPacingMs().catch(() => 0);
    const spacing = Math.max(st.minIntervalMs, pacing);
    return Math.max(0, st.lastStartAt + spacing - Date.now());
  } catch {
    return 0;
  }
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
    // FAIL-SAFE: the user's configured pacing (Settings → Task effort → API
    // pacing, default 7s) floors the learned spacing so back-to-back requests
    // to rate-limited endpoints never happen in the first place.
    const pacing = await getApiPacingMs().catch(() => 0);
    const spacing = Math.max(st.minIntervalMs, pacing);
    // Hold the slot until this request's start respects the learned spacing.
    const waitMs = Math.max(0, st.lastStartAt + spacing - Date.now());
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

      if (!limited) {
        decaySpacing(st);
        return rebuildResponse(res, bodyText);
      }

      const seconds = cooldownSeconds(res, bodyText);
      st.minIntervalMs = Math.min(MAX_LEARNED_SPACING_MS, Math.round(seconds * 1000) + 250);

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
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number; usageKind?: string } = {}
): Promise<string> {
  if (!cfg.baseUrl) throw new Error("No base URL configured for the OpenAI-compatible provider.");
  try {
    return await openaiCompleteInner(messages, cfg, opts);
  } catch (err) {
    // Vision fallback: the model rejected the image parts — retry text-only.
    if (hasImageParts(messages) && isVisionRejection(err)) {
      return openaiCompleteInner(stripImages(messages), cfg, opts);
    }
    throw err;
  }
}

async function openaiCompleteInner(
  messages: LlmMessage[],
  cfg: ProviderSettings,
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number; usageKind?: string } = {}
): Promise<string> {
  if (!cfg.baseUrl) throw new Error("No base URL configured for the OpenAI-compatible provider.");

  // No artificial ceiling here — the provider itself is the limit (its 400
  // degrade path falls back to the profile value when it objects).
  let maxTokens = Math.min(opts.maxTokens ?? cfg.maxTokens, 262_144);
  let lastFinish = "";
  const promptChars = JSON.stringify(messages).length;
  const recordComplete = async (usage: unknown) => {
    try {
      const ctx = await detectContext({ mode: cfg.mode, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model, contextSize: cfg.contextSize }).catch(() => null);
      const pricing = ctx ? await cachedPricing(cfg.baseUrl, cfg.model).catch(() => null) : null;
      await recordUsage({ kind: opts.usageKind, provider: cfg.mode, model: cfg.model, promptChars, contextTokens: ctx?.tokens ?? 0, usage: normalizeUsage(usage), promptUsd: pricing?.promptUsd, completionUsd: pricing?.completionUsd, cachedUsd: pricing?.cachedUsd });
    } catch {
      /* accounting only */
    }
  };
  // Global temperature from AI settings applies only when the caller did not
  // pin one (title generation pins 0; user chat falls back to the setting).
  const agentTemp = opts.temperature === undefined ? await getAgentTemperature().catch(() => null) : opts.temperature;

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
          ...(agentTemp !== null && agentTemp !== undefined ? { temperature: agentTemp } : {}),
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
    if (content && content.trim()) {
      await recordComplete(data.usage);
      return content;
    }

    // 1) Reasoning models (deepseek-r1 style) sometimes answer only in
    //    reasoning_content — that text is still the model's reply.
    const reasoning = choice?.message?.reasoning_content ?? "";
    if (reasoning && reasoning.trim()) {
      await recordComplete(data.usage);
      return reasoning.trim();
    }

    // 2) finish=length → the answer was cut off before any content; double
    //    the budget and try again (up to the provider's own limit).
    if (lastFinish === "length" && attempt < 3) {
      await recordComplete(data.usage);
      maxTokens = Math.min(maxTokens * 2, 262_144);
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
  /** provider-reported finish reason ("length" = cut off mid-reply). */
  finishReason?: string;
  /** true when `text` is the model's internal reasoning surfaced as a
   *  fallback (the model produced NO visible content) — agent-loop code
   *  must not treat it as user-facing narration. */
  textIsReasoning?: boolean;
  /** provider-reported token usage (stream_options.include_usage) — the
   *  chat route records it and updates the context bar. */
  usage?: UsageBreakdown;
}

/** Minimum max_tokens for agent-loop rounds. Reasoning models burn the
 *  whole output budget on internal reasoning BEFORE writing the tool call:
 *  with the profile default (1024) they hit finish_reason=length mid-thought
 *  and never act — the #1 cause of "the agent plans forever but does
 *  nothing". 8192 gives the reasoning + the tool block room to land.
 *  (User-configurable via the AI-settings popover → getAgentMaxTokensFloor.) */
export const AGENT_MAX_TOKENS_FLOOR = 8192;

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
  signal?: AbortSignal,
  maxTokensFloor = 0
): Promise<StreamResult> {
  if (!cfg.baseUrl) throw new Error("No base URL configured for the OpenAI-compatible provider.");
  // Track emission so a vision fallback never duplicates streamed text: if the
  // first attempt already showed the user anything, we cannot cleanly retry.
  let emitted = false;
  const guarded: StreamHandlers = {
    onContent: (d) => {
      emitted = true;
      handlers.onContent(d);
    },
    ...(handlers.onReasoning
      ? {
          onReasoning: (d) => {
            emitted = true;
            handlers.onReasoning?.(d);
          },
        }
      : {}),
  };
  try {
    return await openaiStreamInner(messages, cfg, guarded, signal, maxTokensFloor);
  } catch (err) {
    if (signal?.aborted) throw err;
    // Vision fallback: model refused the image parts and nothing streamed yet.
    if (!emitted && hasImageParts(messages) && isVisionRejection(err)) {
      return openaiStreamInner(stripImages(messages), cfg, guarded, signal, maxTokensFloor);
    }
    throw err;
  }
}

async function openaiStreamInner(
  messages: LlmMessage[],
  cfg: ProviderSettings,
  handlers: StreamHandlers,
  signal?: AbortSignal,
  maxTokensFloor = 0
): Promise<StreamResult> {
  if (!cfg.baseUrl) throw new Error("No base URL configured for the OpenAI-compatible provider.");
  const st = rateStateFor(cfg.baseUrl);

  // Agent rounds RAISE the profile's max_tokens up to the floor: reasoning
  // models need room for thinking + the tool block in one reply.
  let maxTokens = Math.max(cfg.maxTokens, maxTokensFloor);
  // Global sampling temperature from AI settings ("auto" = omit the field).
  const agentTemp = await getAgentTemperature().catch(() => null);

  // Respect the learned spacing + the user's configured pacing without
  // holding the queue.
  const pacing = await getApiPacingMs().catch(() => 0);
  const waitMs = Math.max(0, st.lastStartAt + Math.max(st.minIntervalMs, pacing) - Date.now());
  if (waitMs > 0) await sleep(waitMs, signal);

  let attempt = 0;
  // Ask for the usage block on the last stream chunk (OpenAI-compatible);
  // endpoints that reject the field get one retry without it.
  let includeUsage = true;
  for (;;) {
    attempt++;
    st.lastStartAt = Date.now();
    let res: Response;
    // FAIL-SAFE — first-byte timeout: a provider that accepts the connection
    // but never sends headers (wedged gateway, black-holed upload of a very
    // large prompt) used to hang the round for the FULL 10-minute abort
    // budget — the "stuck on thinking, no plan, nothing" failure. Fail the
    // attempt at 150s instead; the retry ladder takes over visibly.
    const HEADERS_TIMEOUT_MS = 150_000;
    const wire = new AbortController();
    const onOuterAbort = () => wire.abort();
    if (signal) {
      if (signal.aborted) wire.abort();
      else signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    let headersTimedOut = false;
    const headersTimer = setTimeout(() => {
      headersTimedOut = true;
      wire.abort();
    }, HEADERS_TIMEOUT_MS);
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
          max_tokens: maxTokens,
          ...(agentTemp !== null ? { temperature: agentTemp } : {}),
          ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
        }),
        signal: wire.signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (headersTimedOut) {
        throw new Error(
          `Provider connection timed out after ${Math.round(HEADERS_TIMEOUT_MS / 1000)}s without a response — ` +
            `the endpoint is not answering (very large request or an outage). Miraje will retry automatically.`
        );
      }
      if (attempt >= MAX_ATTEMPTS) throw err;
      await sleep(1200 * attempt, signal).catch(() => {});
      continue;
    } finally {
      clearTimeout(headersTimer);
      signal?.removeEventListener("abort", onOuterAbort);
    }

    if (!res.ok) {
      const bodyText = await readBody(res);
      // FAIL-SAFE — some strict endpoints reject a raised max_tokens (400
      // mentioning max_tokens / context). Degrade ONCE to the profile's own
      // value instead of killing the whole task.
      if (
        res.status === 400 &&
        maxTokens > cfg.maxTokens &&
        /max_tokens|maximum.{0,20}token|context.{0,20}(length|window)|too (large|long|many)/i.test(bodyText)
      ) {
        console.warn(`[miraje] provider rejected max_tokens=${maxTokens} — retrying with ${cfg.maxTokens}`);
        maxTokens = cfg.maxTokens;
        continue;
      }
      if (res.status === 400 && includeUsage && /stream_options|include_usage|extra inputs|unknown (?:field|parameter)|unrecognized/i.test(bodyText)) {
        includeUsage = false;
        continue;
      }
      const limited = res.status === 429 || RATE_LIMIT_RE.test(bodyText) || RATE_LIMIT_RE.test(res.statusText);
      if (limited) {
        const seconds = cooldownSeconds(res, bodyText);
        st.minIntervalMs = Math.min(MAX_LEARNED_SPACING_MS, Math.round(seconds * 1000) + 250);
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
    let finishReason = "";
    let usage: UsageBreakdown | undefined;

    /** FAIL-SAFE — stall watchdog: a read that never resolves (dead socket,
     *  provider froze mid-stream) breaks the wait after 90s of silence
     *  instead of hanging the whole task forever. */
    const STALL_MS = 90_000;
    const readWithStall = (): Promise<ReadableStreamReadResult<Uint8Array>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Stream stalled — no tokens for ${Math.round(STALL_MS / 1000)}s; the provider connection went silent mid-reply.`)),
          STALL_MS
        );
        reader.read().then(
          (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          (e) => {
            clearTimeout(timer);
            reject(e);
          }
        );
      });

    try {
      for (;;) {
        const { done, value } = await readWithStall();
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
          // The usage chunk arrives last (choices: [] + usage: {...}).
          if (evt.usage && typeof evt.usage === "object") usage = normalizeUsage(evt.usage);
          const fr = evt.choices?.[0]?.finish_reason;
          if (fr) finishReason = fr;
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
    let textIsReasoning = false;
    if (!text.trim() && reasoning.trim()) {
      text = reasoning.trim();
      textIsReasoning = true;
      handlers.onContent(text);
    }
    if (text.trim()) {
      decaySpacing(st);
      return { text, reasoning, streamed: true, finishReason: finishReason || undefined, textIsReasoning, usage };
    }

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
    // No aggressive cap: providers with large catalogs (OpenRouter & co.)
    // must show every model — the UI makes the list searchable/typable.
    return (data.data ?? []).map((m) => m.id ?? "").filter(Boolean).sort((a, b) => a.localeCompare(b));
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
      // Multimodal content arrays are flattened — local GGUF chat is text-only.
      const system = messages.filter((m) => m.role === "system").map((m) => messageText(m)).join("\n\n");
      const turns = messages.filter((m) => m.role !== "system");
      const history: unknown[] = [];
      if (system) history.push({ system });
      for (const t of turns.slice(0, -1)) {
        history.push({ role: t.role, content: messageText(t) });
      }
      session.setChatHistory(history);
      const lastUser = turns.length ? messageText(turns[turns.length - 1]) : "Hello";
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
  opts: { thinking?: boolean; temperature?: number; maxTokens?: number; kind?: string } = {}
): Promise<string> {
  const cfg = await getProviderSettings();
  if (cfg.mode === "openai") {
    return openaiComplete(messages, cfg, {
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
      usageKind: opts.kind,
    });
  }
  if (cfg.mode === "local") {
    const out = await localComplete(messages, {
      ...cfg,
      maxTokens: opts.maxTokens ? Math.min(opts.maxTokens, cfg.maxTokens) : cfg.maxTokens,
    });
    void recordUsage({ kind: opts.kind, provider: "local", model: cfg.localFile, promptChars: JSON.stringify(messages).length, contextTokens: cfg.contextSize, usage: { completionTokens: Math.round(out.length / CHARS_PER_TOKEN) } }).catch(() => {});
    return out;
  }
  // builtin (legacy, kept as a safety net) — z.ai engine with thinking fallback.
  // Multimodal content is flattened: the legacy engine is text-only.
  return llmCompleteZai(
    messages.map((m) => ({ role: m.role, content: messageText(m) })),
    { thinking: opts.thinking ?? false }
  );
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
  opts: { maxTokens?: number; maxTokensFloor?: number; signal?: AbortSignal } = {}
): Promise<StreamResult> {
  const cfg = await getProviderSettings();
  if (cfg.mode === "openai") {
    // The floor is applied INSIDE openaiStreamInner (not by pre-raising cfg)
    // so its 400-degrade path can fall back to the TRUE profile value.
    return openaiStream(messages, cfg, handlers, opts.signal, opts.maxTokensFloor ?? 0);
  }
  if (cfg.mode === "local") {
    const text = await localComplete(messages, {
      ...cfg,
      maxTokens: opts.maxTokens ? Math.min(opts.maxTokens, cfg.maxTokens) : cfg.maxTokens,
    });
    await chunkFeed(text, handlers, opts.signal);
    return { text, reasoning: "", streamed: false };
  }
  // builtin (legacy) — z.ai engine streams when it can (text-only).
  const { llmStreamZai } = await import("./zai-engine");
  return llmStreamZai(
    messages.map((m) => ({ role: m.role, content: messageText(m) })),
    handlers,
    opts.signal
  );
}
