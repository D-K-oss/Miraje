import fs from "node:fs";
import path from "node:path";
import { db } from "@/lib/db";
import { skillsDir, ensureWorkspace } from "./workspace";
import {
  scanSkills,
  runScript,
  recordSkillUsage,
  mutateSkillState,
  type Skill,
} from "./skills";
import { searchWeb, fetchPageText } from "./search";
import type { WebSearchResult } from "./server";
/* ------------------------------------------------------------------ */
/* Tool-call protocol (works with ANY LLM — builtin, OpenAI-compatible,*/
/* or a local GGUF model): the model emits a fenced ```tool block.     */
/* ------------------------------------------------------------------ */

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  raw: string;
}

export interface ToolOutcome {
  ok: boolean;
  summary: string; // short preview for the UI
  payload: string; // full text fed back to the model
  sources?: WebSearchResult[]; // for web_search
}

export const TOOL_PROTOCOL = `
# Tools

You can use tools by emitting a fenced code block tagged \`tool\` containing a single JSON object:

\`\`\`tool
{"name": "tool_name", "args": { ... }}
\`\`\`

Example — searching the web:
\`\`\`tool
{"name": "web_search", "args": {"query": "current stable nodejs version"}}
\`\`\`

Rules:
- The block MUST contain exactly one JSON object with a "name" string and an "args" object. No commentary inside the block.
- Emit AT MOST ONE tool block per reply, as the LAST thing in your reply. After the block, write nothing else and stop.
- After each call you will receive a message starting with "TOOL RESULT" — then continue.
- When you have everything you need, write the final answer to the user in plain Markdown with NO tool block.
- Never invent tool results. Never call a tool that does not exist.
- Use tools when they genuinely help (current facts, calculations, running skills, saving things); otherwise just answer.`;

/* ------------------------------------------------------------------ */
/* Built-in tools                                                      */
/* ------------------------------------------------------------------ */

type Handler = (args: Record<string, unknown>) => Promise<ToolOutcome>;

function argStr(args: Record<string, unknown>, key: string, fallback = ""): string {
  const v = args[key];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : fallback;
}

