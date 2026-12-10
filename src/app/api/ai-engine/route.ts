import { NextRequest, NextResponse } from "next/server";
import {
  getProviderSettings,
  saveProviderSettings,
  openaiListModels,
  openaiComplete,
  DEFAULT_PROVIDER,
  listProviderProfiles,
  activeProviderProfileId,
} from "@/lib/miraje/providers";
import { getSearchConfig } from "@/lib/miraje/search";
import { learningEnabled } from "@/lib/miraje/learning";
import { getAgentEffort, setAgentEffort, getApiPacingMs, setApiPacing, getAgentTemperature, setAgentTemperature, getAgentMaxTokensFloor, setAgentMaxTokensFloor, getAgentMaxHistory, setAgentMaxHistory } from "@/lib/miraje/agent-config";
import { db } from "@/lib/db";
import { detectContext, learnedContextTokens, clearLearnedContext } from "@/lib/miraje/context";

export const dynamic = "force-dynamic";

/** Everything the Settings + Chat views need about the AI engine. */
export async function GET() {
  const provider = await getProviderSettings();
  const search = await getSearchConfig();
  const learning = await learningEnabled();
  const effort = await getAgentEffort();
  let openaiModels: string[] = [];
  if (provider.mode === "openai" && provider.baseUrl) {
    openaiModels = await openaiListModels(provider.baseUrl, provider.apiKey);
  }
  const lastLearning = (await db.setting.findUnique({ where: { key: "learning.lastAction" } }))?.value ?? "";
  const apiPacingMs = await getApiPacingMs();
  const [providers, activeProviderId, agentTemp, agentMaxTokens, agentMaxHistory, contextInfo, learnedTokens] = await Promise.all([
    listProviderProfiles(),
    activeProviderProfileId(),
    getAgentTemperature(),
    getAgentMaxTokensFloor(),
    getAgentMaxHistory(),
    detectContext({ mode: provider.mode, baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: provider.model, contextSize: provider.contextSize }).catch(() => null),
    learnedContextTokens(provider.mode === "local" ? provider.localFile : provider.model).catch(() => 0),
  ]);
  return NextResponse.json({
    provider: {
      mode: provider.mode,
      baseUrl: provider.baseUrl,
      model: provider.model,
      localFile: provider.localFile,
      contextSize: provider.contextSize,
      maxTokens: provider.maxTokens,
      contextTokens: provider.contextTokens ?? 0,
      hasKey: Boolean(provider.apiKey),
      openaiModels,
    },
    context: {
      tokens: contextInfo?.tokens ?? 0,
      source: contextInfo?.source ?? "default",
      note: contextInfo?.note ?? "",
      learned: Boolean(contextInfo?.learned),
      learnedTokens,
    },
    providers,
    activeProviderId,
    search,
    learning,
    lastLearning,
    agent: {
      maxRounds: effort.value,
      label: effort.label,
      apiPacing: String(apiPacingMs),
      temperature: agentTemp === null ? "auto" : String(agentTemp),
      maxTokens: agentMaxTokens,
      maxHistory: agentMaxHistory,
    },
  });
}

