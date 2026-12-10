import fs from "node:fs";
import path from "node:path";
import { db } from "@/lib/db";
import { skillsDir, ensureWorkspace } from "./workspace";
import {
  scanSkills,
  runScript,
  recordSkillUsage,
  mutateSkillState,
  matchSkills,
  type Skill,
} from "./skills";
import { searchWeb } from "./search";
import { readPageText } from "./server";
import type { WebSearchResult } from "./server";
import { retrieveDocs, formatDocContext } from "./retrieval";
/* ------------------------------------------------------------------ */
/* Tool-call protocol (works with ANY LLM — builtin, OpenAI-compatible,*/
/* or a local GGUF model): the model emits a fenced ```tool block.     */
/* ------------------------------------------------------------------ */

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  raw: string;
  /** optional "to-do" the model attaches to a tool call — the remaining
   *  steps of the task, rendered as the live task-plan panel in the chat. */
  plan?: string[];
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
- Keep the JSON COMPACT and emit it COMPLETE in one go — never split a tool call across turns; short string args; repo names as "owner/name".
- BUDGET: keep every reply SHORT. Plan in at most 2 brief sentences (or none), then immediately emit the tool call. Never write draft tool JSON in prose, never narrate a multi-step plan before acting — execute the steps one at a time through tool calls. A plan is NOT an answer; the tool call IS.
- To keep the user's live to-do list current, attach a top-level "plan" array of the REMAINING steps (short imperative phrases, ≤ 8 items) to EVERY tool call, and update it every call — drop completed steps, add newly discovered ones. The first entry is the step this very call performs. Example:
  {"name": "github_read_file", "args": {"repo": "owner/name", "path": "src/app.ts"}, "plan": ["Read src/app.ts", "Fix the bug in a branch", "Open the PR"]}
- A tool call written as \`\`\`json, as a bare JSON object in prose, or inside a "How to do this" tutorial EXECUTES NOTHING. The ONLY thing that executes is a \`\`\`tool block. When you catch yourself writing "Step 1: {json}…", stop — emit the FIRST step as a real tool call instead and keep going after each TOOL RESULT.
- When a workspace skill is matched to the request (an auto-selected skill block or the skills catalog), your FIRST tool call must be use_skill / run_skill for the top match — do not solve its job by hand and do not "explain" the skill to the user.
- After each call you will receive a message starting with "TOOL RESULT" — then continue.
- When you receive a continuation instruction after being cut off, do NOT restart your analysis from zero: look at your own last message above and continue from where it ended.
- When you have everything you need, write the final answer to the user in plain Markdown with NO tool block.
- Never invent tool results. Never call a tool that does not exist.
- When the user asks you to draft or write an email for them to review, ALWAYS call draft_email so the draft is saved to the Mail tab — do not merely print the email in chat. When the user asks you to actually SEND an email ("send a mail to…", "reply by email…"), call send_email with the full content — it sends for real from the user's connected mail account. draft_email saves for review; send_email delivers.
- When the user asks you to do anything with their GitHub repositories (push code, fix a bug, commit, open/merge a PR, fork, changelog, review), use the github_* tools — they operate on the real connected account. Read ONLY the range you will change, then push: github_edit_file {{"repo","path","edits":[{{"old","new"}}],"message","pr_title"}} for an EXISTING file (2-5 changed lines — the server applies them to the whole file), github_commit_files for NEW files (full "content"). ONE call = branch + commits + PR. NEVER rewrite a whole big file — that call gets cut off by the output limit and NOTHING lands. Unsure how? github_guide {{}} returns the full cheat-sheet.
- COMMIT LIVE (Claude-Code-style): while implementing a GitHub change, push each change THE MOMENT it is ready — several small github_edit_file / github_commit_files calls on the SAME branch instead of holding everything for one big final push. The FIRST push opens the PR (pass "pr_title"), every later push to that branch lands in it automatically — the user watches the commits appear on GitHub in real time while you keep working. Never write a finished file only in chat: if it is ready, push it.
- When the user asks to download / fetch a file from the web (documents, videos, images, 3D models, datasets…), use webfetch on the page URL (or download_file on a known direct link) — never just describe where the file lives.
- When the question might be answered by the user's own documents (files they uploaded, notes, reports), call search_documents — excerpts come back with [D1]-style citation labels you must use when quoting them.
- Use tools when they genuinely help (current facts, calculations, running skills, saving things); otherwise just answer.

# Web downloads — how to actually get files

- Given a PAGE url (blog, video site, 3D model hub, download page…), call webfetch {"url": ...} FIRST. It fetches the page, parses the HTML and lists every real downloadable asset (videos, 3D models .stl/.obj/.glb/.fbx, archives, documents, images) with exact URLs.
- If the URL already points at the FILE itself (ends with .stl/.obj/.zip/.mp4/.pdf/…), skip ahead: call download_file directly on it.
- Then call download_file on the chosen asset URL, passing "referer": "<the page url>" — many sites (CDNs, model hubs) reject downloads without it.
- You CAN save files to disk: download_file writes into the workspace Downloads folder. Never claim you lack file access or ask the user to download manually.
- There is NO file-size cap. download_file streams files of any size (multi-GB 3D models, datasets, videos — hundreds of GB if needed) straight to disk; the only real limit is the machine's free disk space. NEVER refuse a download, warn about size, or call a file "too large" — just download it. Downloads only fail if the disk fills up, and the error will say so explicitly.
- If the site fights back with a bot-check — an "Anubis" wall ("Making sure you're not a bot", "Oh noes!", proof-of-work) or a 403 that persists even with a referer — call anubis_fetch on the SAME url: it solves the proof-of-work challenge and then downloads/analyzes normally. download_file/webfetch also auto-detect Anubis pages and retry once on their own; if they still fail, switch to anubis_fetch explicitly.
- Cloudflare walls ("Just a moment…", "Verify you are human") are handled automatically: webfetch/download_file/anubis_fetch detect the challenge and go around it (cached clearance → the cookie the user can paste in Settings → Cloudflare bypass → FlareSolverr → a headless browser that clicks the verification checkbox). If a tool reports the bypass failed, tell the user to open the page ONCE in their normal browser and paste the site's cf_clearance cookie + User-Agent in Settings → Cloudflare bypass, then retry the exact same tool — the clearance is reused automatically.
- If webfetch reports "no direct file links", the site is JavaScript-rendered: try web_search for a direct/mirror link, or re-run webfetch on a different page of the same site (e.g. the item's download/embed page).
- fetch and fetch_webpage are aliases of webfetch / read_page — use whichever name comes naturally.

# When you get stuck — the escalation ladder (NEVER give up early)

If a tool fails, errors, crashes, or returns something useless:
1. Do NOT repeat the exact same failing call. Read the error, change ONE thing (different URL, different args, different tool), and retry.
2. Still stuck after 2 attempts? Research the right approach: web_search for how the task is done (site API? direct link pattern? needed tool?), then apply it. Bot-check walls (Anubis / "not a bot") on the target site are handled by anubis_fetch — not by writing a scraper. Cloudflare walls are handled by the automatic bypass; when it fails, the user's pasted cf_clearance cookie (Settings → Cloudflare bypass) is the reliable route.
3. If no built-in tool can do it, BUILD the capability: create_skill with a complete, runnable script (python/node) that does the job (e.g. a scraper using requests/bs4, a downloader with the right headers), then run_skill it. Skills you create are reusable next time.
4. Fix your own creations: read_skill_file / write_skill_file to repair a crashing script, then run_skill again.
5. Only when the task is genuinely impossible (site dead, paywall, no network path) report exactly why and what you tried. Rounds remaining = you are expected to keep working.

# Workspace skills — how to choose and use them

- When the request matches a workspace skill, USE that skill (use_skill, then run_skill for its scripts) instead of redoing its work by hand.
- Not sure which skill fits, or nothing obviously matches? Call find_skill with the user's task phrasing — it reads every skill and ranks the closest matches with reasons.
- If a skill's script crashes, is unknown, or outputs nonsense, do NOT create a new skill as a workaround. Repair loop: read_skill_file to inspect the source, write_skill_file to fix the bug, then run_skill again — repeat until it works.
- Only call create_skill when NO existing skill is close to the task AND the need is genuinely reusable. If a similar skill exists, use or fix it instead; create_skill refuses near-duplicates unless you pass "force": true.
- Never leave a task half-done: if rounds remain, fix errors and retry instead of giving up or describing what you would do.`;

/* ------------------------------------------------------------------ */
/* Built-in tools                                                      */
/* ------------------------------------------------------------------ */

type Handler = (args: Record<string, unknown>) => Promise<ToolOutcome>;

function argStr(args: Record<string, unknown>, key: string, fallback = ""): string {
  const v = args[key];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : fallback;
}

function argInt(args: Record<string, unknown>, key: string, fallback: number): number {
  const v = Number(args[key]);
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : fallback;
}

/** First positive integer among several alias keys (start/start_line/from…). */
function argIntAny(args: Record<string, unknown>, keys: string[], fallback: number): number {
  for (const k of keys) {
    if (k in args) return argInt(args, k, fallback);
  }
  return fallback;
}

/* --------------------------- tool fail-safes --------------------------- */

/** Hard ceiling per tool execution — a stuck handler can never freeze the
 *  agent loop: the call resolves with a friendly "timed out" outcome. */
const TOOL_TIMEOUT_MS = 120_000;
/** Generous ceiling for tools that legitimately take minutes (downloads,
 *  skill scripts) while managing their own progress internally. */
const LONG_TOOL_TIMEOUT_MS = 300_000;
const LONG_TOOLS = new Set(["run_skill", "download_file"]);

class ToolTimeout extends Error {
  ms: number;
  constructor(ms: number) {
    super(`timed out after ${Math.round(ms / 1000)}s`);
    this.name = "ToolTimeout";
    this.ms = ms;
  }
}

function withToolTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ToolTimeout(ms)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/**
 * Extract the "repo" argument every github_* tool needs (models also spell
 * it "repository", "full_name" or paste a URL). Validation/normalization
 * happens inside resolveRepo (normalizeRepoRef): garbage like "repolink hre"
 * fails in milliseconds with guidance instead of a confusing 404.
 */
function ghRepoArg(args: Record<string, unknown>): { ok: boolean; value: string; outcome?: ToolOutcome } {
  const raw = argStr(args, "repo") || argStr(args, "repository") || argStr(args, "full_name") || argStr(args, "url");
  if (!raw.trim()) {
    return {
      ok: false,
      value: "",
      outcome: {
        ok: false,
        summary: "missing repo argument",
        payload: `Error: the "repo" argument is required. Pass the full "owner/name" exactly as github_list_repos shows it (github.com URLs are also accepted).`,
      },
    };
  }
  return { ok: true, value: raw };
}

/* -------- GitHub arg auto-repair (weak models improvise arg names) ------- */

/** First present string among aliases ("path"/"file"/"filename", …). */
function argStrAny(args: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return "";
}

/** PR number from any spelling the model produces: 12, "12", "#12", "PR #12". */
function ghPrArg(args: Record<string, unknown>): number {
  const raw = argStrAny(args, ["pr", "pull", "pull_number", "number", "issue", "id"]);
  const digits = parseInt(raw.replace(/[^0-9]/g, ""), 10);
  return Number.isFinite(digits) && digits > 0 ? digits : 0;
}

/* ----------------------- skill-file helpers (safe) ------------------------ */

const WRITABLE_SKILL_EXT = new Set([
  ".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".bash", ".rb", ".pl",
  ".md", ".txt", ".markdown", ".json", ".yml", ".yaml", ".csv",
]);

/** Resolve a skill id to its on-disk folder (contained in the skills root). */
async function resolveSkillDir(id: string): Promise<string | null> {
  const skills = await scanSkills();
  const skill = skills.find((s) => s.id === id || s.name.toLowerCase() === id.toLowerCase());
  if (!skill) return null;
  const { skillBaseDir } = await import("./workspace");
  const { base, root } = skillBaseDir(skill.id);
  const resolved = path.resolve(base, skill.id);
  // Containment: the resolved path must stay inside the tightest pack root.
  if (resolved !== path.resolve(root) && !resolved.startsWith(path.resolve(root) + path.sep)) return null;
  // A single-file skill (e.g. root-level slugify.js) → operate on its folder.
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
  } catch {
    return null;
  }
}

/** Join a user-supplied relative path onto a skill folder, refusing traversal. */
function resolveSkillFile(dir: string, rel: string): string | null {
  const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  const full = path.resolve(dir, clean);
  if (full !== path.resolve(dir) && !full.startsWith(path.resolve(dir) + path.sep)) return null;
  return full;
}

function listSkillFiles(dir: string): string {
  try {
    return (
      fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith("."))
        .map((e) => (e.isDirectory() ? e.name + "/" : e.name))
        .slice(0, 40)
        .join(", ") || "(empty)"
    );
  } catch {
    return "(unreadable)";
  }
}

/** Short display id for payloads (avoids repeating the raw id). */
function skillIdOf(id: string): string {
  return id.length > 60 ? id.slice(0, 57) + "…" : id;
}

function normalizeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Skills whose name/description overlaps a proposed new one (duplicate guard). */
function findSimilarSkills(name: string, description: string, skills: Skill[]): Skill[] {
  const a = normalizeName(name);
  if (!a) return [];
  const aTokens = new Set(a.split(" "));
  const descTokens = new Set(normalizeName(description).split(" "));
  const hits: Skill[] = [];

  // Matcher pass: score the proposed skill as if it were a user request.
  // A strong match against an existing skill means it already covers the need.
  try {
    for (const m of matchSkills(`${name}. ${description}`, skills, 5)) {
      if (m.score >= 12 && !hits.some((h) => h.id === m.skill.id)) hits.push(m.skill);
    }
  } catch {
    /* matcher unavailable — fall through to the lexical checks */
  }

  for (const s of skills) {
    if (!s.enabled) continue;
    const b = normalizeName(s.name);
    if (!b) continue;
    if (a === b || b.includes(a) || a.includes(b)) {
      if (!hits.some((h) => h.id === s.id)) hits.push(s);
      continue;
    }
    const bTokens = new Set(b.split(" "));
    let inter = 0;
    for (const t of aTokens) if (bTokens.has(t)) inter++;
    if (inter / Math.max(aTokens.size, bTokens.size) >= 0.6) {
      if (!hits.some((h) => h.id === s.id)) hits.push(s);
      continue;
    }
    // Description similarity: ≥4 shared distinctive tokens also counts.
    if (descTokens.size >= 3 && s.description) {
      const sDesc = new Set(normalizeName(s.description).split(" "));
      let shared = 0;
      for (const t of descTokens) if (sDesc.has(t)) shared++;
      if (shared >= 4 && !hits.some((h) => h.id === s.id)) hits.push(s);
    }
  }
  return hits.slice(0, 4);
}

/** The full GitHub cheat-sheet — served by the github_guide tool (weak models
 *  can consult it mid-task instead of guessing tool names/args). */
