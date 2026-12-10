/**
 * Miraje — model context awareness.
 *
 * The chat shows how much of the model's context a conversation has used
 * (the composer "context bar") and the loop sizes its compaction budget from
 * the same number. OpenAI-compatible endpoints rarely state their context
 * window, so the limit is resolved from the most trustworthy source that
 * answers, in this order:
 *   1. a manual override (Settings → AI engine → Context window),
 *   2. the local GGUF runtime's configured context size,
 *   3. the provider's own /models metadata (OpenRouter publishes
 *      context_length; llama.cpp/Ollama servers publish n_ctx) — cached 24 h,
 *   4. a limit LEARNED from the provider's own "context length exceeded"
 *      error (persisted — it is a fact, it caps every other source),
 *   5. the model NAME (gpt-4.1 → 1M, gpt-oss → 128k, Nemotron → 1M…),
 *   6. a conservative 128k default.
 *
 * Token usage is recorded per model call (TokenUsage): the provider's
 * usage block when it sends one (stream_options.include_usage), otherwise an
 * estimate from the prompt size. Cost is computed when the provider
 * publishes pricing (OpenRouter-style $/token) — 0 when unknown.
 */

import { db } from "@/lib/db";

/** Rough chars per token for English/code mixes — estimates only. */
export const CHARS_PER_TOKEN = 3.6;
export const DEFAULT_CONTEXT_TOKENS = 131_072;
const MAX_CONTEXT_TOKENS = 4_194_304;

export type ContextSource = "setting" | "local" | "api" | "learned" | "name" | "default";

export interface ContextInfo {
  tokens: number;
  source: ContextSource;
  /** human explanation of where the number comes from. */
  note: string;
  /** true when a provider error PROVED the limit (caps everything else). */
  learned: boolean;
}

/** Known context windows by model name — a heuristic, only used when no
 *  provider metadata or manual setting answered. */
const NAME_RULES: Array<[RegExp, number]> = [
  [/nemotron/i, 1_048_576],
  [/gpt-4\.1/i, 1_047_576],
  [/gpt-5|gpt-6/i, 400_000],
  [/\bo[134]\b|o3-mini|o4-mini|o1-pro/i, 200_000],
  [/gpt-4o|gpt-4-turbo|gpt-4\.5|chatgpt-4o|gpt-4/i, 128_000],
  [/gpt-oss/i, 131_072],
  [/claude/i, 200_000],
  [/gemini/i, 1_048_576],
  [/llama-4|llama4/i, 1_048_576],
  [/llama-3|llama3/i, 131_072],
  [/qwen3|qwen-max|qwen-long|qwen3-coder/i, 262_144],
  [/qwen/i, 131_072],
  [/deepseek/i, 131_072],
  [/codestral/i, 262_144],
  [/mistral|ministral|magistral/i, 131_072],
  [/command-a/i, 262_144],
  [/command-r|aya-expanse/i, 131_072],
  [/gemma-3|gemma3/i, 131_072],
  [/kimi|moonshot/i, 262_144],
  [/glm-4|glm4/i, 131_072],
  [/hunyuan/i, 262_144],
  [/grok/i, 131_072],
  [/hermes/i, 131_072],
  [/ernie/i, 131_072],
  [/granite-3|granite3/i, 131_072],
];

