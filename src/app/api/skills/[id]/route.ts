import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { scanSkills } from "@/lib/miraje/skills";
import { skillBaseDir, skillsDir } from "@/lib/miraje/workspace";
import { runScript, mutateSkillState } from "@/lib/miraje/skills";

export const dynamic = "force-dynamic";

async function resolveSkill(id: string) {
  const skills = await scanSkills();
  const skill = skills.find((s) => s.id === id);
  return skill ?? null;
}

/** Full detail: instructions + file contents preview + optional script run. */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id: rawId } = await ctx.params;
  const id = decodeURIComponent(rawId);
  const skill = await resolveSkill(id);
  if (!skill) return NextResponse.json({ error: "Skill not found" }, { status: 404 });

  // Read file contents (capped) for the detail view.
  const readTree = (base: string, nodes: typeof skill.files, acc: Record<string, string>) => {
    for (const node of nodes) {
      const full = path.join(base, node.name);
      if (node.type === "dir") readTree(full, node.children ?? [], acc);
      else {
        try {
          const stat = fs.statSync(full);
          if (stat.size <= 64 * 1024) acc[node.name] = fs.readFileSync(full, "utf-8").slice(0, 20000);
        } catch {
          /* ignore */
        }
      }
    }
  };
  const fileContents: Record<string, string> = {};
  readTree(path.join(skillBaseDir(skill.id).base, skill.id), skill.files, fileContents);

  return NextResponse.json({ skill, fileContents });
}

/** Toggle enabled / edit instructions. */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id: rawId } = await ctx.params;
  const id = decodeURIComponent(rawId);
  const body = await req.json().catch(() => ({}));

  if (typeof body.enabled === "boolean") {
    await mutateSkillState((s) => {
      if (body.enabled) delete s.disabled[id];
      else s.disabled[id] = true;
    });
    return NextResponse.json({ ok: true });
  }

  if (typeof body.instructions === "string") {
    const dir = path.join(skillBaseDir(id).base, id);
    if (!fs.existsSync(dir)) return NextResponse.json({ error: "Skill folder not found" }, { status: 404 });
    // Case-insensitive doc lookup — Hermes packs conventionally use SKILL.md.
    const docName = fs.existsSync(dir) && fs.statSync(dir).isDirectory()
      ? fs.readdirSync(dir).find((n) => /^skill\.(md|txt)$/i.test(n))
      : undefined;
    if (!docName) return NextResponse.json({ error: "This skill has no editable skill.md / skill.txt" }, { status: 400 });
    fs.writeFileSync(path.join(dir, docName), body.instructions, "utf-8");
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: "Nothing to update" }, { status: 400 });
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id: rawId } = await ctx.params;
  const id = decodeURIComponent(rawId);
  const containment = skillBaseDir(id);
  const dir = path.join(containment.base, id);
  const resolved = path.resolve(dir);
  if (!resolved.startsWith(path.resolve(containment.root))) {
    return NextResponse.json({ error: "Invalid path" }, { status: 400 });
  }
  if (!fs.existsSync(resolved)) return NextResponse.json({ error: "Skill not found" }, { status: 404 });
  fs.rmSync(resolved, { recursive: true, force: true });
  await mutateSkillState((s) => {
    delete s.disabled[id];
    delete s.usage[id];
    delete s.auto[id];
  });
  return NextResponse.json({ ok: true });
}

/** Manual script execution from the Skills view. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id: rawId } = await ctx.params;
  const id = decodeURIComponent(rawId);
  const body = await req.json().catch(() => ({}));
  const skill = await resolveSkill(id);
  if (!skill) return NextResponse.json({ error: "Skill not found" }, { status: 404 });

  const toolName = typeof body.tool === "string" ? body.tool : skill.tools[0]?.name;
  const tool = skill.tools.find((t) => t.name === toolName);
  if (!tool) return NextResponse.json({ error: "This skill has no runnable tools" }, { status: 400 });

  let args: unknown = {};
  if (typeof body.args === "string" && body.args.trim()) {
    try {
      args = JSON.parse(body.args);
    } catch {
      return NextResponse.json({ error: "args must be valid JSON" }, { status: 400 });
    }
  } else if (body.args && typeof body.args === "object") {
    args = body.args;
  }
  const input = typeof body.input === "string" ? body.input : "";

  const result = await runScript(tool.path, args, input, 90000);
  return NextResponse.json(result);
}
