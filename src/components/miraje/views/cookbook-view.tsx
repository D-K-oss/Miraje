"use client";

// Cookbook — download & run local models (GGUF LLMs + image checkpoints) from
// HuggingFace. Browse sections: installed / compatible with this machine /
// new & updated / free search — every model tagged by kind, and every model
// expands into its quantized variants.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import {
  ArrowDownToLine,
  BookOpen,
  Check,
  ChevronDown,
  CircuitBoard,
  Cpu,
  Download,
  FileType2,
  Gauge,
  Gpu,
  HardDrive,
  HardDriveDownload,
  Heart,
  Images,
  Loader2,
  MemoryStick,
  MessageSquare,
  PlugZap,
  Search,
  Sparkles,
  Trash2,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { apiGet, apiSend } from "@/lib/miraje/api";
import { useMiraje } from "@/lib/miraje/store";
import type {
  AiEngineInfo,
  CatalogModel,
  CatalogModelDetail,
  DownloadJob,
  HardwareInfo,
  LocalModel,
  LocalRuntimeStatus,
  ModelKind,
  QuantVariant,
} from "@/lib/miraje/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

const POLL_MS = 1200;

interface ModelsResponse {
  models: LocalModel[];
  runtime: LocalRuntimeStatus;
  downloads: DownloadJob[];
}

interface EngineTestResult {
  ok: boolean;
  models: string[];
  message: string;
}

type Section = "compatible" | "new" | "search";

const KIND_CHIPS: { value: string; label: string }[] = [
  { value: "all", label: "All kinds" },
  { value: "chat", label: "Chat" },
  { value: "vision", label: "Vision" },
  { value: "image", label: "Image gen" },
  { value: "audio", label: "Audio" },
];

const KIND_LABELS: Record<ModelKind, string> = {
  chat: "Chat",
  vision: "Vision",
  "text-to-image": "Text→Image",
  "image-to-image": "Image→Image",
  "image-edit": "Image edit",
  audio: "Audio",
  video: "Video",
  embeddings: "Embeddings",
  tools: "Tools",
  other: "Model",
};

/* ---- formatting helpers ---- */

const compactFmt = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

function fmtCompact(n: number): string {
  return compactFmt.format(n);
}

function fmtGB(n: number): string {
  return `${n >= 10 ? Math.round(n) : Math.round(n * 10) / 10} GB`;
}

function fmtMB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0";
  return Math.round(bytes / (1024 * 1024)).toLocaleString();
}

function errMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function busyKey(repo: string, file: string): string {
  return `${repo}::${file}`;
}

