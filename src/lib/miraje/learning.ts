import { db } from "@/lib/db";
import { llmCompleteUnified } from "./providers";
import { mutateSkillState } from "./skills";
import fs from "node:fs";
import path from "node:path";
import { skillsDir, ensureWorkspace } from "./workspace";

/**
 * Passive learning — after selected chat turns, a lightweight background
 * LLM pass decides whether to:
 *   1. remember durable facts about the user (dedup-checked), and/or
 *   2. create a reusable skill (instructions + optional scripts) when the
 *      conversation revealed a repeated need that a skill could serve.
 * Everything runs fire-and-forget and never breaks the chat.
 */

interface LearningVerdict {
  facts?: Array<{ content: string; tags?: string }>;
  skill?: {
    name: string;
    description: string;
    instructions?: string;
    files?: Array<{ name: string; content: string }>;
  } | null;
}

function settingFlag(rows: Array<{ key: string; value: string }>, key: string, dflt: boolean): boolean {
  const row = rows.find((r) => r.key === key);
  if (!row) return dflt;
  return row.value !== "false" && row.value !== "0";
}

export async function learningEnabled(): Promise<boolean> {
  try {
    const rows = await db.setting.findMany({ where: { key: "learning.enabled" } });
    return settingFlag(rows, "learning.enabled", true);
  } catch {
    return true;
  }
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 48) || "learned-skill";
}

async function persistVerdict(verdict: LearningVerdict): Promise<string[]> {
  const actions: string[] = [];

  for (const fact of (verdict.facts ?? []).slice(0, 2)) {
    const content = (fact.content ?? "").trim();
    if (!content || content.length < 8) continue;
    // Dedup: skip if a stored fact already contains this text (or vice versa)
    const existing = await db.memoryFact.findMany({
      where: { source: "learned" },
      orderBy: { createdAt: "desc" },
      take: 60,
      select: { content: true },
    });
    const dup = existing.some(
      (e) =>
        e.content.toLowerCase().includes(content.toLowerCase()) ||
        content.toLowerCase().includes(e.content.toLowerCase())
    );
    if (dup) continue;
    await db.memoryFact.create({
      data: { content: content.slice(0, 300), tags: (fact.tags ?? "learned").slice(0, 120), source: "learned" },
    });
    actions.push(`memory: ${content.slice(0, 60)}`);
  }

  const idea = verdict.skill;
  if (idea && idea.name && idea.description) {
    const slug = slugify(idea.name);
    const dir = path.join(skillsDir(), "auto", slug);
    ensureWorkspace();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      const doc =
        `---\nname: ${idea.name.replace(/[^\w\s-]/g, "").slice(0, 60)}\ndescription: ${idea.description.replace(/[\r\n]+/g, " ").slice(0, 200)}\n---\n\n` +
        (idea.instructions || `Use this skill whenever the user needs: ${idea.description}`);
      fs.writeFileSync(path.join(dir, "skill.md"), doc, "utf-8");
      let files = 0;
      for (const f of (idea.files ?? []).slice(0, 4)) {
        const name = String(f?.name ?? "").replace(/[^\w.-]/g, "");
        const content = String(f?.content ?? "");
        if (!name || !content || content.length > 20000) continue;
        fs.writeFileSync(path.join(dir, name), content, "utf-8");
        files++;
      }
      await mutateSkillState((s) => {
        s.auto[`auto/${slug}`] = true;
      });
      actions.push(`skill: auto/${slug}${files ? ` (+${files} file${files > 1 ? "s" : ""})` : ""}`);
    }
  }
  return actions;
}

/**
 * Review one exchange in the background. Never throws.
 * When `failed` is true (user stopped it / the agent hit its round budget
 * still wanting tools), the pass is told to propose a skill that WOULD have
 * accomplished the request — so next time the agent succeeds instead of
 * giving up. This is how passive learning turns failures into capability.
 */
export async function learnFromExchange(
  userMsg: string,
  assistantMsg: string,
  opts: { failed?: boolean } = {}
): Promise<void> {
  try {
    if (!(await learningEnabled())) return;
    if (userMsg.length < 12) return;

    const failed = opts.failed === true;
    const system = failed
      ?
        "You are the memory/learning module of Miraje, a self-hosted AI workspace. " +
        "IMPORTANT: the assistant FAILED this task (it got stuck, ran out of tool rounds, or was stopped). " +
        "Your job is to make the NEXT attempt succeed. Reply with ONLY a JSON object (no markdown fences) of shape:\n" +
        '{"facts": [], "skill": {"name": "Short Name", "description": "one line", "instructions": "how to use it, including the exact approach that failed last time and what to do instead", "files": [{"name": "tool.py", "content": "<full working script>"}]}}\n' +
        "Design the skill to do the task end-to-end with a complete, runnable python or node script (correct file extension, no placeholders, no TODOs, handles the failure mode seen here — e.g. proper User-Agent/Referer headers for scraping, retries, output to stdout). " +
        "If the failure shows the user's durable preference/constraint instead, you may return one fact. Reply {} only if truly nothing is learnable. JSON only."
      :
        "You are the memory/learning module of Miraje, a self-hosted AI workspace. " +
        "Analyze the exchange and reply with ONLY a JSON object (no markdown fences) of shape:\n" +
        '{"facts": [{"content": "durable fact about the user or their preferences", "tags": "comma,separated"}], "skill": null}\n' +
        "or, when the exchange shows a concrete REPEATABLE need that a small tool or written procedure could serve (calculations, conversions, formatting, scraping, downloading files from sites, workflows, text processing...):\n" +
        '{"facts": [], "skill": {"name": "Short Name", "description": "one line", "instructions": "how to use it", "files": [{"name": "tool.py", "content": "<full working script>"}]}}\n' +
        "Rules: facts must be durable and useful later (name, preferences, projects, constraints) — NOT conversation details; " +
        "max 1 fact; omit facts entirely if none; skill files must be complete runnable scripts (python or node) with correct extensions, no placeholders; " +
        "if the script needs no code, use instructions only. Reply {} if nothing is worth keeping. JSON only.";

    const verdictText = await llmCompleteUnified(
      [
        { role: "system", content: system },
        { role: "user", content: `User: ${userMsg.slice(0, 2000)}\n\nAssistant: ${assistantMsg.slice(0, 3000)}` },
      ],
      { thinking: false, maxTokens: failed ? 1400 : 900 }
    );

    const cleaned = verdictText.replace(/```json|```/g, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end <= start) return;
    const verdict = JSON.parse(cleaned.slice(start, end + 1)) as LearningVerdict;
    const actions = await persistVerdict(verdict);
    if (actions.length) {
      await db.setting.upsert({
        where: { key: "learning.lastAction" },
        update: { value: `${new Date().toISOString()} — ${actions.join("; ")}`.slice(0, 400) },
        create: { key: "learning.lastAction", value: `${new Date().toISOString()} — ${actions.join("; ")}`.slice(0, 400) },
      });
    }
  } catch {
    /* learning is best-effort */
  }
}