const GITHUB_CHEATSHEET = `# GitHub cheat-sheet (real repo names come from github_list_repos — always "owner/name")

## 1. Push a change / fix a bug (THE standard flow — read, then COMMIT LIVE)
Step A — read what you will change (SEVERAL files in ONE call):
\`\`\`tool
{"name":"github_read_files","args":{"repo":"owner/name","paths":["src/app.ts","src/lib/x.ts"]}}
\`\`\`
(one file: github_read_file {"repo":"…","path":"src/app.ts","branch":"main"})
- A REPO MAP block in your context = the FULL cached file list — pick exact paths from it and read directly, NO listing round needed.
- No map? find files with github_search_code {"repo":"…","query":"parseConfig"} or github_list_files {"repo":"…","path":"src"}

Step B — push it. COMMIT LIVE: each change the moment it is ready, on the SAME branch.
 EXISTING file → github_edit_file with SMALL edits (copy 2-5 exact lines from your read — WITHOUT the "N| " numbers, same indentation):
\`\`\`tool
{"name":"github_edit_file","args":{"repo":"owner/name","path":"src/app.ts","edits":[{"old":"  const user = await auth(token);","new":"  const user = await auth(token);\n  if (!user) throw new Redirect('/login');"}],"message":"fix: redirect anonymous users","branch":"fix/login-redirect","pr_title":"Fix the login redirect loop"}}
\`\`\`
 NEW file (or several files at once) → github_commit_files with the full content of each NEW file (edits allowed per entry too):
\`\`\`tool
{"name":"github_commit_files","args":{"repo":"owner/name","files":[{"path":"src/new.ts","content":"…full new file…"},{"path":"src/existing.ts","edits":[{"old":"…exact lines…","new":"…"}]}],"message":"fix: what changed","pr_title":"Short title"}}
\`\`\`
 NEVER rewrite a whole big existing file — that call is cut off by the output limit and NOTHING lands. Edits are applied to the FULL file on the server, so you only need the lines you change.
- The FIRST push opens the pull request automatically; every LATER github_commit_files on the SAME branch adds commits to that PR — the user watches them land on GitHub in real time. Never hold finished files back for one big final push.
- "branch" omitted → a feature branch is created for you (ai/…). NEVER write to the default branch (main/master) directly.
- Never re-push an unchanged file; the GITHUB WORK LOG lists what is already done.

Step C — verify and watch CI:
\`\`\`tool
{"name":"github_verify_pr","args":{"repo":"owner/name","pr":12}}
\`\`\`
\`\`\`tool
{"name":"github_pr_checks","args":{"repo":"owner/name","pr":12}}
\`\`\`
A check failed? Read the failing log:
\`\`\`tool
{"name":"github_ci_logs","args":{"repo":"owner/name","pr":12}}
\`\`\`
Then fix with another github_edit_file / github_commit_files on the SAME branch and re-check.

Step D — merge (only when checks pass AND the user asked/approved):
\`\`\`tool
{"name":"github_merge_pr","args":{"repo":"owner/name","pr":12}}
\`\`\`
It re-reads the PR and confirms "MERGED" — believe only that.

## 1b. HEAVY REPOS (100k+ lines / hundreds of files) — the anti-stall protocol
The #1 failure on big repos: exploring forever, "I'll read one more file", and the round budget dies before anything is committed. Protocol:
- SEARCH, don't browse: github_search_code {"repo":"…","query":"theSymbol"} finds the file; the REPO MAP's TASK-RELEVANT list already ranks paths matching the request. Never walk directories.
- Read ONLY the 1-5 files the change touches. You do NOT need to "understand the codebase" — you need the exact files you will write.
- Big file? github_read_file {"repo":"…","path":"big.ts","start":120,"end":220} — ONLY the numbered range around the code you change (github_search_code finds the symbol's file; the TASK-RELEVANT list ranks paths). Do NOT read a big file end to end — you will edit it with github_edit_file, which needs just the lines you change.
- EDIT, DON'T REWRITE: the moment you have the lines → github_edit_file {"path":"…","edits":[{"old":"…2-5 exact lines…","new":"…"}],"pr_title":"…"}. The FIRST push opens the PR; later pushes land as live commits. A small PR that exists beats a perfect plan that does not.
- Full-file writes (github_commit_files "content") are for NEW or SMALL files only — a whole big file never fits in one reply.
- Out of reads? Push what you have NOW and say what remains — do not spend the last rounds reading.

## 2. Explore / review a repository
- github_list_repos {} — every repo you can manage
- REPO MAP (cached, injected in context) — the whole default-branch file list; prefer it over listing
- github_read_files {"repo":"…","paths":["…","…"]} — several files in ONE round
- github_list_files {"repo":"…","branch":"main","path":"src"} — one directory
- github_read_file {"repo":"…","path":"…","branch":"…"} — single file content
- github_list_commits {"repo":"…","branch":"main"} — history; github_get_commit {"repo":"…","sha":"abc1234"} — one commit with diff
- github_compare {"repo":"…","base":"main","head":"feature/x"} — diff between branches/commits (review BEFORE opening a PR)
- github_pr_diff {"repo":"…","pr":12} — the exact diff of a PR
- github_list_prs {"repo":"…","state":"open"} / github_list_issues {"repo":"…","state":"open"}

## 3. Housekeeping
- github_create_issue {"repo":"…","title":"…","body":"…"} — record a bug/follow-up
- github_pr_comment {"repo":"…","pr":12,"body":"…"} — notes on a PR
- github_close_pr {"repo":"…","pr":12} — close without merging
- github_delete_branch {"repo":"…","branch":"feature/x"} — cleanup after merge (never the default branch)
- github_fork {"repo":"owner/other"} — fork, then work on the fork
- github_update_changelog {"repo":"…"} — regenerate CHANGELOG.md

## Rules
- "repo" is ALWAYS "owner/name" exactly as github_list_repos lists it (a github.com URL also works).
- PR numbers are plain numbers: "pr": 12 (never "#12").
- One \`\`\`tool block per reply, valid compact JSON, complete in one go.
- Never assume an action worked — the tools re-verify and print VERIFIED lines; read them.
- Stuck or unsure? Re-read this guide (github_guide {}) and follow the recipe exactly.`;

/** Shared "push + LIVE PR" engine behind github_commit_files and
 *  github_edit_file. Every spec is either a whole new file ("content") or a
 *  set of surgical edits applied server-side to the FULL current content
 *  ("edits") — the model never has to reproduce a big file. Each landed
 *  spec is a Contents-API commit; then the branch is GUARANTEED to have an
 *  open pull request (existing one adopted, missing one opened now). */
