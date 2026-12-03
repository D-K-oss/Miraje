/**
 * Standalone mock OpenAI-compatible provider for browser e2e tests.
 * Serves POST /v1/chat/completions (stream + non-stream).
 *
 *   - non-stream            → "Mocked Chat Title"
 *   - stream, no TOOL RESULT→ reasoning ticks + pre-tool prose + web_search tool fence
 *   - stream, TOOL RESULT   → final answer streamed slowly
 *
 * Run: MOCK_PORT=4599 bun scripts/mock-provider.ts
 */
import http from "node:http";

export const MOCK_PORT = Number(process.env.MOCK_PORT || 4599);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sseChunk(content?: string, reasoning?: string): string {
  const delta: Record<string, string> = {};
  if (content) delta.content = content;
  if (reasoning) delta.reasoning_content = reasoning;
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}

const TOOL_ROUND_REPLY =
  "Let me search the web for that right away.\n\n```tool\n" +
  JSON.stringify({
    name: "web_search",
    args: { query: "today's top AI news" },
    // exercises the live task-plan panel (the to-do list of steps)
    plan: ["Search the web for AI news", "Summarize the top headlines"],
  }) +
  "\n```";

const FINAL_ANSWER =
  "Here are today's top AI headlines.\n\n1. **Mock headline one** — streaming works beautifully [1].\n2. **Mock headline two** — the process is visible at every step [1].\n\nSources say everything is fine.";

const server = http.createServer((req, res) => {
  if (req.method === "POST" && (req.url ?? "").endsWith("/chat/completions")) {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", async () => {
      let body: { stream?: boolean; messages?: Array<{ role: string; content: string }> } = {};
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        /* empty body */
      }
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      if (!body.stream) {
        await sleep(400);
        res.end(JSON.stringify({ choices: [{ message: { content: "Mocked Chat Title", finish_reason: "stop" } }] }));
        return;
      }
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === "user");
      const afterTool = (lastUser?.content ?? "").includes("TOOL RESULT");
      const write = (s: string) => res.write(s);
      if (afterTool) {
        for (let i = 0; i < FINAL_ANSWER.length; i += 12) {
          write(sseChunk(FINAL_ANSWER.slice(i, i + 12)));
          await sleep(60);
        }
      } else {
        for (let i = 0; i < 3; i++) {
          write(sseChunk(undefined, `Thinking step ${i + 1}… `));
          await sleep(150);
        }
        for (let i = 0; i < TOOL_ROUND_REPLY.length; i += 8) {
          write(sseChunk(TOOL_ROUND_REPLY.slice(i, i + 8)));
          await sleep(45);
        }
      }
      write("data: [DONE]\n\n");
      res.end();
    });
    return;
  }
  res.writeHead(404).end("not found");
});

server.listen(MOCK_PORT, () => {
  console.log(`mock provider on :${MOCK_PORT}`);
});
