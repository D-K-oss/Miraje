import { NextRequest, NextResponse } from "next/server";
import {
  PersonaError,
  addCustomPersona,
  getAllPersonas,
  getDefaultPersonaId,
  setDefaultPersonaId,
} from "@/lib/miraje/personas";

export const dynamic = "force-dynamic";

function errorResponse(err: unknown) {
  const status = err instanceof PersonaError ? err.status : 500;
  const message = err instanceof Error ? err.message : "Unexpected error";
  return NextResponse.json({ error: message }, { status });
}

export async function GET() {
  const [personas, defaultId] = await Promise.all([getAllPersonas(), getDefaultPersonaId()]);
  return NextResponse.json({ personas, default: defaultId });
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const persona = await addCustomPersona({
      name: typeof body.name === "string" ? body.name : "",
      emoji: typeof body.emoji === "string" ? body.emoji : undefined,
      system: typeof body.system === "string" ? body.system : undefined,
    });
    return NextResponse.json({ persona }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PUT(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.default !== "string" || !body.default.trim()) {
    return NextResponse.json({ error: "A persona id is required" }, { status: 400 });
  }
  try {
    await setDefaultPersonaId(body.default.trim());
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}