async function pushGithubChanges(input: {
  repo: { id: string; fullName: string; defaultBranch: string; htmlUrl: string };
  account: { token: string };
  files: import("./github").PushSpec[];
  message: string;
  branch: string;
  prTitle: string;
  prBody: string;
  base: string;
  editOnly?: boolean;
}): Promise<ToolOutcome> {
  const gh = await import("./github");
  const { repo, account, files } = input;
  const defaultMsg = `update ${files.length} file${files.length > 1 ? "s" : ""}`;
  const message = (input.message || defaultMsg).trim().split("\n")[0] || defaultMsg;
  let branch = input.branch.trim();
  // Ensure the branch exists (create from the default branch when missing).
  let branchCreated = false;
  if (!branch) {
    const slug = message.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "change";
    branch = `ai/${new Date().toISOString().slice(2, 10).replace(/-/g, "")}-${slug}`;
  }
  const existing = await gh.listBranches(repo.fullName, account.token);
  if (!existing.some((b) => b.name === branch)) {
    await gh.createBranch(repo.fullName, account.token, branch, repo.defaultBranch);
    branchCreated = true;
  }
  const base = input.base || repo.defaultBranch;

  // Commit every spec (one Contents-API commit each). Edits are applied to
  // the file AS IT IS ON THE BRANCH right now — so several edit pushes in a
  // row on the same branch compose correctly.
  const commits: { path: string; sha: string }[] = [];
  const appliedNotes: string[] = [];
  const failed: { path: string; error: string }[] = [];
  for (const f of files) {
    try {
      let content = f.content;
      if (f.edits?.length) {
        const current = content ?? (await gh.readFileFull(repo.fullName, account.token, f.path, branch)).content;
        const applied = gh.applyEdits(current, f.edits);
        content = applied.content;
        appliedNotes.push(`${f.path}: ${applied.notes.join("; ")}`);
      }
      if (content === undefined) throw new Error("no content or edits");
      const res = await gh.writeFile({
        fullName: repo.fullName,
        token: account.token,
        path: f.path,
        content,
        message: files.length > 1 ? `${message} [${commits.length + 1}/${files.length}]` : message,
        branch,
      });
      commits.push({ path: f.path, sha: res.commitSha });
    } catch (err) {
      failed.push({ path: f.path, error: (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 400) });
    }
  }
  if (!commits.length) {
    // Nothing landed — a failed edit must be FIXED by the model, never parked
    // as if it were a finished file.
    return {
      ok: false,
      summary: `no change landed (${failed.length} failed)`,
      payload:
        `FAILED — nothing was committed to ${repo.fullName}:\n${failed.map((f) => `- ${f.path}: ${f.error}`).join("\n")}\n\n` +
        `Fix the cause and call again. For a not-found "old": re-read the exact range with github_read_file {"path":"…","start":…,"end":…}, ` +
        `then copy 2-5 consecutive lines WITHOUT the "N| " prefixes and the same indentation. ` +
        `Nothing was pushed${branchCreated ? ` (branch "${branch}" was created but is empty)` : ""}.`,
    };
  }
  await gh.recordActivity({
    repoId: repo.id,
    kind: "commit",
    title: message.split("\n")[0],
    detail: `${commits.length} file(s) on ${branch}${failed.length ? ` (${failed.length} failed)` : ""}`,
    refUrl: `${repo.htmlUrl}/tree/${branch}`,
    payload: { branch, files: commits.map((c) => c.path), shas: commits.map((c) => c.sha.slice(0, 7)) },
  });

  // ---- LIVE PULL REQUEST — the branch must never sit without a PR: an
  // open one gets updated by these commits automatically (GitHub does
  // that); a missing one is opened NOW (title from pr_title or the commit
  // message) so the user can watch the work grow on GitHub while the agent
  // keeps committing (Claude-Code-style live commits).
  let pr: { number: number; html_url: string } | null = null;
  let prExisted = false;
  let prNote = "";
  const prTitle = input.prTitle || message.slice(0, 72);
  try {
    const open = await gh.listPulls(repo.fullName, account.token, "open");
    const match = open.find((p) => p.head?.ref === branch);
    if (match) {
      pr = match;
      prExisted = true;
    }
  } catch {
    /* offline — try to create; the PR step reports if it fails */
  }
  if (!pr) {
    try {
      pr = await gh.createPull({
        fullName: repo.fullName,
        token: account.token,
        title: prTitle,
        head: branch,
        base,
        body:
          input.prBody ||
          `${message}\n\nChanged so far:\n${commits.map((c) => `- ${c.path}`).join("\n")}\n\n(Opened by Miraje — commits land here live while the task continues.)`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already exists/i.test(msg)) {
        // A PR appeared between the list call and this create — adopt it.
        try {
          const open = await gh.listPulls(repo.fullName, account.token, "open");
          const match = open.find((p) => p.head?.ref === branch);
          if (match) {
            pr = match;
            prExisted = true;
          }
        } catch {
          /* fall through — commits are safe, report them */
        }
      } else if (/no commits between|head sha/i.test(msg)) {
        prNote = `\nThe pull request could NOT be opened (GitHub: ${msg.slice(0, 200)}) — the commits above are on the branch.`;
      } else {
        prNote = `\nThe pull request could not be opened (${msg.slice(0, 200)}) — the commits above are on the branch; retry with github_create_pr or check github_guide {}.`;
      }
    }
  }
  const failedNote = failed.length
    ? `\nNOT applied (fix and re-send as a separate call):\n${failed.map((f) => `- ${f.path}: ${f.error}`).join("\n")}\n`
    : "";
  const editsNote = appliedNotes.length ? `\nEdits applied:\n${appliedNotes.map((n) => `- ${n}`).join("\n")}\n` : "";
  const commitLines = `Commits:\n${commits.map((c) => `- ${c.path} (${c.sha.slice(0, 7)})`).join("\n")}\n`;
  if (pr) {
    let verified = "";
    try {
      const check = await gh.getPull(repo.fullName, account.token, pr.number);
      verified = `VERIFIED: PR #${pr.number} exists, ${check.head.ref} → ${check.base.ref}, state ${check.state.toUpperCase()}.`;
    } catch {
      verified = `PR #${pr.number} was created but the verification re-read failed — confirm with github_verify_pr.`;
    }
    await gh.recordActivity({
      repoId: repo.id,
      kind: "pull_request",
      title: `PR #${pr.number}: ${prExisted ? "(updated) " : ""}${prTitle.slice(0, 60)}`,
      detail: `${branch} → ${base} (${commits.length} files, ${prExisted ? "live commit — PR updated" : "PR opened"})`,
      refUrl: pr.html_url,
      payload: { number: pr.number, head: branch, base, verified: true, live: true },
    });
    return {
      ok: true,
      summary: `${commits.length} file(s) committed to ${branch}, PR #${pr.number} ${prExisted ? "updated" : "opened"}${failed.length ? `, ${failed.length} failed` : ""}`,
      payload:
        `DONE — branch "${branch}"${branchCreated ? ` created from ${repo.defaultBranch}` : ""}, ${commits.length} commit(s) pushed LIVE${prExisted ? " into the open pull request" : ""}:\n` +
        `PR #${pr.number}: ${pr.html_url}\n` +
        commitLines + editsNote + failedNote +
        `${verified}${prNote}\n` +
        `COMMIT LIVE: keep pushing each finished change to the SAME branch "${branch}" — the PR grows automatically${input.editOnly ? " (github_edit_file with small edits; never rewrite a big file)" : ""}. ` +
        `Finish with github_pr_checks {"repo":"${repo.fullName}","pr":${pr.number}} (github_ci_logs for a failing log), and merge with github_merge_pr once green and the user approves.`,
    };
  }
  return {
    ok: true,
    summary: `${commits.length} file(s) committed to ${branch}`,
    payload:
      `DONE — ${commits.length} commit(s) pushed to ${repo.fullName} on branch "${branch}"${branchCreated ? " (branch created)" : ""}.\n` +
      commitLines + editsNote + failedNote +
      `Keep pushing each finished change to the SAME branch "${branch}".${prNote || ` To open the pull request: github_create_pr {"repo":"${repo.fullName}","title":"…","head":"${branch}"}.`}`,
  };
}

export type ToolProfile = "default" | "github" | "download";

/** The protocol text scoped to the task: a GitHub task does not need the
 *  ~2.5k-char web-download tutorial (mail/download paragraphs), a download
 *  task keeps everything. Smaller instructions = smaller prompt = fewer
 *  rate-limit tokens per round on weak providers. */
export function toolProtocolFor(profile: ToolProfile = "default"): string {
  if (profile !== "github") return TOOL_PROTOCOL;
  const start = TOOL_PROTOCOL.indexOf("# Web downloads");
  const end = TOOL_PROTOCOL.indexOf("# When you get stuck");
  const downloadsSection = start >= 0 && end > start ? TOOL_PROTOCOL.slice(start, end) : "";
  return TOOL_PROTOCOL.replace(downloadsSection, "")
    .replace(/^- When the user asks to download \/ fetch a file[^\n]*\n/m, "")
    .replace(/^- When the user asks you to draft or write an email[^\n]*\n/m, "");
}

/** Tools listed in the prompt for a task profile (every tool stays callable —
 *  an unlisted tool is simply not advertised). */
const PROFILE_TOOLS: Record<ToolProfile, (name: string) => boolean> = {
  default: () => true,
  download: () => true,
  github: (name) =>
    name.startsWith("github_") ||
    ["web_search", "read_page", "current_time", "create_task", "save_memory", "run_skill", "use_skill", "search_documents"].includes(name),
};

export const BUILTIN_TOOLS: Record<string, { desc: string; handler: Handler; requires?: "github" }> = {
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
    desc: "read_page {url} — fetch a web page and return its readable text (no downloads). For finding/extracting files use webfetch instead.",
    handler: async (args) => {
      const url = argStr(args, "url");
      if (!/^https?:\/\//.test(url)) return { ok: false, summary: "invalid url", payload: "Error: a full http(s) URL is required." };
      // readPageText = direct fetch first, then the built-in AI reader as a
      // fallback — so pages that block plain scrapers still work.
      const text = (await readPageText(url)).slice(0, 6000);
      if (!text) return { ok: false, summary: "could not read page", payload: `Could not extract text from ${url}. If this is a file (pdf, video, archive, 3D model…), call download_file or webfetch instead.` };
      return { ok: true, summary: `read ${new URL(url).hostname}`, payload: `Content of ${url}:\n\n${text}` };
    },
  },
  webfetch: {
    desc: "webfetch {url} — fetch a URL and ANALYZE it. If the URL is a direct file it is downloaded immediately. If it is a web page, the HTML is parsed to extract every real downloadable asset (videos, 3D models .stl/.obj/.glb/.fbx, archives, documents, images, audio) with exact URLs + the page text. Use this FIRST for any 'download X from this site' request, then download_file the asset you need (pass its reported referer).",
    handler: async (args) => {
      const url = argStr(args, "url");
      const referer = argStr(args, "referer");
      if (!/^https?:\/\//i.test(url)) return { ok: false, summary: "invalid url", payload: "Error: a full http(s) URL is required." };
      const { smartFetch } = await import("./webfetch");
      const r = await smartFetch(url, { referer: referer || undefined });
      return {
        ok: r.mode !== "error",
        summary: r.mode === "downloaded" ? r.summary : r.mode === "error" ? "webfetch failed" : `analyzed page — ${r.summary}`,
        payload: r.report.slice(0, 9000),
      };
    },
  },
  fetch: {
    desc: "fetch {url} — alias of webfetch: downloads the URL if it is a file, otherwise analyzes the page HTML and lists downloadable assets (videos, 3D models, archives, documents…).",
    handler: async (args) => BUILTIN_TOOLS.webfetch.handler(args),
  },
  fetch_webpage: {
    desc: "fetch_webpage {url} — fetch a page, return its readable text AND a list of downloadable asset links found in the HTML (use download_file on them).",
    handler: async (args) => {
      const url = argStr(args, "url");
      if (!/^https?:\/\//i.test(url)) return { ok: false, summary: "invalid url", payload: "Error: a full http(s) URL is required." };
      const { smartFetch } = await import("./webfetch");
      const r = await smartFetch(url, { wantText: true });
      if (r.mode === "error") return { ok: false, summary: "fetch_webpage failed", payload: r.report.slice(0, 4000) };
      if (r.mode === "downloaded") return { ok: true, summary: r.summary, payload: r.report.slice(0, 4000) };
      const a = r.analysis;
      const head = `Page ${a?.finalUrl ?? url}: ${a?.title ?? "(untitled)"}`;
      const body = a?.textPreview ? a.textPreview : "(no readable text)";
      const assets = a?.assets.length
        ? "\n\nAsset links found in the HTML (download_file the one the user needs, with referer \"" + (a?.finalUrl ?? url) + "\"):\n" +
          a.assets.map((x) => `- (${x.kind}${x.ext ? ` .${x.ext}` : ""}) ${x.url}${x.label ? ` — ${x.label}` : ""}`).join("\n")
        : "";
      return { ok: true, summary: `read ${a?.finalUrl ? new URL(a.finalUrl).hostname : url} + ${a?.assets.length ?? 0} asset(s)`, payload: `${head}\n\n${body}${assets}`.slice(0, 9000) };
    },
  },
  download_file: {
    desc: "download_file {url, filename?, referer?} — download a file (pdf, zip, mp4, image, 3D model, dataset…) from a URL into the workspace Downloads folder. No size cap — any file size works (streams to disk; only free disk space limits it). Pass referer: <page URL> when the site blocks hotlinks (webfetch reports it). Cloudflare challenges on the file are detected and bypassed automatically (browser solver / pasted clearance). Video-page URLs (YouTube, TikTok…) are handled by yt-dlp when installed.",
    handler: async (args) => {
      const url = argStr(args, "url");
      if (!/^https?:\/\//i.test(url)) return { ok: false, summary: "invalid url", payload: "Error: a full http(s) URL is required." };
      const filename = argStr(args, "filename");
      const referer = argStr(args, "referer");
      // Cloudflare pre-flight: probe for a challenge, solve it (clearance
      // cache → pasted cookie → FlareSolverr → headful browser) and replay
      // the download with the solved cookie + matching User-Agent.
      let prep: import("./cloudflare").DownloadPrep = {};
      try {
        const { cloudflarePreparedDownload } = await import("./cloudflare");
        prep = await cloudflarePreparedDownload(url, referer || undefined);
      } catch {
        /* cloudflare module unavailable — plain download */
      }
      const { downloadUrl } = await import("./download");
      const r = await downloadUrl(url, filename, { referer: referer || undefined, cookie: prep.cookie, ua: prep.ua });
      if (!r.ok) {
        return {
          ok: false,
          summary: prep.failed ? "download blocked by cloudflare" : "download failed",
          payload: `Download failed.\n${r.error ?? "Unknown error"}${prep.failed ? `\n\nCloudflare: ${prep.failed}` : ""}`,
        };
      }
      const human = (n: number) =>
        n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`;
      const sizeLabel = r.size !== undefined ? ` (${human(r.size)}${r.contentType ? `, ${r.contentType}` : ""})` : "";
      let payload = `File saved as "${r.filename}"${sizeLabel}\nLocation: data/workspace/${r.relPath ?? `downloads/${r.filename ?? ""}`}`;
      payload += `\nTell the user the file was saved to the Downloads folder (workspace/${r.relPath}).`;
      if (prep.note) payload += `\nNote: ${prep.note}`;
      if (r.note) payload += `\nNote: ${r.note}`;
      if (r.preview) payload += `\nContent preview:\n${r.preview}`;
      const cfPrefix = prep.via ? `cf: ${prep.via} · ` : "";
      return { ok: true, summary: `${cfPrefix}downloaded ${r.filename ?? "file"}`, payload: payload.slice(0, 4000) };
    },
  },
  anubis_fetch: {
    desc: 'anubis_fetch {url, filename?, referer?} — bypass the "Anubis" anti-bot wall (pages saying "Making sure you\'re not a bot" / "Oh noes!" with a proof-of-work challenge — used by Codeberg, many Gitea/GitLab sites and 3D-model hosts) and fetch the URL: direct file URLs (.blend/.stl/.zip/…) are downloaded into the workspace Downloads folder, page URLs are analyzed (readable text + downloadable assets). Use it when webfetch or download_file reports a bot-check page, a persistent 403, or an Anubis error. If the site uses a Cloudflare challenge ("Just a moment…") instead, the normal webfetch/download_file path handles it with the automatic Cloudflare bypass.',
    handler: async (args) => {
      const url = argStr(args, "url");
      if (!/^https?:\/\//i.test(url)) return { ok: false, summary: "invalid url", payload: "Error: a full http(s) URL is required." };
      const filename = argStr(args, "filename");
      const referer = argStr(args, "referer");
      const { solveAnubisCookies } = await import("./anubis");
      const solved = await solveAnubisCookies(url, referer || undefined);
      if (solved.otherWall === "cloudflare") {
        // Not Anubis after all — a Cloudflare wall. The normal smartFetch path
        // detects it and runs the Cloudflare bypass (clearance cache → pasted
        // cookie → FlareSolverr → headful browser), so just route there.
        const { smartFetch } = await import("./webfetch");
        const r = await smartFetch(url, { referer: referer || undefined, filename });
        return {
          ok: r.mode !== "error",
          summary: r.mode === "error" ? "cloudflare fetch failed" : `cloudflare: ${r.summary}`,
          payload: `The wall on this site is Cloudflare, not Anubis — rerouted through the automatic Cloudflare bypass.\n${r.report}`.slice(0, 9000),
        };
      }
      if (!solved.ok || !solved.cookie) {
        const wall = `The Anubis bypass did not succeed (${solved.reason ?? "unknown"})${solved.detail ? `: ${solved.detail}` : ""}.`;
        return {
          ok: false,
          summary: "anubis bypass failed",
          payload:
            `anubis_fetch could not pass the wall on ${url}.\n${wall}\n` +
            `Next steps: try web_search for a mirror or a direct link to the same file; if the wall is a hard block ("Access Denied"), the site must be opened in a normal browser once.`,
        };
      }
      const { smartFetch } = await import("./webfetch");
      const r = await smartFetch(url, { referer: referer || undefined, filename, cookie: solved.cookie, viaAnubis: true });
      const diffNote = `Anubis wall solved (difficulty ${solved.difficulty ?? "?"}, PoW ${solved.solveMs ?? 0}ms).`;
      return {
        ok: r.mode !== "error",
        summary:
          r.mode === "downloaded"
            ? `anubis: ${r.summary}`
            : r.mode === "error"
              ? "anubis fetch failed"
              : `anubis: analyzed page — ${r.summary}`,
        payload: `${diffNote}\n${r.report}`.slice(0, 9000),
      };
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
        return { ok: false, summary: `skill "${id.slice(0, 30)}" not found`, payload: `Skill not found. Available skills: ${ids}. If none of them fits, call find_skill with the task description.` };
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
      payload += `\nYou can inspect or fix any file in this skill with read_skill_file / write_skill_file.`;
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
          payload:
            `Script ${target.name} failed.\nExit code: ${result.exitCode}${result.timedOut ? " (timed out)" : ""}\nStderr:\n${result.stderr || "(empty)"}\n\n` +
            `Do NOT create a new skill. Repair it instead:\n` +
            `1. read_skill_file {"id": "${skill.id}", "path": "${target.relPath}"} — inspect the source;\n` +
            `2. fix the bug and save it with write_skill_file;\n` +
            `3. run_skill again with the same arguments.`,
        };
      }
      if (!result.ok && result.stdout) {
        return {
          ok: false,
          summary: `${target.name} exited ${result.exitCode} with output`,
          payload:
            `Script ${target.name} exited with code ${result.exitCode}${result.timedOut ? " (timed out)" : ""}.\nStdout:\n${result.stdout}\n${result.stderr ? `Stderr:\n${result.stderr.slice(0, 1000)}\n` : ""}` +
            `If the output looks wrong, inspect/fix the script with read_skill_file + write_skill_file and run it again — do not create a new skill.`,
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
  find_skill: {
    desc: "find_skill {query} — search all workspace skills for the ones best matching a task; returns ranked matches with ids, scores and reasons. Use it whenever you are unsure which skill to use.",
    handler: async (args) => {
      const query = argStr(args, "query");
      if (!query) return { ok: false, summary: "missing query", payload: "Error: 'query' is required — describe the task in plain words." };
      const all = await scanSkills();
      const matches = matchSkills(query, all, 5);
      if (!matches.length) {
        const ids = all.filter((s) => s.enabled).map((s) => s.id).join(", ") || "(none)";
        return {
          ok: true,
          summary: `no skill matches "${query.slice(0, 40)}"`,
          payload: `No workspace skill clearly matches "${query}". All available ids: ${ids}. If none fits and the need is reusable, you may create_skill; otherwise do the task directly with the other tools.`,
        };
      }
      const payload =
        `Best-matching skills for "${query}":\n` +
        matches
          .map(
            (m) =>
              `- id: ${m.skill.id} — ${m.skill.description || m.skill.name} (score ${m.score.toFixed(1)}${m.reasons.length ? `; because ${m.reasons.join(", ")}` : ""})`
          )
          .join("\n") +
        `\nLoad the best one with use_skill {"id": "<id>"} before running it.`;
      return { ok: true, summary: `${matches.length} matching skill(s)`, payload };
    },
  },
  read_skill_file: {
    desc: "read_skill_file {id, path} — read a text file inside a workspace skill folder (e.g. a script's source) so you can inspect or debug it.",
    handler: async (args) => {
      const id = argStr(args, "id");
      const rel = argStr(args, "path");
      if (!id || !rel) return { ok: false, summary: "missing id or path", payload: "Error: 'id' (skill id) and 'path' (file inside the skill folder) are required." };
      const dir = await resolveSkillDir(id);
      if (!dir) return { ok: false, summary: `skill "${id.slice(0, 30)}" not found`, payload: `Skill not found: ${id}` };
      const full = resolveSkillFile(dir, rel);
      if (!full) return { ok: false, summary: "path escapes the skill", payload: "Error: path must stay inside the skill folder." };
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        const listing = listSkillFiles(dir);
        return { ok: false, summary: "file not found", payload: `File "${rel}" not found in skill "${id}". Files: ${listing}` };
      }
      if (stat.size > 100_000) return { ok: false, summary: "file too large", payload: `File is ${(stat.size / 1024).toFixed(0)} KB — too large to read (limit 100 KB).` };
      try {
        const content = fs.readFileSync(full, "utf-8");
        return { ok: true, summary: `read ${rel}`, payload: `Content of ${rel} (${skillIdOf(id)}):\n\n${content.slice(0, 12000)}` };
      } catch {
        return { ok: false, summary: "unreadable file", payload: `File "${rel}" exists but could not be read as text (binary?).` };
      }
    },
  },
  write_skill_file: {
    desc: "write_skill_file {id, path, content} — create or overwrite a text file inside a workspace skill folder (fix a broken script, extend instructions). Use read_skill_file first; then run_skill to verify the fix.",
    handler: async (args) => {
      const id = argStr(args, "id");
      const rel = argStr(args, "path");
      const content = argStr(args, "content");
      if (!id || !rel) return { ok: false, summary: "missing id or path", payload: "Error: 'id' (skill id) and 'path' (file inside the skill folder) are required." };
      if (!args || typeof args.content !== "string") return { ok: false, summary: "missing content", payload: "Error: 'content' (full file text) is required." };
      const dir = await resolveSkillDir(id);
      if (!dir) return { ok: false, summary: `skill "${id.slice(0, 30)}" not found`, payload: `Skill not found: ${id}` };
      const full = resolveSkillFile(dir, rel);
      if (!full) return { ok: false, summary: "path escapes the skill", payload: "Error: path must stay inside the skill folder (no traversal)." };
      const ext = path.extname(full).toLowerCase();
      if (!WRITABLE_SKILL_EXT.has(ext)) {
        return { ok: false, summary: "unsupported file type", payload: `Only these file types can be written: ${[...WRITABLE_SKILL_EXT].join(", ")}.` };
      }
      if (content.length > 40_000) return { ok: false, summary: "content too large", payload: "Content exceeds the 40 KB limit — split the file or trim it." };
      try {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf-8");
        const runHint = [".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".bash", ".rb", ".pl"].includes(ext)
          ? ` Verify it with run_skill {"id": "${id}", "tool": "${path.basename(full)}"}.`
          : "";
        return { ok: true, summary: `saved ${rel}`, payload: `Saved ${path.basename(full)} in skill "${id}" (${content.length} bytes).${runHint}` };
      } catch (err) {
        return { ok: false, summary: "write failed", payload: `Could not write file: ${err instanceof Error ? err.message : err}` };
      }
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

      // Duplicate guard: refuse near-duplicates so the workspace doesn't fill
      // with useless copies — the model should use or FIX the existing skill.
      const force = args.force === true;
      if (!force) {
        const existing = await scanSkills();
        const similar = findSimilarSkills(name, description, existing);
        if (similar.length) {
          return {
            ok: false,
            summary: "similar skill already exists",
            payload:
              `A skill that already covers this exists — do NOT create a duplicate:\n` +
              similar.map((s) => `- id: ${s.id} — ${s.description || s.name}`).join("\n") +
              `\nUse it via use_skill / run_skill, or fix it with read_skill_file + write_skill_file. ` +
              `Only if you are certain a genuinely NEW, separate skill is needed, call create_skill again with "force": true.`,
          };
        }
      }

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
  draft_email: {
    desc: "draft_email {to, subject, body} — save an email draft to the Mail tab (it appears under Mail → Drafts). Use whenever the user asks for a draft email, letter or message they intend to send.",
    handler: async (args) => {
      const to = argStr(args, "to");
      const subject = argStr(args, "subject");
      const body = argStr(args, "body");
      if (!subject.trim() && !body.trim()) {
        return { ok: false, summary: "empty draft", payload: "Error: provide at least a 'subject' or a 'body' for the email draft." };
      }
      const draft = await db.mailDraft.create({
        data: { to, subject: subject.trim() || "(no subject)", body, folder: "drafts" },
      });
      return {
        ok: true,
        summary: `email draft "${draft.subject.slice(0, 40)}" saved to Mail`,
        payload: `Email draft saved to the Mail tab → Drafts (id ${draft.id}).\nTo: ${to || "(empty)"}\nSubject: ${draft.subject}\nTell the user the draft is ready in the Mail tab, where they can edit or archive it.`,
      };
    },
  },
  send_email: {
    desc: "send_email {to, subject, body} — actually SEND an email from the user's connected mail account (Gmail / Proton Mail / IMAP — configured in the Mail tab). Use whenever the user asks you to send, mail or reply by email: to = recipient address, subject = subject line, body = the full email text to deliver. It sends for real — only call it when the user clearly wants the mail sent; for a draft they will review, use draft_email instead.",
    handler: async (args) => {
      const to = argStr(args, "to");
      const subject = argStr(args, "subject");
      const body = argStr(args, "body");
      if (!to.trim() || !subject.trim() || !body.trim()) {
        return {
          ok: false,
          summary: "send_email: to, subject and body are required",
          payload: "Error: send_email needs all three fields — to (recipient address), subject and body (full email text).",
        };
      }
      const { getMailAccount, sendMail } = await import("./mail");
      if (!(await getMailAccount())) {
        return {
          ok: false,
          summary: "no mail account connected",
          payload:
            "No mail account is connected. Tell the user to open the Mail tab, connect their Gmail (app password) or Proton Mail (Bridge) account, then ask again.",
        };
      }
      try {
        await sendMail({ to, subject, body });
        return {
          ok: true,
          summary: `email sent to ${to}`,
          payload: `Email sent successfully from the user's mail account.\nTo: ${to}\nSubject: ${subject}\n\nConfirm to the user that the email was sent.`,
        };
      } catch (err) {
        return {
          ok: false,
          summary: "send_email failed",
          payload: `Sending failed: ${err instanceof Error ? err.message : String(err)}. Check the recipient address; if the error mentions authentication, the user should reconnect the account in the Mail tab.`,
        };
      }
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
  search_documents: {
    desc: "search_documents {\"query\": \"...\"} — full-text search the user's Documents library and uploaded files; returns the most relevant excerpts with [D1]-style citation labels.",
    handler: async (args) => {
      const query = argStr(args, "query").trim();
      if (!query) {
        return { ok: false, summary: "empty query", payload: "Error: provide a 'query' string to search the documents library." };
      }
      const chunks = await retrieveDocs(query, { limit: 5 });
      if (!chunks.length) {
        return { ok: true, summary: "no matching documents", payload: `No documents matched "${query.slice(0, 120)}". The library may be empty or nothing overlaps this topic.` };
      }
      return {
        ok: true,
        summary: `${chunks.length} excerpt${chunks.length > 1 ? "s" : ""} from ${new Set(chunks.map((c) => c.title)).size} document(s)`,
        payload: formatDocContext(chunks) +
          `\n\n(Cite these excerpts inline as [${chunks.map((c) => c.ref).join("], [")}] when you use them. You may call search_documents again with different wording if needed.)`,
      };
    },
  },

  /* ------------------------- GitHub (AI-managed repos) ------------------------- */

  github_list_repos: {
    desc: "github_list_repos {} — list every repository the connected GitHub account can manage (owned + collaborator), with role, description and default branch.",
    requires: "github",
    handler: async () => {
      const gh = await import("./github");
      return ghGuard(async () => {
        const account = (await gh.getGithubAccount())!;
        const repos = await db.githubRepo.findMany({
          where: { accountId: account.id },
          orderBy: { fullName: "asc" },
        });
        if (!repos.length) {
          return {
            ok: true,
            summary: "no repositories synced yet",
            payload: "The GitHub account is connected but no repositories are synced. The user can press Sync in the GitHub section.",
          };
        }
        return {
          ok: true,
          summary: `${repos.length} repositories`,
          payload:
            `GitHub repositories for @${account.login} (${repos.length}):\n` +
            repos
              .map(
                (r) =>
                  `- ${r.fullName} [${r.private ? "private" : "public"}, ${r.role}, default: ${r.defaultBranch}]${r.description ? ` — ${r.description.slice(0, 80)}` : ""}`
              )
              .join("\n") +
            `\nUse the fullName (owner/name) as "repo" in the other github_* tools.`,
        };
      });
    },
  },
  github_repo_info: {
    desc: "github_repo_info {\"repo\": \"owner/name\"} — details of one repository: description, branches count hint, recent AI activity and the latest commits.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const [commits, pulls, activity] = await Promise.all([
          gh.listCommits(repo.fullName, account.token, undefined, 10).catch(() => []),
          gh.listPulls(repo.fullName, account.token, "open").catch(() => []),
          db.githubActivity.findMany({ where: { repoId: repo.id }, orderBy: { createdAt: "desc" }, take: 10 }),
        ]);
        return {
          ok: true,
          summary: `${repo.fullName}: ${commits.length} commits, ${pulls.length} open PRs`,
          payload:
            `Repository ${repo.fullName} (${repo.private ? "private" : "public"}, role: ${repo.role}, default branch: ${repo.defaultBranch})\n` +
            `${repo.description ? `Description: ${repo.description}\n` : ""}` +
            `\nLatest commits:\n${commits.map((c) => `- ${c.sha.slice(0, 7)} ${c.commit.message.split("\n")[0].slice(0, 80)}`).join("\n") || "(none)"}\n` +
            `\nOpen pull requests:\n${pulls.map((p) => `#${p.number} ${p.title} (${p.head.ref} → ${p.base.ref})`).join("\n") || "(none)"}\n` +
            (activity.length
              ? `\nRecent AI activity on this repo:\n${activity.map((a) => `- [${a.kind}/${a.status}] ${a.title}`).join("\n")}`
              : ""),
        };
      });
    },
  },
  github_list_branches: {
    desc: "github_list_branches {\"repo\": \"owner/name\"} — all branches of the repository.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const branches = await gh.listBranches(repo.fullName, account.token);
        return {
          ok: true,
          summary: `${branches.length} branches`,
          payload: `Branches of ${repo.fullName}:\n${branches.map((b) => `- ${b.name}${b.protected ? " (protected)" : ""}`).join("\n")}`,
        };
      });
    },
  },
  github_list_files: {
    desc: "github_list_files {\"repo\": \"owner/name\", \"branch\": \"main\", \"path\": \"src\"} — list one directory of the repository (omit path for the root).",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const branch = argStrAny(args, ["branch", "ref"]) || repo.defaultBranch;
        const dir = argStrAny(args, ["path", "dir", "directory", "folder"]);
        const entries = await gh.listTree(repo.fullName, account.token, branch, dir);
        return {
          ok: true,
          summary: `${entries.length} entries in ${dir || "root"}`,
          payload:
            `Contents of ${dir || "/"} on ${repo.fullName}@${branch}:\n` +
            entries.map((e) => `${e.type === "dir" ? "d" : "-"} ${e.path}${e.type === "file" ? ` (${e.size} B)` : "/"}`).join("\n"),
        };
      });
    },
  },
  github_read_file: {
    desc:
      "github_read_file {\"repo\": \"owner/name\", \"path\": \"src/index.ts\", \"branch\": \"main\", \"start\": 1, \"end\": 200} — read a file from the repository. Big file? Read it in RANGES: \"start\"/\"end\" are 1-based line numbers and return numbered lines — walk a 5000-line file in chunks instead of trying to swallow it whole.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const branch = argStrAny(args, ["branch", "ref"]) || repo.defaultBranch;
        const path = argStrAny(args, ["path", "file", "filename", "filepath"]);
        if (!path) return { ok: false, summary: "missing path", payload: "Error: provide the file 'path'." };
        const start = argIntAny(args, ["start", "start_line", "startLine", "from", "from_line", "line_start", "begin"], 0);
        const end = argIntAny(args, ["end", "end_line", "endLine", "to", "to_line", "line_end", "finish"], 0);
        const range = start > 0 || end > 0 ? { start: start || undefined, end: end || undefined } : undefined;
        // Caps align with the loop's larger read-result budget (whole-file
        // reads and ranged reads both stay under what the loop will carry).
        const f = await gh.readFile(repo.fullName, account.token, path, branch, 24_000, range);
        const where =
          f.rangeRequested || f.truncated
            ? ` — lines ${f.startLine}–${f.endLine} of ${f.totalLines}`
            : ` (${f.totalLines} lines)`;
        const howToContinue = f.endLine < f.totalLines
          ? `\n(this file has ${f.totalLines} lines — you have ${f.rangeRequested ? "lines" : "the first"} ${f.startLine}–${f.endLine}. Read ONLY the next range you really need: {"start": ${f.endLine + 1}, "end": ${f.endLine + 200}, "path": "${path}"} — do NOT read the whole file unless the change spans it. To change the lines you have already seen, push github_edit_file with small {"old","new"} edits — never rewrite a big file token by token.)`
          : "";
        return {
          ok: true,
          summary: `${path}${f.rangeRequested || f.truncated ? ` lines ${f.startLine}–${f.endLine}/${f.totalLines}` : ` (${f.size} B)`}`,
          payload:
            `File ${path} @ ${repo.fullName}:${branch}${where}${f.rangeRequested ? " (numbered — strip the 'N| ' prefixes when writing content)" : ""}:\n\n` +
            "```\n" + f.content + "\n```" +
            howToContinue,
        };
      });
    },
  },
  github_read_files: {
    desc:
      "github_read_files {\"repo\": \"owner/name\", \"paths\": [\"src/a.ts\", \"src/b.ts\", \"README.md\"], \"branch\": \"main\"} — read SEVERAL files in ONE call (up to 8; pick them from the REPO MAP when it is in context). Much faster than one github_read_file round per file. NOTE: each file is size-capped (more files = tighter per-file cap); a cut-off big file is continued with github_read_file {\"start\":…,\"end\":…} ranges.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const branch = argStrAny(args, ["branch", "ref"]) || repo.defaultBranch;
        const raw = args.paths ?? args.files ?? args.list;
        const paths = (Array.isArray(raw) ? raw : [raw])
          .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          .map((p) => p.trim())
          .slice(0, 8);
        const single = argStrAny(args, ["path", "file", "filename"]);
        if (!paths.length && single) paths.push(single);
        if (!paths.length) {
          return {
            ok: false,
            summary: "no paths to read",
            payload:
              `Error: github_read_files needs 'paths' (array of file paths) — example:\n` +
              `{"name":"github_read_files","args":{"repo":"${repo.fullName}","paths":["src/app.ts","src/auth.ts"]}}`,
          };
        }
        // Parallel reads — one tool round instead of N sequential ones. The
        // PER-FILE byte cap scales with the file count so the combined payload
        // always fits what the agent loop carries back to the model: 8 big
        // files would otherwise silently lose files 5-8 to the loop's payload
        // slice (the model never knew they were missing — a heavy-repo trap).
        // n×cap ≈ 21k for every n — always under the loop's 26k read cap.
        const perFileCap = Math.min(24_000, Math.max(2_000, Math.floor(21_000 / paths.length)));
        const results = await Promise.allSettled(
          paths.map((p) => gh.readFile(repo.fullName, account.token, p, branch, perFileCap))
        );
        const parts: string[] = [];
        let okCount = 0;
        results.forEach((r, i) => {
          if (r.status === "fulfilled") {
            okCount++;
            const cut = r.value.endLine < r.value.totalLines;
            parts.push(
              `FILE ${paths[i]} @ ${repo.fullName}:${branch} (${r.value.size} B, ${r.value.totalLines} lines${cut ? `, SHOWING 1–${r.value.endLine}` : ""}):\n\n` +
              "```\n" + r.value.content + "\n```" +
              (cut ? `\n(FILE ${paths[i]} has ${r.value.totalLines} lines — SHOWING 1–${r.value.endLine}. Do NOT read the rest unless the change spans it: push github_edit_file with small {"old","new"} edits copied from the lines you have — never rewrite a big file. Need other lines? github_read_file {"path": "${paths[i]}", "start": ${r.value.endLine + 1}, "end": ${r.value.endLine + 150}}.)` : "")
            );
          } else {
            const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
            parts.push(`FILE ${paths[i]} — ERROR: ${msg}`);
          }
        });
        return {
          ok: okCount > 0,
          summary: `${okCount}/${paths.length} files read`,
          payload:
            `${okCount} of ${paths.length} requested files (${repo.fullName}:${branch}):\n\n` +
            parts.join("\n\n") +
            (okCount < paths.length ? "\n\n(The files marked ERROR do not exist at that path/branch — check the REPO MAP / exact path and retry.)" : ""),
        };
      });
    },
  },
  github_create_branch: {
    desc: "github_create_branch {\"repo\": \"owner/name\", \"branch\": \"feature/x\", \"from\": \"main\"} — create a new branch (from defaults to the default branch).",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const branch = argStrAny(args, ["branch", "name", "new_branch", "branch_name"]);
        if (!branch) return { ok: false, summary: "missing branch name", payload: "Error: provide the new 'branch' name." };
        const from = argStrAny(args, ["from", "base", "source", "parent"]) || repo.defaultBranch;
        // FAIL-SAFE — creating a branch that already exists is NOT an error
        // (GitHub 422 "Reference already exists"): the agent was usually
        // resuming an interrupted task. Treat it as success with guidance so
        // the loop keeps moving instead of "correcting course" for a round.
        let alreadyExists = false;
        try {
          await gh.createBranch(repo.fullName, account.token, branch, from);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/already exists/i.test(msg)) {
            alreadyExists = true;
          } else {
            throw err;
          }
        }
        await gh.recordActivity({
          repoId: repo.id,
          kind: "branch",
          title: alreadyExists ? `Branch ${branch} already exists` : `Created branch ${branch} from ${from}`,
          refUrl: `${repo.htmlUrl}/tree/${branch}`,
        });
        return {
          ok: true,
          summary: alreadyExists ? `branch ${branch} already exists` : `branch ${branch} created`,
          payload: alreadyExists
            ? `Branch "${branch}" ALREADY EXISTS on ${repo.fullName} — nothing to create, this is fine. ` +
              `Continue working ON it: github_write_file / github_commit_files with "branch": "${branch}" — ` +
              `an open PR for it (check github_list_prs) updates automatically with every commit.`
            : `Branch "${branch}" created on ${repo.fullName} from "${from}". Push each finished file onto it now — github_commit_files also opens the pull request for you automatically.`,
        };
      });
    },
  },
  github_write_file: {
    desc: "github_write_file {\"repo\": \"owner/name\", \"path\": \"src/x.ts\", \"content\": \"...\", \"message\": \"why\", \"branch\": \"feature/x\"} — create or update ONE file as a commit (full content for a NEW file; for an existing file prefer small \"edits\": [{\"old\":\"…\",\"new\":\"…\"}] — or github_edit_file). ALWAYS work on a feature branch, never the default branch.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const path = argStrAny(args, ["path", "file", "filename", "filepath"]);
        const content = argStrAny(args, ["content", "text", "code", "body", "new_content", "newContent"]);
        const message = argStrAny(args, ["message", "commit_message", "commit", "msg"]) || `update ${path}`;
        const branch = argStrAny(args, ["branch", "ref", "head"]);
        if (!path) return { ok: false, summary: "missing path", payload: "Error: provide the target 'path'." };
        // Surgical edits on an existing file are accepted here too (the
        // heavy-repo workflow) — routed through the shared push engine.
        const edits = gh.coerceEdits(args.edits, { old: args.old, new: args.new });
        if (edits.length) {
          if (args.branch === repo.defaultBranch) {
            return { ok: false, summary: "refusing to write to the default branch", payload: `"branch" must be a feature branch, not ${repo.defaultBranch}. Omit "branch" — a feature branch is created for you automatically.` };
          }
          return pushGithubChanges({
            repo, account, files: [{ path, edits }],
            message: argStrAny(args, ["message", "commit_message", "commit", "msg"]),
            branch: argStrAny(args, ["branch", "ref", "head"]),
            prTitle: argStrAny(args, ["pr_title", "pull_request_title"]),
            prBody: argStrAny(args, ["pr_body", "pull_request_body"]),
            base: repo.defaultBranch,
            editOnly: true,
          });
        }
        if (!content) return { ok: false, summary: "empty content", payload: "Error: provide the full file 'content' (or small 'edits' for an existing file)." };
        if (!branch || branch === repo.defaultBranch) {
          return {
            ok: false,
            summary: "refusing to write to the default branch",
            payload: `Writing directly to ${repo.defaultBranch} is not allowed. EASIEST: github_commit_files {"repo":"${repo.fullName}","files":[{"path":"${path}","content":"…"}],"message":"…","pr_title":"…"} — it creates the feature branch AND opens the PR for you. (Manual way: github_create_branch first, then write with "branch".)`,
          };
        }
        const res = await gh.writeFile({ fullName: repo.fullName, token: account.token, path, content, message, branch });
        await gh.recordActivity({
          repoId: repo.id,
          kind: "commit",
          title: message.split("\n")[0],
          detail: `${path} on ${branch}`,
          refUrl: res.url || `${repo.htmlUrl}/commit/${res.commitSha}`,
          payload: { path, branch, sha: res.commitSha },
        });
        return {
          ok: true,
          summary: `committed ${path}`,
          payload:
            `Committed "${message}" to ${repo.fullName}:${branch} (${res.commitSha.slice(0, 7)}). File: ${path}. ` +
            `COMMIT LIVE: push each finished file to the SAME branch "${branch}" as you complete it — an open PR for it updates automatically (check github_list_prs if unsure).`,
        };
      });
    },
  },
  github_commit_files: {
    desc:
      "github_commit_files {\"repo\":\"owner/name\",\"files\":[{\"path\":\"src/a.ts\",\"content\":\"full new content\"},{\"path\":\"src/big.ts\",\"edits\":[{\"old\":\"a few exact lines\",\"new\":\"replacement\"}]}],\"message\":\"fix: what changed\",\"branch\":\"fix/x\",\"pr_title\":\"Short PR title\",\"pr_body\":\"What and why\"} — the LIVE push: commits every file (NEW files: full \"content\"; EXISTING files: small \"edits\" — never rewrite a big file), then GUARANTEES the branch has an open pull request (creates it if needed; an existing PR for the branch is updated automatically, never duplicated). COMMIT LIVE: push each change the moment it's ready, on the SAME branch each time — the user watches the PR grow in real time. NEVER write to the default branch.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      if (!repoArg.ok) return repoArg.outcome!;
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const files = gh.extractPushSpecs(args);
        if (!files.length) {
          return {
            ok: false,
            summary: "no files to commit",
            payload:
              `Error: github_commit_files needs 'files' (array of {"path","content"} for new files or {"path","edits":[{"old","new"}]} for existing ones) — example:\n` +
              `{"name":"github_commit_files","args":{"repo":"${repo.fullName}","files":[{"path":"src/new.ts","content":"…full file…"},{"path":"src/existing.ts","edits":[{"old":"…exact lines…","new":"…"}]}],"message":"fix: …","pr_title":"Fix …"}}`,
          };
        }
        if (args.branch === repo.defaultBranch) {
          return {
            ok: false,
            summary: "refusing to write to the default branch",
            payload: `"branch" must be a feature branch, not ${repo.defaultBranch}. Omit "branch" entirely — a feature branch is created for you automatically.`,
          };
        }
        return pushGithubChanges({
          repo,
          account,
          files,
          message: argStrAny(args, ["message", "commit_message", "msg", "title"]),
          branch: argStrAny(args, ["branch", "ref", "head"]),
          prTitle: argStrAny(args, ["pr_title", "pr_name", "pull_request_title", "prname"]),
          prBody: argStrAny(args, ["pr_body", "pull_request_body", "pr_description"]),
          base: argStrAny(args, ["base", "target"]) || repo.defaultBranch,
        });
      });
    },
  },
  github_edit_file: {
    desc:
      "github_edit_file {\"repo\": \"owner/name\", \"path\": \"src/big.ts\", \"branch\": \"fix/x\", \"edits\": [{\"old\": \"exact text copied from the file (2-5 lines)\", \"new\": \"replacement\"}], \"message\": \"fix: …\", \"pr_title\": \"…\"} — surgical edit for EXISTING files (the tool for big files / heavy repos): the server applies the edits to the FULL file and commits, then opens/updates the PR. Also inserts: {\"after\": \"a line\", \"new\": \"…\"} or {\"before\": \"a line\", \"new\": \"…\"}, or append with {\"new\": \"…\"} alone. Never rewrite a whole big file — send only the lines that change.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      if (!repoArg.ok) return repoArg.outcome!;
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const path = argStrAny(args, ["path", "file", "filename", "filepath"]);
        if (!path) return { ok: false, summary: "missing path", payload: "Error: provide the 'path' of the EXISTING file to edit." };
        const edits = gh.coerceEdits(args.edits, { old: args.old, new: args.new });
        if (!edits.length) {
          return {
            ok: false,
            summary: "no edits",
            payload:
              `Error: github_edit_file needs 'edits' — an array of {"old","new"} pairs copied from the file. Example:\n` +
              `{"name":"github_edit_file","args":{"repo":"${repo.fullName}","path":"${path}","edits":[{"old":"  const session = await createSession(username, password);","new":"  if (tooManyAttempts(username)) throw new Error('Too many login attempts');\\n  const session = await createSession(username, password);"}],"message":"fix: rate-limit login","pr_title":"Rate-limit the login flow"}}\n` +
              `(insertion: {"after": "an existing line", "new": "…"} / {"before": "…", "new": "…"} / append: {"new": "…"}).`,
          };
        }
        if (args.branch === repo.defaultBranch) {
          return {
            ok: false,
            summary: "refusing to write to the default branch",
            payload: `"branch" must be a feature branch, not ${repo.defaultBranch}. Omit "branch" — a feature branch is created for you automatically.`,
          };
        }
        return pushGithubChanges({
          repo,
          account,
          files: [{ path, edits }],
          message: argStrAny(args, ["message", "commit_message", "msg", "title"]),
          branch: argStrAny(args, ["branch", "ref", "head"]),
          prTitle: argStrAny(args, ["pr_title", "pr_name", "pull_request_title", "prname"]),
          prBody: argStrAny(args, ["pr_body", "pull_request_body", "pr_description"]),
          base: argStrAny(args, ["base", "target"]) || repo.defaultBranch,
          editOnly: true,
        });
      });
    },
  },
  github_guide: {
    desc:
      "github_guide {} — the full GitHub cheat-sheet: exact recipes (push a change, open/update a PR, debug CI, verify a merge, review history) with copy-paste tool JSON. Call it whenever you are unsure WHICH tool to use or HOW.",
    requires: "github",
    handler: async () => ({
      ok: true,
      summary: "GitHub cheat-sheet",
      payload: GITHUB_CHEATSHEET,
    }),
  },
  github_create_pr: {
    desc: "github_create_pr {\"repo\": \"owner/name\", \"title\": \"...\", \"head\": \"feature/x\", \"base\": \"main\", \"body\": \"description of the change\"} — open a pull request.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const title = argStrAny(args, ["title", "name", "subject"]);
        const head = argStrAny(args, ["head", "branch", "source", "from"]);
        const base = argStrAny(args, ["base", "target", "into"]) || repo.defaultBranch;
        const body = argStrAny(args, ["body", "description", "details"]);
        if (!title || !head) {
          return { ok: false, summary: "missing title/head", payload: `Error: github_create_pr needs 'title' and 'head' (the feature branch, e.g. "head": "fix/x"). Base defaults to ${repo.defaultBranch}.` };
        }
        const pr = await gh.createPull({ fullName: repo.fullName, token: account.token, title, head, base, body });
        // FAIL-SAFE — verify the PR actually exists before reporting success.
        let verified: string;
        try {
          const check = await gh.getPull(repo.fullName, account.token, pr.number);
          verified =
            `VERIFIED: the PR exists — state ${check.state.toUpperCase()}, ${check.head.ref} → ${check.base.ref}` +
            (check.draft ? " (draft)" : "") + ".";
        } catch {
          verified = `Created with number #${pr.number}, but the verification re-read failed — confirm with github_verify_pr before building on it.`;
        }
        await gh.recordActivity({
          repoId: repo.id,
          kind: "pull_request",
          title: `PR #${pr.number}: ${title}`,
          detail: `${head} → ${base}`,
          refUrl: pr.html_url,
          payload: { number: pr.number, head, base, verified: true },
        });
        return {
          ok: true,
          summary: `PR #${pr.number} opened`,
          payload: `Pull request #${pr.number} opened: ${pr.html_url}\n(${head} → ${base}). ${verified}\nNext: review the change with github_pr_diff, then watch CI with github_pr_checks. The user can review and merge it, or you can merge with github_merge_pr once checks pass.`,
        };
      });
    },
  },
  github_merge_pr: {
    desc: "github_merge_pr {\"repo\": \"owner/name\", \"pr\": 12, \"method\": \"squash\"} — merge a pull request (method: squash | merge | rebase, default squash).",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const num = ghPrArg(args);
        if (!num) return { ok: false, summary: "missing pr number", payload: "Error: provide the 'pr' number to merge (a plain number, e.g. 12)." };
        const method = (argStrAny(args, ["method", "merge_method"]) || "squash") as "squash" | "merge" | "rebase";
        const pr = await gh.getPull(repo.fullName, account.token, num);
        if (pr.merged) return { ok: true, summary: `PR #${num} already merged`, payload: `PR #${num} was already merged.` };
        await gh.mergePull({ fullName: repo.fullName, token: account.token, number: num, method });
        // FAIL-SAFE — re-read the PR and verify the merge actually landed.
        const after = await gh.getPull(repo.fullName, account.token, num);
        if (!after.merged) {
          return {
            ok: false,
            summary: `PR #${num} NOT merged`,
            payload:
              `The merge request was accepted but the PR is still ${after.state.toUpperCase()} (mergeable: ${after.mergeable ?? "unknown"}). ` +
              `A branch protection rule, review requirement or failing check may have blocked it. Check github_pr_checks, resolve the blocker, then retry.`,
          };
        }
        await gh.recordActivity({
          repoId: repo.id,
          kind: "merge",
          title: `Merged PR #${num}: ${pr.title}`,
          detail: `method: ${method}`,
          refUrl: pr.html_url,
          payload: { number: num, method, verified: true },
        });
        // The default branch just moved — refresh the cached repo map so the
        // next task on this repo starts from the merged state.
        gh.maybeBuildRepoMap(repo, true);
        return {
          ok: true,
          summary: `PR #${num} merged ✓`,
          payload:
            `VERIFIED: Pull request #${num} ("${pr.title}") is now MERGED into ${repo.fullName}:${after.base.ref} (${method}). ` +
            `The changes are live on ${after.base.ref}. Optional cleanup: delete the feature branch with github_delete_branch.`,
        };
      });
    },
  },
  github_list_prs: {
    desc: "github_list_prs {\"repo\": \"owner/name\", \"state\": \"open\"} — list pull requests (state: open | closed | all, default open).",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const state = (argStr(args, "state") || "open") as "open" | "closed" | "all";
        const pulls = await gh.listPulls(repo.fullName, account.token, state);
        if (!pulls.length) return { ok: true, summary: `no ${state} PRs`, payload: `No ${state} pull requests on ${repo.fullName}.` };
        return {
          ok: true,
          summary: `${pulls.length} ${state} PRs`,
          payload:
            `Pull requests (${state}) on ${repo.fullName}:\n` +
            pulls.map((p) => `#${p.number} [${p.merged ? "merged" : p.state}${p.draft ? ", draft" : ""}] ${p.title} (${p.head.ref} → ${p.base.ref}, by ${p.user?.login ?? "?"})`).join("\n"),
        };
      });
    },
  },
  github_pr_checks: {
    desc: "github_pr_checks {\"repo\": \"owner/name\", \"pr\": 12} — CI verifications (check runs) of a pull request or branch.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const num = ghPrArg(args);
        let ref = argStrAny(args, ["branch", "ref"]);
        if (num) {
          const pr = await gh.getPull(repo.fullName, account.token, num);
          ref = pr.head.ref;
        }
        if (!ref) return { ok: false, summary: "missing pr/branch", payload: "Error: provide either 'pr' (number) or 'branch'." };
        const checks = await gh.checkRuns(repo.fullName, account.token, ref);
        if (!checks.length) {
          return { ok: true, summary: "no checks configured", payload: `No CI checks run on ${repo.fullName}@${ref} (no workflows configured, or none triggered).` };
        }
        return {
          ok: true,
          summary: `${checks.length} checks on ${ref}`,
          payload:
            `Checks for ${repo.fullName}@${ref}:\n` +
            checks.map((c) => `- ${c.name}: ${c.conclusion ?? c.status}`).join("\n") +
            `\nAll green = safe to merge; any failure = call github_ci_logs on this PR to read the failing log before fixing it.`,
        };
      });
    },
  },
  github_list_commits: {
    desc: "github_list_commits {\"repo\": \"owner/name\", \"branch\": \"main\", \"limit\": 30} — recent commits of the repository.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const branch = argStr(args, "branch") || undefined;
        const limit = argInt(args, "limit", 30);
        const commits = await gh.listCommits(repo.fullName, account.token, branch, limit);
        return {
          ok: true,
          summary: `${commits.length} commits`,
          payload:
            `Recent commits on ${repo.fullName}${branch ? `@${branch}` : ""}:\n` +
            commits.map((c) => `- ${c.sha.slice(0, 7)} ${c.commit.message.split("\n")[0].slice(0, 90)} (${c.commit.author?.name ?? "?"}, ${c.commit.author?.date?.slice(0, 10) ?? "?"})`).join("\n"),
        };
      });
    },
  },
  github_fork: {
    desc: "github_fork {\"repo\": \"owner/name\"} — fork a repository into the connected account, then work on the fork.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const account = (await gh.getGithubAccount())!;
        // Fork any repo the user names (it need not be in the synced set).
        const target = gh.normalizeRepoRef(repoArg.value);
        const fork = await gh.forkRepo(target, account.token);
        await gh.recordActivity({
          repoId: (await db.githubRepo.findFirst({ where: { fullName: target } }))?.id ?? "",
          kind: "fork",
          title: `Forked ${target} → ${fork.fullName}`,
          refUrl: fork.url,
          payload: { source: target, fork: fork.fullName },
        });
        // The fork appears after a short delay — sync again soon.
        setTimeout(() => void gh.syncGithubRepos().catch(() => {}), 5000);
        return {
          ok: true,
          summary: `forked to ${fork.fullName}`,
          payload: `Forked ${target} into ${fork.fullName} (${fork.url}). The fork takes a few seconds to appear — after that, use "${fork.fullName}" as the repo for branch/commit/PR tools.`,
        };
      });
    },
  },
  github_update_changelog: {
    desc: "github_update_changelog {\"repo\": \"owner/name\", \"branch\": \"main\"} — regenerate CHANGELOG.md from recent commits and commit it (full flow, done for you).",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const branch = argStr(args, "branch") || repo.defaultBranch;
        const res = await gh.updateChangelog(repo.fullName, account.token, branch);
        await gh.recordActivity({
          repoId: repo.id,
          kind: "changelog",
          title: "Updated CHANGELOG.md",
          detail: res.entry.split("\n")[0],
          refUrl: res.url,
          payload: { branch, sha: res.commitSha },
        });
        return {
          ok: true,
          summary: "changelog updated",
          payload: `CHANGELOG.md updated and committed on ${repo.fullName}:${branch} (${res.commitSha.slice(0, 7)}).\n\nNew entry:\n${res.entry}`,
        };
      });
    },
  },

  /* -------- GitHub: diffing, verification, CI debugging, issues -------- */

  github_compare: {
    desc:
      "github_compare {\"repo\": \"owner/name\", \"base\": \"main\", \"head\": \"feature/x\"} — compare two branches/commits: how far ahead/behind, the commits between them, and every changed file with its diff patch. Use it to review changes before opening a PR or to compare against a previous commit.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const base = argStrAny(args, ["base", "from"]) || repo.defaultBranch;
        const head = argStrAny(args, ["head", "branch", "to"]);
        if (!head) return { ok: false, summary: "missing head", payload: "Error: provide 'head' (the branch/commit to compare against 'base')." };
        const cmp = await gh.compareRefs(repo.fullName, account.token, base, head);
        const adds = cmp.files.reduce((n, f) => n + f.additions, 0);
        const dels = cmp.files.reduce((n, f) => n + f.deletions, 0);
        return {
          ok: true,
          summary: `${base}...${head}: ${cmp.aheadBy} ahead, ${cmp.files.length} files`,
          payload:
            `Compare ${repo.fullName} ${base}...${head}: ${cmp.aheadBy} commits ahead, ${cmp.behindBy} behind (${cmp.status}).\n` +
            `Commits:\n${cmp.commits.slice(0, 15).map((c) => `- ${c.sha.slice(0, 7)} ${c.message.slice(0, 80)} (${c.author})`).join("\n") || "(identical)"}\n\n` +
            `Files changed (${cmp.files.length}, +${adds} −${dels}):\n` +
            cmp.files
              .slice(0, 10)
              .map((f) => `- ${f.filename} (${f.status}, +${f.additions} −${f.deletions})${f.patch ? `\n  \`\`\`diff\n  ${f.patch.slice(0, 700).split("\n").join("\n  ")}\n  \`\`\`` : ""}`)
              .join("\n") +
            (cmp.files.length > 10 ? `\n(+${cmp.files.length - 10} more files — read specific ones with github_read_file)` : ""),
        };
      });
    },
  },
  github_get_commit: {
    desc:
      "github_get_commit {\"repo\": \"owner/name\", \"sha\": \"abc1234\"} — one commit in full: message, author, stats and the diff of every file it touched. Short SHAs (7+ chars) work.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const sha = argStrAny(args, ["sha", "commit", "ref"]);
        if (!sha) return { ok: false, summary: "missing sha", payload: "Error: provide the commit 'sha' (short is fine — get one from github_list_commits)." };
        const c = await gh.getCommit(repo.fullName, account.token, sha);
        return {
          ok: true,
          summary: `${c.sha.slice(0, 7)}: ${c.message.split("\n")[0].slice(0, 50)}`,
          payload:
            `Commit ${c.sha.slice(0, 7)} on ${repo.fullName}\n"${c.message.split("\n")[0]}" by ${c.author} (${c.date.slice(0, 10) || "?"})\n` +
            `Link: ${c.htmlUrl}\n` +
            (c.stats ? `Stats: +${c.stats.additions ?? 0} −${c.stats.deletions ?? 0} across ${c.files.length} file(s)\n` : "") +
            `\nChanges:\n` +
            c.files
              .slice(0, 10)
              .map((f) => `- ${f.filename} (${f.status}, +${f.additions} −${f.deletions})${f.patch ? `\n  \`\`\`diff\n  ${f.patch.slice(0, 700).split("\n").join("\n  ")}\n  \`\`\`` : ""}`)
              .join("\n") +
            (c.files.length > 10 ? `\n(+${c.files.length - 10} more — compare with github_compare for the full picture)` : ""),
        };
      });
    },
  },
  github_pr_diff: {
    desc:
      "github_pr_diff {\"repo\": \"owner/name\", \"pr\": 12} — the full diff of a pull request: every changed file with its patch. Review your own work with it BEFORE asking for a merge.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const num = ghPrArg(args);
        if (!num) return { ok: false, summary: "missing pr number", payload: "Error: provide the 'pr' number." };
        const pr = await gh.getPull(repo.fullName, account.token, num);
        const files = await gh.pullFiles(repo.fullName, account.token, num);
        const adds = files.reduce((n, f) => n + f.additions, 0);
        const dels = files.reduce((n, f) => n + f.deletions, 0);
        return {
          ok: true,
          summary: `PR #${num}: ${files.length} files, +${adds} −${dels}`,
          payload:
            `Diff of PR #${num} "${pr.title}" (${pr.head.ref} → ${pr.base.ref}): ${files.length} files, +${adds} −${dels}.\n\n` +
            files
              .slice(0, 12)
              .map((f) => `- ${f.filename} (${f.status}, +${f.additions} −${f.deletions})${f.patch ? `\n  \`\`\`diff\n  ${f.patch.slice(0, 800).split("\n").join("\n  ")}\n  \`\`\`` : ""}`)
              .join("\n") +
            (files.length > 12 ? `\n(+${files.length - 12} more files)` : ""),
        };
      });
    },
  },
  github_verify_pr: {
    desc:
      "github_verify_pr {\"repo\": \"owner/name\", \"pr\": 12} — re-check a pull request against the GitHub API and report what is ACTUALLY true: state (open/closed/merged), mergeability, CI checks, changed files. Use it after creating or merging to make sure the PR is really done.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const num = ghPrArg(args);
        if (!num) return { ok: false, summary: "missing pr number", payload: "Error: provide the 'pr' number to verify." };
        const pr = await gh.getPull(repo.fullName, account.token, num);
        const [checks, files] = await Promise.all([
          gh.checkRuns(repo.fullName, account.token, pr.head.sha ?? pr.head.ref).catch(() => []),
          gh.pullFiles(repo.fullName, account.token, num, 30).catch(() => []),
        ]);
        const passed = checks.filter((c) => c.conclusion === "success").length;
        const failed = checks.filter((c) => c.conclusion && c.conclusion !== "success" && c.conclusion !== "skipped");
        const running = checks.filter((c) => !c.conclusion);
        const stateWord = pr.merged ? "MERGED" : pr.state.toUpperCase();
        return {
          ok: true,
          summary: `PR #${num}: ${stateWord}${pr.merged ? " ✓" : ""}`,
          payload:
            `VERIFICATION of PR #${num} "${pr.title}" on ${repo.fullName}:\n` +
            `- state: ${stateWord}${pr.merged ? ` (merged at ${pr.merged_at ?? "?"})` : pr.state === "closed" ? " (closed WITHOUT merging)" : ""}${pr.draft ? " [draft]" : ""}\n` +
            `- branches: ${pr.head.ref} → ${pr.base.ref}\n` +
            `- mergeable: ${pr.mergeable === null ? "unknown (still computing)" : pr.mergeable ? "yes — no conflicts" : "NO — conflicts with the base branch must be resolved first"}\n` +
            `- CI checks: ${checks.length ? `${passed} passed, ${failed.length} failed, ${running.length} running` : "none configured"}${failed.length ? ` — failing: ${failed.map((c) => c.name).join(", ")}` : ""}\n` +
            `- changed files: ${files.length}${files.length ? ` (+${files.reduce((n, f) => n + f.additions, 0)} −${files.reduce((n, f) => n + f.deletions, 0)})` : ""}\n` +
            `- link: ${pr.html_url}\n\n` +
            (pr.merged
              ? `The PR is confirmed MERGED — the work is done.`
              : pr.state === "closed"
                ? `The PR is closed and NOT merged — nothing was merged into ${pr.base.ref}.`
                : failed.length
                  ? `The PR is open but CI is failing — read the logs with github_ci_logs before merging.`
                  : running.length
                    ? `The PR is open and CI is still running — check again with github_pr_checks in a moment.`
                    : `The PR is open, green and mergeable — safe to merge with github_merge_pr once the user approves.`),
        };
      });
    },
  },
  github_ci_logs: {
    desc:
      "github_ci_logs {\"repo\": \"owner/name\", \"pr\": 12, \"name\": \"build\", \"tail\": 40} — debugging: fetch the tail of the failing CI log (or of the check named 'name'; omit pr and pass \"branch\" for a branch). Returns the actual error lines — diagnose, fix, push, re-check.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const num = ghPrArg(args);
        let ref = argStrAny(args, ["branch", "ref"]);
        if (num) ref = (await gh.getPull(repo.fullName, account.token, num)).head.sha ?? ref;
        if (!ref && !num) ref = repo.defaultBranch;
        if (!ref) return { ok: false, summary: "missing pr/branch", payload: "Error: provide either 'pr' (number) or 'branch'." };
        const nameFilter = argStrAny(args, ["name", "check", "job"]).toLowerCase();
        const tailLines = Math.min(argInt(args, "tail", 40), 80);
        const checks = await gh.checkRuns(repo.fullName, account.token, ref);
        if (!checks.length) {
          return { ok: true, summary: "no checks configured", payload: `No CI checks run on ${repo.fullName}@${ref} — there is nothing to debug (no workflows configured, or none triggered).` };
        }
        const failing = checks.filter((c) => c.conclusion && c.conclusion !== "success" && c.conclusion !== "skipped" && c.conclusion !== "neutral");
        const nameMatch = nameFilter ? checks.filter((c) => c.name.toLowerCase().includes(nameFilter)) : [];
        const targets = (failing.length ? failing : nameMatch.length ? nameMatch : checks.filter((c) => !c.conclusion)).slice(0, 2);
        const chosen = targets.length ? targets : checks.slice(0, 2);
        if (!failing.length && !nameMatch.length && checks.every((c) => c.conclusion === "success")) {
          return {
            ok: true,
            summary: `all ${checks.length} checks green`,
            payload: `All ${checks.length} checks on ${repo.fullName}@${ref} PASSED (${checks.map((c) => c.name).join(", ")}). Nothing to debug — the build is green.`,
          };
        }
        const parts: string[] = [];
        for (const c of chosen) {
          const raw = await gh.tailCheckLog(repo.fullName, account.token, c);
          const tailed = raw ? raw.split("\n").slice(-tailLines).join("\n") : "";
          parts.push(
            `Check "${c.name}": ${c.conclusion ?? c.status}\n` +
            (tailed ? `\`\`\`\n${tailed}\n\`\`\`` : "(no log text available — open the check on GitHub or check the token's Actions read permission)") +
            (c.html_url ? `\nDetails: ${c.html_url}` : "")
          );
        }
        return {
          ok: true,
          summary: `${chosen.length} check log${chosen.length > 1 ? "s" : ""} on ${ref}`,
          payload:
            `CI logs for ${repo.fullName}@${ref} (checks: ${checks.map((c) => `${c.name}=${c.conclusion ?? c.status}`).join(", ")}).\n\n` +
            parts.join("\n\n") +
            `\n\nFix the cause, commit with github_write_file to the same branch, then re-check with github_pr_checks.`,
        };
      });
    },
  },
  github_search_code: {
    desc:
      "github_search_code {\"repo\": \"owner/name\", \"query\": \"function parseConfig\"} — search code inside the repository (file paths + matching fragments). Fast way to find where something is defined or used.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const query = argStr(args, "query") || argStr(args, "q") || argStr(args, "search");
        if (!query) return { ok: false, summary: "missing query", payload: "Error: provide the search 'query'." };
        const hits = await gh.searchCode(repo.fullName, account.token, query);
        if (!hits.length) return { ok: true, summary: `no matches for "${query.slice(0, 40)}"`, payload: `No code in ${repo.fullName} matches "${query}". Try different terms (a symbol name, a string literal, a filename).` };
        return {
          ok: true,
          summary: `${hits.length} matches for "${query.slice(0, 40)}"`,
          payload:
            `Code search "${query}" in ${repo.fullName} (${hits.length} matches):\n` +
            hits
              .slice(0, 15)
              .map((h) => `- ${h.path}${h.fragments.length ? `\n  ${h.fragments[0].split("\n").slice(0, 3).map((l) => l.trim().slice(0, 120)).join(" ⏎ ")}` : ""}`)
              .join("\n") +
            `\nOpen any of them with github_read_file {"path": "…"}.`,
        };
      });
    },
  },
  github_delete_file: {
    desc:
      "github_delete_file {\"repo\": \"owner/name\", \"path\": \"old.ts\", \"branch\": \"feature/x\", \"message\": \"why\"} — delete a file as one commit. Feature branches only, never the default branch.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const path = argStrAny(args, ["path", "file", "filename"]);
        const branch = argStrAny(args, ["branch", "ref", "head"]);
        const message = argStrAny(args, ["message", "commit_message", "msg"]) || `delete ${path}`;
        if (!path) return { ok: false, summary: "missing path", payload: "Error: provide the 'path' of the file to delete." };
        if (!branch || branch === repo.defaultBranch) {
          return {
            ok: false,
            summary: "refusing to delete on the default branch",
            payload: `Do deletions on a feature branch — pass "branch" with a feature-branch name (create one with github_create_branch, or let github_commit_files handle branching). Deleting directly on ${repo.defaultBranch} is not allowed.`,
          };
        }
        const res = await gh.deleteFile({ fullName: repo.fullName, token: account.token, path, branch, message });
        await gh.recordActivity({
          repoId: repo.id,
          kind: "commit",
          title: message.split("\n")[0],
          detail: `deleted ${path} on ${branch}`,
          refUrl: `${repo.htmlUrl}/commit/${res.commitSha}`,
          payload: { path, branch, sha: res.commitSha, deleted: true },
        });
        return {
          ok: true,
          summary: `deleted ${path}`,
          payload: `Deleted "${path}" from ${repo.fullName}:${branch} (commit ${res.commitSha.slice(0, 7)}). Continue with more changes or open a pull request with github_create_pr.`,
        };
      });
    },
  },
  github_close_pr: {
    desc: "github_close_pr {\"repo\": \"owner/name\", \"pr\": 12} — close a pull request WITHOUT merging (rejected/superseded work).",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const num = ghPrArg(args);
        if (!num) return { ok: false, summary: "missing pr number", payload: "Error: provide the 'pr' number to close." };
        const after = await gh.closePull(repo.fullName, account.token, num);
        await gh.recordActivity({
          repoId: repo.id,
          kind: "pull_request",
          title: `Closed PR #${num}: ${after.title}`,
          detail: "closed without merging",
          refUrl: after.html_url,
          payload: { number: num, closed: true },
        });
        return {
          ok: true,
          summary: `PR #${num} closed`,
          payload: `VERIFIED: PR #${num} ("${after.title}") is now ${after.state.toUpperCase()}${after.merged ? " (but it shows as merged!)" : " — closed without merging"}. Link: ${after.html_url}`,
        };
      });
    },
  },
  github_pr_comment: {
    desc: "github_pr_comment {\"repo\": \"owner/name\", \"pr\": 12, \"body\": \"...\"} — post a comment on a pull request (e.g. your verification notes or an explanation of the fix).",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const num = ghPrArg(args);
        const body = argStrAny(args, ["body", "comment", "text", "message"]);
        if (!num || !body) return { ok: false, summary: "missing pr/body", payload: "Error: github_pr_comment needs 'pr' (number) and 'body' (the comment text)." };
        const res = await gh.commentOnIssue(repo.fullName, account.token, num, body);
        await gh.recordActivity({
          repoId: repo.id,
          kind: "pull_request",
          title: `Commented on PR #${num}`,
          detail: body.split("\n")[0].slice(0, 120),
          refUrl: res.htmlUrl,
          payload: { number: num, comment: true },
        });
        return {
          ok: true,
          summary: `commented on PR #${num}`,
          payload: `Comment posted on PR #${num}: ${res.htmlUrl}`,
        };
      });
    },
  },
  github_list_issues: {
    desc: "github_list_issues {\"repo\": \"owner/name\", \"state\": \"open\"} — list the repository's issues (open by default; pull requests are excluded).",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const state = (argStr(args, "state") || "open") as "open" | "closed" | "all";
        const issues = await gh.listIssues(repo.fullName, account.token, state);
        if (!issues.length) return { ok: true, summary: `no ${state} issues`, payload: `No ${state} issues on ${repo.fullName}.` };
        return {
          ok: true,
          summary: `${issues.length} ${state} issues`,
          payload:
            `Issues (${state}) on ${repo.fullName}:\n` +
            issues.map((i) => `#${i.number} [${i.state}] ${i.title}${i.labels?.length ? ` (${i.labels.map((l) => l.name).join(", ")})` : ""} — by ${i.user?.login ?? "?"}${i.comments ? `, ${i.comments} comments` : ""}`).join("\n"),
        };
      });
    },
  },
  github_create_issue: {
    desc: "github_create_issue {\"repo\": \"owner/name\", \"title\": \"...\", \"body\": \"details\", \"labels\": \"bug,ci\"} — open an issue to record a bug, a failing check you cannot fix, or follow-up work.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const title = argStr(args, "title");
        const body = argStr(args, "body") || argStr(args, "description");
        const labelsRaw = args.labels;
        const labels = Array.isArray(labelsRaw)
          ? labelsRaw.filter((l): l is string => typeof l === "string").slice(0, 5)
          : typeof labelsRaw === "string" && labelsRaw.trim()
            ? labelsRaw.split(",").map((l) => l.trim()).filter(Boolean).slice(0, 5)
            : [];
        if (!title) return { ok: false, summary: "missing title", payload: "Error: github_create_issue needs a 'title'." };
        const res = await gh.createIssue({ fullName: repo.fullName, token: account.token, title, body, labels });
        await gh.recordActivity({
          repoId: repo.id,
          kind: "issue",
          title: `Issue #${res.number}: ${title}`,
          refUrl: res.htmlUrl,
          payload: { number: res.number, labels },
        });
        return {
          ok: true,
          summary: `issue #${res.number} created`,
          payload: `Issue #${res.number} created on ${repo.fullName}: ${res.htmlUrl}${labels.length ? ` (labels: ${labels.join(", ")})` : ""}.`,
        };
      });
    },
  },
  github_delete_branch: {
    desc: "github_delete_branch {\"repo\": \"owner/name\", \"branch\": \"feature/x\"} — delete a feature branch (cleanup after a merge). The default branch can never be deleted.",
    requires: "github",
    handler: async (args) => {
      const repoArg = ghRepoArg(args);
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg.value);
        const branch = argStr(args, "branch") || argStr(args, "name");
        if (!branch) return { ok: false, summary: "missing branch name", payload: "Error: provide the 'branch' to delete." };
        if (branch === repo.defaultBranch) {
          return { ok: false, summary: "refusing to delete the default branch", payload: `"${branch}" is the default branch of ${repo.fullName} — it cannot be deleted.` };
        }
        await gh.deleteBranch(repo.fullName, account.token, branch);
        await gh.recordActivity({
          repoId: repo.id,
          kind: "branch",
          title: `Deleted branch ${branch}`,
          refUrl: `${repo.htmlUrl}/branches`,
          payload: { branch, deleted: true },
        });
        return {
          ok: true,
          summary: `branch ${branch} deleted`,
          payload: `Branch "${branch}" deleted from ${repo.fullName}.`,
        };
      });
    },
  },
};