/** "131072" → "128k", "1048576" → "1.0M". */
export function formatTokens(n: number): string {
  if (!n || n <= 0) return "—";
  if (n >= 1_000_000) return `${(n / 1_048_576).toFixed(n >= 10_485_760 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (n >= 1000) return `${Math.round(n / 1024)}k`;
  return String(n);
}

export function formatTokensExact(n: number): string {
  return n > 0 ? n.toLocaleString("en-US") : "—";
}

function baseUrlKey(baseUrl: string): string {
  return baseUrl.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "default";
}

const CTX_OVERRIDE_KEY = "provider.openai.contextTokens";
const LEARNED_KEY = "context.learnedTokens";

async function settingNumber(key: string): Promise<number> {
  try {
    const row = await db.setting.findUnique({ where: { key } });
    const n = Number(row?.value);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  } catch {
    return 0;
  }
}

/** A limit the provider itself PROVED for THIS model (it rejected a prompt
 *  over it). Scoped per model: a limit learned on a small model must not
 *  cap a big one on the same endpoint. */
export async function learnedContextTokens(model: string): Promise<number> {
  try {
    const row = await db.setting.findUnique({ where: { key: LEARNED_KEY } });
    if (!row?.value) return 0;
    const parsed = JSON.parse(row.value) as { model?: string; tokens?: number };
    if (typeof parsed.tokens === "number" && parsed.tokens > 0) {
      if (!parsed.model || parsed.model === model) return Math.round(parsed.tokens);
      return 0;
    }
    // legacy plain-number value (pre-model scoping)
    const n = Number(row.value);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  } catch {
    return 0;
  }
}

/** Forget a learned limit (model/provider changed, or the user asked). */
export async function clearLearnedContext(): Promise<void> {
  try {
    await db.setting.deleteMany({ where: { key: LEARNED_KEY } });
  } catch {
    /* best-effort */
  }
}

/** Learn the context limit from a provider error and persist it. Returns
 *  the compaction budget in chars. */
export async function learnContextFromError(errMsg: string, currentBudgetChars: number, model: string): Promise<number> {
  const nums = [...errMsg.matchAll(/(\d{1,3}(?:[ ,.]\d{3})+|\d{4,7})/g)]
    .map((m) => parseInt(m[0].replace(/[ ,.]/g, ""), 10))
    .filter((n) => n >= 1000);
  // The limit is the SMALLEST big number in the message (the request itself
  // is larger than the limit it exceeded).
  const limitTokens = nums.length ? Math.min(...nums) : 0;
  const previous = await learnedContextTokens(model);
  const learned = limitTokens
    ? Math.min(previous || Infinity, limitTokens)
    : Math.max(1024, Math.round(((currentBudgetChars / CHARS_PER_TOKEN) * 0.6) / 1024) * 1024);
  try {
    await db.setting.upsert({
      where: { key: LEARNED_KEY },
      update: { value: JSON.stringify({ model, tokens: learned }) },
      create: { key: LEARNED_KEY, value: JSON.stringify({ model, tokens: learned }) },
    });
  } catch {
    /* persistence is best-effort */
  }
  return budgetCharsFor(learned);
}

/** Prompt chars a context window can carry (room for output + JSON overhead). */
export function budgetCharsFor(tokens: number): number {
  return Math.round(tokens * CHARS_PER_TOKEN * 0.72);
}

interface ApiModelMeta {
  tokens: number;
  promptUsd: number; // $ per token
  completionUsd: number;
  cachedUsd: number;
}

/** Read context + pricing metadata from the endpoint's /models list. */
async function apiModelMeta(baseUrl: string, apiKey: string, model: string): Promise<ApiModelMeta | null> {
  const cacheKey = `context.api.${baseUrlKey(baseUrl)}`;
  try {
    const row = await db.setting.findUnique({ where: { key: cacheKey } });
    if (row) {
      const cached = JSON.parse(row.value) as { at: number; model: string; meta: ApiModelMeta };
      if (Date.now() - cached.at < 24 * 60 * 60_000 && cached.model === model) return cached.meta;
    }
  } catch {
    /* no cache */
  }
  try {
    const base = baseUrl.replace(/\/+$/, "");
    const candidates = base.endsWith("/v1") ? [`${base}/models`, `${base.slice(0, -3)}/v1/models`, `${base.slice(0, -3)}/models`] : [`${base}/v1/models`, `${base}/models`];
    let body: { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> } | null = null;
    for (const url of candidates) {
      try {
        const res = await fetch(url, {
          headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
          signal: AbortSignal.timeout(8000),
          cache: "no-store",
        });
        if (!res.ok) continue;
        body = (await res.json().catch(() => null)) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> } | null;
        break;
      } catch {
        /* try the next path shape */
      }
    }
    if (!body) return null;
    const list = body?.data ?? body?.models ?? [];
    const want = model.toLowerCase();
    const entry = list.find((e) => String(e.id ?? e.name ?? e.model ?? "").toLowerCase() === want) ??
      list.find((e) => String(e.id ?? e.name ?? e.model ?? "").toLowerCase().includes(want) || want.includes(String(e.id ?? e.name ?? "").toLowerCase()));
    if (!entry) return null;
    const num = (k: string) => {
      const v = Number(entry[k]);
      return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
    };
    const tokens =
      num("context_length") || num("context_window") || num("max_context_length") || num("context_size") ||
      num("max_input_tokens") || num("max_prompt_tokens") || num("n_ctx") || num("max_tokens");
    const pricing = (entry.pricing ?? {}) as Record<string, unknown>;
    const price = (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };
    // OpenRouter prices per token; some listings publish per 1M tokens.
    const maybePerM = (v: number) => (v > 0 && v > 50 ? v / 1_000_000 : v);
    const meta: ApiModelMeta = {
      tokens,
      promptUsd: maybePerM(price(pricing.prompt ?? pricing.input ?? pricing.prompt_price)),
      completionUsd: maybePerM(price(pricing.completion ?? pricing.output ?? pricing.completion_price)),
      cachedUsd: maybePerM(price(pricing.input_cache_read ?? pricing.cache_read ?? pricing.cached)),
    };
    if (!meta.tokens && !meta.promptUsd) return null;
    await db.setting.upsert({
      where: { key: cacheKey },
      update: { value: JSON.stringify({ at: Date.now(), model, meta }) },
      create: { key: cacheKey, value: JSON.stringify({ at: Date.now(), model, meta }) },
    }).catch(() => {});
    return meta;
  } catch {
    return null;
  }
}

/** Cached pricing for the endpoint/model (no network). */
export async function cachedPricing(baseUrl: string, model: string): Promise<ApiModelMeta | null> {
  try {
    const row = await db.setting.findUnique({ where: { key: `context.api.${baseUrlKey(baseUrl)}` } });
    if (!row) return null;
    const cached = JSON.parse(row.value) as { at: number; model: string; meta: ApiModelMeta };
    return cached.model === model ? cached.meta : null;
  } catch {
    return null;
  }
}

/** Resolve the context window of the ACTIVE model. */
export async function detectContext(input: {
  mode: "builtin" | "openai" | "local";
  baseUrl: string;
  apiKey: string;
  model: string;
  contextSize: number;
}): Promise<ContextInfo> {
  const learned = await learnedContextTokens(input.model);
  const cap = (tokens: number, source: ContextSource, note: string): ContextInfo => {
    const capped = Boolean(learned && learned < tokens);
    return { tokens: capped ? learned : tokens, source: capped ? "learned" : source, note: capped ? `${note} — capped by the provider's own limit error (${formatTokens(learned)} tokens)` : note, learned: capped };
  };
  const override = await settingNumber(CTX_OVERRIDE_KEY);
  if (input.mode === "openai" && override) return cap(override, "setting", "Context window set manually in Settings");
  if (input.mode === "local") return cap(input.contextSize || DEFAULT_CONTEXT_TOKENS, "local", "Local model context size");
  if (input.mode === "openai") {
    const meta = await apiModelMeta(input.baseUrl, input.apiKey, input.model);
    if (meta?.tokens) return cap(meta.tokens, "api", "Context window from the provider's model list");
  }
  const rule = NAME_RULES.find(([re]) => re.test(input.model));
  if (rule) return cap(rule[1], "name", `Context window known for model family "${rule[0].source}" (set it in Settings if wrong)`);
  return cap(DEFAULT_CONTEXT_TOKENS, "default", "Assumed 128k context — set the real window in Settings → AI engine → Context window");
}

