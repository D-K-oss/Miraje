import { NextResponse } from "next/server";
import { liveScreenshot } from "@/lib/miraje/remote-browser";

export const dynamic = "force-dynamic";

/** The current page of the live browser as a JPEG screenshot. The client
 *  polls this while the Browser section is open; switching sections stops
 *  the polls and the idle reaper closes the browser on its own. */
export async function GET() {
  const { buf, version } = await liveScreenshot();
  if (!buf) {
    return NextResponse.json(
      { error: "No live page — navigate somewhere first." },
      { status: 503 }
    );
  }
  return new NextResponse(new Uint8Array(buf), {
    status: 200,
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "no-store, max-age=0",
      "X-Miraje-Shot-Version": String(version),
    },
  });
}
