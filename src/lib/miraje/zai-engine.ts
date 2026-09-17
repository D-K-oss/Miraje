import ZAI from "z-ai-web-dev-sdk";

/** z.ai engine internals — kept separate to avoid circular imports. */

let zaiInstance: Awaited<ReturnType<typeof ZAI.create>> | null = null;

export async function getZai() {
  if (!zaiInstance) zaiInstance = await ZAI.create();
  return zaiInstance;
}

interface StreamHandlers {
  onContent: (delta: string) => void;
  onReasoning?: (delta: string) => void;
}

interface StreamResult {
  text: string;
  reasoning: string;
  streamed: boolean;
}

/** Chunk-feed a finished completion so callers always see incremental text. */
async function chunkFeed(text: string, handlers: StreamHandlers): Promise<void> {
  for (let i = 0; i < text.length; i += 96) {
    handlers.onContent(text.slice(i, i + 96));
    await new Promise((r) => setTimeout(r, 8));
  }
}

/** Consume the SDK's raw SSE body (stream: true) and forward deltas. */
async function consumeZaiStream(
  body: ReadableStream<Uint8Array>,
  handlers: StreamHandlers
): Promise<{ text: string; reasoning: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let reasoning = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const evt = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string | null; reasoning_content?: string | null } }>;
          };
          const delta = evt.choices?.[0]?.delta;
          if (!delta) continue;
          if (delta.reasoning_content) {
            reasoning += delta.reasoning_content;
            handlers.onReasoning?.(delta.reasoning_content);
          }
          if (delta.content) {
            text += delta.content;
            handlers.onContent(delta.content);
          }
        } catch {
          /* skip malformed line */
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
  return { text, reasoning };
}

export async function llmStreamZai(
  messages: { role: "user" | "assistant" | "system"; content: string }[],
  handlers: StreamHandlers,
  signal?: AbortSignal
): Promise<StreamResult> {
  const zai = await getZai();
  try {
    const body = (await zai.chat.completions.create({
      messages,
      stream: true,
      thinking: { type: "disabled" as const },
    })) as unknown;
    if (body instanceof ReadableStream) {
      const { text, reasoning } = await consumeZaiStream(body, handlers);
      if (text.trim()) return { text, reasoning, streamed: true };
      if (reasoning.trim()) {
        // reasoning-only reply — surface it as the answer
        handlers.onContent(reasoning.trim());
        return { text: reasoning.trim(), reasoning, streamed: true };
      }
    }
  } catch {
    /* fall through to the non-streaming path */
  }
  if (signal?.aborted) return { text: "", reasoning: "", streamed: false };
  // Honest fallback: complete, then simulate the stream.
  const text = await llmCompleteZai(messages, { thinking: false });
  await chunkFeed(text, handlers);
  return { text, reasoning: "", streamed: false };
}

export async function llmCompleteZai(
  messages: { role: "user" | "assistant" | "system"; content: string }[],
  opts: { thinking?: boolean } = {}
): Promise<string> {
  const zai = await getZai();
  const useThinking = opts.thinking ?? false;
  const extract = (c: Awaited<ReturnType<typeof zai.chat.completions.create>>): string =>
    c.choices[0]?.message?.content ?? "";
  try {
    const completion = await zai.chat.completions.create({
      messages,
      ...(useThinking ? { thinking: { type: "enabled" as const } } : { thinking: { type: "disabled" as const } }),
    });
    const content = extract(completion);
    // Throw (instead of returning "") so callers with retry logic can recover
    // from transient empty generations.
    if (!content.trim()) throw new Error("Provider returned an empty completion.");
    return content;
  } catch (err) {
    if (useThinking && !(err instanceof Error && err.message.includes("empty completion"))) {
      const completion = await zai.chat.completions.create({
        messages,
        thinking: { type: "disabled" as const },
      });
      const content = extract(completion);
      if (!content.trim()) throw new Error("Provider returned an empty completion.");
      return content;
    }
    throw err;
  }
}

export async function readPageTextZai(url: string): Promise<string> {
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
