"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { toast } from "sonner";
import {
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileSearch,
  Loader2,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  XCircle,
} from "lucide-react";
import { apiGet, apiSend, downloadText, relativeTime } from "@/lib/miraje/api";
import { useMiraje } from "@/lib/miraje/store";
import type { ResearchItem, ResearchSource } from "@/lib/miraje/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type Depth = "quick" | "standard" | "deep";

const DEPTH_LABELS: Record<Depth, string> = {
  quick: "Quick — snippets",
  standard: "Standard",
  deep: "Deep — reads pages",
};

function isSource(v: unknown): v is ResearchSource {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.title === "string" && typeof o.url === "string";
}

function parseSources(json: string): ResearchSource[] {
  try {
    const raw: unknown = JSON.parse(json || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(isSource).map((s) => ({
      title: s.title,
      url: s.url,
      snippet: typeof s.snippet === "string" ? s.snippet : "",
    }));
  } catch {
    return [];
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url.slice(0, 40);
  }
}

function StatusBadge({ status }: { status: ResearchItem["status"] }) {
  if (status === "running" || status === "pending") {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-amber-500">
        <span className="size-1.5 rounded-full bg-amber-500 anim-pulse-soft" aria-hidden />
        Running
      </span>
    );
  }
  if (status === "done") {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-emerald-500">
        <CheckCircle2 className="size-3.5" aria-hidden />
        Done
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-red-500">
      <XCircle className="size-3.5" aria-hidden />
      Error
    </span>
  );
}

function ResearchRow({
  item,
  onOpen,
  onDelete,
}: {
  item: ResearchItem;
  onOpen: () => void;
  onDelete: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") onOpen();
      }}
      className="group flex cursor-pointer items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm transition-colors hover:border-primary/40 hover:bg-accent/40"
    >
      <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{item.query}</span>
      <span className="hidden shrink-0 text-xs text-muted-foreground sm:block">
        {DEPTH_LABELS[item.depth as Depth] ?? item.depth}
      </span>
      <StatusBadge status={item.status} />
      <span className="hidden w-16 shrink-0 text-right text-xs text-muted-foreground sm:block">
        {relativeTime(item.updatedAt)}
      </span>
      <Button
        variant="ghost"
        size="icon"
        className="size-7 opacity-0 transition-opacity group-hover:opacity-100"
        aria-label="Delete research"
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
      >
        <Trash2 className="size-3.5 text-muted-foreground hover:text-red-500" aria-hidden />
      </Button>
    </div>
  );
}