/* ------------------------------ usage ---------------------------------- */

export interface UsageBreakdown {
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
}

/** Normalize every usage shape providers emit. */
export function normalizeUsage(raw: unknown): UsageBreakdown {
  if (!raw || typeof raw !== "object") return {};
  const u = raw as Record<string, unknown>;
  const n = (v: unknown) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? Math.round(x) : 0;
  };
  const pd = (u.prompt_tokens_details ?? u.prompt_details ?? {}) as Record<string, unknown>;
  const cd = (u.completion_tokens_details ?? u.completion_details ?? {}) as Record<string, unknown>;
  return {
    promptTokens: n(u.prompt_tokens ?? u.input_tokens ?? u.promptTokens),
    completionTokens: n(u.completion_tokens ?? u.output_tokens ?? u.completionTokens),
    reasoningTokens: n(cd.reasoning_tokens ?? cd.reasoning ?? u.reasoning_tokens),
    cachedTokens: n(pd.cached_tokens ?? pd.cache_read_input_tokens ?? u.cached_tokens ?? u.cache_read_tokens ?? u.cache_read_input_tokens),
    cacheWriteTokens: n(pd.cache_write_tokens ?? u.cache_write_tokens ?? u.cache_creation_tokens),
  };
}

/** Which chat the current model call belongs to (set by the chat send route). */
let usageSession = { id: "", kind: "chat" };
export function setUsageContext(sessionId: string, kind = "chat"): void {
  usageSession = { id: sessionId, kind };
}
export function clearUsageContext(): void {
  usageSession = { id: "", kind: "chat" };
}

