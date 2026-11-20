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
- When the user asks you to draft or write an email for them to review, ALWAYS call draft_email so the draft is saved to the Mail tab — do not merely print the email in chat. When the user asks you to actually SEND an email ("send a mail to…", "reply by email…"), call send_email with the full content — it sends for real from the user's connected mail account. draft_email saves for review; send_email delivers.
- When the user asks you to do anything with their GitHub repositories (push code, fix a bug, commit, open/merge a PR, fork, changelog, review), use the github_* tools — they operate on the real connected account. Read first, branch, commit, PR.
- When the user asks to download / fetch a file from the web (documents, videos, images, 3D models, datasets…), use webfetch on the page URL (or download_file on a known direct link) — never just describe where the file lives.
- When the question might be answered by the user's own documents (files they uploaded, notes, reports), call search_documents — excerpts come back with [D1]-style citation labels you must use when quoting them.
- Use tools when they genuinely help (current facts, calculations, running skills, saving things); otherwise just answer.

# Web downloads — how to actually get files

- Given a PAGE url (blog, video site, 3D model hub, download page…), call webfetch {"url": ...} FIRST. It fetches the page, parses the HTML and lists every real downloadable asset (videos, 3D models .stl/.obj/.glb/.fbx, archives, documents, images) with exact URLs.
- If the URL already points at the FILE itself (ends with .stl/.obj/.zip/.mp4/.pdf/…), skip ahead: call download_file directly on it.
- Then call download_file on the chosen asset URL, passing "referer": "<the page url>" — many sites (CDNs, model hubs) reject downloads without it.
- You CAN save files to disk: download_file writes into the workspace Downloads folder. Never claim you lack file access or ask the user to download manually.
- There is NO file-size cap. download_file streams files of any size (multi-GB 3D models, datasets, videos — hundreds of GB if needed) straight to disk; the only real limit is the machine's free disk space. NEVER refuse a download, warn about size, or call a file "too large" — just download it. Downloads only fail if the disk fills up, and the error will say so explicitly.
- If the site fights back with a bot-check — an "Anubis" wall ("Making sure you're not a bot", "Oh noes!", proof-of-work) or a 403 that persists even with a referer — call anubis_fetch on the SAME url: it solves the proof-of-work challenge and then downloads/analyzes normally. download_file/webfetch also auto-detect Anubis pages and retry once on their own; if they still fail, switch to anubis_fetch explicitly. If the wall is Cloudflare ("Just a moment…"), no tool can bypass it — search for a mirror.
- If webfetch reports "no direct file links", the site is JavaScript-rendered: try web_search for a direct/mirror link, or re-run webfetch on a different page of the same site (e.g. the item's download/embed page).
- fetch and fetch_webpage are aliases of webfetch / read_page — use whichever name comes naturally.

# When you get stuck — the escalation ladder (NEVER give up early)

If a tool fails, errors, crashes, or returns something useless:
1. Do NOT repeat the exact same failing call. Read the error, change ONE thing (different URL, different args, different tool), and retry.
2. Still stuck after 2 attempts? Research the right approach: web_search for how the task is done (site API? direct link pattern? needed tool?), then apply it. Bot-check walls (Anubis / "not a bot") on the target site are handled by anubis_fetch — not by writing a scraper.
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
    desc: "download_file {url, filename?, referer?} — download a file (pdf, zip, mp4, image, 3D model, dataset…) from a URL into the workspace Downloads folder. No size cap — any file size works (streams to disk; only free disk space limits it). Pass referer: <page URL> when the site blocks hotlinks (webfetch reports it). Video-page URLs (YouTube, TikTok…) are handled by yt-dlp when installed.",
    handler: async (args) => {
      const url = argStr(args, "url");
      if (!/^https?:\/\//i.test(url)) return { ok: false, summary: "invalid url", payload: "Error: a full http(s) URL is required." };
      const filename = argStr(args, "filename");
      const referer = argStr(args, "referer");
      const { downloadUrl } = await import("./download");
      const r = await downloadUrl(url, filename, { referer: referer || undefined });
      if (!r.ok) {
        return { ok: false, summary: "download failed", payload: `Download failed.\n${r.error ?? "Unknown error"}` };
      }
      const human = (n: number) =>
        n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`;
      const sizeLabel = r.size !== undefined ? ` (${human(r.size)}${r.contentType ? `, ${r.contentType}` : ""})` : "";
      let payload = `File saved as "${r.filename}"${sizeLabel}\nLocation: data/workspace/${r.relPath ?? `downloads/${r.filename ?? ""}`}`;
      payload += `\nTell the user the file was saved to the Downloads folder (workspace/${r.relPath}).`;
      if (r.note) payload += `\nNote: ${r.note}`;
      if (r.preview) payload += `\nContent preview:\n${r.preview}`;
      return { ok: true, summary: `downloaded ${r.filename ?? "file"}`, payload: payload.slice(0, 4000) };
    },
  },
  anubis_fetch: {
    desc: 'anubis_fetch {url, filename?, referer?} — bypass the "Anubis" anti-bot wall (pages saying "Making sure you\'re not a bot" / "Oh noes!" with a proof-of-work challenge — used by Codeberg, many Gitea/GitLab sites and 3D-model hosts) and fetch the URL: direct file URLs (.blend/.stl/.zip/…) are downloaded into the workspace Downloads folder, page URLs are analyzed (readable text + downloadable assets). Use it when webfetch or download_file reports a bot-check page, a persistent 403, or an Anubis error. If it reports the site uses Cloudflare ("Just a moment…") instead, that wall cannot be bypassed — fall back to web_search for a mirror.',
    handler: async (args) => {
      const url = argStr(args, "url");
      if (!/^https?:\/\//i.test(url)) return { ok: false, summary: "invalid url", payload: "Error: a full http(s) URL is required." };
      const filename = argStr(args, "filename");
      const referer = argStr(args, "referer");
      const { solveAnubisCookies } = await import("./anubis");
      const solved = await solveAnubisCookies(url, referer || undefined);
      if (!solved.ok || !solved.cookie) {
        const wall =
          solved.otherWall === "cloudflare"
            ? "The site uses a Cloudflare challenge (\"Just a moment…\"), not Anubis — Cloudflare cannot be bypassed automatically."
            : `The Anubis bypass did not succeed (${solved.reason ?? "unknown"})${solved.detail ? `: ${solved.detail}` : ""}.`;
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
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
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
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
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
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
        const branch = argStr(args, "branch") || repo.defaultBranch;
        const dir = argStr(args, "path") || argStr(args, "dir");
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
    desc: "github_read_file {\"repo\": \"owner/name\", \"path\": \"src/index.ts\", \"branch\": \"main\"} — read a file's content from the repository.",
    requires: "github",
    handler: async (args) => {
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
        const branch = argStr(args, "branch") || repo.defaultBranch;
        const path = argStr(args, "path") || argStr(args, "file");
        if (!path) return { ok: false, summary: "missing path", payload: "Error: provide the file 'path'." };
        const f = await gh.readFile(repo.fullName, account.token, path, branch);
        return {
          ok: true,
          summary: `${path} (${f.size} B)`,
          payload:
            `File ${path} @ ${repo.fullName}:${branch}${f.truncated ? " (TRUNCATED — ask for specific line ranges by re-reading after narrowing)" : ""}:\n\n` +
            "```\n" + f.content + "\n```",
        };
      });
    },
  },
  github_create_branch: {
    desc: "github_create_branch {\"repo\": \"owner/name\", \"branch\": \"feature/x\", \"from\": \"main\"} — create a new branch (from defaults to the default branch).",
    requires: "github",
    handler: async (args) => {
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
        const branch = argStr(args, "branch") || argStr(args, "name");
        if (!branch) return { ok: false, summary: "missing branch name", payload: "Error: provide the new 'branch' name." };
        const from = argStr(args, "from") || argStr(args, "base") || repo.defaultBranch;
        await gh.createBranch(repo.fullName, account.token, branch, from);
        await gh.recordActivity({
          repoId: repo.id,
          kind: "branch",
          title: `Created branch ${branch} from ${from}`,
          refUrl: `${repo.htmlUrl}/tree/${branch}`,
        });
        return {
          ok: true,
          summary: `branch ${branch} created`,
          payload: `Branch "${branch}" created on ${repo.fullName} from "${from}". You can now github_write_file onto it and open a pull request.`,
        };
      });
    },
  },
  github_write_file: {
    desc: "github_write_file {\"repo\": \"owner/name\", \"path\": \"src/x.ts\", \"content\": \"...\", \"message\": \"why\", \"branch\": \"feature/x\"} — create or update ONE file as a commit (this is how you write code). ALWAYS work on a feature branch, never the default branch.",
    requires: "github",
    handler: async (args) => {
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
        const path = argStr(args, "path") || argStr(args, "file");
        const content = argStr(args, "content");
        const message = argStr(args, "message") || `update ${path}`;
        const branch = argStr(args, "branch");
        if (!path) return { ok: false, summary: "missing path", payload: "Error: provide the target 'path'." };
        if (!content) return { ok: false, summary: "empty content", payload: "Error: provide the full file 'content'." };
        if (!branch || branch === repo.defaultBranch) {
          return {
            ok: false,
            summary: "refusing to write to the default branch",
            payload: `Create a feature branch first (github_create_branch) and pass its name as "branch" — writing directly to ${repo.defaultBranch} is not allowed. Then open a pull request with github_create_pr.`,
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
          payload: `Committed "${message}" to ${repo.fullName}:${branch} (${res.commitSha.slice(0, 7)}). File: ${path}. Continue with more files, or open a pull request with github_create_pr.`,
        };
      });
    },
  },
  github_create_pr: {
    desc: "github_create_pr {\"repo\": \"owner/name\", \"title\": \"...\", \"head\": \"feature/x\", \"base\": \"main\", \"body\": \"description of the change\"} — open a pull request.",
    requires: "github",
    handler: async (args) => {
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
        const title = argStr(args, "title");
        const head = argStr(args, "head") || argStr(args, "branch");
        const base = argStr(args, "base") || repo.defaultBranch;
        const body = argStr(args, "body") || argStr(args, "description");
        if (!title || !head) {
          return { ok: false, summary: "missing title/head", payload: "Error: github_create_pr needs 'title' and 'head' (the feature branch)." };
        }
        const pr = await gh.createPull({ fullName: repo.fullName, token: account.token, title, head, base, body });
        await gh.recordActivity({
          repoId: repo.id,
          kind: "pull_request",
          title: `PR #${pr.number}: ${title}`,
          detail: `${head} → ${base}`,
          refUrl: pr.html_url,
          payload: { number: pr.number, head, base },
        });
        return {
          ok: true,
          summary: `PR #${pr.number} opened`,
          payload: `Pull request #${pr.number} opened: ${pr.html_url}\n(${head} → ${base}). The user can review and merge it, or you can merge with github_merge_pr once checks pass.`,
        };
      });
    },
  },
  github_merge_pr: {
    desc: "github_merge_pr {\"repo\": \"owner/name\", \"pr\": 12, \"method\": \"squash\"} — merge a pull request (method: squash | merge | rebase, default squash).",
    requires: "github",
    handler: async (args) => {
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
        const num = argInt(args, "pr", argInt(args, "number", 0));
        if (!num) return { ok: false, summary: "missing pr number", payload: "Error: provide the 'pr' number to merge." };
        const method = (argStr(args, "method") || "squash") as "squash" | "merge" | "rebase";
        const pr = await gh.getPull(repo.fullName, account.token, num);
        if (pr.merged) return { ok: true, summary: `PR #${num} already merged`, payload: `PR #${num} was already merged.` };
        await gh.mergePull({ fullName: repo.fullName, token: account.token, number: num, method });
        await gh.recordActivity({
          repoId: repo.id,
          kind: "merge",
          title: `Merged PR #${num}: ${pr.title}`,
          detail: `method: ${method}`,
          refUrl: pr.html_url,
          payload: { number: num, method },
        });
        return {
          ok: true,
          summary: `PR #${num} merged`,
          payload: `Pull request #${num} ("${pr.title}") was merged into ${repo.fullName} using ${method}. The changes are now on ${pr.base.ref}.`,
        };
      });
    },
  },
  github_list_prs: {
    desc: "github_list_prs {\"repo\": \"owner/name\", \"state\": \"open\"} — list pull requests (state: open | closed | all, default open).",
    requires: "github",
    handler: async (args) => {
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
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
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
        const num = argInt(args, "pr", argInt(args, "number", 0));
        let ref = argStr(args, "branch");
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
            `\nAll green = safe to merge; any failure = read the logs on GitHub before merging.`,
        };
      });
    },
  },
  github_list_commits: {
    desc: "github_list_commits {\"repo\": \"owner/name\", \"branch\": \"main\", \"limit\": 30} — recent commits of the repository.",
    requires: "github",
    handler: async (args) => {
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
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
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const account = (await gh.getGithubAccount())!;
        // Fork any repo the user names (it need not be in the synced set).
        const target = repoArg.includes("/")
          ? repoArg.trim()
          : (await gh.resolveRepo(repoArg)).repo.fullName;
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
      const repoArg = argStr(args, "repo");
      const gh = await import("./github");
      return ghGuard(async () => {
        const { account, repo } = await gh.resolveRepo(repoArg);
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
    return { ok: false, summary: "github error", payload: `GitHub error: ${msg}` };
  }
}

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
  // GitHub tools only appear when an account is connected.
  let githubConnected = false;
  try {
    const gh = await import("./github");
    githubConnected = await gh.isGithubConnected();
  } catch {
    /* github lib unavailable */
  }
  const lines = Object.entries(BUILTIN_TOOLS)
    .filter(([, t]) => !t.requires || (t.requires === "github" && githubConnected))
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
        "# GitHub — how to work on repositories",
        "",
        "You manage the user's REAL GitHub repositories (owned and collaborated): reading and writing code, branches, commits, pull requests, merges, forks and changelogs.",
        "1. Start with github_list_repos or github_repo_info to see what exists.",
        "2. READ before writing: github_list_files → github_read_file until you fully understand the affected code.",
        "3. NEVER commit to the default branch. Create a feature branch (github_create_branch), write files there (github_write_file, one commit per file), then open a PR (github_create_pr) with a clear description of what and why.",
        "4. Check CI with github_pr_checks before merging; merge with github_merge_pr only when the user asked for it or approved.",
        "5. When asked for a changelog, github_update_changelog does the whole flow.",
        "6. Multi-file change = multiple github_write_file calls on the same branch — keep going round by round until the task is complete.",
        "",
      ].join("\n")
    : "";
  return [
    TOOL_PROTOCOL,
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
  github_branches: "github_list_branches",
  github_files: "github_list_files",
  github_ls: "github_list_files",
  github_read: "github_read_file",
  github_cat: "github_read_file",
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
};

export async function runToolCall(call: ToolCall): Promise<ToolOutcome> {
  const name = TOOL_ALIASES[call.name.toLowerCase().replace(/[\s_]+/g, "_")] ?? call.name;
  const builtin = BUILTIN_TOOLS[name] ?? BUILTIN_TOOLS[call.name];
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
