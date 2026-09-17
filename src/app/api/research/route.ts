import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { runResearch } from "@/lib/miraje/research-engine";

export const dynamic = "force-dynamic";

export async function GET() {
  const items = await db.research.findMany({ orderBy: { updatedAt: "desc" } });
  return NextResponse.json(items);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const query = (body?.query as string | undefined)?.trim();
  const depth = ["quick", "standard", "deep"].includes(body?.depth) ? body.depth : "standard";

  if (!query) return NextResponse.json({ error: "query is required" }, { status: 400 });

  const research = await db.research.create({
    data: { query, depth, status: "running", progress: "Planning…" },
  });

  // Fire-and-forget background job (single node process keeps it alive).
  void runResearch(research.id, query, depth).catch(async (err) => {
    await db.research
      .update({
        where: { id: research.id },
        data: {
          status: "error",
          progress: err instanceof Error ? err.message.slice(0, 300) : "Unknown error",
        },
      })
      .catch(() => {});
  });

  return NextResponse.json(research, { status: 201 });
}