/** Wrap a GitHub tool body: friendly errors when not connected / API failures. */
async function ghGuard(fn: () => Promise<ToolOutcome>): Promise<ToolOutcome> {
  const gh = await import("./github");
  if (!(await gh.isGithubConnected())) {
    return {
      ok: false,
      summary: "github not connected",
      payload:
        "No GitHub account is connected yet. Tell the user to open the GitHub section (under Documents), connect their account with a Personal Access Token (github.com/settings/tokens, 'repo' scope), and then ask again.",
    };
  }
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // The trace row shows the FIRST line of the real error (was a useless
    // generic "github error") — the model AND the user can see what failed.
    return { ok: false, summary: `github: ${msg.split("\n")[0].slice(0, 90)}`, payload: `GitHub error: ${msg}` };
  }
}

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

const TOOL_BLOCK_RE = /```tool\s*\r?\n([\s\S]*?)\r?\n?\s*```/g;
/** Fenced ```json / ```js blocks — some models (gpt-oss & friends) write the
 *  tool call there instead of ```tool. Only treated as a tool call when the
 *  JSON's "name" resolves to a KNOWN tool, so real JSON answers stay answers. */
const ALT_BLOCK_RE = /```(?:json|js|javascript|tool_call|tool-call)\s*\r?\n([\s\S]*?)\r?\n?\s*```/g;

