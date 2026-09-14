import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { db } from "@/lib/db";
import { skillsDir, ensureWorkspace } from "./workspace";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type SkillType = "instructions" | "tool" | "folder";

export interface SkillTool {
  name: string; // file name e.g. "count.py"
  path: string; // absolute path
  relPath: string; // relative to skill root
  language: string; // python | node | bun-ts | shell | ruby | perl | other
  available: boolean; // interpreter found on this machine
}

export interface SkillFileNode {
  name: string;
  type: "file" | "dir";
  size?: number;
  children?: SkillFileNode[];
}

export interface Skill {
  id: string; // relative path from skills root ("" root files use file name)
  name: string;
  description: string;
  type: SkillType;
  enabled: boolean;
  instructions: string; // full text for instructions / folder skills
  hasInstructions: boolean;
  tools: SkillTool[];
  files: SkillFileNode[];
  usage: number;
  source: "user" | "auto";
  updatedAt: string;
}

/* ------------------------------------------------------------------ */
/* Interpreter detection (cached)                                      */
/* ------------------------------------------------------------------ */

const LANG_RUNTIME: Record<string, string[]> = {
  python: ["python3", "python"],
  node: ["node"],
  "bun-ts": ["bun"],
  shell: ["bash", "sh"],
  ruby: ["ruby"],
  perl: ["perl"],
};

let runtimeCache: Map<string, string | null> | null = null;

async function findRuntime(binaries: string[]): Promise<string | null> {
  for (const bin of binaries) {
    try {
      const ok = await new Promise<boolean>((resolve) => {
        const child = spawn(bin, ["--version"], { stdio: "ignore" });
        child.on("error", () => resolve(false));
        child.on("close", (code) => resolve(code !== null));
        setTimeout(() => {
          child.kill("SIGKILL");
          resolve(false);
        }, 4000);
      });
      if (ok) return bin;
    } catch {
      /* next */
    }
  }
  return null;
}

export async function detectRuntimes(): Promise<Record<string, string | null>> {
  if (runtimeCache) return Object.fromEntries(runtimeCache);
  const map = new Map<string, string | null>();
  await Promise.all(
    Object.entries(LANG_RUNTIME).map(async ([lang, bins]) => {
      map.set(lang, await findRuntime(bins));
    })
  );
  runtimeCache = map;
  return Object.fromEntries(map);
}

export function languageOf(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".py") return "python";
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "node";
  if (ext === ".ts" || ext === ".mts") return "bun-ts";
  if (ext === ".sh" || ext === ".bash") return "shell";
  if (ext === ".rb") return "ruby";
  if (ext === ".pl") return "perl";
  return "other";
}

/* ------------------------------------------------------------------ */
/* Skill state (enabled + usage) persisted in the Setting table        */
/* ------------------------------------------------------------------ */

interface SkillState {
  disabled: Record<string, boolean>;
  usage: Record<string, number>;
  auto: Record<string, boolean>; // created by the learning engine
}

const STATE_KEY = "skill-state";

export async function readSkillState(): Promise<SkillState> {
  try {
    const row = await db.setting.findUnique({ where: { key: STATE_KEY } });
    if (!row?.value) return { disabled: {}, usage: {}, auto: {} };
    const parsed = JSON.parse(row.value) as Partial<SkillState>;
    return {
      disabled: parsed.disabled ?? {},
      usage: parsed.usage ?? {},
      auto: parsed.auto ?? {},
    };
  } catch {
    return { disabled: {}, usage: {}, auto: {} };
  }
}

export async function mutateSkillState(fn: (s: SkillState) => void): Promise<void> {
  const state = await readSkillState();
  fn(state);
  await db.setting.upsert({
    where: { key: STATE_KEY },
    update: { value: JSON.stringify(state) },
    create: { key: STATE_KEY, value: JSON.stringify(state) },
  });
}

