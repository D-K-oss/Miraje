import { NextRequest, NextResponse } from "next/server";
import {
  updateProviderProfile,
  deleteProviderProfile,
  activateProviderProfile,
} from "@/lib/miraje/providers";

export const dynamic = "force-dynamic";

/** Update a saved engine. An empty/missing apiKey keeps the stored one. */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }
  const b = body as Record<string, unknown>;
  try {
    const updated = await updateProviderProfile(id, {
      name: typeof b.name === "string" ? b.name : undefined,
      baseUrl: typeof b.baseUrl === "string" ? b.baseUrl : undefined,
      apiKey: typeof b.apiKey === "string" && b.apiKey !== "" ? b.apiKey : undefined,
      model: typeof b.model === "string" ? b.model : undefined,
      maxTokens: typeof b.maxTokens === "number" ? b.maxTokens : undefined,
      contextTokens: typeof b.contextTokens === "number" ? b.contextTokens : undefined,
    });
    if (b.activate) await activateProviderProfile(id);
    return NextResponse.json({ provider: updated });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not update the engine" },
      { status: 400 }
    );
  }
}

/** Delete a saved engine. */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  try {
    await deleteProviderProfile(id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not delete the engine" },
      { status: 400 }
    );
  }
}
