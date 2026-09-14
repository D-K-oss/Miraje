import ZAI from "z-ai-web-dev-sdk";
import { db } from "@/lib/db";
import { PERSONA_MAP } from "./types";

// Miraje virtual models — one backend engine, three calibrated profiles.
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

let zaiInstance: Awaited<ReturnType<typeof ZAI.create>> | null = null;

export async function getZai() {
  if (!zaiInstance) zaiInstance = await ZAI.create();
  return zaiInstance;
}

export interface LlmMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

/** Run a chat completion with thinking fallback. */
export async function llmComplete(
  messages: LlmMessage[],
  opts: { thinking?: boolean; model?: string } = {}
): Promise<string> {
  const zai = await getZai();
  const useThinking = opts.thinking ?? false;
  try {
    const completion = await zai.chat.completions.create({
      messages,
      ...(useThinking ? { thinking: { type: "enabled" as const } } : { thinking: { type: "disabled" as const } }),
    });
    return completion.choices[0]?.message?.content ?? "";
  } catch (err) {
    if (useThinking) {
      // Retry without thinking if the backend rejects the flag
      const completion = await zai.chat.completions.create({
        messages,
        thinking: { type: "disabled" as const },
      });
      return completion.choices[0]?.message?.content ?? "";
    }
    throw err;
  }
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  host: string;
  date: string;
}

export async function webSearch(query: string, num = 6): Promise<WebSearchResult[]> {
  const zai = await getZai();
  const results = (await zai.functions.invoke("web_search", { query, num })) as Array<{
    name?: string;
    url?: string;
    snippet?: string;
    host_name?: string;
    date?: string;
  }>;
  return (results ?? [])
    .filter((r) => r.url)
    .map((r) => ({
      title: r.name ?? r.url ?? "Untitled",
      url: r.url ?? "",
      snippet: (r.snippet ?? "").slice(0, 400),
      host: r.host_name ?? "",
      date: r.date ?? "",
    }));
}

export async function readPageText(url: string): Promise<string> {
  const zai = await getZai();
  try {
    const result = (await zai.functions.invoke("page_reader", { url })) as {
      data?: { title?: string; text?: string; html?: string };
    };
    const text =
      result?.data?.text ??
      (result?.data?.html ? result.data.html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ") : "");
    return text.slice(0, 6000);
  } catch {
    return "";
  }
}

/** Build the system prompt: persona + memories + workspace context. */
export async function buildSystemPrompt(personaId: string, customPrompt: string, withMemory: boolean): Promise<string> {
  const parts: string[] = [];
  const persona = PERSONA_MAP[personaId] ?? PERSONA_MAP.assistant;
  parts.push(
    personaId === "custom" && customPrompt.trim()
      ? customPrompt.trim()
      : persona.system || PERSONA_MAP.assistant.system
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
