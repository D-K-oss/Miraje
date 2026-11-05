import { NextRequest, NextResponse } from "next/server";
import { getSearchConfig, searchWeb, type SearchConfig } from "@/lib/miraje/search";

export const dynamic = "force-dynamic";

/**
 * POST { q?, engine?, mcpUrl?, mcpToken?, mcpTool? }
 * Runs one search against the configured engine (body fields win) so Settings
 * can verify an engine works before saving/relying on it.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

  const saved = await getSearchConfig();
  const override: Partial<SearchConfig> = {};
  if (str(body.mcpUrl)) override.mcpUrl = str(body.mcpUrl);
  if (str(body.mcpToken)) override.mcpToken = str(body.mcpToken);
  if (str(body.mcpTool)) override.mcpTool = str(body.mcpTool);

  const q = str(body.q) || "latest artificial intelligence news";
  const { results, engine, fellBack, error } = await searchWeb(q, 5, str(body.engine) || undefined, override);

  return NextResponse.json({
    ok: results.length > 0,
    engine,
    fellBack,
    count: results.length,
    titles: results.slice(0, 5).map((r) => r.title),
    ...(error ? { error } : {}),
  });
}
