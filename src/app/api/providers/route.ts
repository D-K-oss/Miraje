import { NextRequest, NextResponse } from "next/server";
import {
  listProviderProfiles,
  createProviderProfile,
  activateProviderProfile,
  activeProviderProfileId,
  openaiListModels,
} from "@/lib/miraje/providers";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

/** Saved AI engines + which one is active. Keys are never returned. */
export async function GET() {
  const [profiles, activeId] = await Promise.all([listProviderProfiles(), activeProviderProfileId()]);
  // Model catalog for the active engine (best effort, powers the combobox).
  let activeModels: string[] = [];
  try {
    const key = (await db.setting.findUnique({ where: { key: "provider.openai.key" } }))?.value ?? "";
    const baseUrl = (await db.setting.findUnique({ where: { key: "provider.openai.baseUrl" } }))?.value ?? "";
    if (baseUrl) activeModels = await openaiListModels(baseUrl, key);
  } catch {
    /* catalog is optional */
  }
  return NextResponse.json({ providers: profiles, activeId, activeModels });
}

/** Create a saved engine. Body: { name, baseUrl, apiKey?, model?, maxTokens?, activate? } */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }
  const b = body as Record<string, unknown>;
  if (typeof b.name !== "string" || typeof b.baseUrl !== "string" || !b.baseUrl.trim()) {
    return NextResponse.json({ error: "name and baseUrl are required" }, { status: 400 });
  }
  try {
    const created = await createProviderProfile({
      name: b.name,
      baseUrl: b.baseUrl,
      apiKey: typeof b.apiKey === "string" && b.apiKey !== "" ? b.apiKey : undefined,
      model: typeof b.model === "string" ? b.model : undefined,
      maxTokens: typeof b.maxTokens === "number" ? b.maxTokens : undefined,
      contextTokens: typeof b.contextTokens === "number" ? b.contextTokens : undefined,
    });
    if (b.activate) await activateProviderProfile(created.id);
    return NextResponse.json({ provider: created });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not save the engine" },
      { status: 400 }
    );
  }
}

/** Activate a saved engine. Body: { id } */
export async function PUT(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const id = (body as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || !id) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }
  try {
    const p = await activateProviderProfile(id);
    return NextResponse.json({ provider: p });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not activate the engine" },
      { status: 400 }
    );
  }
}
