import { NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

/** List generated images, newest first. Generation happens via /api/gallery/generate. */
export async function GET() {
  const items = await db.galleryImage.findMany({ orderBy: { createdAt: "desc" } });
  return NextResponse.json(items);
}