export async function recordSkillUsage(id: string) {
  await mutateSkillState((s) => {
    s.usage[id] = (s.usage[id] ?? 0) + 1;
  });
}

/* ------------------------------------------------------------------ */
/* Parsing helpers                                                     */
/* ------------------------------------------------------------------ */

function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const match = text.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (m) meta[m[1].toLowerCase()] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: match[2] };
}

/** Extract a short description from a plain text/markdown skill file. */
function summarizeBody(body: string, max = 220): string {
  const lines = body.split(/\r?\n/).map((l) => l.trim());
  // Skip the first heading line, take the first meaningful paragraph line.
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    if (/^(instructions?|usage|steps?)\s*:/i.test(line)) continue;
    return line.replace(/^[-*>\s]+/, "").slice(0, max);
  }
  return "";
}

/** Header comment description for script files. */
function summarizeScript(content: string, max = 220): string {
  const lines = content.split(/\r?\n/).slice(0, 20);
  const parts: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*(?:#|\/\/|<!--|\/\*)\s?(.*)$/);
    if (!m) {
      if (parts.length) break;
      continue;
    }
    const text = m[1].replace(/\*\/$/, "").trim();
    if (!text || text.startsWith("!")) continue;
    parts.push(text);
    if (parts.length >= 4) break;
  }
  return parts.join(" ").slice(0, max);
}

const SKILL_DOC_NAMES = new Set(["skill.md", "skill.txt", "skill.markdown", "readme.md"]);

