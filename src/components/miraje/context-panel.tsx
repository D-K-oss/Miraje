"use client";

// Miraje — context bar: how much of the model's context window the chat has
// used (ring gauge + "275k" pill) and the session panel behind it (provider,
// model, context limit + where it comes from, usage %, token accounting,
// messages, cost, dates). The pill reads live values from the running stream
// (SSE "context" events) and at rest from /api/chat/sessions/[id]/context.

import { useEffect, useState } from "react";
import { PanelRight, RefreshCw } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { apiGet } from "@/lib/miraje/api";
import { cn } from "@/lib/utils";

export interface SessionContextInfo {
  session: { id: string; title: string; createdAt: string; updatedAt: string; model: string; effort: string };
  provider: { mode: string; name: string; baseUrl: string; model: string; maxTokens: number };
  context: { tokens: number; label: string; source: string; note: string; learned: boolean };
  usage: {
    promptTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    promptChars: number;
    calls: number;
    costUsd: number;
    lastPromptTokens: number;
    lastAt: string | null;
    used: number;
    usedPct: number;
  };
  messages: { user: number; assistant: number; total: number };
}

export interface LiveContext {
  usedTokens: number;
  limitTokens: number;
  source: string;
  learned: boolean;
}

/** "275k", "1.0M", "980" — compact token counts for the pill. */
export function formatTokensShort(n: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_048_576).toFixed(n >= 10_485_760 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (n >= 1000) return `${Math.round(n / 1024)}k`;
  return String(n);
}

function pctColor(pct: number): string {
  if (pct >= 85) return "text-red-500";
  if (pct >= 60) return "text-amber-500";
  return "text-muted-foreground";
}