/** Does this name resolve to a real tool/alias? (Sync — BUILTIN_TOOLS, aliases
 *  and the github_ / skill_ naming conventions; keeps ```json misdetection
 *  near zero.) */
export function isKnownToolName(name: unknown): boolean {
  if (typeof name !== "string" || !name.trim()) return false;
  const norm = name.toLowerCase().replace(/[\s-]+/g, "_").trim();
  if (!norm) return false;
  if (TOOL_ALIASES[norm] || BUILTIN_TOOLS[norm] || BUILTIN_TOOLS[name]) return true;
  if (norm.startsWith("github_")) return true;
  if (/^(use_skill|run_skill|find_skill|create_skill|read_skill_file|write_skill_file|list_skills)$/.test(norm)) return true;
  return false;
}

/** Resolve aliases/spelling to the canonical built-in tool name
 *  ("github_read" → "github_read_file"). Unknown names normalize (spaces →
 *  underscores) unchanged. Lets the agent loop budget per-canonical-tool
 *  even when the model used an alias. */
export function canonicalToolName(name: unknown): string {
  const raw = typeof name === "string" ? name.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
  if (!raw) return "";
  return TOOL_ALIASES[raw] ?? raw;
}

/** Normalize the many shapes models use for the args payload: args, arguments,
 *  parameters, params, input — as an object OR a JSON-encoded string (OpenAI
 *  tool_calls style), plus the {"function": {"name","arguments"}} wrapper. */
