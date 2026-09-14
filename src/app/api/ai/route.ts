import { NextRequest, NextResponse } from "next/server";
import { llmComplete, buildSystemPrompt } from "@/lib/miraje/server";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

type Action =
  | "continue"
  | "summarize"
  | "improve"
  | "translate"
  | "title"
  | "outline"
  | "explain"
  | "draft-email"
  | "extract-tasks"
  | "freeform";

const INSTRUCTIONS: Record<Action, string> = {
  continue:
    "Continue the text naturally from where it stops. Match tone and style. Return only the continuation, 1-3 paragraphs.",
  summarize: "Summarize the text in a tight paragraph (max 80 words), preserving key points. Return only the summary.",
  improve:
    "Rewrite the text to be clearer, tighter and more elegant while preserving meaning and voice. Return only the rewritten text.",
  translate:
    "Translate the text into English if it is in another language; otherwise translate into French. Return only the translation.",
  title: "Propose a short title (2-6 words) for the text. Return only the title, no quotes.",
  outline: "Create a concise Markdown outline for the text/topic. Return only the outline.",
  explain: "Explain the text/topic simply and clearly, as if to a smart beginner. Max 150 words. Return only the explanation.",
  "draft-email":
    "Draft a professional, concise email from the description. Format:\nSubject: <subject>\n\n<body>. Return only that.",
  "extract-tasks":
    "Extract actionable tasks from the text. Return a plain JSON array of short task strings, nothing else. Example: [\"Book venue\", \"Send invite\"]. If none, return [].",
  freeform: "Respond helpfully to the user's request.",
};

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const action = (body?.action as Action) ?? "freeform";
  const text = (body?.text as string | undefined)?.trim() ?? "";
  const extra = typeof body?.extra === "string" ? body.extra : "";
  const useMemory = Boolean(body?.useMemory);

  if (!text && action !== "freeform") {
    return NextResponse.json({ error: "text is required" }, { status: 400 });
  }

  const system = await buildSystemPrompt("assistant", "", useMemory);
  const instruction = extra ? `${INSTRUCTIONS[action]}\n\nAdditional guidance from the user: ${extra}` : INSTRUCTIONS[action];

  try {
    const answer = await llmComplete(
      [
        { role: "system", content: system },
        { role: "system", content: instruction },
        { role: "user", content: text || extra },
      ],
      { thinking: false }
    );
    return NextResponse.json({ result: answer });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "AI request failed" },
      { status: 500 }
    );
  }
}
