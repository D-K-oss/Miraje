import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { db } from "@/lib/db";
import { skillsDir, dataDir, ensureWorkspace } from "./workspace";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type SkillType = "instructions" | "tool" | "folder";

/** Where a skill came from: "user" (dropped/created by the user), "auto"
 *  (learned by the AI), "hermes" (imported from a Hermes_skills folder) or
 *  "learned" (recorded live in the Browser section — a browsing workflow the
 *  user performed that Miraje can replicate via browser_replay). */
export type SkillSource = "user" | "auto" | "hermes" | "learned";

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
  source: SkillSource;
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
/* Shared scan helpers (used by the workspace walk AND the Hermes      */
/* compatibility scan so both produce identical skill shapes)          */
/* ------------------------------------------------------------------ */

/** Standalone script file at a scan root → tool skill. */
function buildScriptFileSkill(
  fileName: string,
  dir: string,
  id: string,
  runtimes: Record<string, string | null>,
  state: SkillState,
  source: SkillSource
): Skill {
  let desc = "";
  try {
    desc = summarizeScript(fs.readFileSync(path.join(dir, fileName), "utf-8"));
  } catch {
    /* ignore */
  }
  const lang = languageOf(fileName);
  const full = path.join(dir, fileName);
  let updatedAt = new Date().toISOString();
  try {
    updatedAt = fs.statSync(full).mtime.toISOString();
  } catch {
    /* keep now */
  }
  return {
    id,
    name: fileName.replace(/\.[^.]+$/, ""),
    description: desc,
    type: "tool",
    enabled: !state.disabled[id],
    instructions: "",
    hasInstructions: false,
    tools: [
      {
        name: fileName,
        path: full,
        relPath: fileName,
        language: lang,
        available: lang === "other" ? false : Boolean(runtimes[lang]),
      },
    ],
    files: [{ name: fileName, type: "file" }],
    usage: state.usage[id] ?? 0,
    source,
    updatedAt,
  };
}

/** Standalone .md/.txt file at a scan root → instruction skill. */
function buildDocFileSkill(
  fileName: string,
  dir: string,
  id: string,
  state: SkillState,
  source: SkillSource
): Skill | null {
  try {
    const full = path.join(dir, fileName);
    const raw = fs.readFileSync(full, "utf-8");
    const { meta, body } = parseFrontmatter(raw);
    return {
      id,
      name: meta.name ?? fileName.replace(/\.[^.]+$/, ""),
      description: meta.description ?? summarizeBody(body),
      type: "instructions",
      enabled: !state.disabled[id],
      instructions: body.trim(),
      hasInstructions: true,
      tools: [],
      files: [{ name: fileName, type: "file", size: raw.length }],
      usage: state.usage[id] ?? 0,
      source,
      updatedAt: fs.statSync(full).mtime.toISOString(),
    };
  } catch {
    return null;
  }
}

/** Collect runnable scripts anywhere inside a skill folder (max depth 3).
 *  Sub-folders that carry their own skill doc are separate skills — skipped. */
function collectSkillTools(
  dir: string,
  runtimes: Record<string, string | null>,
  maxDepth = 3
): SkillTool[] {
  const tools: SkillTool[] = [];
  const walkTools = (d: string, rel: string, depth: number) => {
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
        walkTools(full, rel ? `${rel}/${item.name}` : item.name, depth - 1);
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
  walkTools(dir, "", maxDepth);
  return tools;
}

/* ------------------------------------------------------------------ */
/* Hermes_skills compatibility                                         */
/* ------------------------------------------------------------------ */
/* A user-provided top-level folder named like "Hermes_skills" or
 * "hermes-skills" inside the workspace skills root is scanned as a Hermes
 * skill pack: every DIRECT child becomes a skill tagged source "hermes".
 * Miraje never creates or seeds this folder — it only reads it.          */

const HERMES_DIR_RE = /^hermes[_-]?skills?$/i;

interface HermesManifest {
  name?: string;
  description?: string;
  instructions?: string;
}

function findHermesDir(root: string): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const hit = entries.find((e) => e.isDirectory() && HERMES_DIR_RE.test(e.name));
  return hit ? path.join(root, hit.name) : null;
}

/** Defensively parse optional skill.json / manifest.json fields — never
 *  crashes, whatever shape the JSON has. */
function readHermesManifest(dir: string): HermesManifest {
  for (const file of ["skill.json", "manifest.json"]) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, file), "utf-8"));
      if (!parsed || typeof parsed !== "object") continue;
      const obj = parsed as Record<string, unknown>;
      const out: HermesManifest = {};
      if (typeof obj.name === "string" && obj.name.trim()) out.name = obj.name.trim();
      if (typeof obj.description === "string" && obj.description.trim()) out.description = obj.description.trim();
      if (typeof obj.instructions === "string" && obj.instructions.trim()) out.instructions = obj.instructions;
      if (Object.keys(out).length > 0) return out;
    } catch {
      /* try next candidate */
    }
  }
  return {};
}

