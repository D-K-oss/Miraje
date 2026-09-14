import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import {
  MODEL_CONFIGS,
  DEFAULT_MODEL,
  buildSystemPrompt,
  type LlmMessage,
  type WebSearchResult,
} from "@/lib/miraje/server";
import { llmCompleteUnified, getProviderSettings } from "@/lib/miraje/providers";
import { searchWeb } from "@/lib/miraje/search";
import { buildToolsPrompt, extractToolCalls, runToolCall, type ToolCall, type ToolOutcome } from "@/lib/miraje/agent";
import { learnFromExchange, learningEnabled } from "@/lib/miraje/learning";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const encoder = new TextEncoder();

function sse(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const MAX_TOOL_ROUNDS = 5;

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const sessionId = body?.sessionId as string | undefined;
  const content = (body?.content as string | undefined)?.trim();
  const regenerate = Boolean(body?.regenerate);
  const toolsEnabled = body?.tools !== false;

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

  const profile = MODEL_CONFIGS[session.model] ? session.model : DEFAULT_MODEL;
  const cfg = MODEL_CONFIGS[profile];
  const provider = await getProviderSettings();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const push = (event: string, data: unknown) => {
        try {
          controller.enqueue(sse(event, data));
        } catch {
          /* client gone */
        }
      };

      const typewriter = async (text: string) => {
        const chunkSize = 28;
        for (let i = 0; i < text.length; i += chunkSize) {
          push("delta", { text: text.slice(i, i + chunkSize) });
          await new Promise((r) => setTimeout(r, 7));
        }
      };

      let finalAnswer = "";
      let usedTools = 0;
      const collectedSources: WebSearchResult[] = [];
      const finalUserContent = content ?? session.messages.filter((m) => m.role === "user").slice(-1)[0]?.content ?? "";

      try {
        // Title generation for new sessions (best effort).
        if (session.title === "New chat" && finalUserContent) {
          push("status", { phase: "title" });
          try {
            const title = await llmCompleteUnified(
              [
                {
                  role: "system",
                  content:
                    "Write a concise chat title (3-6 words) for a conversation starting with the given message. Reply with the title only, no quotes, no punctuation at the end.",
                },
                { role: "user", content: finalUserContent.slice(0, 500) },
              ],
              { thinking: false, maxTokens: 30 }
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

        // Pre-search grounding when the session has web search enabled.
        let searchContext = "";
        if (session.webSearch && finalUserContent) {
          push("status", { phase: "search" });
          try {
            const { results, engine } = await searchWeb(finalUserContent, 6);
            if (results.length) {
              searchContext =
                `Web search results (${engine}) for the user's question (cite naturally as [n] when used):\n` +
                results
                  .map((r, i) => `[${i + 1}] ${r.title} (${r.host})\n${r.snippet}`)
                  .join("\n\n");
              collectedSources.push(...results);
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
          while (history.length && history[history.length - 1].role === "assistant") history.pop();
        } else {
          history.push({ role: "user", content: content! });
        }

        const [system, toolsPrompt] = await Promise.all([
          buildSystemPrompt(session.persona, session.systemPrompt, true),
          buildToolsPrompt(toolsEnabled),
        ]);

        const llmMessages: LlmMessage[] = [
          { role: "system", content: system },
          ...(searchContext ? [{ role: "system" as const, content: searchContext }] : []),
          { role: "system" as const, content: toolsPrompt },
          ...history.slice(-cfg.maxHistory),
        ];

        /* ------------------------- agent loop ------------------------- */
        for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
          const reply = await llmCompleteUnified(llmMessages, {
            thinking: cfg.thinking && provider.mode === "builtin",
          });

          const { calls, clean } = extractToolCalls(reply);

          if (!calls.length || round === MAX_TOOL_ROUNDS || !toolsEnabled) {
            finalAnswer = clean || reply;
            break;
          }

          const call: ToolCall = calls[0];

          // Stream whatever the model said before the tool block.
          if (clean.trim()) {
            push("status", { phase: "agent" });
            await typewriter(clean.trim() + "\n\n");
          }

          push("tool", { id: `${round}`, name: call.name, args: call.args });
          llmMessages.push({ role: "assistant", content: reply });

          let outcome: ToolOutcome;
          try {
            outcome = await runToolCall(call);
          } catch (err) {
            outcome = {
              ok: false,
              summary: "tool crashed",
              payload: `Tool failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          usedTools++;
          if (outcome.sources?.length) {
            collectedSources.push(...outcome.sources.filter((s) => !collectedSources.some((c) => c.url === s.url)).slice(0, 6));
            push("sources", { results: outcome.sources });
          }
          push("tool_result", {
            id: `${round}`,
            ok: outcome.ok,
            summary: outcome.summary,
            source: call.name,
          });

          llmMessages.push({
            role: "user",
            content:
              `TOOL RESULT for ${call.name} (ok=${outcome.ok}):\n${outcome.payload.slice(0, 9000)}\n\n` +
              `Continue. If you now have everything needed, write your final answer in Markdown — no tool block unless another call is truly necessary.`,
          });
          push("status", { phase: "thinking" });
        }

        if (!finalAnswer) finalAnswer = "I could not produce a final answer — please try again.";

        const saved = await db.message.create({
          data: { sessionId, role: "assistant", content: finalAnswer, model: profile },
        });

        push("status", { phase: "streaming" });
        await typewriter(finalAnswer);

        await db.chatSession.update({ where: { id: sessionId }, data: { updatedAt: new Date() } });
        push("done", {
          messageId: saved.id,
          userMessageId: userMessage?.id ?? null,
          content: finalAnswer,
          model: profile,
          toolsUsed: usedTools,
        });

        // Passive learning (fire-and-forget, never blocks the response)
        if (!regenerate && finalUserContent) {
          void learnFromExchange(finalUserContent, finalAnswer).catch(() => {});
        }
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