function coerceToolObject(obj: Record<string, unknown>): { name: string; args: Record<string, unknown> } | null {
  let name: unknown = obj.name ?? obj.tool ?? obj.action;
  let args: unknown = obj.args ?? obj.arguments ?? obj.parameters ?? obj.params ?? obj.input;
  // OpenAI wrapper: {"function": {"name": "...", "arguments": "{...}"}}
  if ((!name || !args) && obj.function && typeof obj.function === "object") {
    const fn = obj.function as Record<string, unknown>;
    if (!name) name = fn.name;
    if (args === undefined) args = fn.arguments;
  }
  if (typeof name !== "string" || !name.trim()) return null;
  // arguments may arrive as a JSON string — parse (repair best-effort).
  if (typeof args === "string" && args.trim()) {
    args = tryParseLooseJson(args);
  }
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) args = {};
  args = { ...(args as Record<string, unknown>) };
  // A "plan" key inside args is the live to-do list (top-level field) — a
  // tool handler must never receive it as an argument.
  delete (args as Record<string, unknown>).plan;
  return { name: name.trim(), args: args as Record<string, unknown> };
}

/** The optional "plan" array of remaining steps a model may attach to a
 *  tool call (top-level, or accidentally nested inside args) — the live
 *  to-do list the chat renders as the task-plan panel. */