type BuildSkillFn = (
  dir: string,
  relBase: string,
  docName: string | null,
  scripts: fs.Dirent[],
  runtimes: Record<string, string | null>,
  state: SkillState,
  opts?: { source?: SkillSource; manifest?: HermesManifest }
) => void;

function scanHermesSkills(
  root: string,
  runtimes: Record<string, string | null>,
  state: SkillState,
  skills: Skill[],
  buildSkill: BuildSkillFn
): void {
  // The Hermes pack may be dropped either inside the skills root
  // (data/workspace/skills/Hermes_skills) or directly in the workspace
  // root (data/workspace/Hermes_skills) — both are recognised.
  const hermesDir = findHermesDir(root) ?? findHermesDir(dataDir());
  if (!hermesDir) return;
  const base = path.basename(hermesDir);

  let children: fs.Dirent[];
  try {
    children = fs.readdirSync(hermesDir, { withFileTypes: true });
  } catch {
    return;
  }
  children.sort((a, b) => a.name.localeCompare(b.name));

  // Folders deeper inside a Hermes child that carry their own skill doc are
  // separate skills (collectSkillTools skips them as tool containers).
  const scanDocFolders = (dir: string, relBase: string, depth: number) => {
    if (depth < 0) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__pycache__") continue;
      const sub = path.join(dir, entry.name);
      const rel = `${relBase}/${entry.name}`;
      let inner: fs.Dirent[];
      try {
        inner = fs.readdirSync(sub, { withFileTypes: true });
      } catch {
        continue;
      }
      const doc = inner.find((e) => e.isFile() && SKILL_DOC_NAMES.has(e.name.toLowerCase()));
      if (doc) {
        buildSkill(
          sub,
          rel,
          doc.name,
          inner.filter((e) => e.isFile() && SCRIPT_EXT.has(path.extname(e.name).toLowerCase())),
          runtimes,
          state,
          { source: "hermes" }
        );
      } else {
        scanDocFolders(sub, rel, depth - 1);
      }
    }
  };

  for (const child of children) {
    if (child.name.startsWith(".") || child.name === "node_modules" || child.name === "__pycache__") continue;
    const relBase = `${base}/${child.name}`;
    const full = path.join(hermesDir, child.name);

    if (child.isDirectory()) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }
      const doc = entries.find((e) => e.isFile() && SKILL_DOC_NAMES.has(e.name.toLowerCase()));
      const directScripts = entries.filter((e) => e.isFile() && SCRIPT_EXT.has(path.extname(e.name).toLowerCase()));
      const manifest = readHermesManifest(full);
      const buildIt =
        Boolean(doc) ||
        directScripts.length > 0 ||
        Object.keys(manifest).length > 0 ||
        collectSkillTools(full, runtimes).length > 0;
      if (buildIt) {
        buildSkill(full, relBase, doc?.name ?? null, directScripts, runtimes, state, {
          source: "hermes",
          manifest: Object.keys(manifest).length > 0 ? manifest : undefined,
        });
      }
      // Deeper skill docs stay separate skills either way.
      scanDocFolders(full, relBase, 2);
    } else if (child.isFile()) {
      const ext = path.extname(child.name).toLowerCase();
      if (SCRIPT_EXT.has(ext)) {
        skills.push(buildScriptFileSkill(child.name, hermesDir, relBase, runtimes, state, "hermes"));
      } else if (DOC_EXT.has(ext)) {
        const skill = buildDocFileSkill(child.name, hermesDir, relBase, state, "hermes");
        if (skill) skills.push(skill);
      }
    }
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
        skills.push(
          buildScriptFileSkill(script.name, dir, script.name, runtimes, state, state.auto[script.name] ? "auto" : "user")
        );
      }
      for (const doc of looseDocs) {
        const skill = buildDocFileSkill(doc.name, dir, doc.name, state, state.auto[doc.name] ? "auto" : "user");
        if (skill) skills.push(skill);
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
      // A top-level Hermes_skills folder is handled by scanHermesSkills below
      // (only at the skills root — nested folders keep the regular rules).
      if (relBase === "" && HERMES_DIR_RE.test(entry.name)) continue;
      walk(path.join(dir, entry.name), relBase ? `${relBase}/${entry.name}` : entry.name, depth - 1);
    }
  };

  const buildSkill: BuildSkillFn = (
    dir,
    relBase,
    docName,
    scripts,
    runtimes,
    state,
    opts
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
      const manifest = opts?.manifest;
      if (!docName && manifest?.instructions) {
        instructions = manifest.instructions;
        hasInstructions = true;
      }

      // Collect runnable scripts anywhere inside this folder (max depth 3).
      // Sub-folders that carry their own skill doc are separate skills — skip them.
      const tools = collectSkillTools(dir, runtimes);

      const files = buildTree(dir);

      const explicitName = meta.name ?? manifest?.name;
      const name =
        explicitName ??
        (docName ? docName.replace(/^skill\./i, "").replace(/\.[^.]+$/, "") || path.basename(dir) : path.basename(dir));

      // Hermes folder skills without any doc get synthesized instructions so
      // the AI can still discover and run their tools via use_skill/run_skill.
      if (opts?.source === "hermes" && !docName && !hasInstructions) {
        const lines = [`Hermes skill: ${name}.`];
        for (const tool of tools) {
          lines.push(`Tool \`${tool.relPath}\` (${tool.language}) — run it with use_skill / run_skill.`);
        }
        instructions = lines.join("\n");
        hasInstructions = true;
      }

      const skill: Skill = {
        id: relBase || path.basename(dir),
        name,
        description:
          meta.description ??
          manifest?.description ??
          (hasInstructions ? summarizeBody(instructions) : scripts.length ? summarizeScript(fs.readFileSync(path.join(dir, scripts[0].name), "utf-8")) : ""),
        type: tools.length ? (docName ? "folder" : "tool") : "instructions",
        enabled: !state.disabled[relBase],
        instructions,
        hasInstructions,
        tools,
        files,
        usage: state.usage[relBase] ?? 0,
        source: opts?.source ?? (meta.source === "learned" ? "learned" : state.auto[relBase] ? "auto" : "user"),
        updatedAt: fs.statSync(dir).mtime.toISOString(),
      };
      // Rename doc-less tool folders to their folder name unless an explicit
      // name came from frontmatter or a Hermes manifest.
      if (skill.type === "tool" && !skill.name.includes(".") && !explicitName) skill.name = path.basename(dir);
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
  // Hermes compatibility: a top-level Hermes_skills folder is imported with
  // the "hermes" tag; all regular user/auto skills are unaffected.
  scanHermesSkills(root, runtimes, state, skills, buildSkill);
  return skills;
}

