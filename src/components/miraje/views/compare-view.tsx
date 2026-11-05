"use client";

// Miraje — Compare view: blind side-by-side model comparison with optional synthesis.

import { useState } from "react";
import ReactMarkdown from "react-markdown";
import { toast } from "sonner";
import {
  ArrowRightLeft,
  Check,
  Copy,
  Eye,
  History,
  Loader2,
  Play,
} from "lucide-react";

import { apiSend, relativeTime } from "@/lib/miraje/api";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

interface CompareResult {
  a: string;
  b: string;
  synthesis: string;
}

interface HistoryEntry extends CompareResult {
  id: string;
  prompt: string;
  synthesisOn: boolean;
  at: string;
}

function CopyButton({
  copied,
  onCopy,
  label,
}: {
  copied: boolean;
  onCopy: () => void;
  label: string;
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      onClick={onCopy}
      className="size-7 rounded-md text-muted-foreground hover:text-foreground"
    >
      {copied ? <Check className="size-3.5 text-primary" /> : <Copy className="size-3.5" />}
    </Button>
  );
}

function AnswerCard({
  label,
  text,
  badge,
  badgeDelay,
  copied,
  onCopy,
}: {
  label: string;
  text: string;
  badge: string | null;
  badgeDelay: number;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="flex flex-col rounded-xl border border-border bg-card">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="text-sm font-medium">{label}</h3>
          {badge && (
            <span
              className="anim-fade-up shrink-0 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] leading-4 text-primary"
              style={{ animationDelay: `${badgeDelay}ms` }}
            >
              {badge}
            </span>
          )}
        </div>
        <CopyButton copied={copied} onCopy={onCopy} label={`Copy ${label}`} />
      </div>
      <div className="md-body flex-1 p-4 text-sm">
        <ReactMarkdown>{text}</ReactMarkdown>
      </div>
    </div>
  );
}

function SkeletonCard() {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="mb-4 h-3.5 w-20 animate-pulse rounded bg-muted" />
      <div className="flex flex-col gap-2.5">
        <div className="h-3 w-full animate-pulse rounded bg-muted" />
        <div className="h-3 w-[94%] animate-pulse rounded bg-muted" />
        <div className="h-3 w-[88%] animate-pulse rounded bg-muted" />
        <div className="h-3 w-[70%] animate-pulse rounded bg-muted" />
        <div className="h-3 w-[82%] animate-pulse rounded bg-muted" />
        <div className="h-3 w-[45%] animate-pulse rounded bg-muted" />
      </div>
    </div>
  );
}

