import { NextRequest } from "next/server";
import fs from "node:fs";
import { safeResolve, mimeOf, toRel } from "@/lib/miraje/explore";

export const dynamic = "force-dynamic";

/**
 * GET ?path= — serve a workspace file's raw bytes.
 *
 * Powers the Explore previews: images (<img>), videos (<video> — with HTTP
 * Range support so seeking works), audio, PDFs (embedded viewer) and text
 * downloads. Paths are contained to the workspace root by safeResolve().
 */
export async function GET(req: NextRequest) {
  const rel = req.nextUrl.searchParams.get("path") ?? "";
  const download = req.nextUrl.searchParams.get("download") === "1";
  let abs: string;
  try {
    abs = safeResolve(rel);
  } catch {
    return new Response("Invalid path", { status: 400 });
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return new Response("Not found", { status: 404 });
  }

  const stat = fs.statSync(abs);
  const type = mimeOf(abs);
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=60",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${encodeURIComponent(
      rel.split("/").pop() ?? "file"
    )}"`,
  };

  // Range requests → 206 partial content (video/audio seeking).
  const range = req.headers.get("range");
  if (range) {
    const m = range.match(/bytes=(\d*)-(\d*)/);
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
      if (start <= end && start < stat.size) {
        const len = end - start + 1;
        const stream = fs.createReadStream(abs, { start, end });
        return new Response(stream as unknown as ReadableStream, {
          status: 206,
          headers: {
            ...headers,
            "Content-Range": `bytes ${start}-${end}/${stat.size}`,
            "Content-Length": String(len),
          },
        });
      }
    }
  }

  headers["Content-Length"] = String(stat.size);
  const stream = fs.createReadStream(abs);
  return new Response(stream as unknown as ReadableStream, { status: 200, headers });
}

/** DELETE ?path= is handled by /api/explore — this route is read-only. */
export async function HEAD(req: NextRequest) {
  const rel = req.nextUrl.searchParams.get("path") ?? "";
  try {
    const abs = safeResolve(rel);
    const ok = fs.existsSync(abs) && fs.statSync(abs).isFile();
    return new Response(null, { status: ok ? 200 : 404, headers: { "X-Path": toRel(abs) } });
  } catch {
    return new Response(null, { status: 400 });
  }
}