/* ------------------------------------------------------------------ */
/* Smart skill matching                                                */
/* ------------------------------------------------------------------ */
/* Scores workspace skills against a natural-language task so the agent
 * can pick the RIGHT skill automatically instead of guessing ids from a
 * flat catalog list. */

const MATCH_STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "have", "has",
  "was", "were", "are", "you", "your", "our", "out", "who", "what", "when",
  "where", "which", "how", "why", "can", "could", "would", "should", "will",
  "just", "like", "make", "made", "want", "need", "please", "using", "use",
  "get", "got", "put", "set", "run", "does", "did", "doing", "them", "they",
  "its", "it's", "his", "her", "him", "she", "all", "any", "not", "but",
  "about", "than", "then", "now", "here", "there", "some", "more", "very",
]);

function tokenizeForMatch(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^-+|-+$/g, ""))
    .filter((t) => t.length > 2 && !MATCH_STOPWORDS.has(t));
}

/** Stem-lite: "converting" ≈ "convert", "analysis" ≈ "analyze". */
function tokenStems(t: string): string[] {
  const out = [t];
  for (const suffix of ["ing", "ies", "ers", "er", "ed", "es", "s", "ion", "ions", "ysis"]) {
    if (t.length > suffix.length + 2 && t.endsWith(suffix)) {
      out.push(t.slice(0, -suffix.length));
      break;
    }
  }
  return out;
}

function stemsOverlap(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) for (const y of b) if (x === y || x.startsWith(y) || y.startsWith(x)) return true;
  return false;
}

export interface SkillMatch {
  skill: Skill;
  score: number;
  reasons: string[];
}