const DOC_EXT = new Set([".md", ".txt", ".markdown"]);
const SCRIPT_EXT = new Set([".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".bash", ".rb", ".pl"]);

function listNode(node: SkillFileNode, depth: number, out: string[]): void {
  if (out.length > 60) return;
  if (node.type === "dir") {
    out.push(node.name + "/");
    for (const c of (node.children ?? []).slice(0, 24)) listNode(c, depth + 1, out);
  } else {
    out.push(("  ".repeat(depth)) + node.name);
  }
}

/* ------------------------------------------------------------------ */
/* Scanner                                                             */
/* ------------------------------------------------------------------ */

export async function scanSkills(): Promise<Skill[]> {
  ensureWorkspace();
  const root = skillsDir();
  const [runtimes, state] = await Promise.all([detectRuntimes(), readSkillState()]);
  const skills: Skill[] = [];

  const walk = (dir: string, relBase: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const docFile = entries.find(
      (e) => e.isFile() && SKILL_DOC_NAMES.has(e.name.toLowerCase())
    );
    const scripts = entries.filter(
      (e) => e.isFile() && SCRIPT_EXT.has(path.extname(e.name).toLowerCase())
    );
    const looseDocs = entries.filter(
      (e) => e.isFile() && DOC_EXT.has(path.extname(e.name).toLowerCase()) &&
        !SKILL_DOC_NAMES.has(e.name.toLowerCase())
    );

    if (relBase === "") {
      // Skills root: every direct script file is a standalone tool skill,
      // every loose .txt/.md is a standalone instruction skill. The root
      // itself is never one big skill.
      for (const script of scripts) {
        const id = script.name;
        let desc = "";
        try {
          desc = summarizeScript(fs.readFileSync(path.join(dir, script.name), "utf-8"));
        } catch {
          /* ignore */
        }
        const lang = languageOf(script.name);
        skills.push({
          id,
          name: script.name.replace(/\.[^.]+$/, ""),
          description: desc,
          type: "tool",
          enabled: !state.disabled[id],
          instructions: "",
          hasInstructions: false,
          tools: [
            {
              name: script.name,
              path: path.join(dir, script.name),
              relPath: script.name,
              language: lang,
              available: lang === "other" ? false : Boolean(runtimes[lang]),
            },
          ],
          files: [{ name: script.name, type: "file" }],
          usage: state.usage[id] ?? 0,
          source: state.auto[id] ? "auto" : "user",
          updatedAt: fs.statSync(path.join(dir, script.name)).mtime.toISOString(),
        });
      }
      for (const doc of looseDocs) {
        try {
          const full = path.join(dir, doc.name);
          const raw = fs.readFileSync(full, "utf-8");
          const { meta, body } = parseFrontmatter(raw);
          const id = doc.name;
          skills.push({
            id,
            name: meta.name ?? doc.name.replace(/\.[^.]+$/, ""),
            description: meta.description ?? summarizeBody(body),
            type: "instructions",
            enabled: !state.disabled[id],
            instructions: body.trim(),
            hasInstructions: true,
            tools: [],
            files: [{ name: doc.name, type: "file", size: raw.length }],
            usage: state.usage[id] ?? 0,
            source: state.auto[id] ? "auto" : "user",
            updatedAt: fs.statSync(full).mtime.toISOString(),
          });
        } catch {
          /* skip unreadable */
        }
      }
    } else if (docFile || scripts.length) {
      // A folder with a skill doc (or direct scripts) is a skill; its nested
      // folders are tool containers (collectTools walks them).
      buildSkill(dir, relBase, docFile?.name ?? null, scripts, runtimes, state);
    }

    // Only keep descending through folders that are NOT self-contained skills.
    if (depth <= 0 || docFile) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__pycache__") continue;
      walk(path.join(dir, entry.name), relBase ? `${relBase}/${entry.name}` : entry.name, depth - 1);
    }
  };

  const buildSkill = (
    dir: string,
    relBase: string,
    docName: string | null,
    scripts: fs.Dirent[],
    runtimes: Record<string, string | null>,
    state: SkillState
  ) => {
    try {
      let instructions = "";
      let meta: Record<string, string> = {};
      let hasInstructions = false;
      if (docName) {
        const raw = fs.readFileSync(path.join(dir, docName), "utf-8");
        const parsed = parseFrontmatter(raw);
        meta = parsed.meta;
        instructions = parsed.body.trim();
        hasInstructions = instructions.length > 0;
      }

      // Collect runnable scripts anywhere inside this folder (max depth 3).
      // Sub-folders that carry their own skill doc are separate skills — skip them.
      const tools: SkillTool[] = [];
      const collectTools = (d: string, rel: string, depth: number) => {
        let items: fs.Dirent[];
        try {
          items = fs.readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const item of items) {
          if (item.name.startsWith(".") || item.name === "__pycache__" || item.name === "node_modules") continue;
          const full = path.join(d, item.name);
          if (item.isDirectory() && depth > 0) {
            let inner: fs.Dirent[] = [];
            try {
              inner = fs.readdirSync(full, { withFileTypes: true });
            } catch {
              /* ignore */
            }
            if (inner.some((f) => f.isFile() && SKILL_DOC_NAMES.has(f.name.toLowerCase()))) continue;
            collectTools(full, rel ? `${rel}/${item.name}` : item.name, depth - 1);
          } else if (item.isFile() && SCRIPT_EXT.has(path.extname(item.name).toLowerCase())) {
            const lang = languageOf(item.name);
            tools.push({
              name: item.name,
              path: full,
              relPath: rel ? `${rel}/${item.name}` : item.name,
              language: lang,
              available: lang === "other" ? false : Boolean(runtimes[lang]),
            });
          }
        }
      };
      collectTools(dir, "", 3);

      const files = buildTree(dir);

      const skill: Skill = {
        id: relBase || path.basename(dir),
        name: meta.name ?? (docName ? docName.replace(/^skill\./i, "").replace(/\.[^.]+$/, "") || path.basename(dir) : path.basename(dir)),
        description:
          meta.description ??
          (hasInstructions ? summarizeBody(instructions) : scripts.length ? summarizeScript(fs.readFileSync(path.join(dir, scripts[0].name), "utf-8")) : ""),
        type: tools.length ? (docName ? "folder" : "tool") : "instructions",
        enabled: !state.disabled[relBase],
        instructions,
        hasInstructions,
        tools,
        files,
        usage: state.usage[relBase] ?? 0,
        source: state.auto[relBase] ? "auto" : "user",
        updatedAt: fs.statSync(dir).mtime.toISOString(),
      };
      if (skill.type === "tool" && !skill.name.includes(".")) skill.name = path.basename(dir);
      skills.push(skill);
    } catch {
      /* skip broken skill folder */
    }
  };

  const buildTree = (dir: string, depth = 0): SkillFileNode[] => {
    if (depth > 3) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((e) => !e.name.startsWith(".") && e.name !== "__pycache__" && e.name !== "node_modules")
      .slice(0, 40)
      .map((e) => {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          return { name: e.name, type: "dir" as const, children: buildTree(full, depth + 1) };
        }
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          /* ignore */
        }
        return { name: e.name, type: "file" as const, size };
      });
  };

  walk(root, "", 2);
  return skills;
}

