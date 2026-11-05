import { NextRequest, NextResponse } from "next/server";
import { startDownload, getJob, allJobs, cancelDownload } from "@/lib/miraje/cookbook";

export const dynamic = "force-dynamic";

/** Start a HuggingFace download — one file, or all shards of a checkpoint. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const repo = (body?.repo as string | undefined)?.trim();
  const file = (body?.file as string | undefined)?.trim();
  let files = Array.isArray(body?.files)
    ? (body.files as unknown[]).map((f) => String(f).trim()).filter(Boolean).slice(0, 24)
    : [];
  if (!files.length && file) files = [file];
  if (!repo || !files.length) return NextResponse.json({ error: "repo and file (or files) are required" }, { status: 400 });
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return NextResponse.json({ error: "invalid repo id" }, { status: 400 });
  if (!files.every((f) => f.length < 400 && !f.startsWith("/") && !f.includes(".."))) {
    return NextResponse.json({ error: "invalid file name" }, { status: 400 });
  }

  const active = allJobs().filter((j) => j.status === "downloading").length;
  if (active >= 3) return NextResponse.json({ error: "Too many active downloads (max 3)" }, { status: 429 });

  const job = startDownload(repo, files);
  return NextResponse.json({ job: publicJob(job) });
}

/** Poll one job (?id=) or all jobs. */
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  if (id) {
    const job = getJob(id);
    if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });
    return NextResponse.json({ job: publicJob(job) });
  }
  return NextResponse.json({ jobs: allJobs().map(publicJob) });
}

/** Cancel a download. */
export async function DELETE(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id query param is required" }, { status: 400 });
  const ok = cancelDownload(id);
  return NextResponse.json({ ok });
}

function publicJob(job: ReturnType<typeof startDownload>) {
  const { controller: _controller, destPath: _destPath, ...rest } = job;
  void _controller;
  void _destPath;
  return rest;
}