function relTime(iso: string): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const s = Math.max(0, (Date.now() - then) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d ago`;
  return `${Math.round(s / (86400 * 30))}mo ago`;
}

/* ---- tiny presentational bits ---- */

function Dot({ tone }: { tone: "emerald" | "amber" | "red" | "muted" }) {
  const tones = {
    emerald: "bg-emerald-500",
    amber: "bg-amber-500",
    red: "bg-red-500",
    muted: "bg-muted-foreground/60",
  } as const;
  return (
    <span
      aria-hidden
      className={cn("size-1.5 shrink-0 rounded-full", tones[tone])}
    />
  );
}

function SectionHeader({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <h2 className="text-sm font-medium">{title}</h2>
      {children}
    </div>
  );
}

function StatTile({
  icon: Icon,
  label,
  children,
}: {
  icon: LucideIcon;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-border/70 bg-background/40 p-3">
      <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-muted-foreground">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        {label}
      </div>
      <div className="mt-1.5 min-w-0 text-sm">{children}</div>
    </div>
  );
}

function KindBadge({ kind }: { kind: ModelKind }) {
  const special =
    kind === "text-to-image" || kind === "image-to-image" || kind === "image-edit";
  return (
    <Badge
      variant="outline"
      className={cn(
        "shrink-0 px-1.5 py-0 text-[10px]",
        special && "border-emerald-500/40 text-emerald-600 dark:text-emerald-400"
      )}
    >
      {KIND_LABELS[kind]}
    </Badge>
  );
}

/* ---- quant variant row (inside an expanded model) ---- */

function QuantRow({
  variant,
  busy,
  onDownload,
}: {
  variant: QuantVariant;
  busy: boolean;
  onDownload: (repo: string, file: string, shards?: string[]) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded px-1 py-1 hover:bg-accent/40">
      <FileType2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={variant.file}>
        {variant.file}
      </span>
      {variant.installed ? (
        <Badge className="shrink-0 border-transparent bg-emerald-500/15 text-emerald-500">
          <Check className="mr-0.5 size-3" aria-hidden /> installed
        </Badge>
      ) : (
        <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px] uppercase">
          {variant.quant}
        </Badge>
      )}
      {variant.sizeGB > 0 && (
        <Badge variant="secondary" className="shrink-0">
          {fmtGB(variant.sizeGB)}
        </Badge>
      )}
      {!variant.installed && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 shrink-0 gap-1 px-2 text-xs"
          disabled={busy}
          onClick={() => onDownload(variant.repo, variant.file, variant.shards)}
        >
          {busy ? (
            <Loader2 className="size-3 animate-spin" aria-hidden />
          ) : (
            <Download className="size-3" aria-hidden />
          )}
          Install
        </Button>
      )}
    </div>
  );
}

/* ---- catalog result row ---- */

function CatalogRow({
  model,
  expanded,
  detail,
  detailLoading,
  onToggle,
  onDownload,
  busyKeys,
}: {
  model: CatalogModel;
  expanded: boolean;
  detail: CatalogModelDetail | null;
  detailLoading: boolean;
  onToggle: (repo: string) => void;
  onDownload: (repo: string, file: string, shards?: string[]) => void;
  busyKeys: Set<string>;
}) {
  const best = model.bestFile;
  const mainBusy = best ? busyKeys.has(busyKey(model.repo, best.name)) : false;

  return (
    <div className="rounded-lg border border-border/70">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          aria-expanded={expanded}
          onClick={() => onToggle(model.repo)}
        >
          <ChevronDown
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-180"
            )}
            aria-hidden
          />
          <span className="min-w-0">
            <span className="block truncate font-mono text-sm" title={model.repo}>
              {model.repo}
            </span>
            <span className="flex flex-wrap items-center gap-1 pt-0.5">
              {model.kinds.map((k) => (
                <KindBadge key={k} kind={k} />
              ))}
              {model.isGGUF && (
                <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px]">
                  GGUF
                </Badge>
              )}
              {model.installed && (
                <Badge className="shrink-0 border-transparent bg-emerald-500/15 text-emerald-500">
                  installed
                </Badge>
              )}
              {model.fits === true && (
                <Badge className="shrink-0 border-transparent bg-emerald-500/15 text-emerald-500">
                  fits this machine
                </Badge>
              )}
              {model.fits === false && (
                <Badge className="shrink-0 border-transparent bg-amber-500/15 text-amber-600 dark:text-amber-400">
                  heavy
                </Badge>
              )}
              {model.lastModified && (
                <span className="text-[11px] text-muted-foreground">
                  updated {relTime(model.lastModified)}
                </span>
              )}
            </span>
          </span>
        </button>
        <span
          className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
          title={`${model.downloads.toLocaleString()} downloads`}
        >
          <Download className="size-3.5" aria-hidden />
          {fmtCompact(model.downloads)}
        </span>
        <span
          className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
          title={`${model.likes.toLocaleString()} likes`}
        >
          <Heart className="size-3.5" aria-hidden />
          {fmtCompact(model.likes)}
        </span>
        {best && hasSize(best) && (
          <Badge variant="secondary" className="shrink-0">
            {fmtGB(best.sizeGB)}
          </Badge>
        )}
        {best && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            disabled={mainBusy}
            onClick={() => onDownload(model.repo, best.name, best.shards)}
          >
            {mainBusy ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <Download className="size-3.5" aria-hidden />
            )}
            Install
          </Button>
        )}
      </div>

      {expanded && (
        <div className="space-y-1 border-t border-border/70 px-3 py-2">
          {detailLoading && !detail && (
            <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Looking up quantized variants…
            </div>
          )}
          {detail?.note && (
            <p className="rounded-md bg-muted/50 px-2 py-1.5 text-xs text-muted-foreground">
              {detail.note}
            </p>
          )}
          {detail && detail.quants.length > 0 && (
            <>
              <p className="px-1 pt-1 text-[11px] uppercase tracking-wide text-muted-foreground">
                {detail.quants.some((q) => q.repo !== model.repo)
                  ? "Quantized variants (across GGUF mirrors)"
                  : "Available weights & quants"}
              </p>
              {detail.quants.slice(0, 16).map((q) => (
                <QuantRow
                  key={`${q.repo}::${q.file}`}
                  variant={q}
                  busy={busyKeys.has(busyKey(q.repo, q.file))}
                  onDownload={onDownload}
                />
              ))}
            </>
          )}
          {detail && detail.quants.length === 0 && (
            <p className="px-1 py-1 text-xs text-muted-foreground">
              No downloadable weight files were found in this repository.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function hasSize(f: { name: string; sizeGB: number } | null | undefined): boolean {
  return !!f && f.sizeGB > 0;
}

/* ---- download job row ---- */

function DownloadRow({
  job,
  onCancel,
  onDismiss,
}: {
  job: DownloadJob;
  onCancel: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  if (job.status === "error") {
    return (
      <div className="rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <TriangleAlert className="size-4 shrink-0 text-red-500" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="truncate font-mono text-sm" title={job.file}>
              {job.file}
            </div>
            <div className="truncate text-xs text-red-500">
              {job.error || "Download failed"}
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label={`Dismiss failed download of ${job.file}`}
            onClick={() => onDismiss(job.id)}
          >
            <X className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>
    );
  }

  const indeterminate = job.totalBytes <= 0;
  const pct = indeterminate ? 0 : Math.min(100, (job.loadedBytes / job.totalBytes) * 100);

  return (
    <div className="rounded-lg border border-border/70 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-sm" title={job.file}>
            {job.file}
          </div>
          <div className="truncate text-xs text-muted-foreground" title={job.repo}>
            {job.repo}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7 shrink-0 text-muted-foreground hover:text-red-500"
          aria-label={`Cancel download of ${job.file}`}
          onClick={() => onCancel(job.id)}
        >
          <X className="size-3.5" aria-hidden />
        </Button>
      </div>
      <div className="mt-2">
        {indeterminate ? (
          <div className="h-2 w-full overflow-hidden rounded-full bg-primary/20">
            <div className="h-full w-1/3 animate-pulse rounded-full bg-primary/60" />
          </div>
        ) : (
          <Progress value={pct} aria-label={`Downloading ${job.file}: ${Math.round(pct)}%`} />
        )}
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">
        {indeterminate
          ? "Downloading…"
          : `${fmtMB(job.loadedBytes)} / ${fmtMB(job.totalBytes)} MB · ${(job.speedMBs ?? 0).toFixed(1)} MB/s`}
      </p>
    </div>
  );
}

/* ================================================================
 * CookbookView
 * ================================================================ */

export default function CookbookView() {
  const setView = useMiraje((s) => s.setView);

  /* machine + engine + models */
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [hwError, setHwError] = useState<string | null>(null);
  const [models, setModels] = useState<LocalModel[]>([]);
  const [runtime, setRuntime] = useState<LocalRuntimeStatus | null>(null);
  const [engine, setEngine] = useState<AiEngineInfo | null>(null);
  const [installedFilter, setInstalledFilter] = useState<"all" | "llm" | "image">("all");

  /* downloads */
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const jobsRef = useRef<DownloadJob[]>([]);
  const settledJobsRef = useRef<Set<string>>(new Set());

  /* catalog browsing */
  const [tab, setTab] = useState<"installed" | "compatible" | "new" | "search">("compatible");
  const [kind, setKind] = useState("all");
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<Record<string, { loading: boolean; models: CatalogModel[]; error: string | null }>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [details, setDetails] = useState<Record<string, CatalogModelDetail | null>>({});
  const [detailLoading, setDetailLoading] = useState<Set<string>>(new Set());
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());

  /* OpenAI-compatible quick connect */
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectBase, setConnectBase] = useState("");
  const [connectKey, setConnectKey] = useState("");
  const [connectModel, setConnectModel] = useState("");
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    jobsRef.current = jobs;
  }, [jobs]);

  /* ---- data loading ---- */

  const mergeActiveDownloads = useCallback((incoming: DownloadJob[]) => {
    const active = incoming.filter((j) => j.status === "downloading");
    if (active.length === 0) return;
    setJobs((prev) => {
      const ids = new Set(prev.map((p) => p.id));
      const fresh = active.filter((j) => !ids.has(j.id));
      return fresh.length > 0 ? [...prev, ...fresh] : prev;
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [modelsRes, engineRes] = await Promise.all([
        apiGet<ModelsResponse>("/api/cookbook/models"),
        apiGet<AiEngineInfo>("/api/ai-engine"),
      ]);
      setModels(modelsRes.models ?? []);
      setRuntime(modelsRes.runtime);
      setEngine(engineRes);
      mergeActiveDownloads(modelsRes.downloads ?? []);
    } catch {
      /* silent — individual mutations surface their own errors */
    }
  }, [mergeActiveDownloads]);

  /* on mount: hardware scan + models + engine + first catalog, in parallel */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [hw, boot, cat] = await Promise.allSettled([
        apiGet<HardwareInfo>("/api/cookbook/hardware"),
        apiGet<ModelsResponse>("/api/cookbook/models"),
        apiGet<{ models: CatalogModel[] }>("/api/cookbook/catalog?section=compatible&kind=all&limit=24"),
      ]);
      if (cancelled) return;
      if (hw.status === "fulfilled") {
        setHardware(hw.value);
        setHwError(null);
      } else {
        setHwError(errMessage(hw.reason, "Hardware scan failed"));
      }
      if (boot.status === "fulfilled") {
        setModels(boot.value.models ?? []);
        setRuntime(boot.value.runtime);
        mergeActiveDownloads(boot.value.downloads ?? []);
      } else {
        toast.error(errMessage(boot.reason, "Could not load installed models"));
      }
      if (cat.status === "fulfilled") {
        setCatalog((c) => ({ ...c, "compatible:all": { loading: false, models: cat.value.models ?? [], error: null } }));
      }
      void refresh();
    })();
    return () => {
      cancelled = true;
    };
  }, [mergeActiveDownloads, refresh]);

  /* ---- download polling (self-rescheduling while any job is active) ---- */

  const hasActiveJob = jobs.some((j) => j.status === "downloading");

  useEffect(() => {
    if (!hasActiveJob) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      const active = jobsRef.current.filter((j) => j.status === "downloading");
      if (active.length === 0 || cancelled) return;
      const fetched = await Promise.all(
        active.map(async (job) => {
          try {
            const res = await apiGet<{ job: DownloadJob }>(
              `/api/cookbook/download?id=${encodeURIComponent(job.id)}`
            );
            return res.job ?? null;
          } catch {
            return null; // transient — keep last known state, retry next tick
          }
        })
      );
      if (cancelled) return;
      setJobs((prev) => {
        const byId = new Map(prev.map((p) => [p.id, p]));
        for (const next of fetched) {
          if (next) byId.set(next.id, next);
        }
        return [...byId.values()].sort((a, b) => a.startedAt - b.startedAt);
      });
      if (!cancelled) timer = setTimeout(tick, POLL_MS);
    };

    timer = setTimeout(tick, POLL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [hasActiveJob]);

  /* ---- settle finished jobs: toast done, drop done/cancelled, refresh ---- */

  useEffect(() => {
    const finished = jobs.filter(
      (j) => j.status !== "downloading" && !settledJobsRef.current.has(j.id)
    );
    if (finished.length === 0) return;
    for (const j of finished) settledJobsRef.current.add(j.id);

    const doneIds = new Set(finished.filter((j) => j.status === "done").map((j) => j.id));
    const goneIds = new Set(finished.filter((j) => j.status === "cancelled").map((j) => j.id));

    for (const j of finished) {
      if (doneIds.has(j.id)) toast.success(`Model downloaded: ${j.file}`);
    }
    if (doneIds.size > 0 || goneIds.size > 0) {
      setJobs((prev) => prev.filter((p) => !doneIds.has(p.id) && !goneIds.has(p.id)));
    }
    if (doneIds.size > 0) {
      void refresh();
      setDetails({}); // re-check "installed" marks on open details
    }
  }, [jobs, refresh]);

  /* ---- catalog loading ---- */

  const loadCatalog = useCallback(
    async (section: Section, k: string, q = "") => {
      const key = `${section}:${k}${section === "search" ? `:${q}` : ""}`;
      setCatalog((c) => ({ ...c, [key]: c[key] ?? { loading: true, models: [], error: null } }));
      setCatalog((c) => ({ ...c, [key]: { ...(c[key] ?? { models: [], error: null }), loading: true } }));
      try {
        const params = new URLSearchParams({ section, kind: k, limit: "24" });
        if (section === "search") {
          if (!q.trim()) return;
          params.set("q", q.trim());
        }
        const res = await apiGet<{ models: CatalogModel[]; error?: string }>(
          `/api/cookbook/catalog?${params.toString()}`
        );
        setCatalog((c) => ({ ...c, [key]: { loading: false, models: res.models ?? [], error: res.error ?? null } }));
      } catch (err) {
        setCatalog((c) => ({ ...c, [key]: { loading: false, models: [], error: errMessage(err, "HuggingFace is unreachable") } }));
      }
    },
    []
  );

  /* re-fetch the active browse tab when the kind filter changes */
  useEffect(() => {
    if (tab === "installed") return;
    if (tab === "search") return; // search fetches on submit
    const key = `${tab}:${kind}`;
    if (!catalog[key]) void loadCatalog(tab, kind);
  }, [tab, kind, catalog, loadCatalog]);

  const toggleExpanded = useCallback((repo: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(repo)) next.delete(repo);
      else next.add(repo);
      return next;
    });
  }, []);

  /* expanding a row lazily loads its quant variants */
  useEffect(() => {
    for (const repo of expanded) {
      if (details[repo] !== undefined || detailLoading.has(repo)) continue;
      setDetailLoading((s) => new Set(s).add(repo));
      apiGet<CatalogModelDetail>(`/api/cookbook/model?id=${encodeURIComponent(repo)}`)
        .then((d) => setDetails((prev) => ({ ...prev, [repo]: d })))
        .catch(() => setDetails((prev) => ({ ...prev, [repo]: null })))
        .finally(() =>
          setDetailLoading((s) => {
            const n = new Set(s);
            n.delete(repo);
            return n;
          })
        );
    }
  }, [expanded, details, detailLoading]);

  /* ---- actions ---- */

  const runSearch = useCallback(
    async (raw: string) => {
      const q = raw.trim();
      if (!q) return;
      await loadCatalog("search", kind, q);
    },
    [kind, loadCatalog]
  );

  const startDownload = useCallback(
    async (repo: string, file: string, shards?: string[]) => {
      const key = busyKey(repo, file);
      setBusyKeys((prev) => new Set(prev).add(key));
      try {
        const res = await apiSend<{ job: DownloadJob }>("/api/cookbook/download", "POST", {
          repo,
          file,
          files: shards?.length ? [file, ...shards] : undefined,
        });
        if (res.job) {
          setJobs((prev) =>
            prev.some((p) => p.id === res.job.id) ? prev : [...prev, res.job]
          );
        }
        toast.success("Download started");
      } catch (err) {
        toast.error(errMessage(err, "Could not start download"));
      } finally {
        setBusyKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    []
  );

  const cancelJob = useCallback(async (id: string) => {
    try {
      await apiSend(`/api/cookbook/download?id=${encodeURIComponent(id)}`, "DELETE");
      setJobs((prev) => prev.filter((p) => p.id !== id));
      toast.success("Download cancelled");
    } catch (err) {
      toast.error(errMessage(err, "Could not cancel download"));
    }
  }, []);

  const dismissJob = useCallback((id: string) => {
    setJobs((prev) => prev.filter((p) => p.id !== id));
  }, []);

  const activateModel = useCallback(
    async (file: string) => {
      try {
        await apiSend("/api/cookbook/models", "POST", { action: "use", file });
        toast.success(`Now using ${file} in chat — engine switched to Local`);
        await refresh();
      } catch (err) {
        toast.error(errMessage(err, "Could not switch engine"));
      }
    },
    [refresh]
  );

  const unloadModel = useCallback(async () => {
    try {
      await apiSend("/api/cookbook/models", "POST", { action: "unload" });
      toast.success("Model unloaded from memory");
      await refresh();
    } catch (err) {
      toast.error(errMessage(err, "Could not unload model"));
    }
  }, [refresh]);

  const removeModel = useCallback(
    async (file: string) => {
      if (!window.confirm(`Delete "${file}" from disk? This cannot be undone.`)) {
        return;
      }
      try {
        await apiSend(`/api/cookbook/models?file=${encodeURIComponent(file)}`, "DELETE");
        toast.success(`Deleted ${file}`);
        await refresh();
        setDetails({});
      } catch (err) {
        toast.error(errMessage(err, "Could not delete model"));
      }
    },
    [refresh]
  );

  /** Test an OpenAI-compatible endpoint, then switch the engine to it. */
  const connectOpenAi = useCallback(
    async (baseUrl: string, apiKey: string, model: string) => {
      const url = baseUrl.trim();
      if (!url) {
        toast.error("Enter a base URL first (e.g. http://127.0.0.1:11434/v1)");
        return;
      }
      setConnecting(true);
      try {
        let res = await apiSend<EngineTestResult>("/api/ai-engine", "POST", {
          baseUrl: url,
          apiKey,
          model: model.trim() || undefined,
        });
        // No model typed and the ping failed? Retry with the first model the
        // endpoint exposes (typical for fresh Ollama / LM Studio servers).
        if (!res.ok && !model.trim() && res.models.length > 0) {
          res = await apiSend<EngineTestResult>("/api/ai-engine", "POST", {
            baseUrl: url,
            apiKey,
            model: res.models[0],
          });
        }
        if (!res.ok) {
          toast.error(res.message || "Connection failed");
          return;
        }
        await apiSend("/api/ai-engine", "PUT", {
          provider: {
            mode: "openai",
            baseUrl: url,
            model: model.trim() || res.models[0] || "",
          },
        });
        toast.success(res.message || "Connected");
        setConnectKey("");
        await refresh();
      } catch (err) {
        toast.error(errMessage(err, "Connection failed"));
      } finally {
        setConnecting(false);
      }
    },
    [refresh]
  );

  /** "Connect" buttons on detected runtimes: prefill + run the test flow. */
  const connectRuntime = useCallback(
    (kindOf: "ollama" | "lmstudio") => {
      const base =
        kindOf === "ollama"
          ? "http://127.0.0.1:11434/v1"
          : "http://127.0.0.1:1234/v1";
      setConnectOpen(true);
      setConnectBase(base);
      setConnectModel("");
      void connectOpenAi(base, "", "");
    },
    [connectOpenAi]
  );

  const onConnectSubmit = useCallback(
    (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      void connectOpenAi(connectBase, connectKey, connectModel);
    },
    [connectOpenAi, connectBase, connectKey, connectModel]
  );

  /* ---- derived ---- */

  const engineInfo = useMemo(() => {
    if (!engine) return null;
    const p = engine.provider;
    if (p.mode === "local") {
      return { tone: "emerald" as const, text: `Local — ${p.localFile || "model"}` };
    }
    return {
      tone: "amber" as const,
      text: `OpenAI-compatible — ${p.baseUrl || "custom endpoint"}`,
    };
  }, [engine]);

  const visibleJobs = useMemo(() => jobs.filter((j) => j.status !== "cancelled"), [jobs]);
  const activeCount = visibleJobs.filter((j) => j.status === "downloading").length;

  const visibleInstalled = useMemo(
    () => (installedFilter === "all" ? models : models.filter((m) => m.kind === installedFilter)),
    [models, installedFilter]
  );

  const tabKey = tab === "search" ? `search:${kind}:${query.trim()}` : `${tab}:${kind}`;
  const currentCatalog = tab === "installed" ? null : catalog[tabKey];

  /* ---- render ---- */

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-4 px-4 pt-6 pb-6">
        {/* 1 — header */}
        <header className="space-y-1.5">
          <h1 className="text-2xl font-semibold tracking-tight">Cookbook</h1>
          <p className="text-sm text-muted-foreground">
            Serve local intelligence — install chat models, vision models and
            image generators from HuggingFace and run them on this machine.
          </p>
          {engineInfo && engine && (
            <div className="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted-foreground">
              <Dot tone={engineInfo.tone} />
              <span>
                Chat engine: <span className="text-foreground/80">{engineInfo.text}</span>
              </span>
            </div>
          )}
        </header>

        {/* 2 — hardware */}
        <section aria-label="Your machine" className="rounded-xl border border-border bg-card p-5">
          <SectionHeader icon={Gauge} title="Your machine" />

          {hwError ? (
            <p className="mt-3 flex items-center gap-2 text-sm text-amber-500">
              <TriangleAlert className="size-4 shrink-0" aria-hidden />
              {hwError}
            </p>
          ) : !hardware ? (
            <div className="mt-4 space-y-4">
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="space-y-2 rounded-lg border border-border/60 p-3">
                    <div className="h-3 w-12 animate-pulse rounded bg-muted" />
                    <div className="h-4 w-20 animate-pulse rounded bg-muted" />
                  </div>
                ))}
              </div>
              <div className="h-5 w-56 animate-pulse rounded bg-muted" />
            </div>
          ) : (
            <>
              <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
                <StatTile icon={Cpu} label="CPU">
                  <div className="truncate" title={hardware.cpuModel}>
                    {hardware.cpuModel || "Unknown"}
                  </div>
                  <div className="text-xs text-muted-foreground">{hardware.cores} cores</div>
                </StatTile>
                <StatTile icon={MemoryStick} label="RAM">
                  <div>{hardware.ramGB} GB</div>
                  <div className="text-xs text-muted-foreground">{hardware.ramFreeGB} GB free</div>
                </StatTile>
                <StatTile icon={Gpu} label="GPU">
                  {hardware.gpu ? (
                    <>
                      <div className="truncate" title={hardware.gpu.name}>
                        {hardware.gpu.name}
                      </div>
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        {hardware.gpu.vramGB} GB VRAM
                        {hardware.gpuKind !== "none" && (
                          <Badge variant="outline" className="px-1 py-0 text-[10px] uppercase">
                            {hardware.gpuKind}
                          </Badge>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="text-muted-foreground">CPU only</div>
                  )}
                </StatTile>
                <StatTile icon={HardDrive} label="Disk free">
                  <div>{hardware.diskFreeGB} GB</div>
                  <div className="text-xs text-muted-foreground">free for models</div>
                </StatTile>
              </div>

              <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="text-lg font-medium">Fits: {hardware.maxParams}</span>
                <span className="text-sm text-muted-foreground">
                  weight budget ≈ {hardware.budgetGB} GB
                </span>
              </div>

              {hardware.recommendations.length > 0 && (
                <div className="mt-4 space-y-2">
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">
                    Recommended for this machine
                  </p>
                  {hardware.recommendations.map((rec) => {
                    const key = busyKey(rec.repo, rec.file);
                    const busy = busyKeys.has(key);
                    return (
                      <div
                        key={key}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-border/70 px-3 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm">{rec.label}</div>
                          <div className="truncate text-xs text-muted-foreground" title={`${rec.repo} · ${rec.file}`}>
                            {rec.note}
                          </div>
                        </div>
                        <Badge variant="secondary" className="shrink-0">
                          {fmtGB(rec.sizeGB)}
                        </Badge>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 shrink-0 px-2.5 text-xs"
                          disabled={busy}
                          onClick={() => void startDownload(rec.repo, rec.file)}
                        >
                          {busy ? (
                            <Loader2 className="size-3.5 animate-spin" aria-hidden />
                          ) : (
                            <Download className="size-3.5" aria-hidden />
                          )}
                          Install
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}

              {(hardware.runtimes.ollama || hardware.runtimes.lmstudio) && (
                <div className="mt-4 space-y-1.5">
                  {hardware.runtimes.ollama && (
                    <div className="flex items-center gap-2 text-sm">
                      <Dot tone="emerald" />
                      <span className="text-muted-foreground">Ollama detected on port 11434</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="ml-auto h-6 px-2 text-xs"
                        onClick={() => connectRuntime("ollama")}
                      >
                        Connect
                      </Button>
                    </div>
                  )}
                  {hardware.runtimes.lmstudio && (
                    <div className="flex items-center gap-2 text-sm">
                      <Dot tone="emerald" />
                      <span className="text-muted-foreground">LM Studio detected on port 1234</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="ml-auto h-6 px-2 text-xs"
                        onClick={() => connectRuntime("lmstudio")}
                      >
                        Connect
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </section>

        {/* 3 — browse models */}
        <section aria-label="Browse models" className="rounded-xl border border-border bg-card p-5">
          <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <SectionHeader icon={BookOpen} title="Browse models" />
              <TabsList className="h-8">
                <TabsTrigger value="installed" className="h-7 px-3 text-xs">
                  Installed
                </TabsTrigger>
                <TabsTrigger value="compatible" className="h-7 px-3 text-xs">
                  Compatible
                </TabsTrigger>
                <TabsTrigger value="new" className="h-7 px-3 text-xs">
                  New &amp; updated
                </TabsTrigger>
                <TabsTrigger value="search" className="h-7 px-3 text-xs">
                  Search
                </TabsTrigger>
              </TabsList>
            </div>

            {/* kind filter chips */}
            {tab !== "installed" && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {KIND_CHIPS.map((chip) => (
                  <button
                    key={chip.value}
                    type="button"
                    aria-pressed={kind === chip.value}
                    className={cn(
                      "rounded-full border px-2.5 py-1 text-xs transition-colors",
                      kind === chip.value
                        ? "border-primary/40 bg-primary/10 text-primary"
                        : "border-border/70 text-muted-foreground hover:bg-accent/40 hover:text-foreground"
                    )}
                    onClick={() => setKind(chip.value)}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            )}

            {tab === "installed" && (
              <TabsContent value="installed" className="mt-3">
                <div className="mb-3 flex flex-wrap items-center gap-1.5">
                  {(["all", "llm", "image"] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      aria-pressed={installedFilter === f}
                      className={cn(
                        "rounded-full border px-2.5 py-1 text-xs transition-colors",
                        installedFilter === f
                          ? "border-primary/40 bg-primary/10 text-primary"
                          : "border-border/70 text-muted-foreground hover:bg-accent/40 hover:text-foreground"
                      )}
                      onClick={() => setInstalledFilter(f)}
                    >
                      {f === "all" ? "All" : f === "llm" ? "Chat models" : "Image models"}
                    </button>
                  ))}
                  <Badge variant="secondary" className="ml-auto">
                    {visibleInstalled.length}
                  </Badge>
                </div>

                {visibleInstalled.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 py-8 text-center">
                    <BookOpen className="size-8 text-muted-foreground/40" aria-hidden />
                    <p className="text-sm text-muted-foreground">
                      Nothing installed here yet — check the Compatible tab or
                      search HuggingFace.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {visibleInstalled.map((m) => {
                      const active = m.loaded || runtime?.loaded === m.file;
                      return (
                        <div
                          key={m.file}
                          className={cn(
                            "flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border px-3 py-2.5",
                            active ? "border-emerald-500/30 bg-emerald-500/5" : "border-border/70"
                          )}
                        >
                          <FileType2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                          <span className="min-w-0 flex-1 truncate font-mono text-sm" title={m.file}>
                            {m.file}
                          </span>
                          {m.kind === "image" ? (
                            <Badge variant="outline" className="shrink-0 border-emerald-500/40 text-[10px] text-emerald-600 dark:text-emerald-400">
                              image
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px]">
                              chat
                            </Badge>
                          )}
                          {active && (
                            <Badge className="shrink-0 border-transparent bg-emerald-500/15 text-emerald-500">
                              loaded
                            </Badge>
                          )}
                          <Badge variant="secondary" className="shrink-0">
                            {fmtGB(m.sizeGB)}
                          </Badge>
                          {m.kind === "image" ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 shrink-0 gap-1 px-2.5 text-xs"
                              onClick={() => setView("gallery")}
                            >
                              <Images className="size-3.5" aria-hidden />
                              Use in Gallery
                            </Button>
                          ) : active ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 shrink-0 px-2.5 text-xs"
                              onClick={() => void unloadModel()}
                            >
                              Unload
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 shrink-0 gap-1 px-2.5 text-xs"
                              onClick={() => void activateModel(m.file)}
                            >
                              <MessageSquare className="size-3.5" aria-hidden />
                              Use in chat
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7 shrink-0 text-muted-foreground hover:text-red-500"
                            aria-label={`Delete ${m.file}`}
                            onClick={() => void removeModel(m.file)}
                          >
                            <Trash2 className="size-3.5" aria-hidden />
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </TabsContent>
            )}

            {(tab === "compatible" || tab === "new") && (
              <TabsContent value={tab} className="mt-3">
                {currentCatalog?.loading && (
                  <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" aria-hidden />
                    {tab === "compatible" ? "Finding models that fit this machine…" : "Fetching the newest models…"}
                  </div>
                )}
                {currentCatalog?.error && (
                  <p className="flex items-center gap-2 py-3 text-sm text-destructive">
                    <TriangleAlert className="size-4 shrink-0" aria-hidden />
                    {currentCatalog.error}
                  </p>
                )}
                {currentCatalog && !currentCatalog.loading && currentCatalog.models.length === 0 && !currentCatalog.error && (
                  <p className="py-4 text-sm text-muted-foreground">
                    {tab === "compatible"
                      ? "Nothing found for this filter — try another kind, or raise the machine budget."
                      : "Nothing new found for this filter right now."}
                  </p>
                )}
                {currentCatalog && currentCatalog.models.length > 0 && (
                  <div className="max-h-[28rem] space-y-2 overflow-y-auto pr-1">
                    {currentCatalog.models.map((m) => (
                      <CatalogRow
                        key={m.repo}
                        model={m}
                        expanded={expanded.has(m.repo)}
                        detail={details[m.repo] ?? null}
                        detailLoading={detailLoading.has(m.repo)}
                        onToggle={toggleExpanded}
                        onDownload={(repo, file, shards) => void startDownload(repo, file, shards)}
                        busyKeys={busyKeys}
                      />
                    ))}
                  </div>
                )}
                {tab === "compatible" && hardware && !currentCatalog?.loading && currentCatalog?.models.length ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Filtered by this machine&apos;s ≈{hardware.budgetGB} GB weight
                    budget. Models marked <span className="text-amber-500">heavy</span> in
                    other tabs would still download, but may not run well.
                  </p>
                ) : null}
              </TabsContent>
            )}

            <TabsContent value="search" className="mt-3">
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void runSearch(query);
                }}
              >
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="qwen3 4b · flux schnell · sdxl · whisper…"
                  aria-label="Search HuggingFace models"
                  className="h-9 flex-1"
                />
                <Button
                  type="submit"
                  size="sm"
                  className="h-9 gap-1.5 px-3"
                  disabled={!query.trim() || currentCatalog?.loading}
                >
                  {currentCatalog?.loading ? (
                    <Loader2 className="size-4 animate-spin" aria-hidden />
                  ) : (
                    <Search className="size-4" aria-hidden />
                  )}
                  Search HuggingFace
                </Button>
              </form>
              <p className="mt-2 text-xs text-muted-foreground">
                Searches every model kind — chat, vision, image generators,
                audio. Select a result to see all its quantized variants.
              </p>

              {currentCatalog?.loading && (
                <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                  Searching HuggingFace…
                </div>
              )}
              {currentCatalog?.error && (
                <p className="mt-4 flex items-center gap-2 text-sm text-destructive">
                  <TriangleAlert className="size-4 shrink-0" aria-hidden />
                  {currentCatalog.error}
                </p>
              )}
              {currentCatalog && !currentCatalog.loading && currentCatalog.models.length === 0 && query.trim() && (
                <p className="mt-4 text-sm text-muted-foreground">No models found — try another search.</p>
              )}
              {currentCatalog && currentCatalog.models.length > 0 && (
                <div className="mt-3 max-h-96 space-y-2 overflow-y-auto pr-1">
                  {currentCatalog.models.map((m) => (
                    <CatalogRow
                      key={m.repo}
                      model={m}
                      expanded={expanded.has(m.repo)}
                      detail={details[m.repo] ?? null}
                      detailLoading={detailLoading.has(m.repo)}
                      onToggle={toggleExpanded}
                      onDownload={(repo, file, shards) => void startDownload(repo, file, shards)}
                      busyKeys={busyKeys}
                    />
                  ))}
                </div>
              )}
            </TabsContent>
          </Tabs>
        </section>

        {/* 4 — downloads (only when present) */}
        {visibleJobs.length > 0 && (
          <section aria-label="Downloads" className="rounded-xl border border-border bg-card p-5">
            <SectionHeader icon={ArrowDownToLine} title="Downloads">
              <Badge variant="secondary" className="ml-auto">
                {activeCount} active
              </Badge>
            </SectionHeader>
            <div className="mt-3 space-y-3">
              {visibleJobs.map((job) => (
                <DownloadRow
                  key={job.id}
                  job={job}
                  onCancel={(id) => void cancelJob(id)}
                  onDismiss={dismissJob}
                />
              ))}
            </div>
          </section>
        )}

        {/* 5 — local runtime */}
        <section aria-label="Local runtime" className="rounded-xl border border-border bg-card p-5">
          <SectionHeader icon={CircuitBoard} title="Runtime" />

          {!runtime ? (
            <div className="mt-3 h-4 w-44 animate-pulse rounded bg-muted" />
          ) : runtime.available ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
              <Dot tone="emerald" />
              <span>Embedded llama.cpp engine ready</span>
              <Badge variant="outline">{runtime.gpu === false ? "CPU" : String(runtime.gpu)}</Badge>
            </div>
          ) : (
            <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
              <div className="flex items-center gap-2 text-amber-500">
                <TriangleAlert className="size-4 shrink-0" aria-hidden />
                The embedded runtime could not load on this machine.
              </div>
              {runtime.error && (
                <p className="mt-1.5 break-words font-mono text-xs text-muted-foreground">{runtime.error}</p>
              )}
              <p className="mt-1.5 text-xs text-muted-foreground">
                You can still run local models via any OpenAI-compatible server
                (Ollama, LM Studio, llama.cpp server) — set it in Settings → AI
                Engine.
              </p>
            </div>
          )}

          {runtime?.loaded && (
            <div className="mt-2 flex items-center gap-2 text-sm">
              <Dot tone="amber" />
              <span>
                Loaded: <span className="font-mono text-xs">{runtime.loaded}</span>
              </span>
            </div>
          )}

          <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
            <Sparkles className="size-4 shrink-0" aria-hidden />
            <span>Image models run in the Gallery with its own lightweight engine — pick one under Gallery → Model.</span>
          </div>

          <div className="mt-4 border-t border-border/70 pt-3">
            <button
              type="button"
              onClick={() => setConnectOpen((v) => !v)}
              aria-expanded={connectOpen}
              className="flex w-full items-center gap-2 text-left text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              <PlugZap className="size-4 shrink-0" aria-hidden />
              Use Ollama / LM Studio instead
              <ChevronDown
                className={cn("ml-auto size-4 shrink-0 transition-transform", connectOpen && "rotate-180")}
                aria-hidden
              />
            </button>

            {connectOpen && (
              <form className="mt-3 space-y-2" onSubmit={onConnectSubmit}>
                <Input
                  value={connectBase}
                  onChange={(e) => setConnectBase(e.target.value)}
                  placeholder="http://127.0.0.1:11434/v1"
                  aria-label="OpenAI-compatible base URL"
                  className="h-9 font-mono text-xs"
                />
                <div className="grid gap-2 sm:grid-cols-2">
                  <Input
                    type="password"
                    value={connectKey}
                    onChange={(e) => setConnectKey(e.target.value)}
                    placeholder="API key (optional)"
                    aria-label="API key (optional)"
                    autoComplete="off"
                    className="h-9"
                  />
                  <Input
                    value={connectModel}
                    onChange={(e) => setConnectModel(e.target.value)}
                    placeholder="Model (optional — auto-detected)"
                    aria-label="Model name (optional)"
                    className="h-9 font-mono text-xs"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    className="h-8 gap-1.5 px-3 text-xs"
                    disabled={connecting || !connectBase.trim()}
                  >
                    {connecting ? (
                      <Loader2 className="size-3.5 animate-spin" aria-hidden />
                    ) : (
                      <PlugZap className="size-3.5" aria-hidden />
                    )}
                    Test &amp; use
                  </Button>
                  <span className="text-xs text-muted-foreground">Works with any OpenAI-compatible endpoint.</span>
                </div>
              </form>
            )}
          </div>
        </section>

        {/* 6 — footer note */}
        <p className="rounded-xl border border-border/60 bg-card/50 px-4 py-3 text-xs text-muted-foreground">
          Models are stored in <span className="font-mono">data/workspace/models</span>. Downloads
          resume from scratch if interrupted; .part files are cleaned automatically.
        </p>
      </div>
    </div>
  );
}