/** Build the compact catalog injected into the system prompt. */
export async function buildSkillCatalog(): Promise<{ skills: Skill[]; text: string }> {
  const skills = (await scanSkills()).filter((s) => s.enabled);
  if (!skills.length) return { skills, text: "" };
  const lines = skills.map((s) => {
    const toolList = s.tools
      .filter((t) => t.available)
      .map((t) => `${t.name} (${t.language})`)
      .join(", ");
    const bits = [`- id: ${s.id} — ${s.description || s.name}`];
    if (toolList) bits.push(`  runnable tools: ${toolList}`);
    if (!s.hasInstructions) bits.push(`  (script skill — call run_skill with id "${s.id}" and tool "${s.tools[0]?.name ?? ""}")`);
    return bits.join("\n");
  });
  const text =
    `Workspace skills available (full instructions via use_skill, scripts via run_skill):\n` +
    lines.join("\n");
  return { skills, text };
}

/* ------------------------------------------------------------------ */
/* Script execution                                                    */
/* ------------------------------------------------------------------ */

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  runtime: string | null;
}

const MAX_OUTPUT = 8000;

export async function runScript(
  filePath: string,
  args: unknown,
  input: string,
  timeoutMs = 60000
): Promise<RunResult> {
  const lang = languageOf(filePath);
  const runtimes = await detectRuntimes();
  const runtime = runtimes[lang] ?? null;
  const started = Date.now();
  if (!runtime || lang === "other") {
    return {
      ok: false,
      stdout: "",
      stderr: `No runtime available for language "${lang}" (needed interpreter not found on this machine).`,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      runtime,
    };
  }

  const argv = runtime === "bun" && filePath.endsWith(".ts") ? [filePath, JSON.stringify(args ?? {})] : [filePath, JSON.stringify(args ?? {})];

  return new Promise<RunResult>((resolve) => {
    const child = spawn(runtime, argv, {
      cwd: path.dirname(filePath),
      env: {
        ...process.env,
        MIRAJE_SKILL: path.basename(filePath),
        MIRAJE_SKILL_DIR: skillsDir(),
      },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* already dead */
      }
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString();
      if (stdout.length > MAX_OUTPUT) {
        stdout = stdout.slice(0, MAX_OUTPUT) + "\n…[truncated]";
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        stdout,
        stderr: stderr + String(err),
        exitCode: null,
        timedOut,
        durationMs: Date.now() - started,
        runtime,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut,
        stdout: stdout.slice(0, MAX_OUTPUT),
        stderr: stderr.slice(0, MAX_OUTPUT),
        exitCode: code,
        timedOut,
        durationMs: Date.now() - started,
        runtime,
      });
    });

    try {
      if (input) child.stdin.write(input.endsWith("\n") ? input : input + "\n");
      child.stdin.end();
    } catch {
      /* stdin may already be closed */
    }
  });
}
