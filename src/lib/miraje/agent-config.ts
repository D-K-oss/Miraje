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
  infinite: "Infinite — works until the task is 100% done or you press Stop",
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

/* ------------------------------- API pacing ------------------------------- */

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
