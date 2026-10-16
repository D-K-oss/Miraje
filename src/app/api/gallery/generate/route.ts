import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { galleryFilePath, getGalleryJob, latestGalleryJob, startGeneration } from "@/lib/miraje/sdengine";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** GET (no id) → the latest/running job; GET ?id= → that job. */
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  const job = id ? getGalleryJob(id) : latestGalleryJob();
  if (!job) return NextResponse.json({ job: null });
  return NextResponse.json({ job });
}

/** POST → start a generation (txt2img, or img2img with sourceId). */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));

  let sourcePath: string | null = null;
  if (body?.sourceId) {
    const src = await db.galleryImage.findUnique({ where: { id: String(body.sourceId) } });
    if (!src) return NextResponse.json({ error: "Reference image not found" }, { status: 404 });
    const p = galleryFilePath(src.path);
    if (!p) return NextResponse.json({ error: "Reference image file is missing" }, { status: 404 });
    sourcePath = p;
  }

  const started = startGeneration({
    modelFile: body?.model,
    prompt: body?.prompt,
    negative: body?.negative,
    width: body?.width,
    height: body?.height,
    steps: body?.steps,
    cfgScale: body?.cfgScale,
    sampler: body?.sampler,
    seed: body?.seed,
    strength: body?.strength,
    guidance: body?.guidance,
    sourcePath,
  });
  if ("error" in started) return NextResponse.json({ error: started.error }, { status: 400 });
  return NextResponse.json({ job: started.job }, { status: 202 });
}
