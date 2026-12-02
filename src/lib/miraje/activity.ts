/**
 * Miraje — live activity cards (server side).
 *
 * While the agent works, every meaningful tool action becomes a visual card in
 * the chat: web pages it reads (with a real browser screenshot), files it
 * writes (a LIVE coding view — the code is extracted from the tool JSON as the
 * model types it, so the user watches the file being written in real time),
 * and GitHub operations (branch / commit / PR / issue …). Cards are pushed as
 * `activity` SSE events (upserted by id) and persisted with the trace.
 *
 * Nothing here ever throws into the agent loop — a card is decoration, not a
 * dependency: every builder is defensive and best-effort.
 */

import type {
  ActivityCard,
  CodeActivityCard,
  GithubActivityCard,
  WebActivityCard,
} from "./types";

/* ------------------------------- constants ------------------------------- */

/** Tools that read/analyze a web page → a "web" card with a screenshot. */
export const WEB_PAGE_TOOLS = new Set([
  "webfetch",
  "fetch",
  "fetch_webpage",
  "read_page",
  "anubis_fetch",
]);

/** Tools whose args carry file content being written → live code cards. */
export const CODE_WRITE_TOOLS = new Set([
  "github_write_file",
  "github_commit_files",
  "write_skill_file",
  "create_skill",
]);

/** Write-tool aliases accepted in a STREAMING (partially formed) tool call. */
const LIVE_WRITE_NAMES = new Set([
  "github_write_file",
  "github_write",
  "github_writefile",
  "github_commit_files",
  "github_commit_files",
  "github_commitfiles",
  "github_commit",
  "github_push",
  "write_skill_file",
  "write_skillfile",
  "create_skill",
  "createskill",
]);

/** Per-file content cap for FINAL cards (the trace rides the message row). */
const CODE_CAP = 20_000;
/** Per-file content cap for LIVE streaming drafts (they update at high frequency). */
const LIVE_CODE_CAP = 12_000;
/** Max code cards from one tool call (more files → summarized in the note). */
const CODE_CARDS_PER_CALL = 4;

/* ------------------------------- small utils ------------------------------ */

function argStr(args: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = args?.[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

function normToolName(name: unknown): string {
  return String(name ?? "")
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .trim();
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url.replace(/^https?:\/\//, "").split("/")[0] || "web";
  }
}

/** Prism language id from a file path (same mapping spirit as Explore). */
export function langOfPath(p: string): string {
  const ext = (p.split("?")[0].split("#")[0].match(/\.([A-Za-z0-9]+)$/) ?? [])[1]?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript",
    cjs: "javascript", py: "python", rb: "ruby", pl: "perl", php: "php", sh: "bash",
    bash: "bash", zsh: "bash", json: "json", yml: "yaml", yaml: "yaml", toml: "toml",
    md: "markdown", markdown: "markdown", html: "markup", htm: "markup", xml: "markup",
    css: "css", scss: "scss", sql: "sql", go: "go", rs: "rust", java: "java",
    c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp", swift: "swift",
    kt: "kotlin", lua: "lua", r: "r", txt: "text", csv: "text", env: "bash",
    dockerfile: "docker", makefile: "makefile",
  };
  if (!ext) {
    const base = p.split("/").pop() ?? "";
    if (/^dockerfile$/i.test(base)) return "docker";
    if (/^makefile$/i.test(base)) return "makefile";
    return "text";
  }
  return map[ext] ?? "text";
}

function ghRepoOfArgs(args: Record<string, unknown>): string {
  const raw = argStr(args, "repo", "repository", "full_name", "fullName", "owner", "org");
  const s = raw.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "").replace(/\/+$/, "");
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s) || /^[A-Za-z0-9_.-]+$/.test(s) ? s : "";
}

function ghUrl(repo: string, ...parts: string[]): string | undefined {
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return undefined;
  return `https://github.com/${repo}${parts.length ? `/${parts.join("/")}` : ""}`;
}

/** Pull "Title: …" out of a webfetch payload (best-effort label). */
function webTitleFromPayload(payload: string): string | undefined {
  const m = payload.slice(0, 3000).match(/^Title: (.+)$/m);
  return m?.[1]?.trim().slice(0, 120) || undefined;
}

/* ------------------------- final cards (tool done) ------------------------ */

export interface ToolCallLike {
  name: string;
  args: Record<string, unknown>;
}

