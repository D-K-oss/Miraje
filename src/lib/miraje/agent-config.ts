import { db } from "@/lib/db";

/**
 * Agent effort + interruption control.
 *
 * - Effort: how many tool rounds the chat agent may spend on one task.
 *   "infinite" means it keeps working until the task is genuinely complete
 *   or the user presses Stop (hard internal safety cap still applies).
 * - Stop: a per-session flag the chat UI raises via POST /api/chat/stop;
 *   the send route checks it between tool rounds and while streaming.
 */

export const EFFORT_KEY = "agent.maxRounds";

export const EFFORT_VALUES = ["5", "10", "25", "60", "infinite"] as const;
export type EffortValue = (typeof EFFORT_VALUES)[number];

export const DEFAULT_EFFORT: EffortValue = "10";

/** Absolute loop ceiling — protects even "infinite" mode from a true runaway. */
export const HARD_ROUND_CAP = 500;

/** Absolute WALL-CLOCK ceiling for one agent run (45 min). Even "infinite"
 *  effort stops safely at this age: the loop forces a wrap-up answer so the
 *  run finishes cleanly (resumable via "Continue task") instead of piling up
 *  provider calls, browsers and memory inside a self-hosted container for
 *  hours — the "container freezes after a few iterations" bug. */
export const HARD_RUN_CEILING_MS = 45 * 60_000;

export interface AgentEffort {
  value: EffortValue;
  /** null = infinite (bounded only by HARD_ROUND_CAP + user Stop). */
  maxRounds: number | null;
  label: string;
}

const LABELS: Record<EffortValue, string> = {
  "5": "Quick — up to 5 tool rounds",
  "10": "Standard — up to 10 tool rounds",
  "25": "Thorough — up to 25 tool rounds",
  "60": "Relentless — up to 60 tool rounds",
  infinite: "Infinite — works until the task is done or you press Stop (45-min safety cap)",
};

export function normalizeEffort(value: unknown): EffortValue {
  return typeof value === "string" && (EFFORT_VALUES as readonly string[]).includes(value)
    ? (value as EffortValue)
    : DEFAULT_EFFORT;
}

export async function getAgentEffort(): Promise<AgentEffort> {
  let value: EffortValue = DEFAULT_EFFORT;
  try {
    const row = await db.setting.findUnique({ where: { key: EFFORT_KEY } });
    value = normalizeEffort(row?.value);
  } catch {
    /* storage unavailable → default */
  }
  return {
    value,
    maxRounds: value === "infinite" ? null : parseInt(value, 10),
    label: LABELS[value],
  };
}

export async function setAgentEffort(value: unknown): Promise<EffortValue> {
  const v = normalizeEffort(value);
  if (typeof value !== "string" || !(EFFORT_VALUES as readonly string[]).includes(value)) {
    throw new Error(`Invalid effort value. Allowed: ${EFFORT_VALUES.join(", ")}`);
  }
  await db.setting.upsert({
    where: { key: EFFORT_KEY },
    update: { value: v },
    create: { key: EFFORT_KEY, value: v },
  });
  return v;
}

/* ------------------------------ API pacing ------------------------------ */

/**
 * Minimum pause between AI requests to the OpenAI-compatible endpoint.
 * Rate-limited/free endpoints punish back-to-back calls; pacing keeps
 * long multi-round tasks alive instead of tripping 429 after 429.
 * 0 = off. Default 7s per user request; the provider request layer floors
 * its learned adaptive spacing with this value.
 */
export const PACING_KEY = "agent.apiPacing";
export const PACING_VALUES = ["0", "3000", "5000", "7000", "10000", "15000"] as const;
export type PacingValue = (typeof PACING_VALUES)[number];
export const DEFAULT_PACING: PacingValue = "7000";

let pacingCache: { value: number; at: number } | null = null;

export async function getApiPacingMs(): Promise<number> {
  if (pacingCache && Date.now() - pacingCache.at < 15_000) return pacingCache.value;
  let ms = Number(DEFAULT_PACING);
  try {
    const row = await db.setting.findUnique({ where: { key: PACING_KEY } });
    if (row && (PACING_VALUES as readonly string[]).includes(row.value)) ms = Number(row.value);
  } catch {
    /* storage unavailable → default */
  }
  pacingCache = { value: ms, at: Date.now() };
  return ms;
}

export async function setApiPacing(value: unknown): Promise<PacingValue> {
  if (typeof value !== "string" || !(PACING_VALUES as readonly string[]).includes(value)) {
    throw new Error(`Invalid pacing value. Allowed: ${PACING_VALUES.join(", ")} (milliseconds)`);
  }
  await db.setting.upsert({
    where: { key: PACING_KEY },
    update: { value },
    create: { key: PACING_KEY, value },
  });
  pacingCache = { value: Number(value), at: Date.now() };
  return value as PacingValue;
}

/* ------------------------------ temperature ------------------------------ */

/** Sampling temperature for OpenAI-compatible chat requests. "auto" omits
 *  the field (the endpoint's own default applies); any decimal 0–2 is sent
 *  as-is. Lower = more deterministic tool JSON (recommended for agents). */
export const TEMPERATURE_KEY = "agent.temperature";
export const DEFAULT_TEMPERATURE = "0.7";
const TEMP_AUTO = "auto";

