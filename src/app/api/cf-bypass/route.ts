import { NextRequest, NextResponse } from "next/server";
import {
  bypassStatus,
  listManualClearances,
  addManualClearance,
  deleteManualClearance,
} from "@/lib/miraje/cloudflare";

export const dynamic = "force-dynamic";

/**
 * Cloudflare bypass control panel: solver status, solve stats and the
 * manual clearance store (cf_clearance cookies the user pasted after
 * opening a walled site once in their normal browser).
 */
export async function GET() {
  const status = await bypassStatus();
  const manual = await listManualClearances();
  return NextResponse.json({
    ...status,
    manual: manual.map((e) => ({
      origin: e.origin,
      host: (() => {
        try {
          return new URL(e.origin).hostname;
        } catch {
          return e.origin;
        }
      })(),
      cookiePreview: `${e.cookie.slice(0, 28)}…`,
      ua: e.ua,
      savedAt: e.savedAt,
      ageMin: Math.max(0, Math.round((Date.now() - e.savedAt) / 60000)),
    })),
  });
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = String(body.action ?? "add");
  if (action === "delete") {
    const origin = String(body.origin ?? "");
    if (!origin) return NextResponse.json({ ok: false, error: "origin is required" }, { status: 400 });
    await deleteManualClearance(origin);
    return NextResponse.json({ ok: true });
  }
  const origin = String(body.origin ?? "");
  const cookie = String(body.cookie ?? "");
  const ua = String(body.ua ?? "");
  const result = await addManualClearance(origin, cookie, ua);
  if (!result.ok) return NextResponse.json({ ok: false, error: result.error }, { status: 400 });
  return NextResponse.json({ ok: true });
}
