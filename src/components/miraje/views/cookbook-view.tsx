"use client";

// Cookbook — download & run local LLMs (GGUF) from HuggingFace, scan the machine
// for compatible models, manage the embedded runtime / OpenAI-compatible engines.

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
  Loader2,
  MemoryStick,
  PlugZap,
  Search,
  Trash2,
  TriangleAlert,
  Unplug,
  X,
  type LucideIcon,
} from "lucide-react";
import { apiGet, apiSend } from "@/lib/miraje/api";
import type {
  AiEngineInfo,
  DownloadJob,
  HfModel,
  HardwareInfo,
  LocalModel,
  LocalRuntimeStatus,
} from "@/lib/miraje/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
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

/* ---- HuggingFace result row ---- */

function HfResultRow({
  model,
  expanded,
  onToggle,
  onDownload,
  busyKeys,
}: {
  model: HfModel;
  expanded: boolean;
  onToggle: (repo: string) => void;
  onDownload: (repo: string, file: string) => void;
  busyKeys: Set<string>;
}) {
  const ggufFiles = model.files.filter((f) =>
    f.name.toLowerCase().endsWith(".gguf")
  );
  const best = model.bestFile;
  const mainBusy = best ? busyKeys.has(busyKey(model.repo, best.name)) : false;

  return (
    <div className="rounded-lg border border-border/70">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-sm" title={model.repo}>
            {model.repo}
          </div>
          {model.bestFile && (
            <div
              className="truncate font-mono text-xs text-muted-foreground"
              title={model.bestFile.name}
            >
              {model.bestFile.name}
            </div>
          )}
        </div>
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
        {best && (
          <Badge variant="secondary" className="shrink-0">
            {fmtGB(best.sizeGB)}
          </Badge>
        )}
        {ggufFiles.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0 text-muted-foreground"
            aria-label={`${expanded ? "Hide" : "Show"} all GGUF files of ${model.repo}`}
            aria-expanded={expanded}
            onClick={() => onToggle(model.repo)}
          >
            <ChevronDown
              className={cn(
                "size-4 transition-transform",
                expanded && "rotate-180"
              )}
              aria-hidden
            />
          </Button>
        )}
        {best && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            disabled={mainBusy}
            onClick={() => onDownload(model.repo, best.name)}
          >
            {mainBusy ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <Download className="size-3.5" aria-hidden />
            )}
            Download
          </Button>
        )}
      </div>

      {expanded && ggufFiles.length > 0 && (
        <div className="space-y-1 border-t border-border/70 px-3 py-2">
          {ggufFiles.map((f) => {
            const busy = busyKeys.has(busyKey(model.repo, f.name));
            return (
              <div
                key={f.name}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded px-1 py-1 hover:bg-accent/40"
              >
                <FileType2
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <span
                  className="min-w-0 flex-1 truncate font-mono text-xs"
                  title={f.name}
                >
                  {f.name}
                </span>
                <Badge variant="outline" className="shrink-0 text-[11px]">
                  {fmtGB(f.sizeGB)}
                </Badge>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 shrink-0 gap-1 px-2 text-xs"
                  disabled={busy}
                  onClick={() => onDownload(model.repo, f.name)}
                >
                  {busy ? (
                    <Loader2 className="size-3 animate-spin" aria-hidden />
                  ) : (
                    <Download className="size-3" aria-hidden />
                  )}
                  Download
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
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
          <TriangleAlert
            className="size-4 shrink-0 text-red-500"
            aria-hidden
          />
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
  const pct = indeterminate
    ? 0
    : Math.min(100, (job.loadedBytes / job.totalBytes) * 100);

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
          <Progress
            value={pct}
            aria-label={`Downloading ${job.file}: ${Math.round(pct)}%`}
          />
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
  /* machine + engine + models */
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [hwError, setHwError] = useState<string | null>(null);
  const [models, setModels] = useState<LocalModel[]>([]);
  const [runtime, setRuntime] = useState<LocalRuntimeStatus | null>(null);
  const [engine, setEngine] = useState<AiEngineInfo | null>(null);

  /* downloads */
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const jobsRef = useRef<DownloadJob[]>([]);
  const settledJobsRef = useRef<Set<string>>(new Set());

  /* HuggingFace search */
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [results, setResults] = useState<HfModel[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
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

  /* on mount: hardware scan + models + engine, in parallel */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [hw, boot] = await Promise.allSettled([
        apiGet<HardwareInfo>("/api/cookbook/hardware"),
        apiGet<ModelsResponse>("/api/cookbook/models"),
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

    const doneIds = new Set(
      finished.filter((j) => j.status === "done").map((j) => j.id)
    );
    const goneIds = new Set(
      finished.filter((j) => j.status === "cancelled").map((j) => j.id)
    );

    for (const j of finished) {
      if (doneIds.has(j.id)) toast.success(`Model downloaded: ${j.file}`);
    }
    if (doneIds.size > 0 || goneIds.size > 0) {
      setJobs((prev) =>
        prev.filter((p) => !doneIds.has(p.id) && !goneIds.has(p.id))
      );
    }
    if (doneIds.size > 0) void refresh();
  }, [jobs, refresh]);

  /* ---- actions ---- */

  const runSearch = useCallback(async (raw: string) => {
    const q = raw.trim();
    if (!q) return;
    const term = /\bgguf\b/i.test(q) ? q : `${q} gguf`;
    setSearching(true);
    try {
      const res = await apiGet<{ models: HfModel[] }>(
        `/api/cookbook/search?q=${encodeURIComponent(term)}`
      );
      setResults(res.models ?? []);
      setSearched(true);
      setExpanded(new Set());
    } catch (err) {
      toast.error(errMessage(err, "HuggingFace search failed"));
    } finally {
      setSearching(false);
    }
  }, []);

  const startDownload = useCallback(async (repo: string, file: string) => {
    const key = busyKey(repo, file);
    setBusyKeys((prev) => new Set(prev).add(key));
    try {
      const res = await apiSend<{ job: DownloadJob }>("/api/cookbook/download", "POST", {
        repo,
        file,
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
  }, []);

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
        await apiSend(
          `/api/cookbook/models?file=${encodeURIComponent(file)}`,
          "DELETE"
        );
        toast.success(`Deleted ${file}`);
        await refresh();
      } catch (err) {
        toast.error(errMessage(err, "Could not delete model"));
      }
    },
    [refresh]
  );

  const setBuiltinEngine = useCallback(async () => {
    try {
      await apiSend("/api/ai-engine", "PUT", { provider: { mode: "builtin" } });
      toast.success("Chat engine set to Built-in (Miraje cloud)");
      await refresh();
    } catch (err) {
      toast.error(errMessage(err, "Could not switch engine"));
    }
  }, [refresh]);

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
    (kind: "ollama" | "lmstudio") => {
      const base =
        kind === "ollama"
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

  const toggleExpanded = useCallback((repo: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(repo)) next.delete(repo);
      else next.add(repo);
      return next;
    });
  }, []);

  /* ---- derived ---- */

  const engineInfo = useMemo(() => {
    if (!engine) return null;
    const p = engine.provider;
    if (p.mode === "local") {
      return { tone: "emerald" as const, text: `Local — ${p.localFile || "model"}` };
    }
    if (p.mode === "openai") {
      return {
        tone: "amber" as const,
        text: `OpenAI-compatible — ${p.baseUrl || "custom endpoint"}`,
      };
    }
    return { tone: "muted" as const, text: "Built-in (Miraje cloud)" };
  }, [engine]);

  const visibleJobs = useMemo(
    () => jobs.filter((j) => j.status !== "cancelled"),
    [jobs]
  );
  const activeCount = visibleJobs.filter((j) => j.status === "downloading").length;

  /* ---- render ---- */

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-4 px-4 pt-6 pb-6">
        {/* 1 — header */}
        <header className="space-y-1.5">
          <h1 className="text-2xl font-semibold tracking-tight">Cookbook</h1>
          <p className="text-sm text-muted-foreground">
            Serve local intelligence — download open LLMs from HuggingFace and
            run them right on this machine.
          </p>
          {engineInfo && engine && (
            <div className="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted-foreground">
              <Dot tone={engineInfo.tone} />
              <span>
                Chat engine: <span className="text-foreground/80">{engineInfo.text}</span>
              </span>
              {engine.provider.mode !== "builtin" && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 gap-1 px-2 text-xs text-muted-foreground"
                  onClick={() => void setBuiltinEngine()}
                >
                  <Unplug className="size-3" aria-hidden />
                  Use built-in
                </Button>
              )}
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
                  <div
                    key={i}
                    className="space-y-2 rounded-lg border border-border/60 p-3"
                  >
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
                  <div className="text-xs text-muted-foreground">
                    {hardware.cores} cores
                  </div>
                </StatTile>
                <StatTile icon={MemoryStick} label="RAM">
                  <div>{hardware.ramGB} GB</div>
                  <div className="text-xs text-muted-foreground">
                    {hardware.ramFreeGB} GB free
                  </div>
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
                          <Badge
                            variant="outline"
                            className="px-1 py-0 text-[10px] uppercase"
                          >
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
                  <div className="text-xs text-muted-foreground">
                    free for models
                  </div>
                </StatTile>
              </div>

              <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="text-lg font-medium">
                  Fits: {hardware.maxParams}
                </span>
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
                          <div
                            className="truncate text-xs text-muted-foreground"
                            title={`${rec.repo} · ${rec.file}`}
                          >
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
                          Download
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
                      <span className="text-muted-foreground">
                        Ollama detected on port 11434
                      </span>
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
                      <span className="text-muted-foreground">
                        LM Studio detected on port 1234
                      </span>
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

        {/* 3 — HuggingFace search */}
        <section aria-label="HuggingFace search" className="rounded-xl border border-border bg-card p-5">
          <SectionHeader icon={Search} title="HuggingFace" />
          <form
            className="mt-3 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void runSearch(query);
            }}
          >
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="qwen3 4b instruct"
              aria-label="Search HuggingFace for GGUF models"
              className="h-9 flex-1"
            />
            <Button
              type="submit"
              size="sm"
              className="h-9 gap-1.5 px-3"
              disabled={searching || !query.trim()}
            >
              {searching ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : (
                <Search className="size-4" aria-hidden />
              )}
              Search HuggingFace
            </Button>
          </form>
          <p className="mt-2 text-xs text-muted-foreground">
            Finds GGUF quantized models — “gguf” is added to your query
            automatically.
          </p>

          {searching && (
            <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              Searching HuggingFace…
            </div>
          )}

          {!searching && searched && results.length === 0 && (
            <p className="mt-4 text-sm text-muted-foreground">
              No GGUF models found — try another search.
            </p>
          )}

          {results.length > 0 && (
            <div className="mt-3 max-h-96 space-y-2 overflow-y-auto pr-1">
              {results.map((m) => (
                <HfResultRow
                  key={m.repo}
                  model={m}
                  expanded={expanded.has(m.repo)}
                  onToggle={toggleExpanded}
                  onDownload={(repo, file) => void startDownload(repo, file)}
                  busyKeys={busyKeys}
                />
              ))}
            </div>
          )}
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

        {/* 5 — installed models */}
        <section aria-label="Installed models" className="rounded-xl border border-border bg-card p-5">
          <SectionHeader icon={HardDriveDownload} title="Installed models">
            <Badge variant="secondary" className="ml-auto">
              {models.length}
            </Badge>
          </SectionHeader>

          {models.length === 0 ? (
            <div className="mt-4 flex flex-col items-center gap-2 py-8 text-center">
              <BookOpen
                className="size-8 text-muted-foreground/40"
                aria-hidden
              />
              <p className="text-sm text-muted-foreground">
                No models yet — search HuggingFace above and download a GGUF
                file.
              </p>
            </div>
          ) : (
            <div className="mt-3 space-y-2">
              {models.map((m) => {
                const active = m.loaded || runtime?.loaded === m.file;
                return (
                  <div
                    key={m.file}
                    className={cn(
                      "flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border px-3 py-2.5",
                      active
                        ? "border-emerald-500/30 bg-emerald-500/5"
                        : "border-border/70"
                    )}
                  >
                    <FileType2
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-sm"
                      title={m.file}
                    >
                      {m.file}
                    </span>
                    {active && (
                      <Badge className="shrink-0 border-transparent bg-emerald-500/15 text-emerald-500">
                        loaded
                      </Badge>
                    )}
                    <Badge variant="secondary" className="shrink-0">
                      {fmtGB(m.sizeGB)}
                    </Badge>
                    {active ? (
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
                        className="h-7 shrink-0 px-2.5 text-xs"
                        onClick={() => void activateModel(m.file)}
                      >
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
        </section>

        {/* 6 — local runtime */}
        <section aria-label="Local runtime" className="rounded-xl border border-border bg-card p-5">
          <SectionHeader icon={CircuitBoard} title="Runtime" />

          {!runtime ? (
            <div className="mt-3 h-4 w-44 animate-pulse rounded bg-muted" />
          ) : runtime.available ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
              <Dot tone="emerald" />
              <span>Embedded llama.cpp engine ready</span>
              <Badge variant="outline">
                {runtime.gpu === false ? "CPU" : String(runtime.gpu)}
              </Badge>
            </div>
          ) : (
            <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
              <div className="flex items-center gap-2 text-amber-500">
                <TriangleAlert className="size-4 shrink-0" aria-hidden />
                The embedded runtime could not load on this machine.
              </div>
              {runtime.error && (
                <p className="mt-1.5 break-words font-mono text-xs text-muted-foreground">
                  {runtime.error}
                </p>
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
                Loaded:{" "}
                <span className="font-mono text-xs">{runtime.loaded}</span>
              </span>
            </div>
          )}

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
                className={cn(
                  "ml-auto size-4 shrink-0 transition-transform",
                  connectOpen && "rotate-180"
                )}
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
                  <span className="text-xs text-muted-foreground">
                    Works with any OpenAI-compatible endpoint.
                  </span>
                </div>
              </form>
            )}
          </div>
        </section>

        {/* 7 — footer note */}
        <p className="rounded-xl border border-border/60 bg-card/50 px-4 py-3 text-xs text-muted-foreground">
          Models are stored in{" "}
          <span className="font-mono">data/workspace/models</span>. Downloads
          resume from scratch if interrupted; .part files are cleaned
          automatically.
        </p>
      </div>
    </div>
  );
}
