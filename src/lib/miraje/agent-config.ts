import { db } from "@/lib/db";

/**
 * Agent effort + interruption control.
 *
 * - Effort: how many tool rounds the chat agent may spend on one task.
 *   "infinite" means it keeps working until the task is genuinely complete
 *   or the user presses Stop — no round cap, no time ceiling; the only
 *   guard is the client-gone watchdog (nobody watching → clean stop).
 * - Stop: a per-session flag the chat UI raises via POST /api/chat/stop;
 *   the send route checks it between tool rounds and while streaming.
 */

export const EFFORT_KEY = "agent.maxRounds";

export const EFFORT_VALUES = ["5", "10", "25", "60", "infinite"] as const;
export type EffortValue = (typeof EFFORT_VALUES)[number];

export const DEFAULT_EFFORT: EffortValue = "10";

/** Loop ceiling for FINITE effort levels. "infinite"/"high" effort have no
 *  round cap at all — the loop runs until the task is done, the user presses
 *  Stop, or the client-gone guard (the real zombie protection) ends it. */
export const HARD_ROUND_CAP = 500;

/** WALL-CLOCK ceiling for one agent run under FINITE effort (45 min). The
 *  client-gone guard (nobody watching → abort) is the real runaway
 *  protection; this ceiling only ends an unattended finite run. */
export const HARD_RUN_CEILING_MS = 45 * 60_000;

/* ------------------------- per-chat effort selector ------------------------- */
/* The composer's effort selector: default | none | medium | high. It layers
 * on top of the global Task-effort setting (rounds) and never ADDS limits:
 *   default → exactly the global setting (rounds, thinking, token floor),
 *   none    → quick answers: ≤5 rounds, no deliberation nudges, small reads,
 *   medium  → thorough: ≥25 rounds, deliberation on, 8k token floor,
 *   high    → no limits: no round cap, no time ceiling, unlimited
 *             compactions/extensions/rate-limit waits, 16k token floor.
 * The global "infinite" effort behaves like "high" for every limit. */
export const CHAT_EFFORTS = ["default", "none", "medium", "high"] as const;
export type ChatEffort = (typeof CHAT_EFFORTS)[number];
export function normalizeChatEffort(v: unknown): ChatEffort {
  return typeof v === "string" && (CHAT_EFFORTS as readonly string[]).includes(v) ? (v as ChatEffort) : "default";
}

export interface EffortPlan {
  chat: ChatEffort;
  /** tool rounds allowed; null = no cap */
  rounds: number | null;
  /** no round/time/compaction/extension caps whatsoever */
  unlimited: boolean;
  /** output-token floor for agent rounds */
  tokensFloor: number;
  /** read-result scale (0.5 = small reads for "none") */
  readScale: number;
  /** extra system instruction shaping how hard the model works */
  instruction: string;
}

/** Resolve the effective plan for a chat from its selector + the global setting. */
export function effortPlan(chat: ChatEffort, globalEffort: AgentEffort, tokensFloor: number): EffortPlan {
  const globalRounds = globalEffort.maxRounds; // null = infinite
  switch (chat) {
    case "none":
      return {
        chat,
        rounds: Math.min(globalRounds ?? 5, 5) || 5,
        unlimited: false,
        tokensFloor: Math.min(tokensFloor, 4096),
        readScale: 0.5,
        instruction:
          "EFFORT: none — be quick and direct. Keep reasoning to one or two sentences, use at most 5 tool calls, read only the minimum needed, and finish with a concise answer.",
      };
    case "medium":
      return {
        chat,
        rounds: globalRounds === null ? null : Math.max(globalRounds, 25),
        unlimited: globalRounds === null,
        tokensFloor: Math.max(tokensFloor, 8192),
        readScale: 1,
        instruction:
          "EFFORT: medium — work carefully: reason step by step, verify each result before relying on it, and re-check your work before finishing.",
      };
    case "high":
      return {
        chat,
        rounds: null,
        unlimited: true,
        tokensFloor: Math.max(tokensFloor, 16384),
        readScale: 1,
        instruction:
          "EFFORT: high — work with maximum rigor. Reason thoroughly, verify every action against reality (GitHub state, files, URLs), fix anything that is wrong, and never stop until the task is completely done — there is no round or time limit; only the user's Stop button ends the task.",
      };
    default:
      return {
        chat: "default",
        rounds: globalRounds,
        unlimited: globalRounds === null,
        tokensFloor,
        readScale: 1,
        instruction: "",
      };
  }
}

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
  infinite: "Infinite — works until the task is done or you press Stop (no round or time limit)",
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
 *  them plan forever and never act). 512–262144 — no artificial cap beyond
 *  what providers accept (their own limit is the real ceiling); default 8192. */
export const MAX_TOKENS_KEY = "agent.maxTokens";
export const DEFAULT_MAX_TOKENS_FLOOR = 8192;

let maxTokensCache: { value: number; at: number } | null = null;