export const BUILTIN_TOOLS: Record<string, { desc: string; handler: Handler }> = {
  web_search: {
    desc: "web_search {query} — search the web (DuckDuckGo by default) and return top results with snippets.",
    handler: async (args) => {
      const query = argStr(args, "query");
      if (!query) return { ok: false, summary: "missing query", payload: "Error: 'query' is required." };
      const { results, engine, fellBack } = await searchWeb(query, 6);
      if (!results.length) {
        return { ok: false, summary: `no results for "${query.slice(0, 40)}"`, payload: `No results found for "${query}".` };
      }
      const payload =
        `Search results (${engine}${fellBack ? ", fallback engine" : ""}) for "${query}":\n` +
        results.map((r, i) => `[${i + 1}] ${r.title} (${r.host})\n${r.snippet}\nURL: ${r.url}`).join("\n\n");
      return {
        ok: true,
        summary: `${results.length} results for "${query.slice(0, 48)}"`,
        payload,
        sources: results,
      };
    },
  },
  read_page: {
    desc: "read_page {url} — fetch a web page and return its readable text.",
    handler: async (args) => {
      const url = argStr(args, "url");
      if (!/^https?:\/\//.test(url)) return { ok: false, summary: "invalid url", payload: "Error: a full http(s) URL is required." };
      const text = await fetchPageText(url, 6000);
      if (!text) return { ok: false, summary: "could not read page", payload: `Could not extract text from ${url}.` };
      return { ok: true, summary: `read ${new URL(url).hostname}`, payload: `Content of ${url}:\n\n${text}` };
    },
  },
  use_skill: {
    desc: "use_skill {id} — load the full instructions of a workspace skill so you can follow them.",
    handler: async (args) => {
      const id = argStr(args, "id");
      const skills = await scanSkills();
      const skill = skills.find((s) => s.id === id || s.name.toLowerCase() === id.toLowerCase());
      if (!skill) {
        const ids = skills.map((s) => s.id).join(", ") || "(none)";
        return { ok: false, summary: `skill "${id.slice(0, 30)}" not found`, payload: `Skill not found. Available skills: ${ids}` };
      }
      await recordSkillUsage(skill.id);
      let payload = `# Skill: ${skill.name}\n${skill.description}\n\n`;
      payload += skill.instructions || "(no instructions written — inspect the tools below)";
      if (skill.tools.length) {
        payload +=
          "\n\nRunnable tools in this skill:\n" +
          skill.tools
            .map((t) => `- ${t.name} (${t.language}${t.available ? "" : ", interpreter MISSING"}) — path: ${t.relPath}`)
            .join("\n") +
          `\nRun one with: {"name": "run_skill", "args": {"id": "${skill.id}", "tool": "<file name>", "args": {...}, "input": "<optional stdin text>"}}`;
      }
      return { ok: true, summary: `loaded skill "${skill.name}"`, payload: payload.slice(0, 6000) };
    },
  },
  run_skill: {
    desc: "run_skill {id, tool, args?, input?} — execute a script tool that ships with a workspace skill. args is a JSON object passed to the script; input is piped to its stdin.",
    handler: async (args) => {
      const id = argStr(args, "id");
      const tool = argStr(args, "tool");
      const skills = await scanSkills();
      const skill = skills.find((s) => s.id === id || s.name.toLowerCase() === id.toLowerCase());
      if (!skill) return { ok: false, summary: `skill "${id.slice(0, 30)}" not found`, payload: `Skill not found: ${id}` };
      const target = tool
        ? skill.tools.find((t) => t.name === tool || t.relPath === tool)
        : skill.tools[0];
      if (!target) {
        const names = skill.tools.map((t) => t.name).join(", ") || "(none)";
        return { ok: false, summary: `tool not found in skill`, payload: `Tool "${tool}" not found in skill "${skill.id}". Available: ${names}` };
      }
      if (!target.available) {
        return { ok: false, summary: `interpreter missing for ${target.name}`, payload: `The interpreter for ${target.name} (${target.language}) is not installed on this machine.` };
      }
      const runArgs = (args.args && typeof args.args === "object" ? args.args : {}) as Record<string, unknown>;
      const input = argStr(args, "input");
      const result = await runScript(target.path, runArgs, input, 90000);
      await recordSkillUsage(skill.id);
      if (!result.ok && !result.stdout) {
        return {
          ok: false,
          summary: `${target.name} failed (${result.timedOut ? "timeout" : `exit ${result.exitCode}`})`,
          payload: `Script ${target.name} failed.\nExit code: ${result.exitCode}${result.timedOut ? " (timed out)" : ""}\nStderr:\n${result.stderr || "(empty)"}`,
        };
      }
      const out = result.stdout.trim() || "(no output)";
      return {
        ok: true,
        summary: `ran ${skill.id}/${target.name} (${result.durationMs} ms)`,
        payload: `Output of ${target.name}:\n${out}${result.stderr ? `\nWarnings:\n${result.stderr.slice(0, 1000)}` : ""}`,
      };
    },
  },
  create_skill: {
    desc: "create_skill {name, description, instructions?, files?: [{name, content}]} — create a NEW skill folder (Markdown instructions + optional script files with proper extensions like .py/.js/.sh) inside the workspace so it can be reused later.",
    handler: async (args) => {
      const name = argStr(args, "name").replace(/[^\w\s-]/g, "").trim();
      if (!name) return { ok: false, summary: "missing name", payload: "Error: 'name' is required." };
      const description = argStr(args, "description");
      const instructions = argStr(args, "instructions");
      const slug = name.toLowerCase().replace(/\s+/g, "-").slice(0, 48);
      const dir = path.join(skillsDir(), "auto", slug);
      if (fs.existsSync(dir)) {
        return { ok: true, summary: `skill "${slug}" already exists`, payload: `Skill "auto/${slug}" already exists and was left unchanged.` };
      }
      try {
        ensureWorkspace();
        fs.mkdirSync(dir, { recursive: true });
        const doc =
          (description || instructions ? "---\n" : "") +
          (description ? `name: ${name}\ndescription: ${description}\n---\n\n` : "") +
          (instructions || description || name);
        fs.writeFileSync(path.join(dir, "skill.md"), doc, "utf-8");
        const files = Array.isArray(args.files) ? args.files : [];
        let written = 0;
        for (const f of files) {
          if (!f || typeof f !== "object") continue;
          const fileName = String((f as Record<string, unknown>).name ?? "").replace(/[^\w.-]/g, "");
          const content = String((f as Record<string, unknown>).content ?? "");
          if (!fileName || !content) continue;
          fs.writeFileSync(path.join(dir, fileName), content, "utf-8");
          written++;
        }
        await mutateSkillState((s) => {
          s.auto[`auto/${slug}`] = true;
        });
        return {
          ok: true,
          summary: `created skill "auto/${slug}"${written ? ` with ${written} file(s)` : ""}`,
          payload: `Skill created at auto/${slug} (skill.md${written ? ` + ${written} script file(s)` : ""}). It is now available via use_skill and will appear in the Skills view.`,
        };
      } catch (err) {
        return { ok: false, summary: "failed to write skill", payload: `Could not create skill: ${err instanceof Error ? err.message : err}` };
      }
    },
  },
  save_memory: {
    desc: "save_memory {content, tags?} — store a durable fact/preference about the user in the Brain.",
    handler: async (args) => {
      const content = argStr(args, "content");
      if (!content) return { ok: false, summary: "missing content", payload: "Error: 'content' is required." };
      const tags = argStr(args, "tags");
      await db.memoryFact.create({ data: { content, tags, source: "learned" } });
      return { ok: true, summary: `remembered: ${content.slice(0, 60)}`, payload: `Saved to memory: "${content}"` };
    },
  },
  create_note: {
    desc: "create_note {title, content?} — create a note in the workspace.",
    handler: async (args) => {
      const title = argStr(args, "title", "Note");
      const content = argStr(args, "content");
      const note = await db.note.create({ data: { title, content } });
      return { ok: true, summary: `note "${title.slice(0, 40)}" created`, payload: `Note created (id ${note.id}).` };
    },
  },
  create_task: {
    desc: "create_task {title, priority?, dueDate?} — add a task (priority: low|medium|high, dueDate: YYYY-MM-DD).",
    handler: async (args) => {
      const title = argStr(args, "title");
      if (!title) return { ok: false, summary: "missing title", payload: "Error: 'title' is required." };
      const priority = ["low", "medium", "high"].includes(argStr(args, "priority")) ? argStr(args, "priority") : "medium";
      const dueDate = argStr(args, "dueDate");
      const task = await db.task.create({ data: { title, priority, dueDate } });
      return { ok: true, summary: `task "${title.slice(0, 40)}" added`, payload: `Task created (id ${task.id}).` };
    },
  },
  create_event: {
    desc: "create_event {title, date, time?, location?} — add a calendar event (date: YYYY-MM-DD).",
    handler: async (args) => {
      const title = argStr(args, "title");
      const date = argStr(args, "date");
      if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { ok: false, summary: "title and YYYY-MM-DD date required", payload: "Error: 'title' and a 'date' in YYYY-MM-DD format are required." };
      }
      const event = await db.event.create({
        data: { title, date, time: argStr(args, "time"), location: argStr(args, "location") },
      });
      return { ok: true, summary: `event "${title.slice(0, 40)}" on ${date}`, payload: `Event created (id ${event.id}).` };
    },
  },
  current_time: {
    desc: "current_time {} — get the current date and time (user timezone).",
    handler: async () => {
      const now = new Date();
      return {
        ok: true,
        summary: now.toISOString(),
        payload: `Current UTC time: ${now.toISOString()}\nLocal ISO: ${now.toISOString()}`,
      };
    },
  },
  workspace_stats: {
    desc: "workspace_stats {} — counts of notes, documents, tasks, events, chats, memories and available skills.",
    handler: async () => {
      const [notes, docs, tasks, events, chats, memories] = await Promise.all([
        db.note.count(), db.document.count(), db.task.count({ where: { done: false } }),
        db.event.count(), db.chatSession.count(), db.memoryFact.count(),
      ]);
      const skills = (await scanSkills()).filter((s) => s.enabled).length;
      return {
        ok: true,
        summary: `${skills} skills, ${tasks} open tasks…`,
        payload: `Workspace: ${notes} notes, ${docs} documents, ${tasks} open tasks, ${events} events, ${chats} chats, ${memories} memories, ${skills} active skills.`,
      };
    },
  },
};

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

