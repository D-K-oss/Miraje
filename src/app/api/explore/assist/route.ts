import { NextRequest, NextResponse } from "next/server";
import { getProviderSettings, openaiComplete } from "@/lib/miraje/providers";
import { languageOf } from "@/lib/miraje/explore";

export const dynamic = "force-dynamic";

/**
 * POST — AI assistance for files open in Explore.
 *
 * Body: { path, content, mode, instruction? }
 *  mode: "improve" | "debug" | "explain" | "continue" | "custom"
 * Returns { content, explanation } — for "explain" only the explanation is set.
 */

const MODE_PROMPTS: Record<string, (lang: string) => string> = {
  improve: (lang) =>
    `You are an expert ${lang} editor. Rewrite the user's file so it is clearer, better structured and higher quality while PRESERVING its exact meaning and intent. Keep the same language and tone. Return ONLY the full new file content — no commentary, no code fences, no explanations.`,
  debug: (lang) =>
    `You are an expert ${lang} engineer. Find and fix every bug, error and logical flaw in the user's file. Return ONLY the full corrected file content — no commentary, no code fences. If the code is already correct, return it unchanged.`,
  continue: (lang) =>
    `You are an expert ${lang} writer. Continue the user's file naturally from where it stops, matching its style, tone and formatting. Return ONLY the continuation content — do NOT repeat any of the existing text, do not add commentary or code fences.`,
  explain: (lang) =>
    `You are an expert ${lang} teacher. Explain the user's file clearly: what it does, its structure, and anything notable or risky. Be concise — max ~250 words, use short paragraphs or bullets. Do NOT return the file itself.`,
  custom: (lang) =>
    `You are an expert ${lang} editor. Follow the user's instruction precisely on their file. Return ONLY the full resulting file content — no commentary, no code fences. If the instruction asks a question instead, answer it directly in at most 200 words.`,
};

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const b = (body ?? {}) as Record<string, unknown>;
  const path = typeof b.path === "string" ? b.path : "file";
  const content = typeof b.content === "string" ? b.content : "";
  const mode = typeof b.mode === "string" && MODE_PROMPTS[b.mode] ? b.mode : "custom";
  const instruction = typeof b.instruction === "string" ? b.instruction.trim() : "";

  if (mode === "custom" && !instruction) {
    return NextResponse.json({ error: "Describe what the AI should do" }, { status: 400 });
  }
  if (!content.trim() && mode !== "custom") {
    return NextResponse.json({ error: "The file is empty — write something first" }, { status: 400 });
  }

  const cfg = await getProviderSettings();
  if (cfg.mode !== "openai" || !cfg.baseUrl) {
    return NextResponse.json(
      { error: "No AI engine configured — add one in Settings → AI engine" },
      { status: 400 }
    );
  }
  if (!cfg.model) {
    return NextResponse.json({ error: "No model selected — pick one in Settings" }, { status: 400 });
  }

  const lang = languageOf(path);
  const system = MODE_PROMPTS[mode](lang);
  const user =
    mode === "custom"
      ? `Instruction: ${instruction}\n\nFile "${path}" (${lang}):\n\n${content}`
      : `${mode === "explain" ? `Explain this ${lang} file` : ""}${mode === "continue" ? `Continue this ${lang} file` : ""}${
          instruction ? `\nExtra guidance from the user: ${instruction}` : ""
        }\n\nFile "${path}" (${lang}):\n\n${content}`;

  try {
    const out = await openaiComplete(
      [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      cfg,
      { maxTokens: 4096, timeoutMs: 120_000 }
    );
    const text = out.trim();
    // Strip a stray wrapping fence if the model added one anyway.
    const unfenced = text.replace(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/, "$1").trim();
    return NextResponse.json({
      content: mode === "explain" ? "" : unfenced || text,
      explanation: mode === "explain" ? text : "",
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "The AI engine failed" },
      { status: 500 }
    );
  }
}