/** Save AI/search/learning settings. */
export async function PUT(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "invalid body" }, { status: 400 });

  if (body.provider && typeof body.provider === "object") {
    const p = body.provider as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    // The old "builtin" engine was removed — requests for it fall back to the
    // OpenAI-compatible engine so stale clients keep working.
    if (typeof p.mode === "string") patch.mode = p.mode === "local" ? "local" : "openai";
    if (typeof p.baseUrl === "string") patch.baseUrl = p.baseUrl;
    if (typeof p.model === "string") patch.model = p.model;
    if (typeof p.localFile === "string") patch.localFile = p.localFile;
    if (typeof p.contextSize === "number") patch.contextSize = p.contextSize;
    if (typeof p.maxTokens === "number") patch.maxTokens = p.maxTokens;
    // Manual context-window override for the API model (0 = auto-detect).
    if (typeof p.contextTokens === "number") patch.contextTokens = Math.max(0, Math.round(p.contextTokens));
    // Forget a learned limit (e.g. the provider/model changed).
    if (p.contextTokens !== undefined) await clearLearnedContext();
    // Only overwrite the key when a NEW value was actually typed — the empty
    // string the masked UI field sends must never wipe a saved key.
    if (typeof p.apiKey === "string" && p.apiKey !== "" && p.apiKey !== "••••••••") patch.apiKey = p.apiKey;
    await saveProviderSettings(patch);
  }

  const searchKeys: Record<string, string> = {
    engine: "search.engine",
    searxngUrl: "search.searxngUrl",
    braveKey: "search.braveKey",
    tavilyKey: "search.tavilyKey",
    mcpUrl: "search.mcpUrl",
    mcpToken: "search.mcpToken",
    mcpTool: "search.mcpTool",
  };
  if (body.search && typeof body.search === "object") {
    for (const [k, key] of Object.entries(searchKeys)) {
      const v = (body.search as Record<string, unknown>)[k];
      if (typeof v === "string") {
        await db.setting.upsert({ where: { key }, update: { value: v }, create: { key, value: v } });
      }
    }
  }

  if (typeof body.learning === "boolean") {
    await db.setting.upsert({
      where: { key: "learning.enabled" },
      update: { value: String(body.learning) },
      create: { key: "learning.enabled", value: String(body.learning) },
    });
  }

  if (body.agent && typeof body.agent === "object") {
    const a = body.agent as Record<string, unknown>;
    if (typeof a.maxRounds === "string") {
      try {
        await setAgentEffort(a.maxRounds);
      } catch (err) {
        return NextResponse.json({ error: err instanceof Error ? err.message : "invalid effort" }, { status: 400 });
      }
    }
    if (typeof a.apiPacing === "string") {
      try {
        await setApiPacing(a.apiPacing);
      } catch (err) {
        return NextResponse.json({ error: err instanceof Error ? err.message : "invalid pacing" }, { status: 400 });
      }
    }
    if (a.temperature !== undefined) {
      try {
        await setAgentTemperature(a.temperature);
      } catch (err) {
        return NextResponse.json({ error: err instanceof Error ? err.message : "invalid temperature" }, { status: 400 });
      }
    }
    if (a.maxTokens !== undefined) {
      try {
        await setAgentMaxTokensFloor(a.maxTokens);
      } catch (err) {
        return NextResponse.json({ error: err instanceof Error ? err.message : "invalid max tokens" }, { status: 400 });
      }
    }
    if (a.maxHistory !== undefined) {
      try {
        await setAgentMaxHistory(a.maxHistory);
      } catch (err) {
        return NextResponse.json({ error: err instanceof Error ? err.message : "invalid history depth" }, { status: 400 });
      }
    }
  }

  return NextResponse.json({ ok: true });
}

/** Quick connectivity test for an OpenAI-compatible endpoint. Accepts
 *  providerId so a SAVED engine can be tested with its stored key (the client
 *  never sees the key itself). */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const baseUrl = (body?.baseUrl as string | undefined)?.trim();
  if (!baseUrl) return NextResponse.json({ error: "baseUrl is required" }, { status: 400 });

  let apiKey = "";
  if (typeof body?.apiKey === "string" && body.apiKey !== "" && body.apiKey !== "••••••••") {
    apiKey = body.apiKey;
  } else if (typeof body?.providerId === "string" && body.providerId) {
    // Use the stored key of the engine being edited (not the active one).
    const prof = await db.providerProfile.findUnique({ where: { id: body.providerId } }).catch(() => null);
    apiKey = prof?.apiKey ?? "";
  } else {
    apiKey = (await getProviderSettings()).apiKey;
  }
  const model = (body?.model as string | undefined)?.trim() || "gpt-4o-mini";

  const [models, ping] = await Promise.all([
    openaiListModels(baseUrl, apiKey),
    openaiComplete(
      [{ role: "user", content: "Reply with the single word: ok" }],
      { ...DEFAULT_PROVIDER, baseUrl, apiKey, model },
      { maxTokens: 12, temperature: 0, timeoutMs: 30000 }
    ).catch((err: unknown) => ({ error: err instanceof Error ? err.message : "failed" }) as unknown as string),
  ]);

  const ok = typeof ping === "string";
  return NextResponse.json({
    ok,
    models,
    message: ok ? `Connected — "${model}" replied: "${ping.trim().slice(0, 60)}"` : String((ping as { error?: string }).error ?? "Connection failed"),
  });
}
