import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { sessionUsage, detectContext, CHARS_PER_TOKEN, formatTokens } from "@/lib/miraje/context";
import { getProviderSettings, listProviderProfiles, activeProviderProfileId } from "@/lib/miraje/providers";
import { normalizeChatEffort } from "@/lib/miraje/agent-config";

export const dynamic = "force-dynamic";

/**
 * GET /api/chat/sessions/[id]/context — the session's "context" panel:
 * provider + model, the model's context window and where that number comes
 * from, how much of it the conversation uses, the token accounting
 * (input / output / reasoning / cache), message counts and cost.
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await db.chatSession.findUnique({
    where: { id },
    select: { id: true, title: true, createdAt: true, updatedAt: true, model: true, effort: true },
  });
  if (!session) return NextResponse.json({ error: "Session not found" }, { status: 404 });
  const [usage, provider, profiles, activeId, counts] = await Promise.all([
    sessionUsage(id),
    getProviderSettings(),
    listProviderProfiles().catch(() => []),
    activeProviderProfileId().catch(() => ""),
    db.message.groupBy({ by: ["role"], where: { sessionId: id }, _count: { _all: true } }).catch(() => []),
  ]);
  const contextInfo = await detectContext({
    mode: provider.mode,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    model: provider.model,
    contextSize: provider.contextSize,
  }).catch(() => null);
  const tokens = contextInfo?.tokens || 131_072;
  // Context used at rest: the last measured prompt, else the conversation's size.
  let used = usage.lastPromptTokens;
  if (!used) {
    const msgs = await db.message.findMany({ where: { sessionId: id }, select: { content: true } }).catch(() => []);
    used = Math.round(msgs.reduce((n, m) => n + m.content.length, 0) / CHARS_PER_TOKEN);
  }
  const providerName =
    profiles.find((p) => p.id === activeId)?.name ??
    (provider.mode === "local"
      ? "Local GGUF"
      : provider.baseUrl.replace(/^https?:\/\//, "").split("/")[0] || "Not configured");
  const roleCount = (role: string) => counts.find((c) => c.role === role)?._count._all ?? 0;
  return NextResponse.json({
    session: {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt.toISOString(),
      updatedAt: session.updatedAt.toISOString(),
      model: session.model,
      effort: normalizeChatEffort(session.effort),
    },
    provider: {
      mode: provider.mode,
      name: providerName,
      baseUrl: provider.baseUrl,
      model: provider.mode === "local" ? provider.localFile || provider.model : provider.model || session.model,
      maxTokens: provider.maxTokens,
    },
    context: {
      tokens,
      label: formatTokens(tokens),
      source: contextInfo?.source ?? "default",
      note: contextInfo?.note ?? "",
      learned: Boolean(contextInfo?.learned),
    },
    usage: {
      ...usage,
      used,
      usedPct: Math.min(100, Math.round((used / tokens) * 100)),
    },
    messages: { user: roleCount("user"), assistant: roleCount("assistant"), total: roleCount("user") + roleCount("assistant") },
  });
}
