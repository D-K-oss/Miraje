import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import fs from "fs";
import { resolveStoredPath } from "@/lib/miraje/workspace";

export const dynamic = "force-dynamic";

/** GET returns the image binary for a gallery item. */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  // ids are cuid-like: restrict charset to avoid traversal
  if (!/^[a-z0-9]+$/i.test(id)) {
    return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  }
  const item = await db.galleryImage.findUnique({ where: { id } });
  if (!item || !item.path) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const file = resolveStoredPath(item.path);
  if (!fs.existsSync(file)) return NextResponse.json({ error: "File missing" }, { status: 404 });
  const buf = fs.readFileSync(file);
  return new Response(buf, {
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const data: Record<string, unknown> = {};
  if (typeof body.favorite === "boolean") data.favorite = body.favorite;
  const item = await db.galleryImage.update({ where: { id }, data });
  return NextResponse.json(item);
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const item = await db.galleryImage.findUnique({ where: { id } });
  if (item?.path) {
    const file = resolveStoredPath(item.path);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  await db.galleryImage.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