export default function CompareView() {
  const [prompt, setPrompt] = useState("");
  const [synthesisOn, setSynthesisOn] = useState(true);
  const [running, setRunning] = useState(false);

  const [result, setResult] = useState<CompareResult | null>(null);
  const [resultPrompt, setResultPrompt] = useState("");
  const [revealed, setRevealed] = useState(false);

  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [copied, setCopied] = useState<string | null>(null);

  const flashCopied = (key: string) => {
    setCopied(key);
    window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flashCopied(key);
      toast.success("Copied to clipboard");
    } catch {
      toast.error("Copy failed");
    }
  };

  const run = async () => {
    const p = prompt.trim();
    if (!p || running) return;
    setRunning(true);
    try {
      const res = await apiSend<CompareResult>("/api/compare", "POST", {
        prompt: p,
        synthesis: synthesisOn,
      });
      setResult(res);
      setResultPrompt(p);
      setRevealed(false);
      setHistory((prev) =>
        [
          {
            id: crypto.randomUUID(),
            prompt: p,
            synthesisOn,
            at: new Date().toISOString(),
            ...res,
          },
          ...prev,
        ].slice(0, 12)
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Comparison failed");
    } finally {
      setRunning(false);
    }
  };

  const restore = (h: HistoryEntry) => {
    setPrompt(h.prompt);
    setResult({ a: h.a, b: h.b, synthesis: h.synthesis });
    setResultPrompt(h.prompt);
    setSynthesisOn(h.synthesisOn);
    setRevealed(false);
  };

  return (
    <div className="h-full min-h-0">
      <div className="h-full overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-4 py-8">
          {/* Heading */}
          <header className="mb-7 text-center">
            <div className="mx-auto flex size-11 items-center justify-center rounded-2xl border border-border bg-card">
              <ArrowRightLeft className="size-4 text-primary" />
            </div>
            <h1 className="mt-3 text-lg font-medium tracking-tight">Compare</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Two anonymous profiles answer the same prompt. Judge fairly, then reveal.
            </p>
          </header>

          {/* Prompt composer */}
          <div className="rounded-2xl border border-border bg-card p-3">
            <Textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void run();
                }
              }}
              placeholder="Ask something to compare…"
              aria-label="Prompt to compare"
              className="min-h-20 resize-none border-0 bg-transparent text-sm focus-visible:ring-0"
            />
            <div className="mt-2 flex items-center justify-between gap-3 px-1">
              <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
                <Switch
                  checked={synthesisOn}
                  onCheckedChange={setSynthesisOn}
                  aria-label="Toggle synthesis"
                />
                Synthesis
              </label>
              <Button
                onClick={() => void run()}
                disabled={running || !prompt.trim()}
                className="gap-2 rounded-full text-sm"
                aria-label="Run comparison"
              >
                {running ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Play className="size-3.5 fill-current" />
                )}
                {running ? "Running…" : "Run"}
              </Button>
            </div>
          </div>

          {/* Running skeletons / results */}
          {running ? (
            <div className="mt-6 grid gap-4 md:grid-cols-2">
              <SkeletonCard />
              <SkeletonCard />
              <div className="md:col-span-2 rounded-xl border border-border bg-card p-4">
                <div className="mb-4 h-3.5 w-24 animate-pulse rounded bg-muted" />
                <div className="flex flex-col gap-2.5">
                  <div className="h-3 w-[90%] animate-pulse rounded bg-muted" />
                  <div className="h-3 w-[75%] animate-pulse rounded bg-muted" />
                  <div className="h-3 w-[55%] animate-pulse rounded bg-muted" />
                </div>
              </div>
            </div>
          ) : result ? (
            <div className="mt-6">
              <p className="mb-3 truncate text-xs text-muted-foreground">“{resultPrompt}”</p>

              <div className="grid gap-4 md:grid-cols-2">
                <AnswerCard
                  label="Answer A"
                  text={result.a}
                  badge={revealed ? "Swift · concise profile" : null}
                  badgeDelay={0}
                  copied={copied === "a"}
                  onCopy={() => void copyText("a", result.a)}
                />
                <AnswerCard
                  label="Answer B"
                  text={result.b}
                  badge={revealed ? "Sage · thorough profile" : null}
                  badgeDelay={120}
                  copied={copied === "b"}
                  onCopy={() => void copyText("b", result.b)}
                />
              </div>

              <div className="mt-4 flex justify-center">
                {!revealed ? (
                  <Button
                    variant="outline"
                    onClick={() => setRevealed(true)}
                    className="gap-2 rounded-full text-sm"
                    aria-label="Reveal model identities"
                  >
                    <Eye className="size-3.5" /> Reveal identities
                  </Button>
                ) : (
                  <p className="anim-fade-up text-xs text-muted-foreground">
                    A is Swift — concise · B is Sage — thorough
                  </p>
                )}
              </div>

              {synthesisOn && result.synthesis.trim() && (
                <div className="anim-fade-up mt-5 rounded-xl border border-border bg-card p-5">
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="flex items-center gap-2 text-sm font-medium">
                      <span className="text-primary">✦</span> Synthesis
                    </h3>
                    <CopyButton
                      copied={copied === "synthesis"}
                      onCopy={() => void copyText("synthesis", result.synthesis)}
                      label="Copy synthesis"
                    />
                  </div>
                  <div className="md-body text-sm">
                    <ReactMarkdown>{result.synthesis}</ReactMarkdown>
                  </div>
                </div>
              )}
            </div>
          ) : null}

          {/* Session history (client-side only) */}
          {history.length > 0 && (
            <div className="mt-10 border-t border-border pt-5">
              <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                <History className="size-3.5" /> This session
              </h3>
              <div className="flex flex-col gap-0.5">
                {history.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => restore(h)}
                    className={cn(
                      "flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-accent/50",
                      resultPrompt === h.prompt && !running && "text-foreground"
                    )}
                  >
                    <span className="truncate text-[13px] text-muted-foreground">{h.prompt}</span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {relativeTime(h.at)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
