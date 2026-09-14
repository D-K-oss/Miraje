import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import {
  MODEL_CONFIGS,
  DEFAULT_MODEL,
  llmComplete,
  webSearch,
  buildSystemPrompt,
  type LlmMessage,
} from "@/lib/miraje/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const encoder = new TextEncoder();

function sse(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const sessionId = body?.sessionId as string | undefined;
  const content = (body?.content as string | undefined)?.trim();
  const regenerate = Boolean(body?.regenerate);

  if (!sessionId || (!regenerate && !content)) {
    return new Response(JSON.stringify({ error: "sessionId and content are required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const session = await db.chatSession.findUnique({
    where: { id: sessionId },
    include: { messages: { orderBy: { createdAt: "asc" } } },
  });
  if (!session) {
    return new Response(JSON.stringify({ error: "Session not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  let userMessage: { id: string } | null = null;
  if (!regenerate) {
    const created = await db.message.create({
      data: { sessionId, role: "user", content: content!, model: "" },
    });
    userMessage = { id: created.id };
  }

  const model = MODEL_CONFIGS[session.model] ? session.model : DEFAULT_MODEL;
  const cfg = MODEL_CONFIGS[model];

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const push = (event: string, data: unknown) => {
        try {
          controller.enqueue(sse(event, data));
        } catch {
          /* client gone */
        }
      };

      try {
        // If the session is still untitled, derive a title from the first message.
        if (session.title === "New chat" && content) {
          push("status", { phase: "title" });
          try {
            const title = await llmComplete(
              [
                {
                  role: "system",
                  content:
                    "Write a concise chat title (3-6 words) for a conversation starting with the given message. Reply with the title only, no quotes, no punctuation at the end.",
                },
                { role: "user", content: content.slice(0, 500) },
              ],
              { thinking: false }
            );
            const clean = title.replace(/^["'\s]+|["'\s.]+$/g, "").slice(0, 60);
            if (clean) {
              await db.chatSession.update({ where: { id: sessionId }, data: { title: clean } });
              push("title", { title: clean });
            }
          } catch {
            /* title is best-effort */
          }
        }

        let searchContext = "";
        if (session.webSearch && content) {
          push("status", { phase: "search" });
          try {
            const results = await webSearch(content, 6);
            if (results.length) {
              searchContext =
                "Web search results for the user's question (may help, cite naturally as [n] when used):\n" +
                results
                  .map((r, i) => `[${i + 1}] ${r.title} (${r.host})\n${r.snippet}`)
                  .join("\n\n");
              push("sources", { results });
            }
          } catch {
            push("status", { phase: "search-failed" });
          }
        }

        push("status", { phase: "thinking" });

        const history: LlmMessage[] = session.messages
          .filter((m) => m.role === "user" || m.role === "assistant")
          .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

        if (regenerate) {
          // Drop trailing assistant answers so the model re-answers the last user turn.
          while (history.length && history[history.length - 1].role === "assistant") history.pop();
        } else {
          // The just-saved user message is not in session.messages (fetched earlier).
          history.push({ role: "user", content: content! });
        }

        const system = await buildSystemPrompt(session.persona, session.systemPrompt, true);
        const llmMessages: LlmMessage[] = [
          { role: "system", content: system },
          ...(searchContext ? [{ role: "system" as const, content: searchContext }] : []),
          ...history.slice(-cfg.maxHistory),
        ];

        const answer = await llmComplete(llmMessages, { thinking: cfg.thinking });

        const saved = await db.message.create({
          data: { sessionId, role: "assistant", content: answer, model },
        });

        // Stream the answer out in comfortable chunks (typewriter feel).
        push("status", { phase: "streaming" });
        const chunkSize = 24;
        for (let i = 0; i < answer.length; i += chunkSize) {
          push("delta", { text: answer.slice(i, i + chunkSize) });
          await new Promise((r) => setTimeout(r, 8));
        }

        await db.chatSession.update({ where: { id: sessionId }, data: { updatedAt: new Date() } });
        push("done", {
          messageId: saved.id,
          userMessageId: userMessage?.id ?? null,
          content: answer,
          model,
        });
      } catch (err) {
        push("error", { message: err instanceof Error ? err.message : "Generation failed" });
      } finally {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
