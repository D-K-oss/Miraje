import { NextRequest, NextResponse } from "next/server";
import { searchHuggingFace } from "@/lib/miraje/cookbook";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("q")?.trim() ?? "";
  if (!q) return NextResponse.json({ error: "q is required" }, { status: 400 });
  try {
    const models = await searchHuggingFace(q, 20);
    return NextResponse.json({ models });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "HuggingFace search failed" },
      { status: 502 }
    );
  }
}
