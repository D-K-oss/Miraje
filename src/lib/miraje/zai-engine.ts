import ZAI from "z-ai-web-dev-sdk";

/** z.ai engine internals — kept separate to avoid circular imports. */

let zaiInstance: Awaited<ReturnType<typeof ZAI.create>> | null = null;

export async function getZai() {
  if (!zaiInstance) zaiInstance = await ZAI.create();
  return zaiInstance;
}

export async function llmCompleteZai(
  messages: { role: "user" | "assistant" | "system"; content: string }[],
  opts: { thinking?: boolean } = {}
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
      const completion = await zai.chat.completions.create({
        messages,
        thinking: { type: "disabled" as const },
      });
      return completion.choices[0]?.message?.content ?? "";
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