/** Rank enabled skills against a task description (best first). */
export function matchSkills(query: string, skills: Skill[], limit = 5): SkillMatch[] {
  const tokens = tokenizeForMatch(query);
  if (!tokens.length) return [];
  const qLower = query.toLowerCase();
  const qStems = tokens.map((t) => new Set(tokenStems(t)));

  const matches: SkillMatch[] = [];
  for (const skill of skills) {
    if (!skill.enabled) continue;

    const nameTokens = new Set(tokenizeForMatch(skill.name));
    const descTokens = new Set(tokenizeForMatch(skill.description));
    const toolTokens = new Set(skill.tools.flatMap((t) => tokenizeForMatch(t.name)));
    const instrTokens = tokenizeForMatch(skill.instructions.slice(0, 4000));
    const instrSet = new Set(instrTokens);

    let score = 0;
    const reasons: string[] = [];
    const seenReasons = new Set<string>();
    const pushReason = (r: string) => {
      if (!seenReasons.has(r)) {
        seenReasons.add(r);
        reasons.push(r);
      }
    };

    // Whole skill name appearing verbatim in the request is the strongest signal.
    if (skill.name && skill.name.length > 3 && qLower.includes(skill.name.toLowerCase())) {
      score += 12;
      pushReason(`request mentions "${skill.name}"`);
    }

    tokens.forEach((tok, i) => {
      const stems = qStems[i];
      if (nameTokens.has(tok) || stemsOverlap(stems, nameTokens)) {
        score += 6;
        pushReason(`name matches "${tok}"`);
      }
      if (descTokens.has(tok) || stemsOverlap(stems, descTokens)) {
        score += 2;
        pushReason(`description matches "${tok}"`);
      }
      if (toolTokens.has(tok) || stemsOverlap(stems, toolTokens)) {
        score += 4;
        pushReason(`tool name matches "${tok}"`);
      }
      if (instrSet.has(tok)) score += 1;
    });

    // Prefer skills that have actually been used before (tiny nudge, breaks ties).
    score += Math.min(skill.usage, 5) * 0.2;

    if (score >= 8) matches.push({ skill, score, reasons: reasons.slice(0, 3) });
  }

  return matches.sort((a, b) => b.score - a.score).slice(0, limit);
}

export interface SkillMatchInfo {
  id: string;
  name: string;
  score: number;
  reasons: string[];
}

/**
 * Build the "auto-selected skills" block injected into the chat system prompt:
 * reads the best-matching skill(s) for the user's request and hands their
 * full instructions to the model, so the right skill is used without the
 * model having to guess from ids. Returns the prompt block AND the match
 * list (so the route can show "skill selected: X" in the process trace).
 */
export async function buildAutoSkillContext(
  query: string,
  opts: { maxSkills?: number; maxChars?: number } = {}
): Promise<{ text: string; matches: SkillMatchInfo[] }> {
  const maxSkills = opts.maxSkills ?? 2;
  const maxChars = opts.maxChars ?? 5500;
  const skills = await scanSkills();
  if (!skills.length) return { text: "", matches: [] };
  const matches = matchSkills(query, skills, maxSkills);
  if (!matches.length) return { text: "", matches: [] };

  const blocks = matches.map((m, rank) => {
    const s = m.skill;
    const head =
      `## ${rank === 0 ? "PRIMARY SKILL (use this one)" : "Backup skill"}: ${s.name} (id: ${s.id}) — ${s.description || "workspace skill"}\n` +
      (m.reasons.length ? `Matched because: ${m.reasons.join("; ")}.\n` : "");
    const toolLines = s.tools.length
      ? s.tools
          .filter((t) => t.available)
          .map((t) => `- ${t.name} (${t.language}) → run_skill {"id": "${s.id}", "tool": "${t.name}"}`)
          .join("\n")
      : "";
    const instr = (s.instructions || "").slice(0, 2400);
    return [head, instr, toolLines].filter(Boolean).join("\n");
  });

  const text =
    `SKILL SELECTION — Miraje scanned every workspace skill and ranked them against the user's request. ` +
    `The skill below is the match for THIS task. Using it is not optional advice, it is the expected workflow:\n` +
    `1. Your FIRST tool call must be use_skill {"id": "${matches[0].skill.id}"} (or run_skill {"id": "${matches[0].skill.id}", "tool": "…"} directly for script skills) — BEFORE answering, BEFORE web_search, BEFORE doing the task by hand.\n` +
    `2. Follow the skill's instructions exactly; call its scripts when it provides them.\n` +
    `3. Only fall back to manual work if the skill fails AND cannot be repaired (read_skill_file / write_skill_file / run_skill again).\n` +
    `4. Tell the user in ONE short line which skill you are using (they asked for visibility into tool choice).\n\n` +
    blocks.join("\n\n");
  return {
    text: text.slice(0, maxChars),
    matches: matches.map((m) => ({
      id: m.skill.id,
      name: m.skill.name,
      score: Math.round(m.score),
      reasons: m.reasons.slice(0, 2),
    })),
  };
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
    `Decision rules: (1) If any skill below matches the user's request, USE it instead of doing the task by hand. ` +
    `(2) Not sure which one fits? Call find_skill {"query": "<the task>"} — it ranks the closest matches. ` +
    `(3) If a skill's script crashes or misbehaves, do NOT create a new skill: read_skill_file to inspect it, write_skill_file to fix it, then run_skill again. ` +
    `(4) Only create_skill when no existing skill is close AND the need is genuinely reusable.\n` +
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
