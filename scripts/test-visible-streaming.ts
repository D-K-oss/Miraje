/**
 * E2E — Problem 1 verification: visible process + real token streaming.
 *
 * Spawns the mock OpenAI-compatible provider (scripts/mock-provider.ts),
 * points Miraje at it, sends "Search the web for today's top AI news" and
 * asserts:
 *   1. status phases flow (search → skills → thinking) — no "title" blocking
 *   2. title arrives via a concurrent event (never blocks first delta)
 *   3. content deltas arrive INCREMENTALLY (real streaming, not one pop)
 *   4. the tool fence is withheld: `replace` event lands with pre-tool text
 *   5. tool + tool_result events fire (visible tool activity)
 *   6. done event carries the full final answer
 *
 * Run: bun scripts/test-visible-streaming.ts
 */
import { spawn } from "node:child_process";

const MOCK_PORT = 4599;
const BASE = "http://127.0.0.1:3000";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = "") {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name} ${extra}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));


/* ------------------------------------------------------------------ */
/* The test                                                            */
/* ------------------------------------------------------------------ */

async function main() {
  console.log("— starting mock provider on :", MOCK_PORT);
  const mock = spawn("bun", [new URL("./mock-provider.ts", import.meta.url).pathname], {
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let mockLog = "";
  mock.stdout.on("data", (c: Buffer) => (mockLog += c.toString()));
  mock.stderr.on("data", (c: Buffer) => (mockLog += c.toString()));
  // wait for readiness
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${MOCK_PORT}/ping`);
      void r;
      break;
    } catch {
      await sleep(250);
    }
  }
  console.log("— mock ready");

  // remember original provider settings to restore later
  const orig = (await (await fetch(`${BASE}/api/ai-engine`)).json()) as {
    provider: { baseUrl: string; apiKey: string; model: string; mode: string };
  };

  // point Miraje at the mock
  await fetch(`${BASE}/api/ai-engine`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: { mode: "openai", baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, model: "mock-1" } }),
  });

  const session = (await (
    await fetch(`${BASE}/api/chat/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "New chat", webSearch: true }),
    })
  ).json()) as { id: string };

  const t0 = Date.now();
  const events: Array<{ at: number; event: string; data: Record<string, unknown> }> = [];

  const res = await fetch(`${BASE}/api/chat/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: session.id, content: "Search the web for today's top AI news" }),
  });

  console.log("— send status:", res.status);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let deltas = 0;
  let firstDeltaAt = -1;
  let thinkingPhaseAt = -1;
  const replaceTexts: string[] = [];
  let toolEvents = 0;
  let toolResultEvents = 0;
  let thinkingChars = 0;
  let titleAt = -1;
  let doneData: Record<string, unknown> | null = null;
  let lastDeltaAt = -1;
  const phases: string[] = [];

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      let event = "message";
      const dataLines: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event: ")) event = line.slice(7).trim();
        else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
      }
      if (!dataLines.length) continue;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
      } catch {
        continue;
      }
      const at = Date.now() - t0;
      events.push({ at, event, data });
      if (event === "status" && typeof data.phase === "string") {
        phases.push(data.phase);
        if (data.phase === "thinking" && thinkingPhaseAt < 0) thinkingPhaseAt = at;
      }
      if (event === "delta") {
        deltas++;
        if (firstDeltaAt < 0) firstDeltaAt = at;
        lastDeltaAt = at;
      }
      if (event === "replace" && typeof data.text === "string") replaceTexts.push(data.text);
      if (event === "tool") toolEvents++;
      if (event === "tool_result") toolResultEvents++;
      if (event === "thinking" && typeof data.text === "string") thinkingChars += data.text.length;
      if (event === "title") titleAt = at;
      if (event === "done") doneData = data;
    }
  }
  const totalMs = Date.now() - t0;

  console.log(`— stream finished in ${totalMs}ms; deltas=${deltas} events=${events.length}`);
  console.log(`— phases: ${phases.join(" → ")}`);

  console.log("\nProblem 1 checks:");
  check(
    "first content delta < 6s after thinking starts (no title blocking)",
    firstDeltaAt >= 0 && thinkingPhaseAt >= 0 && firstDeltaAt - thinkingPhaseAt < 6000,
    `thinkingAt=${thinkingPhaseAt} firstDeltaAt=${firstDeltaAt}`
  );
  check("content arrives incrementally (≥15 deltas)", deltas >= 15, `deltas=${deltas}`);
  check("deltas spread over time (>1.5s span)", lastDeltaAt - firstDeltaAt > 1500, `span=${lastDeltaAt - firstDeltaAt}ms`);
  check("no 'title' phase pushed (concurrent now)", !phases.includes("title"), `phases=${phases.join(",")}`);
  check("search phase visible", phases.includes("search"));
  check("thinking phase visible", phases.includes("thinking"));
  check("reasoning tokens streamed (thinking events)", thinkingChars > 0, `chars=${thinkingChars}`);
  check("title event arrived (async)", titleAt >= 0, `titleAt=${titleAt}ms`);
  check(
    "tool fence withheld — a replace carried pre-tool prose",
    replaceTexts.some((t) => t.includes("search the web") && !t.includes("```tool")),
    JSON.stringify(replaceTexts)
  );
  check("tool activity events", toolEvents >= 1 && toolResultEvents >= 1, `${toolEvents}/${toolResultEvents}`);
  check("done carries full final answer", Boolean(doneData && String(doneData.content ?? "").includes("top AI headlines")), "");
  check("done carries a sources array", Boolean(doneData && Array.isArray(doneData.sources)));

  // session got renamed by the async title
  await sleep(300);
  const sessions = (await (await fetch(`${BASE}/api/chat/sessions`)).json()) as Array<{ id: string; title: string }>;
  const renamed = sessions.find((s) => s.id === session.id);
  check("session renamed concurrently (Mocked Chat Title)", renamed?.title === "Mocked Chat Title", `title=${renamed?.title}`);

  // persisted message content
  const full = (await (await fetch(`${BASE}/api/chat/sessions/${session.id}`)).json()) as {
    messages: Array<{ role: string; content: string; sources: string }>;
  };
  const assistant = full.messages.filter((m) => m.role === "assistant").pop();
  check("assistant message persisted with answer", Boolean(assistant && assistant.content.includes("top AI headlines")));

  // cleanup: remove session, restore provider, stop mock
  await fetch(`${BASE}/api/chat/sessions/${session.id}`, { method: "DELETE" });
  await fetch(`${BASE}/api/ai-engine`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: { mode: orig.provider.mode, baseUrl: orig.provider.baseUrl, model: orig.provider.model },
    }),
  });
  mock.kill();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

await main();
