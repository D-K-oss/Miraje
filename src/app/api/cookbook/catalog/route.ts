import { NextRequest, NextResponse } from "next/server";
import { catalogSection, catalogSearch } from "@/lib/miraje/catalog";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Model catalog for the Cookbook browse tabs:
 *   section=compatible | new     → curated HuggingFace queries
 *   section=search&q=…           → free-text across all kinds
 *   kind=all|chat|vision|text-to-image|image-to-image|image|audio
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const section = sp.get("section") === "new" ? "new" : sp.get("section") === "search" ? "search" : "compatible";
  const kind = sp.get("kind") ?? "all";
  const q = sp.get("q")?.trim() ?? "";
  const limit = Math.min(48, Math.max(6, Number(sp.get("limit")) || 24));

  try {
    const models =
      section === "search"
        ? await catalogSearch(q, kind, Math.min(limit, 24))
        : await catalogSection(section, kind, limit);
    return NextResponse.json({ section, kind, models, fetchedAt: new Date().toISOString() });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Catalog lookup failed" },
      { status: 502 }
    );
  }
}