function extractPlanFrom(obj: Record<string, unknown>): string[] {
  const args = obj.args ?? obj.arguments ?? obj.parameters ?? obj.params ?? obj.input;
  const fn = (obj.function ?? undefined) as Record<string, unknown> | undefined;
  const candidates = [obj.plan, typeof args === "object" && args && !Array.isArray(args) ? (args as Record<string, unknown>).plan : undefined, fn && typeof fn === "object" ? (fn as Record<string, unknown>).plan : undefined];
  const src = candidates.find((c) => Array.isArray(c)) as unknown[] | undefined;
  if (!src) return [];
  const out: string[] = [];
  for (const v of src) {
    if (typeof v === "string" && v.trim()) out.push(v.trim().slice(0, 120));
    if (out.length >= 10) break;
  }
  return out;
}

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

export function extractToolCalls(text: string): { calls: ToolCall[]; clean: string; truncated: boolean } {
  const calls: ToolCall[] = [];
  const parseInner = (raw: string): ToolCall | null => {
    const trimmed = raw.trim();
    // 1) Strict JSON in ALL its shapes: {"name"/"tool"/"action", args|arguments|…}
    //    (gpt-oss and OpenAI-style models write "arguments" — coerce them).
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const coerced = coerceToolObject(obj);
      if (coerced) return { name: coerced.name, args: coerced.args, raw, plan: extractPlanFrom(obj) };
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
    return { calls: calls.slice(0, 1), clean, truncated: false }; // one call per turn keeps the loop predictable
  }
  // ALT FORMAT (gpt-oss style): the tool call drafted inside a ```json fence
  // instead of ```tool. Only when the "name" resolves to a KNOWN tool — a
  // normal JSON answer (config file, API payload…) never gets executed.
  ALT_BLOCK_RE.lastIndex = 0;
  while ((m = ALT_BLOCK_RE.exec(text))) {
    let parsed: Record<string, unknown> | null = null;
    const inner = m[1].trim();
    try {
      parsed = JSON.parse(inner) as Record<string, unknown>;
    } catch {
      parsed = tryParseLooseJson(inner);
    }
    if (!parsed) continue;
    const coerced = coerceToolObject(parsed);
    if (coerced && isKnownToolName(coerced.name)) {
      calls.push({ name: coerced.name, args: coerced.args, raw: m[1], plan: extractPlanFrom(parsed) });
      break; // one call per turn
    }
  }
  if (calls.length) {
    // strip ONLY the executed fence — the surrounding prose stays as narration
    const stripOne = new RegExp(m![0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    clean = text.replace(stripOne, "").trim();
    return { calls: calls.slice(0, 1), clean, truncated: false };
  }
  // Fallback: a bare JSON object with "name"/"tool" as the whole reply
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const call = parseInner(trimmed);
    if (call) return { calls: [call], clean: "", truncated: false };
  }
  // FAIL-SAFE: the model ATTEMPTED a tool call that could not be parsed.
  // `truncated` lets the agent loop ask for a clean re-emit instead of
  // ending the whole task with a garbled half-call as the "final answer":
  //  - a ```tool fence opened but never closed (stream cut mid-JSON);
  //  - complete fences whose JSON is broken (parsed into no call);
  //  - a bare JSON tool object that is broken or cut mid-way.
  const openIdx = text.indexOf("```tool");
  const fenceClosed = openIdx < 0 || /```tool\s*\r?\n[\s\S]*?\r?\n?\s*```/.test(text.slice(openIdx));
  const completeFenceUnparsed = openIdx >= 0 && /```tool[\s\S]*?```/.test(text);
  const toolNameRe = /"name"\s*:\s*"[^"]*(?:github_|web_search|webfetch|fetch|read_page|download_file|send_email|use_skill|run_skill|create_skill)/i;
  // A cut always happens at the END of the reply — only inspect the tail.
  const tail = trimmed.slice(-300);
  const bareJsonCut = toolNameRe.test(tail) && !trimmed.endsWith("}") && !trimmed.endsWith("```");
  const bareJsonBroken = trimmed.startsWith("{") && trimmed.endsWith("}") && toolNameRe.test(trimmed);
  const truncated = !fenceClosed || completeFenceUnparsed || bareJsonCut || bareJsonBroken;
  // Strip complete-but-unparseable fences and any trailing partial fence
  // from the clean text so half-written JSON never reaches the user.
  clean = text.replace(TOOL_BLOCK_RE, "");
  if (openIdx >= 0 && !fenceClosed) clean = clean.slice(0, Math.max(0, clean.indexOf("```tool")));
  else if (bareJsonCut || bareJsonBroken) clean = clean.replace(/^\s*\{[\s\S]*$/, "").trim();
  return { calls: [], clean: clean.trim(), truncated };
}

/* ------------------------------------------------------------------ */
/* GitHub task intent — does the user's request demand WRITES?        */
/* (used by the chat agent loop's verification gates; READ requests   */
/*  like "list the open PRs" must never be forced into writing)       */
/* ------------------------------------------------------------------ */

const GH_WRITE_STRONG_RE = /\b(push|commits?|commited|committed|merges?|merged|forks?|forked|branches?|branching|changelog)\b/i;
const GH_WRITE_PHRASE_RE =
  /\b(?:open|create|make|submit|send|file|prepare|draft|do)\s+(?:a|an|the|one|another|some)\s+(?:pull\s*-?\s*requests?|prs?|pr|issues?|branch|fork)\b/i;
const GH_WRITE_VERB_RE =
  /\b(add|adds|added|adding|update|updated|updating|fix|fixes|fixed|fixing|change|changes|changed|changing|modify|modified|modifying|implement|implemented|implementing|write|wrote|writing|delete|deleted|deleting|remove|removed|removing|apply|applied|applying|patch|patched|refactor|refactored|create|created|creating|integrate|integrated|integrating)\b/i;
const GH_CONTEXT_RE = /\b(github|repo|repos|repository|repositories|pull\s*-?\s*requests?|pulls|prs?|fork|forked|[\w.-]+\/[\w.-]+)\b/i;
/** PR was explicitly requested (creation intent, not just mentioning PRs). */
const GH_PR_REQUEST_RE =
  /\b(?:open|create|make|submit|send|file|prepare|draft|do)\s+(?:a|an|the|one|another)\s+(?:pull\s*-?\s*requests?|prs?|pr)\b/i;
const GH_PR_DESC_RE = /\b(?:pull\s*-?\s*requests?|prs?)\s+(?:for|with|adding|containing|that|which|to)\b/i;

/** true when the user's words demand GitHub state changes (commits/PRs/…). */
export function isGithubWriteTask(t: string): boolean {
  return (
    GH_WRITE_STRONG_RE.test(t) ||
    GH_WRITE_PHRASE_RE.test(t) ||
    (GH_WRITE_VERB_RE.test(t) && GH_CONTEXT_RE.test(t))
  );
}

/** true when a pull request was actually requested for this task. */
export function isGithubPrTask(t: string): boolean {
  return GH_PR_REQUEST_RE.test(t) || (GH_PR_DESC_RE.test(t) && GH_WRITE_VERB_RE.test(t));
}

/** Last-resort deterministic extraction: the model narrated a PLAN and drafted
 *  tool calls as prose (fenced or unfenced `{"name": …, "arguments": …}`)
 *  instead of emitting a real ```tool block. Instead of ending the task with
 *  a to-do list, the agent loop executes the first drafted call itself —
 *  the "writes what to do but does none of it" failure. */
export function extractDraftedCalls(text: string): ToolCall[] {
  const out: ToolCall[] = [];
  // Every `{"name": "…" / {"tool": "…" object in the reply, fenced or not.
  const re = /\{\s*"(?:name|tool|action)"\s*:\s*"([^"]+)"\s*,\s*"(?:args|arguments|parameters|params|input|function)"\s*:/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = m[1];
    if (!isKnownToolName(name)) continue;
    // Slice from the match to the end and let the JSON repair find the object.
    const from = m.index;
    const tryParse = (s: string): Record<string, unknown> | null => {
      try {
        return JSON.parse(s) as Record<string, unknown>;
      } catch {
        return tryParseLooseJson(s);
      }
    };
    // Balanced-brace scan (strings aware) for the complete object.
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = from; i < text.length; i++) {
      const ch = text[i];
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === '"') inStr = !inStr;
      if (inStr) continue;
      if (ch === "{") depth++;
      else if (ch === "}") { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    const slice = end > 0 ? text.slice(from, end) : text.slice(from);
    const parsed = tryParse(slice);
    if (parsed) {
      const coerced = coerceToolObject(parsed);
      if (coerced && isKnownToolName(coerced.name)) out.push({ name: coerced.name, args: coerced.args, raw: slice });
    }
    if (out.length) break; // execute one drafted call at a time
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Prompt helpers                                                      */
/* ------------------------------------------------------------------ */

export async function buildToolsPrompt(enabled: boolean, profile: ToolProfile = "default"): Promise<string> {
  if (!enabled) {
    return "Tool use is disabled in this session. Answer directly from your knowledge.";
  }
  // GitHub tools only appear when an account is connected.
  let githubConnected = false;
  try {
    const gh = await import("./github");
    githubConnected = await gh.isGithubConnected();
  } catch {
    /* github lib unavailable */
  }
  const shown = PROFILE_TOOLS[profile] ?? PROFILE_TOOLS.default;
  const lines = Object.entries(BUILTIN_TOOLS)
    .filter(([name, t]) => shown(name) && (!t.requires || (t.requires === "github" && githubConnected)))
    .map(([, t]) => `- ${t.desc}`);
  let catalog = "";
  try {
    const { buildSkillCatalog } = await import("./skills");
    const cat = await buildSkillCatalog();
    catalog = cat.text;
  } catch {
    /* skills dir unavailable */
  }
  const githubBlock = githubConnected
    ? [
        "",
        "# GitHub — recipes (follow EXACTLY; \"repo\" is always \"owner/name\" from github_list_repos)",
        "",
        "## Push a change / fix a bug (THE standard flow — 2 calls)",
        "1. Read ONLY what you will change — the exact range of the file(s) (several at once):",
        '   {"name":"github_read_files","args":{"repo":"owner/name","paths":["src/app.ts","src/lib/x.ts"]}}  ·  a big file: github_read_file {"repo":"owner/name","path":"big.ts","start":120,"end":220}',
        "   (When a REPO MAP block is in your context it IS the file listing — skip listing/searching and pick exact paths from it. Otherwise find files with github_search_code or github_list_files.)",
        "2. Push it — ONE call creates the branch, commits the change AND opens the PR. EXISTING file → github_edit_file with SMALL edits (2-5 lines copied from your read, no \"N| \" numbers):",
        '   {"name":"github_edit_file","args":{"repo":"owner/name","path":"src/app.ts","edits":[{"old":"…exact lines from the file…","new":"…replacement…"}],"message":"fix: what changed","pr_title":"Short title","pr_body":"What and why"}}',
        '   NEW file → github_commit_files with its full content: {"name":"github_commit_files","args":{"repo":"owner/name","files":[{"path":"src/new.ts","content":"…FULL new file content…"}],"message":"add: …"}}',
        '   NEVER rewrite a whole big existing file — that tool call is cut off by the output limit and NOTHING lands. Omit "branch" → auto-created; pass "branch":"fix/x" to push MORE changes to an existing branch — its open PR updates automatically (no new PR).',
        "3. Verify + CI: github_verify_pr, github_pr_checks (pr is a plain number, e.g. 12). A check failing → github_ci_logs reads the failing log → fix with another github_edit_file / github_commit_files on the SAME branch → re-check.",
        "4. Merge only when checks pass AND the user approved: github_merge_pr.",
        "",
        "## Other operations",
        "- Explore: github_list_repos → (REPO MAP when cached) → github_read_files; history: github_list_commits / github_get_commit / github_compare (diff vs previous commit / between branches); PRs: github_list_prs / github_pr_diff; issues: github_list_issues / github_create_issue.",
        "- Changelog: github_update_changelog. Fork: github_fork. Cleanup: github_delete_branch (never the default).",
        "",
        "## Rules",
        "- SPEED: read several files in ONE github_read_files call (only the ranges you need for big files); with a REPO MAP in context go straight to the exact paths — no listing round needed. A GITHUB WORK LOG block lists files already read/modified — never re-read them.",
        "- READING BUDGET: a change task needs at most ~5 read calls (list/search/ranged read). After that STOP reading and PUSH the change — github_edit_file (existing files, small edits) or github_commit_files (new files). Reading forever is NOT doing the task; the write IS.",
        "- NEVER write to the default branch (main/master) — github_commit_files handles feature branches for you.",
        "- If you cannot find a file after 5 read/search calls, commit what makes sense on a fresh branch and iterate with follow-up commits on that branch.",
        "- PR numbers are plain numbers (\"pr\": 12, never \"#12\").",
        "- One ```tool block per reply, JSON compact and COMPLETE; a cut-off call must be re-emitted whole.",
        "- Never assume success — read the VERIFIED lines the tools print.",
        "- Unsure which tool or how? Call github_guide {} for the full cheat-sheet.",
        "",
      ].join("\n")
    : "";
  return [
    toolProtocolFor(profile),
    "Built-in tools:",
    ...lines,
    githubBlock,
    catalog ? "\n" + catalog : "",
    "\nTo see what a skill does and how to use it, call use_skill with its id first.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Common names models invent that must not dead-end with "unknown tool". */
const TOOL_ALIASES: Record<string, string> = {
  webfetch: "webfetch",
  web_fetch: "webfetch",
  webfetchpage: "webfetch",
  fetch: "fetch",
  get: "fetch",
  retrieve: "fetch",
  open_url: "fetch",
  get_url: "fetch",
  read_url: "fetch",
  scrape: "fetch",
  fetch_webpage: "fetch_webpage",
  fetchwebpage: "fetch_webpage",
  fetch_page: "fetch_webpage",
  readpage: "read_page",
  read_website: "read_page",
  web_read: "read_page",
  browse: "read_page",
  download: "download_file",
  downloadfile: "download_file",
  download_url: "download_file",
  download_video: "download_file",
  download_file_from_url: "download_file",
  save_file: "download_file",
  dl: "download_file",
  anubis_fetch: "anubis_fetch",
  anubis_download: "anubis_fetch",
  anubis_get: "anubis_fetch",
  anubis_bypass: "anubis_fetch",
  bypass_anubis: "anubis_fetch",
  solve_anubis: "anubis_fetch",
  anubis: "anubis_fetch",
  fetch_anubis: "anubis_fetch",
  send_email: "send_email",
  sendemail: "send_email",
  send_mail: "send_email",
  sendmail: "send_email",
  email_send: "send_email",
  send_an_email: "send_email",
  websearch: "web_search",
  web_search: "web_search",
  search_web: "web_search",
  google: "web_search",
  internet_search: "web_search",
  search: "web_search",
  github: "github_list_repos",
  gh: "github_list_repos",
  github_repos: "github_list_repos",
  list_repos: "github_list_repos",
  // Task-29 additions — the one-call push and the guide.
  github_commit_files: "github_commit_files",
  commit_files: "github_commit_files",
  github_push: "github_commit_files",
  github_push_files: "github_commit_files",
  push: "github_commit_files",
  push_files: "github_commit_files",
  push_update: "github_commit_files",
  push_changes: "github_commit_files",
  github_submit: "github_commit_files",
  github_submit_change: "github_commit_files",
  github_apply_changes: "github_commit_files",
  github_make_pr: "github_commit_files",
  github_pr_flow: "github_commit_files",
  github_guide: "github_guide",
  github_help: "github_guide",
  github_cheatsheet: "github_guide",
  github_cheat_sheet: "github_guide",
  github_howto: "github_guide",
  github_how_to: "github_guide",
  // Surgical edit tool (search/replace on an existing file — the heavy-repo write).
  github_edit: "github_edit_file",
  edit_file: "github_edit_file",
  github_edit_files: "github_edit_file",
  github_patch: "github_edit_file",
  github_patch_file: "github_edit_file",
  patch_file: "github_edit_file",
  github_apply_patch: "github_edit_file",
  apply_patch: "github_edit_file",
  github_apply_edit: "github_edit_file",
  apply_edit: "github_edit_file",
  github_str_replace: "github_edit_file",
  str_replace: "github_edit_file",
  github_replace: "github_edit_file",
  github_search_replace: "github_edit_file",
  search_replace: "github_edit_file",
  github_sed: "github_edit_file",
  github_modify_file: "github_edit_file",
  github_update_file: "github_edit_file",
  github_diff_edit: "github_edit_file",
  github_insert: "github_edit_file",
  github_branches: "github_list_branches",
  github_files: "github_list_files",
  github_ls: "github_list_files",
  github_read: "github_read_file",
  github_cat: "github_read_file",
  read_files: "github_read_files",
  github_read_multiple: "github_read_files",
  github_read_many: "github_read_files",
  github_read_all: "github_read_files",
  github_branch: "github_create_branch",
  github_write: "github_write_file",
  github_commit: "github_write_file",
  github_pr: "github_create_pr",
  github_pull_request: "github_create_pr",
  create_pr: "github_create_pr",
  github_merge: "github_merge_pr",
  merge_pr: "github_merge_pr",
  github_prs: "github_list_prs",
  github_checks: "github_pr_checks",
  github_commits: "github_list_commits",
  github_changelog: "github_update_changelog",
  // Task-28 additions — compare/diff, verification, CI debugging, issues.
  github_compare: "github_compare",
  github_diff: "github_compare",
  compare_commits: "github_compare",
  compare: "github_compare",
  diff_branches: "github_compare",
  github_commit_info: "github_get_commit",
  github_show_commit: "github_get_commit",
  github_commit_diff: "github_get_commit",
  github_pr_files: "github_pr_diff",
  pr_diff: "github_pr_diff",
  github_diff_pr: "github_pr_diff",
  github_pr_verify: "github_verify_pr",
  verify_pr: "github_verify_pr",
  github_check_pr: "github_verify_pr",
  github_pr_status: "github_verify_pr",
  github_ci_logs: "github_ci_logs",
  github_logs: "github_ci_logs",
  ci_logs: "github_ci_logs",
  github_action_logs: "github_ci_logs",
  github_debug_ci: "github_ci_logs",
  github_read_logs: "github_ci_logs",
  github_test: "github_pr_checks",
  github_search: "github_search_code",
  search_code: "github_search_code",
  github_find: "github_search_code",
  github_grep: "github_search_code",
  github_delete: "github_delete_file",
  github_remove_file: "github_delete_file",
  github_rm: "github_delete_file",
  github_close_pull_request: "github_close_pr",
  close_pr: "github_close_pr",
  github_comment: "github_pr_comment",
  comment_pr: "github_pr_comment",
  github_review_comment: "github_pr_comment",
  github_issues: "github_list_issues",
  github_issue: "github_list_issues",
  list_issues: "github_list_issues",
  create_issue: "github_create_issue",
  github_open_issue: "github_create_issue",
  github_bug: "github_create_issue",
  github_delete_branch: "github_delete_branch",
  delete_branch: "github_delete_branch",
  github_remove_branch: "github_delete_branch",
};

export async function runToolCall(call: ToolCall): Promise<ToolOutcome> {
  const name = TOOL_ALIASES[call.name.toLowerCase().replace(/[\s_]+/g, "_")] ?? call.name;
  const builtin = BUILTIN_TOOLS[name] ?? BUILTIN_TOOLS[call.name];
  if (builtin) {
    // FAIL-SAFE: every tool gets a hard timeout so a stuck handler (hung
    // socket, endless loop, oversized work) can never freeze the whole task.
    const budget = LONG_TOOLS.has(name) ? LONG_TOOL_TIMEOUT_MS : TOOL_TIMEOUT_MS;
    try {
      return await withToolTimeout(Promise.resolve(builtin.handler(call.args)), budget);
    } catch (err) {
      if (err instanceof ToolTimeout) {
        return {
          ok: false,
          summary: `${call.name} timed out`,
          payload:
            `Tool ${call.name} timed out after ${Math.round(err.ms / 1000)}s and was aborted. ` +
            `Narrow the request and retry: smaller path/range, one file or step at a time, shorter content. Do not repeat the exact same oversized call.`,
        };
      }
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
    return withToolTimeout(
      Promise.resolve(BUILTIN_TOOLS.run_skill.handler({ id: asSkill.id, ...call.args })),
      LONG_TOOL_TIMEOUT_MS
    );
  }
  return {
    ok: false,
    summary: `unknown tool "${call.name.slice(0, 30)}"`,
    payload: `Unknown tool "${call.name}". Available: ${Object.keys(BUILTIN_TOOLS).join(", ")}. For workspace skills use run_skill or use_skill.`,
  };
}

export type { Skill };