/** Record one model call's token usage. */
export async function recordUsage(input: {
  sessionId?: string;
  kind?: string;
  provider: string;
  model: string;
  promptChars: number;
  contextTokens: number;
  usage?: UsageBreakdown;
  promptUsd?: number;
  completionUsd?: number;
  cachedUsd?: number;
}): Promise<void> {
  try {
    const promptTokens = input.usage?.promptTokens || Math.max(1, Math.round(input.promptChars / CHARS_PER_TOKEN));
    const completionTokens = input.usage?.completionTokens || 0;
    const reasoningTokens = input.usage?.reasoningTokens || 0;
    const cachedTokens = input.usage?.cachedTokens || 0;
    const cacheWrite = input.usage?.cacheWriteTokens || 0;
    const price = input.promptUsd || input.completionUsd || input.cachedUsd
      ? { p: input.promptUsd ?? 0, c: input.completionUsd ?? 0, k: input.cachedUsd ?? 0 }
      : undefined;
    const cost = price
      ? (Math.max(0, promptTokens - cachedTokens) * price.p + cachedTokens * price.k + completionTokens * price.c)
      : 0;
    await db.tokenUsage.create({
      data: {
        sessionId: input.sessionId ?? usageSession.id,
        kind: input.kind ?? usageSession.kind,
        provider: input.provider.slice(0, 40),
        model: input.model.slice(0, 120),
        promptTokens,
        completionTokens,
        reasoningTokens,
        cachedTokens,
        cacheWriteTokens: cacheWrite,
        promptChars: Math.max(0, Math.round(input.promptChars)),
        contextTokens: Math.max(0, Math.round(input.contextTokens)),
        costUsd: cost,
      },
    });
  } catch {
    /* accounting must never disturb a run */
  }
}

export interface SessionUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  promptChars: number;
  calls: number;
  costUsd: number;
  /** the newest chat call — what the context bar shows at rest. */
  lastPromptTokens: number;
  lastContextTokens: number;
  lastAt: string | null;
}

/** Aggregate token usage of a session (chat calls only for the bar). */
export async function sessionUsage(sessionId: string): Promise<SessionUsage> {
  const empty: SessionUsage = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, promptChars: 0, calls: 0, costUsd: 0, lastPromptTokens: 0, lastContextTokens: 0, lastAt: null };
  if (!sessionId) return empty;
  try {
    const rows = await db.tokenUsage.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" } });
    const out: SessionUsage = { ...empty };
    for (const r of rows) {
      out.promptTokens += r.promptTokens;
      out.completionTokens += r.completionTokens;
      out.reasoningTokens += r.reasoningTokens;
      out.cachedTokens += r.cachedTokens;
      out.cacheWriteTokens += r.cacheWriteTokens;
      out.promptChars += r.promptChars;
      out.costUsd += r.costUsd;
      out.calls++;
      if (r.kind === "chat") {
        out.lastPromptTokens = r.promptTokens;
        out.lastContextTokens = r.contextTokens;
        out.lastAt = r.createdAt.toISOString();
      }
    }
    return out;
  } catch {
    return empty;
  }
}