let tempCache: { value: number | null; at: number } | null = null;

function normalizeTemperature(value: unknown): number | "auto" | null {
  if (value === TEMP_AUTO) return TEMP_AUTO;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 2) return null;
  return n;
}

/** null = "auto" (omit the field; provider default applies). */
export async function getAgentTemperature(): Promise<number | null> {
  if (tempCache && Date.now() - tempCache.at < 15_000) return tempCache.value;
  let value: number | null = Number(DEFAULT_TEMPERATURE);
  try {
    const row = await db.setting.findUnique({ where: { key: TEMPERATURE_KEY } });
    if (row) {
      const norm = normalizeTemperature(row.value);
      value = norm === "auto" ? null : norm;
    }
  } catch {
    /* storage unavailable → default */
  }
  tempCache = { value, at: Date.now() };
  return value;
}

export async function setAgentTemperature(value: unknown): Promise<string> {
  if (value === TEMP_AUTO) {
    await db.setting.upsert({ where: { key: TEMPERATURE_KEY }, update: { value: TEMP_AUTO }, create: { key: TEMPERATURE_KEY, value: TEMP_AUTO } });
    tempCache = { value: null, at: Date.now() };
    return TEMP_AUTO;
  }
  const norm = normalizeTemperature(value);
  if (norm === null || norm === "auto") {
    throw new Error("Invalid temperature. Use 'auto' or a number between 0 and 2.");
  }
  const serialized = String(norm);
  await db.setting.upsert({ where: { key: TEMPERATURE_KEY }, update: { value: serialized }, create: { key: TEMPERATURE_KEY, value: serialized } });
  tempCache = { value: norm, at: Date.now() };
  return serialized;
}

/* --------------------------- output token budget --------------------------- */

/** max_tokens floor applied to every agent-loop round (reasoning models burn
 *  the whole budget on thinking BEFORE the tool call — a small ceiling makes
 *  them plan forever and never act). 512–32768; default 8192. */
export const MAX_TOKENS_KEY = "agent.maxTokens";
export const DEFAULT_MAX_TOKENS_FLOOR = 8192;

let maxTokensCache: { value: number; at: number } | null = null;

export async function getAgentMaxTokensFloor(): Promise<number> {
  if (maxTokensCache && Date.now() - maxTokensCache.at < 15_000) return maxTokensCache.value;
  let value = DEFAULT_MAX_TOKENS_FLOOR;
  try {
    const row = await db.setting.findUnique({ where: { key: MAX_TOKENS_KEY } });
    const n = Number(row?.value);
    if (Number.isFinite(n)) value = Math.max(512, Math.min(32768, Math.round(n)));
  } catch {
    /* storage unavailable → default */
  }
  maxTokensCache = { value, at: Date.now() };
  return value;
}

export async function setAgentMaxTokensFloor(value: unknown): Promise<number> {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 512 || n > 32768) {
    throw new Error("Invalid max tokens. Use a number between 512 and 32768.");
  }
  const v = Math.round(n);
  await db.setting.upsert({ where: { key: MAX_TOKENS_KEY }, update: { value: String(v) }, create: { key: MAX_TOKENS_KEY, value: String(v) } });
  maxTokensCache = { value: v, at: Date.now() };
  return v;
}

/* --------------------------- context window --------------------------- */

/** How many past chat messages are sent to the model (history depth).
 *  0 = auto (the model profile's own limit). 2–100 otherwise. Larger windows
 *  keep long tasks coherent but cost tokens. */
export const MAX_HISTORY_KEY = "agent.maxHistory";
export const DEFAULT_MAX_HISTORY = 0;

let historyCache: { value: number; at: number } | null = null;

/** 0 = auto (profile default). */
export async function getAgentMaxHistory(): Promise<number> {
  if (historyCache && Date.now() - historyCache.at < 15_000) return historyCache.value;
  let value = DEFAULT_MAX_HISTORY;
  try {
    const row = await db.setting.findUnique({ where: { key: MAX_HISTORY_KEY } });
    const n = Number(row?.value);
    if (Number.isFinite(n)) value = Math.max(0, Math.min(100, Math.round(n)));
  } catch {
    /* storage unavailable → default */
  }
  historyCache = { value, at: Date.now() };
  return value;
}

export async function setAgentMaxHistory(value: unknown): Promise<number> {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error("Invalid history depth. Use 0 (auto) or a number between 2 and 100.");
  }
  const v = Math.round(n);
  await db.setting.upsert({ where: { key: MAX_HISTORY_KEY }, update: { value: String(v) }, create: { key: MAX_HISTORY_KEY, value: String(v) } });
  historyCache = { value: v, at: Date.now() };
  return v;
}

/* ------------------------------ stop registry ------------------------------ */

function stopRegistry(): Set<string> {
  const g = globalThis as typeof globalThis & { __mirajeChatStops?: Set<string> };
  if (!g.__mirajeChatStops) g.__mirajeChatStops = new Set();
  return g.__mirajeChatStops;
}

/** User asked to stop the agent loop for this session. */
export function requestChatStop(sessionId: string): void {
  stopRegistry().add(sessionId);
}

export function isChatStopRequested(sessionId: string): boolean {
  return stopRegistry().has(sessionId);
}

export function clearChatStop(sessionId: string): void {
  stopRegistry().delete(sessionId);
}