export async function getAgentMaxTokensFloor(): Promise<number> {
  if (maxTokensCache && Date.now() - maxTokensCache.at < 15_000) return maxTokensCache.value;
  let value = DEFAULT_MAX_TOKENS_FLOOR;
  try {
    const row = await db.setting.findUnique({ where: { key: MAX_TOKENS_KEY } });
    const n = Number(row?.value);
    if (Number.isFinite(n)) value = Math.max(512, Math.min(262_144, Math.round(n)));
  } catch {
    /* storage unavailable → default */
  }
  maxTokensCache = { value, at: Date.now() };
  return value;
}

export async function setAgentMaxTokensFloor(value: unknown): Promise<number> {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 512 || n > 262_144) {
    throw new Error("Invalid max tokens. Use a number between 512 and 262144.");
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

/* ------------------------------ run registry ------------------------------ */
/* The client already runs tasks one at a time — but that guarantee evaporates
 * on a page reload, a second browser tab, or a resent message: the server
 * would happily start a SECOND agent loop on the same session. Two loops
 * sharing one provider endpoint trip each other's rate limits, sit in
 * growing backoff ladders for minutes ("stuck on thinking") and double the
 * memory/DB pressure of every task — the reported "container froze" pattern.
 * This registry is the server-side source of truth for WHO is running. */

import type { TaskStep } from "./types";

/** How many agent runs may execute at the same time, app-wide. */
export const MAX_CONCURRENT_RUNS = 2;
/** A registry row without a heartbeat for this long is a corpse (the run
 *  updates it every round + every status push). */
export const RUN_HEARTBEAT_STALE_MS = 120_000;
/** How long a watcher's "I'm looking at this run" ping keeps a clientless
 *  run alive (page reload + re-attach must not kill the task). */
export const RUN_WATCH_KEEPALIVE_MS = 90_000;

export interface RunSnapshot {
  sessionId: string;
  runId: string;
  startedAt: number;
  /** last heartbeat from the run loop (rounds, status pushes) */
  updatedAt: number;
  rounds: number;
  phase: string;
  detail: string;
  /** the run's live to-do list + action log (same array the loop mutates) */
  steps: TaskStep[];
  /** tail of the live answer text (what the user would be seeing) */
  streamTail: string;
  lastToolName: string;
  lastToolOk: boolean | null;
  /** 0 = an SSE client is attached; otherwise when it disconnected */
  clientGoneAt: number;
  /** last time any client polled this run (re-attach after a reload) */
  lastWatchedAt: number;
}

function runRegistry(): Map<string, RunSnapshot> {
  const g = globalThis as typeof globalThis & { __mirajeChatRuns?: Map<string, RunSnapshot> };
  if (!g.__mirajeChatRuns) g.__mirajeChatRuns = new Map();
  return g.__mirajeChatRuns;
}

/** Claim the run slot for a session. Returns the snapshot to keep updating,
 *  or null when this session (or the app-wide cap) already has a live run. */
export function registerRun(sessionId: string, runId: string): RunSnapshot | null {
  const reg = runRegistry();
  const existing = reg.get(sessionId);
  if (existing && Date.now() - existing.updatedAt < RUN_HEARTBEAT_STALE_MS) return null;
  if (!existing && reg.size >= MAX_CONCURRENT_RUNS) {
    // Count only fresh rows against the cap.
    const fresh = [...reg.values()].filter((r) => Date.now() - r.updatedAt < RUN_HEARTBEAT_STALE_MS);
    if (fresh.length >= MAX_CONCURRENT_RUNS) return null;
  }
  const snap: RunSnapshot = {
    sessionId,
    runId,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    rounds: 0,
    phase: "thinking",
    detail: "",
    steps: [],
    streamTail: "",
    lastToolName: "",
    lastToolOk: null,
    clientGoneAt: 0,
    lastWatchedAt: 0,
  };
  reg.set(sessionId, snap);
  return snap;
}

/** Release the run slot (always called from the send route's finally). */
export function unregisterRun(sessionId: string): void {
  runRegistry().delete(sessionId);
}

/** The live run for a session, when its heartbeat is fresh. */
export function getActiveRun(sessionId: string): RunSnapshot | undefined {
  const snap = runRegistry().get(sessionId);
  if (!snap) return undefined;
  if (Date.now() - snap.updatedAt > RUN_HEARTBEAT_STALE_MS) return undefined;
  return snap;
}

/** All live runs (fresh heartbeats only). */
export function activeRuns(): RunSnapshot[] {
  const now = Date.now();
  return [...runRegistry().values()].filter((r) => now - r.updatedAt < RUN_HEARTBEAT_STALE_MS);
}

/** A client is watching this run (polling after a reload / from another tab) —
 *  bumps lastWatchedAt so the clientless watchdog keeps the task alive. */
export function touchRunWatch(sessionId: string): RunSnapshot | undefined {
  const snap = getActiveRun(sessionId);
  if (snap) snap.lastWatchedAt = Date.now();
  return snap;
}
