import { NextRequest, NextResponse } from "next/server";

import { readScreenshot } from "@/lib/miraje/screenshot";

export const dynamic = "force-dynamic";

/**
 * GET /api/chat/screenshot?id=<hex> — the browser screenshot captured for a
 * web activity card (what the agent was looking at). Ids are content hashes
 * (validated `[a-f0-9]{8,64}`), never user paths — nothing outside the
 * screenshots folder can ever be served.
 */
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id") ?? "";
  const buf = readScreenshot(id);
  if (!buf) return new NextResponse("Not found", { status: 404 });
  return new NextResponse(new Uint8Array(buf), {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=86400, immutable",
    },
  });
}
