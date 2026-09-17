import { NextRequest, NextResponse } from "next/server";
import { llmComplete } from "@/lib/miraje/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Blind side-by-side comparison (like Odysseus Compare).
 * Two anonymous profiles answer the same prompt, optionally followed by a synthesis.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const prompt = (body?.prompt as string | undefined)?.trim();
  const withSynthesis = body?.synthesis !== false;

  if (!prompt) return NextResponse.json({ error: "prompt is required" }, { status: 400 });

  try {
    const [a, b] = await Promise.all([
      llmComplete(
        [
          {
            role: "system",
            content:
              "You are a concise, pragmatic assistant. Answer directly and efficiently. Prefer bullet points over prose when listing. No preamble.",
          },
          { role: "user", content: prompt },
        ],
        { thinking: false }
      ),
      llmComplete(
        [
          {
            role: "system",
            content:
              "You are a thoughtful, thorough assistant. Reason carefully, consider nuances, structure your answer well with Markdown. Quality over brevity.",
          },
          { role: "user", content: prompt },
        ],
        { thinking: true }
      ),
    ]);

    let synthesis = "";
    if (withSynthesis) {
      synthesis = await llmComplete(
        [
          {
            role: "system",
            content:
              "Two anonymous AI answers to the same prompt are given. Write a synthesis: the best combined answer. Note briefly where they disagreed and which claim is better founded. Use Markdown.",
          },
          { role: "user", content: `Prompt: ${prompt}\n\nAnswer 1:\n${a}\n\nAnswer 2:\n${b}` },
        ],
        { thinking: false }
      );
    }

    return NextResponse.json({ a, b, synthesis });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Comparison failed" },
      { status: 500 }
    );
  }
}
