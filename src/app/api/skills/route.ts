import { NextRequest, NextResponse } from "next/server";
import { scanSkills } from "@/lib/miraje/skills";
import { ensureWorkspace, skillsDir } from "@/lib/miraje/workspace";
import { localRuntimeStatus, listLocalModels } from "@/lib/miraje/providers";
import fs from "node:fs";
import path from "node:path";

export const dynamic = "force-dynamic";

export async function GET() {
  ensureWorkspace();
  const skills = await scanSkills();
  let workspacePath = skillsDir();
  try {
    workspacePath = fs.realpathSync(skillsDir());
  } catch {
    /* keep computed path */
  }
  const [runtime, models] = await Promise.all([localRuntimeStatus(), listLocalModels()]);
  return NextResponse.json({
    skills,
    workspacePath,
    runtime: { available: runtime.available, gpu: runtime.gpu, loaded: runtime.loaded, models: models.length },
  });
}

/** Manual skill creation from the UI. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const name = (body?.name as string | undefined)?.trim();
  const description = (body?.description as string | undefined)?.trim() ?? "";
  const instructions = (body?.instructions as string | undefined) ?? "";
  const toolLanguage = body?.toolLanguage as string | undefined; // optional starter script
  if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });

  ensureWorkspace();
  const slug = name.toLowerCase().replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 48);
  if (!slug) return NextResponse.json({ error: "invalid name" }, { status: 400 });
  const dir = path.join(skillsDir(), slug);
  if (fs.existsSync(dir)) return NextResponse.json({ error: "A skill with this name already exists" }, { status: 409 });

  fs.mkdirSync(dir, { recursive: true });
  const doc =
    (description || instructions ? "---\n" : "") +
    (description ? `name: ${name}\ndescription: ${description}\n---\n\n` : "") +
    (instructions || description || name);
  fs.writeFileSync(path.join(dir, "skill.md"), doc, "utf-8");

  if (toolLanguage && ["python", "node", "shell"].includes(toolLanguage)) {
    const stubs: Record<string, [string, string]> = {
      python: ["tool.py", '#!/usr/bin/env python3\nimport json, sys\n\nargs = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}\n# text piped to stdin is available via input()\ninput_text = sys.stdin.read()\n\n# TODO: implement the skill\nprint(json.dumps({"ok": True, "args": args}))\n'],
      node: ["tool.js", '// args arrive as JSON in argv[2]; stdin text on process.stdin\nconst args = JSON.parse(process.argv[2] || "{}");\n\n// TODO: implement the skill\nconsole.log(JSON.stringify({ ok: true, args }));\n'],
      shell: ["tool.sh", '#!/usr/bin/env bash\n# args JSON arrive as $1\nexit 0\n'],
    };
    const [fileName, content] = stubs[toolLanguage];
    fs.writeFileSync(path.join(dir, fileName), content, "utf-8");
    if (toolLanguage === "shell") fs.chmodSync(path.join(dir, fileName), 0o755);
  }

  const skills = await scanSkills();
  const created = skills.find((s) => s.id === slug) ?? null;
  return NextResponse.json({ ok: true, skill: created });
}
