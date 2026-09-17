import { NextRequest, NextResponse } from "next/server";
import fsp from "node:fs/promises";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

/** Serve the raw uploaded file (inline previews for images / downloads). */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const att = await db.attachment.findUnique({ where: { id } });
  if (!att || !att.path) return NextResponse.json({ error: "not found" }, { status: 404 });
  try {
    const buf = await fsp.readFile(att.path);
    return new Response(new Uint8Array(buf), {
      headers: {
        "Content-Type": att.mime || "application/octet-stream",
        "Content-Length": String(buf.length),
        "Cache-Control": "private, max-age=3600",
        "Content-Disposition": `inline; filename="${encodeURIComponent(att.name)}"`,
      },
    });
  } catch {
    return NextResponse.json({ error: "file missing on disk" }, { status: 410 });
  }
}
