import { NextRequest, NextResponse } from "next/server";
import {
  liveBrowserStateWithTitle,
  browserNavigate,
  browserClick,
  browserType,
  browserPress,
  browserScroll,
  browserHistory,
  browserReload,
  browserHome,
  closeLiveBrowser,
  searchHomeUrl,
  type BrowserActionResult,
} from "@/lib/miraje/remote-browser";

export const dynamic = "force-dynamic";

/** Live state of the remote browser (page title included — the client
 *  status bar reads it on every poll). */
export async function GET() {
  const home = await searchHomeUrl().catch(() => "https://duckduckgo.com");
  return NextResponse.json({ state: await liveBrowserStateWithTitle(), home });
}

/**
 * Perform ONE browser action. Everything is bounded server-side; a wedged
 * page degrades to a `lastError` on the state, never a hanging request.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const action = typeof body?.action === "string" ? body.action : "";
  let result: BrowserActionResult;
  switch (action) {
    case "navigate":
      result = await browserNavigate(String(body.input ?? ""));
      break;
    case "click": {
      const x = Number(body.x);
      const y = Number(body.y);
      result = await browserClick(x, y);
      break;
    }
    case "type":
      result = await browserType(String(body.text ?? ""));
      break;
    case "press":
      result = await browserPress(String(body.key ?? "Enter"));
      break;
    case "scroll": {
      const dx = Math.max(-3_000, Math.min(3_000, Number(body.dx) || 0));
      const dy = Math.max(-3_000, Math.min(3_000, Number(body.dy) || 0));
      result = await browserScroll(dx, dy);
      break;
    }
    case "back":
      result = await browserHistory("back");
      break;
    case "forward":
      result = await browserHistory("forward");
      break;
    case "reload":
      result = await browserReload();
      break;
    case "home":
      result = await browserHome();
      break;
    case "close":
      await closeLiveBrowser("user");
      return NextResponse.json({ ok: true, state: await liveBrowserStateWithTitle() });
    default:
      return NextResponse.json({ error: `Unknown action: ${action || "(none)"}` }, { status: 400 });
  }
  return NextResponse.json({ ok: true, ...result });
}
