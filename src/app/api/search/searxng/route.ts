import { NextRequest, NextResponse } from "next/server";
import { installSearxng, probeSearxng, searxngStatus, uninstallSearxng, type InstallStage } from "@/lib/miraje/searxng";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** GET — everything the Settings panel needs to render the managed card. */
export async function GET() {
  try {
    const status = await searxngStatus();
    return NextResponse.json(status);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Status check failed" },
      { status: 500 }
    );
  }
}

/**
 * POST { action: "install" }  → NDJSON progress stream, one JSON object per
 *                               line: {stage,message} … {ok:true,url} / {ok:false,error}
 * POST { action: "uninstall" } → { ok, message }
 * POST { action: "test", url } → { ok, count, error? } — probe an instance URL.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = typeof body.action === "string" ? body.action : "";

  if (action === "test") {
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url) return NextResponse.json({ ok: false, count: 0, error: "URL is required" }, { status: 400 });
    const probe = await probeSearxng(url, 8000);
    return NextResponse.json(probe);
  }

  if (action === "uninstall") {
    try {
      const result = await uninstallSearxng();
      return NextResponse.json({ ok: true, ...result });
    } catch (err) {
      return NextResponse.json(
        { ok: false, message: err instanceof Error ? err.message : "Uninstall failed" },
        { status: 400 }
      );
    }
  }

  if (action === "install") {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const line = (obj: Record<string, unknown>) => {
          try {
            controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
          } catch {
            /* client gone */
          }
        };
        try {
          const result = await installSearxng(
            (stage: InstallStage, message: string) => line({ stage, message }),
            (message: string) => line({ log: message })
          );
          line({ ok: true, stage: "done" as InstallStage, url: result.url });
        } catch (err) {
          line({
            ok: false,
            stage: "error" as InstallStage,
            error: err instanceof Error ? err.message : "Install failed",
          });
        } finally {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
      },
    });
  }

  return NextResponse.json({ error: "Unknown action — use install | uninstall | test" }, { status: 400 });
}