/** Ring gauge: a 14px circle whose arc shows the used share of the context. */
function Ring({ pct, className }: { pct: number; className?: string }) {
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const dash = Math.max(0, Math.min(1, pct / 100)) * c;
  return (
    <svg viewBox="0 0 14 14" className={cn("size-3.5 shrink-0", className)} aria-hidden>
      <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeOpacity={0.22} strokeWidth={2} />
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeDasharray={`${dash} ${c - dash}`}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}

export function ContextPill({
  sessionId,
  live,
  running,
  onStats,
}: {
  sessionId: string | null;
  live: LiveContext | null;
  running: boolean;
  /** receives the latest stats (used for the effort label elsewhere) */
  onStats?: (s: SessionContextInfo | null) => void;
}) {
  const [stats, setStats] = useState<SessionContextInfo | null>(null);
  const [open, setOpen] = useState(false);

  // Fetch the panel data. Effects schedule it as a cancellable macrotask so
  // no state is set synchronously inside an effect body.
  const load = async () => {
    if (!sessionId) {
      setStats(null);
      return;
    }
    try {
      const s = await apiGet<SessionContextInfo>(`/api/chat/sessions/${sessionId}/context`);
      setStats(s);
      onStats?.(s);
    } catch {
      /* offline — the pill falls back to the live value */
    }
  };

  // Load when the chat changes, and again after every run.
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [sessionId]);
  useEffect(() => {
    if (running) return;
    const t = setTimeout(() => void load(), 400);
    return () => clearTimeout(t);
  }, [running]);

  const limit = live?.limitTokens || stats?.context.tokens || 0;
  const used = running && live ? live.usedTokens : live && !stats ? live.usedTokens : (stats?.usage.used ?? live?.usedTokens ?? 0);
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const source = live?.learned ? "learned" : stats?.context.source;

  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (o) void load(); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Context used: ${pct}% (${used.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} tokens)`}
          className={cn(
            "flex h-8 items-center gap-1.5 rounded-lg border border-border/70 px-2.5 text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground",
            pctColor(pct)
          )}
        >
          <Ring pct={pct} />
          <span>{used ? formatTokensShort(used) : "—"}</span>
          {running && <span className="ml-0.5 inline-block size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(560px,calc(100vw-24px))] rounded-xl p-4" aria-label="Session context and token usage">
        <ContextPanel stats={stats} live={live} running={running} source={source} onRefresh={() => void load()} />
      </PopoverContent>
    </Popover>
  );
}

function Row({ label, value, muted }: { label: string; value: React.ReactNode; muted?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className={cn("truncate text-[13px] font-semibold", muted && "font-normal text-muted-foreground")}>{value}</dd>
    </div>
  );
}

export function ContextPanel({
  stats,
  live,
  running,
  source,
  onRefresh,
}: {
  stats: SessionContextInfo | null;
  live: LiveContext | null;
  running: boolean;
  source?: string;
  onRefresh?: () => void;
}) {
  const limit = live?.limitTokens || stats?.context.tokens || 0;
  const used = running && live ? live.usedTokens : stats?.usage.used ?? live?.usedTokens ?? 0;
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const u = stats?.usage;
  const usd = (n: number) =>
    n > 0 ? `${n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 })}` : "—";
  const num = (n: number) => (n > 0 ? n.toLocaleString("en-US") : "0");
  const when = (iso: string) => {
    try {
      return new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
    } catch {
      return iso;
    }
  };
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <PanelRight className="size-4 text-primary" aria-hidden /> Context &amp; usage
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-muted-foreground">{running ? "live" : stats?.usage.lastAt ? `last call ${relativeShort(stats.usage.lastAt)}` : ""}</span>
          <Button variant="ghost" size="icon" className="size-7" aria-label="Refresh" onClick={onRefresh}>
            <RefreshCw className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* the context bar */}
      <div>
        <div className="mb-1 flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">Context window</span>
          <span className={cn("font-semibold tabular-nums", pct >= 85 ? "text-red-500" : pct >= 60 ? "text-amber-500" : "text-foreground")}>
            {pct}% · {num(used)} / {num(limit)} tokens
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-secondary" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Context used">
          <div
            className={cn("h-full rounded-full transition-[width] duration-500", pct >= 85 ? "bg-red-500" : pct >= 60 ? "bg-amber-500" : "bg-primary")}
            style={{ width: `${Math.max(2, pct)}%` }}
          />
        </div>
        <p className="mt-1 text-[10px] leading-4 text-muted-foreground">
          {stats?.context.note || (limit ? `Limit: ${num(limit)} tokens (${source ?? "auto"})` : "Context limit unknown — set the model's window in Settings → AI engine.")}
        </p>
      </div>

      <dl className="grid grid-cols-2 gap-x-6 gap-y-2.5 sm:grid-cols-2">
        <Row label="Session" value={stats?.session.title || "—"} />
        <Row label="Messages" value={num(stats?.messages.total ?? 0)} />
        <Row label="Provider" value={stats?.provider.name || "—"} />
        <Row label="Model" value={stats?.provider.model || "—"} />
        <Row label="Context limit" value={limit ? `${num(limit)} tokens` : "—"} />
        <Row label="Used" value={<span className={pctColor(pct)}>{pct}%</span>} />
        <Row label="Input tokens" value={num(u?.promptTokens ?? 0)} />
        <Row label="Output tokens" value={num(u?.completionTokens ?? 0)} />
        <Row label="Reasoning tokens" value={num(u?.reasoningTokens ?? 0)} />
        <Row label="Cache tokens (read / write)" value={`${num(u?.cachedTokens ?? 0)} / ${num(u?.cacheWriteTokens ?? 0)}`} />
        <Row label="User messages" value={num(stats?.messages.user ?? 0)} />
        <Row label="Assistant messages" value={num(stats?.messages.assistant ?? 0)} />
        <Row label="Model calls" value={num(u?.calls ?? 0)} muted={u?.calls === 0} />
        <Row label="Total cost" value={u?.costUsd ? usd(u.costUsd) : "—"} muted={!u?.costUsd} />
        <Row label="Session created" value={stats ? when(stats.session.createdAt) : "—"} muted />
        <Row label="Last activity" value={stats ? when(stats.session.updatedAt) : "—"} muted />
      </dl>
      {!u?.promptTokens && !running ? (
        <p className="text-[10px] text-muted-foreground">
          Token counts come from the provider&apos;s usage report when it sends one; otherwise they are estimated from the prompt size.
        </p>
      ) : null}
    </div>
  );
}

function relativeShort(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}