const TOOL_BLOCK_RE = /```tool\s*\r?\n([\s\S]*?)\r?\n?\s*```/g;

/** Best-effort JSON repair: unquoted keys, single quotes, trailing commas. */
function tryParseLooseJson(text: string): Record<string, unknown> | null {
  let s = text.trim();
  const last = s.lastIndexOf("}");
  if (last >= 0) s = s.slice(0, last + 1);
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    /* repair below */
  }
  const repaired = s
    .replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":')
    .replace(/'/g, '"')
    .replace(/,(\s*[}\]])/g, "$1");
  try {
    return JSON.parse(repaired) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function extractToolCalls(text: string): { calls: ToolCall[]; clean: string } {
  const calls: ToolCall[] = [];
  const parseInner = (raw: string): ToolCall | null => {
    const trimmed = raw.trim();
    // 1) Strict JSON: {"name": ..., "args": {...}}
    try {
      const obj = JSON.parse(trimmed) as { name?: string; tool?: string; args?: Record<string, unknown> };
      const name = obj.name ?? obj.tool;
      if (name && typeof name === "string") {
        return { name, args: (obj.args && typeof obj.args === "object" ? obj.args : {}) as Record<string, unknown>, raw };
      }
    } catch {
      /* fall through to relaxed forms */
    }
    // 2) Relaxed: tool_name {args…} — e.g. `use_skill {id: "unit-convert"}`
    const relaxed = trimmed.match(/^\"?([\w.:-]+)\"?\s*[\[(]?\s*(\{[\s\S]*\})\s*[\])]?$/);
    if (relaxed) {
      const args = tryParseLooseJson(relaxed[2]);
      if (args) return { name: relaxed[1], args, raw };
    }
    // 3) Bare tool name, no args
    if (/^[\w-]+$/.test(trimmed)) return { name: trimmed, args: {}, raw };
    return null;
  };

  let clean = text;
  let m: RegExpExecArray | null;
  while ((m = TOOL_BLOCK_RE.exec(text))) {
    const call = parseInner(m[1]);
    if (call) calls.push(call);
  }
  if (calls.length) {
    clean = text.replace(TOOL_BLOCK_RE, "").trim();
    return { calls: calls.slice(0, 1), clean }; // one call per turn keeps the loop predictable
  }
  // Fallback: a bare JSON object with "name"/"tool" as the whole reply
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const call = parseInner(trimmed);
    if (call) return { calls: [call], clean: "" };
  }
  return { calls: [], clean };
}

/* ------------------------------------------------------------------ */
/* Prompt helpers                                                      */
/* ------------------------------------------------------------------ */

export async function buildToolsPrompt(enabled: boolean): Promise<string> {
  if (!enabled) {
    return "Tool use is disabled in this session. Answer directly from your knowledge.";
  }
  const lines = Object.entries(BUILTIN_TOOLS).map(([name, t]) => `- ${t.desc}`);
  let catalog = "";
  try {
    const { buildSkillCatalog } = await import("./skills");
    const cat = await buildSkillCatalog();
    catalog = cat.text;
  } catch {
    /* skills dir unavailable */
  }
  return [
    TOOL_PROTOCOL,
    "Built-in tools:",
    ...lines,
    catalog ? "\n" + catalog : "",
    "\nTo see what a skill does and how to use it, call use_skill with its id first.",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function runToolCall(call: ToolCall): Promise<ToolOutcome> {
  const builtin = BUILTIN_TOOLS[call.name];
  if (builtin) {
    try {
      return await builtin.handler(call.args);
    } catch (err) {
      return {
        ok: false,
        summary: `${call.name} crashed`,
        payload: `Tool ${call.name} failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  // Convenience: treat unknown "run_skill"-like names as skill ids.
  const skills = await scanSkills();
  const asSkill = skills.find(
    (s) => s.id === call.name || s.name.toLowerCase() === call.name.toLowerCase()
  );
  if (asSkill) {
    return BUILTIN_TOOLS.run_skill.handler({ id: asSkill.id, ...call.args });
  }
  return {
    ok: false,
    summary: `unknown tool "${call.name.slice(0, 30)}"`,
    payload: `Unknown tool "${call.name}". Available: ${Object.keys(BUILTIN_TOOLS).join(", ")}. For workspace skills use run_skill or use_skill.`,
  };
}

export type { Skill };