export default function ResearchView() {
  const { researchId, openResearch } = useMiraje();

  const [list, setList] = useState<ResearchItem[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [depth, setDepth] = useState<Depth>("standard");
  const [launching, setLaunching] = useState(false);
  const [active, setActive] = useState<ResearchItem | null>(null);
  const [copied, setCopied] = useState(false);
  const activeIdRef = useRef<string | null>(researchId);
  activeIdRef.current = researchId;

  const loadList = useCallback(async () => {
    try {
      setList(await apiGet<ResearchItem[]>("/api/research"));
    } catch {
      toast.error("Could not load research history");
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // Poll the active research every 2.5s until done/error.
  useEffect(() => {
    if (!researchId) {
      setActive(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      try {
        const item = await apiGet<ResearchItem>(`/api/research/${researchId}`);
        if (cancelled) return;
        setActive(item);
        if (item.status === "running" || item.status === "pending") {
          timer = setTimeout(() => void tick(), 2500);
        } else if (item.status === "done") {
          void loadList();
        }
      } catch {
        if (!cancelled) {
          setActive(null);
          toast.error("Research not found");
          openResearch(null);
        }
      }
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [researchId, loadList, openResearch]);

  const launch = async () => {
    const q = query.trim();
    if (!q) {
      toast.error("Enter a question to research");
      return;
    }
    setLaunching(true);
    try {
      const item = await apiSend<ResearchItem>("/api/research", "POST", { query: q, depth });
      setQuery("");
      openResearch(item.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start research");
    } finally {
      setLaunching(false);
    }
  };

  const retry = async () => {
    if (!active) return;
    try {
      const item = await apiSend<ResearchItem>("/api/research", "POST", {
        query: active.query,
        depth: active.depth,
      });
      openResearch(item.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Retry failed");
    }
  };

  const remove = async (id: string) => {
    try {
      await apiSend(`/api/research/${id}`, "DELETE");
      if (activeIdRef.current === id) openResearch(null);
      else void loadList();
      toast.success("Research deleted");
    } catch {
      toast.error("Delete failed");
    }
  };

  const copyReport = async () => {
    if (!active) return;
    try {
      await navigator.clipboard.writeText(active.report);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Copy failed");
    }
  };

  const sources = active ? parseSources(active.sources) : [];

  // ── Active research view ───────────────────────────────────────────
  if (researchId) {
    const running = active !== null && (active.status === "running" || active.status === "pending");
    return (
      <div className="h-full flex flex-col">
        <header className="flex items-center gap-3 border-b border-border/60 px-5 py-3">
          <FileSearch className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <h2 className="min-w-0 flex-1 truncate text-sm font-medium">
            {active?.query ?? "Loading research…"}
          </h2>
          {active && <StatusBadge status={active.status} />}
          <Button variant="ghost" size="sm" onClick={() => openResearch(null)}>
            <Plus className="size-4" aria-hidden />
            New
          </Button>
        </header>

        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl px-5 py-6">
            {!active && (
              <div className="flex items-center justify-center gap-2 py-24 text-sm text-muted-foreground anim-pulse-soft">
                <Loader2 className="size-4 animate-spin" aria-hidden />
                Loading…
              </div>
            )}

            {active && running && (
              <div className="mt-10 flex flex-col items-center gap-4 rounded-xl border border-border bg-card px-6 py-12 text-center">
                <Loader2 className="size-5 animate-spin text-primary" aria-hidden />
                <p className="text-sm font-medium anim-pulse-soft">{active.progress || "Researching…"}</p>
                <p className="max-w-md text-xs text-muted-foreground">
                  Miraje is searching, reading and synthesising sources. This can take a minute or two —
                  you can leave this view, it keeps running.
                </p>
              </div>
            )}

            {active && active.status === "error" && (
              <div className="mt-10 flex flex-col items-center gap-4 rounded-xl border border-red-500/30 bg-red-500/5 px-6 py-10 text-center">
                <XCircle className="size-5 text-red-500" aria-hidden />
                <p className="text-sm font-medium text-red-500">Research failed</p>
                <p className="max-w-md text-xs text-muted-foreground">{active.progress || "Unknown error"}</p>
                <Button variant="outline" size="sm" onClick={() => void retry()}>
                  <RotateCcw className="size-4" aria-hidden />
                  Retry
                </Button>
              </div>
            )}

            {active && active.status === "done" && (
              <div className="anim-fade-up">
                <div className="md-body">
                  <ReactMarkdown>{active.report || "_No report was produced._"}</ReactMarkdown>
                </div>

                {sources.length > 0 && (
                  <section className="mt-10">
                    <h3 className="mb-3 flex items-center gap-2 text-sm font-medium text-muted-foreground">
                      <ExternalLink className="size-3.5" aria-hidden />
                      Sources · {sources.length}
                    </h3>
                    <ul className="space-y-2">
                      {sources.map((s, i) => (
                        <li key={`${s.url}-${i}`}>
                          <a
                            href={s.url}
                            target="_blank"
                            rel="noreferrer"
                            className="block rounded-xl border border-border bg-card px-4 py-3 transition-colors hover:border-primary/40 hover:bg-accent/40"
                          >
                            <div className="flex items-center gap-2">
                              <span className="min-w-0 flex-1 truncate text-sm font-medium">{s.title}</span>
                              <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                            </div>
                            <div className="mt-0.5 text-xs text-primary/80">{hostOf(s.url)}</div>
                            {s.snippet && (
                              <p className="mt-1.5 line-clamp-2 text-xs text-muted-foreground">{s.snippet}</p>
                            )}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <div className="mt-8 flex flex-wrap gap-2 border-t border-border/60 pt-5">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      downloadText(
                        `miraje-research-${active.id}.md`,
                        `# ${active.query}\n\n${active.report}\n`,
                        "text/markdown"
                      )
                    }
                  >
                    <Download className="size-4" aria-hidden />
                    Export
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => void copyReport()}>
                    {copied ? <CheckCircle2 className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
                    {copied ? "Copied" : "Copy"}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    onClick={() => openResearch(null)}
                  >
                    <Plus className="size-4" aria-hidden />
                    New research
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ── Landing / hero view ────────────────────────────────────────────
  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl px-5 pb-16 pt-14">
          <div className="flex flex-col items-center text-center anim-fade-up">
            <div className="size-14 overflow-hidden rounded-[13px] border border-border bg-card shadow-xs">
              <img src="/miraje-logo.png" alt="Miraje logo" className="size-full object-cover" />
            </div>
            <h1 className="mt-5 text-xl font-medium tracking-tight">Deep Research</h1>
            <p className="mt-1.5 text-sm text-muted-foreground">
              Ask a question — Miraje searches the web, reads sources and writes a cited report.
            </p>

            <form
              className="mt-7 w-full"
              onSubmit={(e) => {
                e.preventDefault();
                void launch();
              }}
            >
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="What should Miraje investigate?"
                aria-label="Research question"
                className="h-11 rounded-xl bg-card text-center text-sm shadow-none"
              />
              <div className="mt-3 flex items-center justify-center gap-2">
                <Select value={depth} onValueChange={(v) => setDepth(v as Depth)}>
                  <SelectTrigger className="h-8 w-[190px] rounded-lg text-xs" aria-label="Research depth">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(DEPTH_LABELS) as Depth[]).map((d) => (
                      <SelectItem key={d} value={d} className="text-xs">
                        {DEPTH_LABELS[d]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button type="submit" size="sm" disabled={launching || !query.trim()} className="h-8">
                  {launching ? (
                    <Loader2 className="size-4 animate-spin" aria-hidden />
                  ) : (
                    <Search className="size-4" aria-hidden />
                  )}
                  Run
                </Button>
              </div>
            </form>
          </div>

          <section className="mt-14">
            <h2 className="mb-3 px-1 text-xs font-medium uppercase tracking-widest text-muted-foreground">
              Past research
            </h2>
            {listLoading ? (
              <div className="space-y-2">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-14 animate-pulse rounded-xl bg-accent/40" />
                ))}
              </div>
            ) : list.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border py-10 text-center">
                <FileSearch className="size-6 text-muted-foreground/40" aria-hidden />
                <p className="text-sm text-muted-foreground">No research yet — start with a question above.</p>
              </div>
            ) : (
              <div className="space-y-2">
                {list.map((item) => (
                  <ResearchRow
                    key={item.id}
                    item={item}
                    onOpen={() => openResearch(item.id)}
                    onDelete={() => void remove(item.id)}
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