export interface OutcomeLike {
  ok: boolean;
  summary: string;
  payload: string;
}

/**
 * Build the activity cards for one COMPLETED tool call. `round` is the agent
 * round the call ran in — final code cards use ids `code-R{round}-{i}` so they
 * replace the live draft (`code-R{round}-0`) emitted while the model typed.
 */
export function buildActivityCards(
  call: ToolCallLike,
  outcome: OutcomeLike,
  round: number
): ActivityCard[] {
  const name = normToolName(call.name);
  const args = call.args ?? {};
  const cards: ActivityCard[] = [];
  const at = Date.now();

  /* ---- web page cards ---- */
  if (WEB_PAGE_TOOLS.has(name)) {
    const url = argStr(args, "url", "link", "page");
    if (/^https?:\/\//i.test(url)) {
      const card: WebActivityCard = {
        id: `web-R${round}`,
        kind: "web",
        status: outcome.ok ? "done" : "error",
        at,
        url,
        host: hostOf(url),
        title: webTitleFromPayload(outcome.payload),
        note: outcome.ok ? undefined : outcome.summary.slice(0, 100),
      };
      cards.push(card);
    }
  }

  /* ---- code cards (files being written) + GitHub cards ---- */
  if (name.startsWith("github_")) {
    const repo = ghRepoOfArgs(args);
    const branch = argStr(args, "branch", "ref", "head");
    const prArg = args.pr ?? args.number ?? args.pull_number ?? args.issue_number ?? args.issue;
    const prNo = typeof prArg === "number" ? prArg : Number.parseInt(String(prArg ?? ""), 10);
    const prFromSummary = Number.parseInt(
      (outcome.summary.match(/PR #(\d+)/) ?? outcome.payload.match(/PR #(\d+)/) ?? [])[1] ?? "",
      10
    );
    const pr = Number.isFinite(prNo) && prNo > 0 ? prNo : Number.isFinite(prFromSummary) ? prFromSummary : 0;
    const action = ghActionOf(name);
    // The file-writing github tools get CODE cards (a github card would be
    // redundant) — EXCEPT github_commit_files when it opened a PR: the PR
    // card (number + link) is the milestone worth showing.
    const skipGhCard =
      action === "commit" || action === "changelog" || (action === "push" && pr === 0);
    const url =
      pr > 0 && (action === "PR" || action === "merge" || action === "close" || action === "push")
        ? ghUrl(repo, "pull", String(pr))
        : action === "branch" || action === "commit" || action === "push" || action === "changelog"
          ? branch
            ? ghUrl(repo, "tree", branch)
            : ghUrl(repo)
          : ghUrl(repo);
    if (!skipGhCard) {
      cards.push({
        id: `gh-R${round}`,
        kind: "github",
        status: outcome.ok ? "done" : "error",
        at,
        action: action === "push" ? "PR" : action,
        title: ghTitleOf(name, args, outcome),
        repo: repo || undefined,
        detail: outcome.summary.slice(0, 140),
        url: outcome.ok ? url : undefined,
      } satisfies GithubActivityCard);
    }

    // The file-writing GitHub tools additionally produce code cards.
    if (name === "github_write_file") {
      const path = argStr(args, "path", "file", "filename", "filepath");
      const content = argStr(args, "content", "text", "code", "body", "new_content", "newContent");
      if (path && content) {
        const target = [repo, branch].filter(Boolean).join(" · ");
        cards.push(codeCard(`code-R${round}-0`, path, content, {
          status: outcome.ok ? "done" : "error",
          target: target || "GitHub",
          url: outcome.ok ? (branch ? ghUrl(repo, "tree", branch) : ghUrl(repo)) : undefined,
          at,
        }));
      }
    } else if (name === "github_commit_files") {
      pushMultiFileCards(cards, `code-R${round}`, collectFiles(args, ["path", "file", "filename"], ["content", "text", "code", "body"]), {
        status: outcome.ok ? "done" : "error",
        target: [repo, branch].filter(Boolean).join(" · ") || "GitHub",
        url: outcome.ok ? (pr > 0 && repo ? ghUrl(repo, "pull", String(pr)) : branch ? ghUrl(repo, "tree", branch) : ghUrl(repo)) : undefined,
        at,
      });
    }
  } else if (name === "write_skill_file") {
    const path = argStr(args, "path", "file", "filename");
    const content = argStr(args, "content", "text", "code", "body");
    const id = argStr(args, "id", "skill");
    if (path && content) {
      cards.push(codeCard(`code-R${round}-0`, path, content, {
        status: outcome.ok ? "done" : "error",
        target: id ? `skill · ${id}` : "workspace skill",
        at,
      }));
    }
  } else if (name === "create_skill") {
    const sname = argStr(args, "name", "skill");
    const files = collectFiles(args, ["name", "path", "file", "filename"], ["content", "text", "code", "body", "instructions"]);
    const instructions = argStr(args, "instructions");
    if (instructions) files.unshift({ path: "skill.md", content: instructions });
    pushMultiFileCards(cards, `code-R${round}`, files, {
      status: outcome.ok ? "done" : "error",
      target: sname ? `skill · ${sname}` : "workspace skill",
      at,
    });
  }

  return cards;
}

function collectFiles(
  args: Record<string, unknown>,
  pathKeys: string[],
  contentKeys: string[]
): { path: string; content: string }[] {
  const out: { path: string; content: string }[] = [];
  const arr = args.files ?? args.changes;
  if (Array.isArray(arr)) {
    for (const it of arr.slice(0, 16)) {
      if (!it || typeof it !== "object") continue;
      const p = argStr(it as Record<string, unknown>, ...pathKeys);
      const c = argStr(it as Record<string, unknown>, ...contentKeys);
      if (p && c) out.push({ path: p, content: c });
    }
  }
  if (!out.length) {
    const p = argStr(args, ...pathKeys);
    const c = argStr(args, ...contentKeys);
    if (p && c) out.push({ path: p, content: c });
  }
  return out;
}

function pushMultiFileCards(
  cards: ActivityCard[],
  idPrefix: string,
  files: { path: string; content: string }[],
  base: { status: "done" | "error"; target: string; url?: string; at: number }
): void {
  const shown = files.slice(0, CODE_CARDS_PER_CALL);
  const extra = files.length - shown.length;
  shown.forEach((f, i) => {
    const card = codeCard(`${idPrefix}-${i}`, f.path, f.content, { ...base, target: `${base.target}${extra > 0 && i === shown.length - 1 ? ` · +${extra} more` : ""}` });
    cards.push(card);
  });
}

function codeCard(
  id: string,
  path: string,
  content: string,
  base: { status: "done" | "error"; target: string; url?: string; at: number }
): CodeActivityCard {
  const capped = content.length > CODE_CAP;
  return {
    id,
    kind: "code",
    status: base.status,
    at: base.at,
    path: path.replace(/^\.?\//, "").slice(0, 160),
    language: langOfPath(path),
    target: base.target,
    url: base.url,
    content: capped ? content.slice(0, CODE_CAP) : content,
    truncated: capped || undefined,
    lines: content.split("\n").length,
  };
}

function ghActionOf(name: string): string {
  if (name.includes("create_branch") || name === "github_branch") return "branch";
  if (name === "github_write_file" || name === "github_commit_files") return name === "github_write_file" ? "commit" : "push";
  if (name.includes("create_pr") || name === "github_pr") return "PR";
  if (name.includes("merge_pr")) return "merge";
  if (name.includes("close_pr")) return "close";
  if (name.includes("create_issue")) return "issue";
  if (name.includes("delete_file") || name.includes("delete_branch")) return "delete";
  if (name.includes("pr_comment") || name.includes("comment")) return "comment";
  if (name.includes("update_changelog")) return "changelog";
  if (name.includes("fork")) return "fork";
  return name.includes("list_") || name.includes("read") || name.includes("info") || name.includes("checks")
    || name.includes("commits") || name.includes("compare") || name.includes("get_commit") || name.includes("pr_diff")
    || name.includes("verify") || name.includes("search") || name.includes("ci_logs") || name.includes("guide")
    ? "read"
    : "action";
}

function ghTitleOf(name: string, args: Record<string, unknown>, outcome: OutcomeLike): string {
  const repo = ghRepoOfArgs(args) || "GitHub";
  switch (ghActionOf(name)) {
    case "branch": return `Create branch ${argStr(args, "branch", "ref", "name") || ""}`.trim();
    case "commit": return `Commit ${argStr(args, "path", "file") || "file"}`;
    case "push": return `Push ${outcome.summary.match(/(\d+) file/)?.[1] ?? ""} file(s)`.replace("  ", " ");
    case "PR": return `Open pull request${argStr(args, "title") ? `: ${argStr(args, "title").slice(0, 90)}` : ""}`;
    case "merge": return `Merge pull request`;
    case "issue": return `Open issue${argStr(args, "title") ? `: ${argStr(args, "title").slice(0, 90)}` : ""}`;
    default: return name.replace(/^github_/, "").replace(/_/g, " ");
  }
}

/* ------------------- live code draft (streaming tool JSON) ---------------- */

/**
 * Extract the file the model is CURRENTLY typing inside a streamed tool-call
 * fence. Works on PARTIAL text: finds the last ```tool / ```json fence, checks
 * the called tool is a file-writing one, then walks the first "content" JSON
 * string with escape handling — an unterminated string means the model is
 * still typing it, which is exactly the live state we want to show.
 */
export function extractLiveCodeDraft(
  text: string
): { tool: string; path: string; code: string; pathKnown: boolean } | null {
  if (!text) return null;
  const fenceMatch = [...text.matchAll(/```(?:tool|json)\s*\n/gi)].pop();
  if (!fenceMatch || fenceMatch.index === undefined) return null;
  const body = text.slice(fenceMatch.index + fenceMatch[0].length);
  if (body.length < 12) return null;

  const nameM = body.match(/"name"\s*:\s*"([^"\n]{1,60})"/);
  if (!nameM) return null;
  const tool = normToolName(nameM[1]);
  if (!LIVE_WRITE_NAMES.has(tool) && !CODE_WRITE_TOOLS.has(tool)) return null;

  // The file's path/name always precedes its "content" in natural emission —
  // take the LAST path-like key BEFORE the content string (files[0].path for
  // github_commit_files, the file "name" for create_skill, …). The call's own
  // "name" key (whose value is the tool name) never counts as a path.
  const contentKey = body.match(/"content"\s*:\s*"/);
  const before = contentKey?.index !== undefined ? body.slice(0, contentKey.index) : body;
  const pathMatches = [...before.matchAll(/"(path|file|filename|filepath|name)"\s*:\s*"([^"\\\n]{1,160})"/g)];
  const pathM = pathMatches
    .filter((m) => !(m[1] === "name" && normToolName(m[2]) === tool))
    .pop();
  // First content string (may be unterminated — the model is still typing).
  const code = firstJsonString(body, "content") ?? "";
  if (!code && !pathM) return null;

  return {
    tool: CODE_WRITE_TOOLS.has(tool) ? tool : "github_commit_files",
    path: pathM?.[2] ?? "",
    pathKnown: Boolean(pathM),
    code,
  };
}

/** Value of the first `"key": "…"` string (partial-safe, escape-aware). */
function firstJsonString(body: string, key: string): string | null {
  const re = new RegExp(`"${key}"\\s*:\\s*"`, "g");
  const m = re.exec(body);
  if (!m) return null;
  let out = "";
  let i = m.index + m[0].length;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "\\") {
      const nxt = body[i + 1];
      if (nxt === undefined) break;
      if (nxt === "n") out += "\n";
      else if (nxt === "t") out += "\t";
      else if (nxt === "r") out += "\r";
      else if (nxt === "u" && /^[0-9a-fA-F]{4}$/.test(body.slice(i + 2, i + 6))) {
        out += String.fromCodePoint(Number.parseInt(body.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      } else out += nxt;
      i += 2;
      continue;
    }
    if (ch === '"') return out; // closed — the full string
    out += ch;
    i++;
  }
  return out; // still forming — partial value
}

/** Build the LIVE (streaming) code card from a draft. */
export function liveCodeCard(
  id: string,
  draft: { path: string; code: string; pathKnown: boolean },
  target: string
): CodeActivityCard {
  const path = draft.path || "untitled";
  const capped = draft.code.length > LIVE_CODE_CAP;
  return {
    id,
    kind: "code",
    status: "live",
    at: Date.now(),
    path: path.replace(/^\.?\//, "").slice(0, 160),
    language: langOfPath(path),
    target,
    content: capped ? draft.code.slice(0, LIVE_CODE_CAP) : draft.code,
    truncated: capped || undefined,
    lines: draft.code.split("\n").length,
  };
}
