import { db } from "@/lib/db";
import { PERSONA_MAP } from "./types";
import { findPersona } from "./personas";
import { llmCompleteZai, readPageTextZai } from "./zai-engine";
import { llmCompleteUnified } from "./providers";
import { searchWeb, fetchPageText } from "./search";

// Miraje virtual models — one backend engine, three calibrated profiles.
// The actual engine behind them is selected in Settings (z.ai built-in,
// any OpenAI-compatible API, or a local GGUF model from the Cookbook).
export const MODEL_CONFIGS: Record<
  string,
  { label: string; blurb: string; thinking: boolean; maxHistory: number }
> = {
  "miraje-core": {
    label: "Miraje Core",
    blurb: "Balanced everyday intelligence",
    thinking: false,
    maxHistory: 24,
  },
  "miraje-reason": {
    label: "Miraje Reason",
    blurb: "Deep step-by-step reasoning",
    thinking: true,
    maxHistory: 32,
  },
  "miraje-swift": {
    label: "Miraje Swift",
    blurb: "Fast, terse replies",
    thinking: false,
    maxHistory: 16,
  },
};

export const DEFAULT_MODEL = "miraje-core";

/** One content part of a multimodal message (OpenAI chat format). */
export type LlmContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface LlmMessage {
  role: "user" | "assistant" | "system";
  /**
   * Plain string for text-only turns; an array of parts when the turn carries
   * images (vision models). Non-vision engines flatten this via messageText().
   */
  content: string | LlmContentPart[];
}

/** True when any part of the message is an image (i.e. it is multimodal). */
export function messageHasImages(m: LlmMessage): boolean {
  return (
    Array.isArray(m.content) &&
    m.content.some((p) => p.type === "image_url")
  );
}

/** Flatten a message's content to plain text (images become a short note). */
export function messageText(m: LlmMessage): string {
  if (typeof m.content === "string") return m.content;
  return m.content
    .map((p) => (p.type === "text" ? p.text : "[image attached]"))
    .join("\n");
}

/** Strip image parts, replacing them with a text placeholder — used when a
 *  provider rejects multimodal input so the request can be retried as text. */
export function stripImages(
  messages: LlmMessage[],
  note = "[the image could not be attached to this model — rely on its text description above]"
): LlmMessage[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    const texts = m.content.filter((p): p is { type: "text"; text: string } => p.type === "text");
    const hadImages = texts.length !== m.content.length;
    if (!hadImages) return m;
    return { ...m, content: [...texts.map((p) => p.text), note].join("\n") };
  });
}

/**
 * Run a chat completion on the active engine (z.ai built-in by default).
 * `thinking` only applies when the built-in engine is active.
 */
export async function llmComplete(
  messages: LlmMessage[],
  opts: { thinking?: boolean; model?: string } = {}
): Promise<string> {
  return llmCompleteUnified(messages, { thinking: opts.thinking ?? false });
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  host: string;
  date: string;
}

/** Search via the configured engine (DuckDuckGo by default). */
export async function webSearch(query: string, num = 6): Promise<WebSearchResult[]> {
  const { results } = await searchWeb(query, num);
  return results;
}

/** Read a web page: try the built-in reader first, fall back to direct fetch. */
export async function readPageText(url: string): Promise<string> {
  const direct = await fetchPageText(url, 6000);
  if (direct.length > 200) return direct;
  return readPageTextZai(url);
}

/** Build the system prompt: persona + memories + workspace context. */
export async function buildSystemPrompt(personaId: string, customPrompt: string, withMemory: boolean): Promise<string> {
  const parts: string[] = [];

  // Custom personas (managed in Settings) take over when the id resolves to one;
  // built-in ids keep the exact previous resolution path below.
  let customSystem: string | null = null;
  try {
    const found = await findPersona(personaId);
    if (found && !found.builtin) {
      customSystem = found.system || PERSONA_MAP.assistant.system;
    }
  } catch {
    /* persona storage unavailable — fall through to built-in behavior */
  }

  const persona = PERSONA_MAP[personaId] ?? PERSONA_MAP.assistant;
  parts.push(
    customSystem ??
      (personaId === "custom" && customPrompt.trim()
        ? customPrompt.trim()
        : persona.system || PERSONA_MAP.assistant.system)
  );
  parts.push("You run inside Miraje, a self-hosted AI workspace. Today is " + new Date().toISOString().slice(0, 10) + ".");
  if (withMemory) {
    try {
      const facts = await db.memoryFact.findMany({ orderBy: { createdAt: "desc" }, take: 30 });
      if (facts.length) {
        parts.push(
          "Known facts about the user (memory):\n" +
            facts.map((f) => `- ${f.content}`).join("\n")
        );
      }
    } catch {
      /* memory optional */
    }
  }
  return parts.join("\n\n");
}
