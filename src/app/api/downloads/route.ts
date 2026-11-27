import { NextResponse } from "next/server";
import { listDownloads, DOWNLOAD_LIMITS } from "@/lib/miraje/download";

export const dynamic = "force-dynamic";

/**
 * GET — live download progress snapshot.
 * The chat UI polls this while a download_file tool (or any agent download)
 * is running: cards show preview image, progress bar, speed and status.
 */
export async function GET() {
  const downloads = listDownloads().map((d) => ({
    id: d.id,
    url: d.url,
    host: d.host,
    filename: d.filename,
    received: d.received,
    total: d.total,
    status: d.status,
    via: d.via,
    speed: d.speed,
    startedAt: d.startedAt,
    updatedAt: d.updatedAt,
    error: d.error,
    sessionId: d.sessionId,
    hasPreview: Boolean(d.preview),
  }));
  return NextResponse.json({
    downloads,
    running: downloads.some((d) => d.status === "running"),
    limits: { maxBytes: DOWNLOAD_LIMITS.maxBytes, unlimited: DOWNLOAD_LIMITS.unlimited },
  });
}
