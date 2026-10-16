import { NextRequest, NextResponse } from "next/server";
import { catalogModelDetail } from "@/lib/miraje/catalog";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Weight files + quantized variants of one repo (shown when a model is selected). */
export async function GET(req: NextRequest) {
  const repo = req.nextUrl.searchParams.get("id")?.trim() ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return NextResponse.json({ error: "A repo id like author/model is required" }, { status: 400 });
  }
  try {
    const detail = await catalogModelDetail(repo);
    return NextResponse.json(detail);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not inspect this model" },
      { status: 502 }
    );
  }
}
