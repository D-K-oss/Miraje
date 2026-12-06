import { NextRequest, NextResponse } from "next/server";
import { startReplay, liveBrowserState } from "@/lib/miraje/remote-browser";
import { scanSkills } from "@/lib/miraje/skills";
import path from "node:path";
import fs from "node:fs";
import { skillsDir } from "@/lib/miraje/workspace";

export const dynamic = "force-dynamic";

/** Learned browser skills (recorded in the Browser section, replayable). */
export async function GET() {
  const skills = await scanSkills();
  const learned = skills.filter((s) => s.source === "learned");
  return NextResponse.json({
    skills: learned.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      usage: s.usage,
      updatedAt: s.updatedAt,
    })),
  });
}

/**
 * Replay a learned browser skill in the live browser. Returns immediately —
 * progress flows through the state poller (replay: {step, total}) and the
 * user watches it run live in the Browser section.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const id = typeof body?.id === "string" ? body.id : "";
  if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });

  // Validate: must be an existing skill with a recording.json on disk.
  const skills = await scanSkills();
  const skill = skills.find((s) => s.id === id || s.name.toLowerCase() === id.toLowerCase());
  if (!skill) return NextResponse.json({ error: `Skill "${id}" not found` }, { status: 404 });
  const hasRecording = (() => {
    try {
      return fs.existsSync(path.join(skillsDir(), skill.id, "recording.json"));
    } catch {
      return false;
    }
  })();
  if (!hasRecording) {
    return NextResponse.json(
      { error: `"${skill.name}" has no browser recording to replay (only skills recorded in the Browser section can run).` },
      { status: 400 }
    );
  }

  const started = await startReplay(skill.id);
  if (!started.ok) return NextResponse.json({ error: started.error }, { status: 409 });
  return NextResponse.json({ ok: true, started: true, state: liveBrowserState() });
}
