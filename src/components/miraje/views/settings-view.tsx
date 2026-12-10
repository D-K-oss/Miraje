"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { loadSettings, saveSettings, DEFAULT_SETTINGS, useMiraje, type MirajeSettings } from "@/lib/miraje/store";
import { apiGet, apiSend, downloadText, relativeTime } from "@/lib/miraje/api";
import type { AiEngineInfo, LocalModel, PersonaDef, PersonasResponse, ProviderEngineInfo } from "@/lib/miraje/types";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Download,
  Upload,
  Trash2,
  Sun,
  Moon,
  Monitor,
  Check,
  Server,
  Plug,
  Cpu,
  Search,
  BrainCircuit,
  Loader2,
  ChevronRight,
  RefreshCw,
  CheckCircle2,
  Copy,
  AlertTriangle,
  Pencil,
  Plus,
  Users,
  Gauge,
  ImageOff,
  ImagePlus,
  ShieldCheck,
  KeyRound,
  Clock,
  Activity,
  HeartPulse,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import type { SearxngStatus } from "@/lib/miraje/searxng";

const ACCENTS: { name: string; oklch: string; preview: string }[] = [
  { name: "Sand (default)", oklch: "oklch(0.73 0.1 68)", preview: "#d9a066" },
  { name: "Ember", oklch: "oklch(0.68 0.13 45)", preview: "#d07a4e" },
  { name: "Moss", oklch: "oklch(0.7 0.11 140)", preview: "#8fae6f" },
  { name: "Sea", oklch: "oklch(0.68 0.09 200)", preview: "#6fa5ad" },
  { name: "Orchid", oklch: "oklch(0.7 0.11 320)", preview: "#c483c4" },
  { name: "Rosewood", oklch: "oklch(0.65 0.12 20)", preview: "#c46a5e" },
];

const FONT_FAMILIES: { id: "sans" | "serif" | "mono"; label: string; css: string }[] = [
  { id: "sans", label: "Sans", css: "system-ui, sans-serif" },
  { id: "serif", label: "Serif", css: "Georgia, serif" },
  { id: "mono", label: "Mono", css: "ui-monospace, monospace" },
];

const RADIUS_OPTS: { id: "sharp" | "soft" | "round"; label: string; px: string }[] = [
  { id: "sharp", label: "Sharp", px: "6px" },
  { id: "soft", label: "Soft", px: "12px" },
  { id: "round", label: "Round", px: "16px" },
];

const CHAT_WIDTH_OPTS: { id: "narrow" | "medium" | "wide"; label: string }[] = [
  { id: "narrow", label: "Narrow" },
  { id: "medium", label: "Medium" },
  { id: "wide", label: "Wide" },
];

const SEARCH_ENGINES = [
  { id: "duckduckgo", label: "DuckDuckGo (default — no key needed)" },
  { id: "searxng", label: "SearXNG (self-hosted instance)" },
  { id: "brave", label: "Brave Search API" },
  { id: "tavily", label: "Tavily API" },
  { id: "mcp", label: "MCP server" },
];

/* Miraje /api/search/test — search engine connectivity probe. */
interface SearchTestResult {
  ok: boolean;
  engine: string;
  fellBack: boolean;
  count: number;
  titles: string[];
  error?: string;
}

/* Miraje /api/health — the anti-freeze watchdog's numbers, live. */
interface ServerHealth {
  ok: boolean;
  reasons: string[];
  uptimeSec: number;
  heapUsedMb: number;
  heapLimitMb: number;
  heapRatio: number;
  rssMb: number;
  loopP99Ms: number;
  loopMaxMs: number;
  activeRuns: number;
  runs: { sessionId: string; rounds: number; phase: string; ageSec: number }[];
  browsers: { live: number; launched: number; leaked: number };
  node: string;
  supervised: boolean;
}

function ServerHealthCard() {
  const [health, setHealth] = useState<ServerHealth | null>(null);
  const [unreachable, setUnreachable] = useState(false);

  useEffect(() => {
    let alive = true;
    let busy = false;
    const tick = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const res = await fetch("/api/health", { signal: AbortSignal.timeout(8000), cache: "no-store" });
        const data = (await res.json()) as ServerHealth;
        if (!alive) return;
        setHealth(data);
        setUnreachable(false);
      } catch {
        if (alive) setUnreachable(true);
      } finally {
        busy = false;
      }
    };
    void tick();
    const iv = window.setInterval(() => void tick(), 5000);
    return () => {
      alive = false;
      window.clearInterval(iv);
    };
  }, []);

  const heapPct = health ? Math.round(health.heapRatio * 100) : 0;
  const lagBad = (health?.loopMaxMs ?? 0) >= 1000;
  const uptime = health
    ? health.uptimeSec >= 3600
      ? `${Math.floor(health.uptimeSec / 3600)}h ${Math.round((health.uptimeSec % 3600) / 60)}m`
      : health.uptimeSec >= 60
        ? `${Math.floor(health.uptimeSec / 60)}m ${health.uptimeSec % 60}s`
        : `${health.uptimeSec}s`
    : "—";

  return (
    <Card className="rounded-xl" aria-label="Server health">
      <CardContent className="p-6 space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Activity className="size-4 text-primary" />
          <h2 className="text-sm font-semibold">Server health</h2>
          <span className="text-xs text-muted-foreground">anti-freeze watchdog · live</span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {unreachable ? (
              <Badge variant="destructive" className="gap-1">
                <AlertTriangle className="size-3" /> server not answering
              </Badge>
            ) : health?.ok ? (
              <Badge variant="secondary" className="gap-1">
                <CheckCircle2 className="size-3" /> healthy
              </Badge>
            ) : health ? (
              <Badge variant="destructive" className="gap-1">
                <AlertTriangle className="size-3" /> {health.reasons[0] ?? "under pressure"}
              </Badge>
            ) : (
              <Badge variant="outline" className="gap-1">
                <Loader2 className="size-3 animate-spin" /> checking
              </Badge>
            )}
            <Badge variant={health?.supervised ? "secondary" : "outline"} className="gap-1">
              <HeartPulse className="size-3" />
              {health?.supervised ? "auto-restart armed" : "auto-restart: Docker only"}
            </Badge>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-border p-3">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Event loop</p>
            <p className={cn("mt-1 text-lg font-semibold tabular-nums", lagBad && "text-amber-600 dark:text-amber-400")}>
              {health ? `${health.loopMaxMs} ms` : "—"}
            </p>
            <p className="text-[11px] text-muted-foreground">worst delay in the last 10 s (p99 {health?.loopP99Ms ?? 0} ms)</p>
          </div>
          <div className="rounded-lg border border-border p-3">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Heap</p>
            <p className={cn("mt-1 text-lg font-semibold tabular-nums", heapPct >= 80 && "text-amber-600 dark:text-amber-400")}>
              {health ? `${health.heapUsedMb} MB` : "—"}
            </p>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
              <div
                className={cn("h-full rounded-full transition-all", heapPct >= 80 ? "bg-amber-500" : "bg-primary")}
                style={{ width: `${Math.min(100, heapPct)}%` }}
              />
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {heapPct}% of the {health?.heapLimitMb ?? 0} MB limit · the supervisor restarts at 92%
            </p>
          </div>
          <div className="rounded-lg border border-border p-3">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Process memory</p>
            <p className="mt-1 text-lg font-semibold tabular-nums">{health ? `${health.rssMb} MB` : "—"}</p>
            <p className="text-[11px] text-muted-foreground">RSS incl. browsers · up {uptime}</p>
          </div>
          <div className="rounded-lg border border-border p-3">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Agent runs · browsers</p>
            <p className="mt-1 text-lg font-semibold tabular-nums">
              {health ? `${health.activeRuns} · ${health.browsers.live}` : "—"}
            </p>
            <p className="text-[11px] text-muted-foreground">
              {health ? `${health.browsers.launched} launched, ${health.browsers.leaked} leaked since start` : ""}
            </p>
          </div>
        </div>

        {health && health.runs.length > 0 ? (
          <ul className="space-y-1" aria-label="Live agent runs">
            {health.runs.map((r) => (
              <li key={r.sessionId} className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="size-3 animate-spin text-primary" />
                <span className="font-mono">{r.sessionId.slice(-6)}</span>
                <span>
                  round {r.rounds} · {r.phase} · {r.ageSec >= 60 ? `${Math.floor(r.ageSec / 60)}m ${r.ageSec % 60}s` : `${r.ageSec}s`}
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        <p className="text-xs text-muted-foreground">
          Every 15 s the container&apos;s supervisor asks this endpoint. If the server stops answering, sits at 92% of its heap (the
          garbage-collection spiral that looks like a freeze) or exceeds <span className="font-mono">MIRAJE_MAX_RSS_MB</span>, it is
          restarted automatically — within about a minute instead of a manual container restart. An interrupted task keeps its
          transcript: the chat offers <strong>Continue task</strong>. Outside Docker (no supervisor) the numbers still show what the
          server is doing.
        </p>
      </CardContent>
    </Card>
  );
}

/* Miraje /api/cf-bypass — Cloudflare bypass status + manual clearances. */
interface CfClearanceRow {
  origin: string;
  host?: string;
  source: string;
  ua: string;
  ageMin?: number;
  expiresMin?: number;
  manual: boolean;
  cookiePreview?: string;
  savedAt?: number;
}
interface CfBypassInfo {
  enabled: boolean;
  browser: { available: boolean; path: string | null; headful: boolean; xvfb: boolean };
  flaresolverr: { configured: boolean; url: string };
  stats: { solves: number; passed: number; failed: number; lastSolveAt: number | null; lastOrigin: string | null; lastVia: string | null };
  clearances: CfClearanceRow[];
  manual: (CfClearanceRow & { cookiePreview: string })[];
}

/* Miraje updater — mirrors the /api/updater response (GET/POST). */
interface UpdaterCommit {
  sha: string;
  date: string;
  message: string;
}
interface UpdateCheck {
  upToDate: boolean;
  canSelfUpdate: boolean;
  local: UpdaterCommit | null;
  remote: UpdaterCommit | null;
  newCommits: UpdaterCommit[];
  checkedAt: string;
  error?: string;
  note?: string;
}
interface UpdateJob {
  running: boolean;
  logs: string[];
  done: boolean;
  success: boolean;
  error: string | null;
  targetSha: string | null;
  willRestart: boolean;
  startedAt: number | null;
}
interface UpdaterPayload {
  check: UpdateCheck;
  job: UpdateJob;
}

const MANUAL_UPDATE_CMD = "cd Miraje && git pull && docker compose up -d --build";

export function SettingsView() {
  const { setView } = useMiraje();
  const [settings, setSettings] = useState<MirajeSettings>(DEFAULT_SETTINGS);
  const [hydrated, setHydrated] = useState(false);
  const [importing, setImporting] = useState(false);
  // Custom accent (hex) — kept in sync with a non-preset settings.accent value.
  const [customAccent, setCustomAccent] = useState("");

  // ---- AI engine ----
  const [engine, setEngine] = useState<AiEngineInfo | null>(null);
  const [localModels, setLocalModels] = useState<LocalModel[]>([]);
  // saved engines (multiple providers, switchable anytime)
  const [providers, setProviders] = useState<ProviderEngineInfo[]>([]);
  const [activeProviderId, setActiveProviderId] = useState("");
  // engine editor (null = closed, "new" = creating, otherwise the engine being edited)
  const [editing, setEditing] = useState<ProviderEngineInfo | "new" | null>(null);
  const [form, setForm] = useState({ name: "", baseUrl: "", apiKey: "", model: "", contextTokens: "" });
  const [formModels, setFormModels] = useState<string[]>([]);
  const [formTesting, setFormTesting] = useState(false);
  const [formSaving, setFormSaving] = useState(false);
  const [formTest, setFormTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [searchTesting, setSearchTesting] = useState(false);
  const [searchTest, setSearchTest] = useState<SearchTestResult | null>(null);

  /** One fetch for everything engine-related (provider mirror + saved engines). */
  const fetchEngine = async () => {
    try {
      const info = await apiGet<AiEngineInfo>("api/ai-engine");
      setEngine(info);
      setProviders(info.providers ?? []);
      setActiveProviderId(info.activeProviderId ?? "");
    } catch {
      /* keep the last known state */
    }
  };

  // ---- SearXNG managed instance ----
  const [sxStatus, setSxStatus] = useState<SearxngStatus | null>(null);
  const [sxLoading, setSxLoading] = useState(false);
  const [sxInstalling, setSxInstalling] = useState(false);
  const [sxLines, setSxLines] = useState<string[]>([]);
  const [sxTesting, setSxTesting] = useState(false);
  const [sxTest, setSxTest] = useState<{ ok: boolean; count?: number; error?: string } | null>(null);
  const [sxConfirmRemove, setSxConfirmRemove] = useState(false);

  // ---- Cloudflare bypass ----
  const [cfInfo, setCfInfo] = useState<CfBypassInfo | null>(null);
  const [cfAdding, setCfAdding] = useState(false);
  const [cfSaving, setCfSaving] = useState(false);
  const [cfForm, setCfForm] = useState({ origin: "", cookie: "", ua: "" });
  const [cfFormError, setCfFormError] = useState<string | null>(null);

  const refreshCf = async () => {
    try {
      setCfInfo(await apiGet<CfBypassInfo>("api/cf-bypass"));
    } catch {
      /* status probe is best-effort */
    }
  };

  useEffect(() => {
    void refreshCf();
  }, []);

  const addCfClearance = async () => {
    if (!cfForm.origin.trim() || !cfForm.cookie.trim()) {
      setCfFormError("Site and cookie are both required.");
      return;
    }
    setCfSaving(true);
    setCfFormError(null);
    try {
      await apiSend<{ ok: boolean; error?: string }>("api/cf-bypass", "POST", {
        action: "add",
        origin: cfForm.origin.trim(),
        cookie: cfForm.cookie.trim(),
        ua: cfForm.ua.trim(),
      });
      toast.success("Clearance saved — fetches and downloads for this site will reuse it");
      setCfAdding(false);
      setCfForm({ origin: "", cookie: "", ua: "" });
      await refreshCf();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not save the clearance";
      setCfFormError(message);
      toast.error(message);
    } finally {
      setCfSaving(false);
    }
  };

  const deleteCfClearance = async (origin: string) => {
    try {
      await apiSend("api/cf-bypass", "POST", { action: "delete", origin });
      toast.success("Clearance removed");
      await refreshCf();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove the clearance");
    }
  };

  const refreshSxStatus = async () => {
    setSxLoading(true);
    try {
      setSxStatus(await apiGet<SearxngStatus>("api/search/searxng"));
    } catch {
      /* status probe is best-effort */
    } finally {
      setSxLoading(false);
    }
  };

  // load the managed-instance card whenever SearXNG is the selected engine
  useEffect(() => {
    if (engine?.search.engine === "searxng") void refreshSxStatus();
  }, [engine?.search.engine]);

  const testSearxngUrl = async () => {
    const url = engine?.search.searxngUrl?.trim();
    if (!url) {
      setSxTest({ ok: false, error: "Enter an instance URL first" });
      return;
    }
    setSxTesting(true);
    setSxTest(null);
    try {
      const res = await apiSend<{ ok: boolean; count?: number; error?: string }>("api/search/searxng", "POST", {
        action: "test",
        url,
      });
      setSxTest(res);
    } catch (err) {
      setSxTest({ ok: false, error: err instanceof Error ? err.message : "Test failed" });
    } finally {
      setSxTesting(false);
    }
  };

  /** One-click managed install — reads the NDJSON progress stream live. */
  const installSearxng = async () => {
    setSxInstalling(true);
    setSxLines([]);
    setSxTest(null);
    try {
      const res = await fetch("/api/search/searxng", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "install" }),
      });
      if (!res.ok || !res.body) throw new Error(`Install request failed (${res.status})`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let failed = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const l of lines) {
          if (!l.trim()) continue;
          try {
            const obj = JSON.parse(l) as {
              stage?: string;
              message?: string;
              log?: string;
              ok?: boolean;
              url?: string;
              error?: string;
            };
            if (obj.message || obj.log) {
              setSxLines((prev) => [...prev, obj.message || obj.log || ""]);
            }
            if (obj.ok === false && obj.error) failed = obj.error;
            if (obj.ok === true && obj.url) {
              setSxLines((prev) => [...prev, `SearXNG is live at ${obj.url}`]);
              toast.success("SearXNG installed — instance URL saved");
              if (engine) {
                setEngine({
                  ...engine,
                  search: { ...engine.search, engine: "searxng", searxngUrl: obj.url },
                });
              }
            }
          } catch {
            /* skip malformed line */
          }
        }
      }
      if (failed) {
        toast.error(failed);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Install failed");
    } finally {
      setSxInstalling(false);
      void refreshSxStatus();
    }
  };

  const uninstallSearxng = async () => {
    setSxInstalling(true);
    try {
      const res = await apiSend<{ ok: boolean; message: string }>("api/search/searxng", "POST", {
        action: "uninstall",
      });
      toast.success(res.message || "SearXNG removed");
      if (engine) {
        setEngine({
          ...engine,
          search: { ...engine.search, engine: res.message.includes("DuckDuckGo") ? "duckduckgo" : engine.search.engine, searxngUrl: "" },
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Uninstall failed");
    } finally {
      setSxConfirmRemove(false);
      setSxInstalling(false);
      void refreshSxStatus();
    }
  };

  // ---- Personas ----
  const [personas, setPersonas] = useState<PersonaDef[]>([]);
  const [defaultPersonaId, setDefaultPersonaId] = useState("assistant");
  const [personaFormOpen, setPersonaFormOpen] = useState(false);
  const [editingPersona, setEditingPersona] = useState<PersonaDef | null>(null);
  const [personaName, setPersonaName] = useState("");
  const [personaEmoji, setPersonaEmoji] = useState("");
  const [personaSystem, setPersonaSystem] = useState("");
  const [personaBusy, setPersonaBusy] = useState(false);

  // persona profile pictures (used as the assistant's avatar in chat)
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const avatarTargetRef = useRef<PersonaDef | null>(null);
  const [avatarBusyId, setAvatarBusyId] = useState<string | null>(null);

  // ---- Software updates ----
  const [updater, setUpdater] = useState<UpdaterPayload | null>(null);
  const [checking, setChecking] = useState(false);
  const [jobDismissed, setJobDismissed] = useState(false);
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const reloadTimer = useRef<number | null>(null);
  const handledJobAt = useRef<number | null>(null);

  useEffect(() => {
    const s = loadSettings();
    setSettings(s);
    // A custom accent is any accent that isn't one of the presets.
    if (s.accent && !ACCENTS.some((a) => a.oklch === s.accent)) setCustomAccent(s.accent);
    setHydrated(true);
    void fetchEngine();
    void apiGet<{ models: LocalModel[] }>("api/cookbook/models")
      .then((d) => setLocalModels(d.models ?? []))
      .catch(() => {});
    void fetchPersonas();
  }, []);

  const fetchPersonas = async () => {
    try {
      const data = await apiGet<PersonasResponse>("api/personas");
      setPersonas(data.personas ?? []);
      setDefaultPersonaId(data.default || "assistant");
    } catch {
      toast.error("Could not load personas");
    }
  };

  const openPersonaForm = (p?: PersonaDef) => {
    setEditingPersona(p ?? null);
    setPersonaName(p?.name ?? "");
    setPersonaEmoji(p?.emoji ?? "");
    setPersonaSystem(p?.system ?? "");
    setPersonaFormOpen(true);
  };

  const closePersonaForm = () => {
    setPersonaFormOpen(false);
    setEditingPersona(null);
    setPersonaName("");
    setPersonaEmoji("");
    setPersonaSystem("");
  };

  const savePersona = async () => {
    if (!personaName.trim()) {
      toast.error("Give the persona a name");
      return;
    }
    setPersonaBusy(true);
    try {
      const body = { name: personaName.trim(), emoji: personaEmoji.trim(), system: personaSystem };
      if (editingPersona) {
        await apiSend(`api/personas/${editingPersona.id}`, "PATCH", body);
        toast.success(`Persona “${body.name}” updated`);
      } else {
        await apiSend("api/personas", "POST", body);
        toast.success(`Persona “${body.name}” created`);
      }
      closePersonaForm();
      await fetchPersonas();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save the persona");
    } finally {
      setPersonaBusy(false);
    }
  };

  const deletePersona = async (p: PersonaDef) => {
    try {
      await apiSend(`api/personas/${p.id}`, "DELETE");
      toast.success(`Persona “${p.name}” deleted`);
      await fetchPersonas();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete the persona");
    }
  };

  const changeDefaultPersona = async (id: string) => {
    setDefaultPersonaId(id);
    try {
      await apiSend("api/personas", "PUT", { default: id });
      const p = personas.find((x) => x.id === id);
      toast.success(`New chats start as “${p?.name ?? id}”`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save the default persona");
      void fetchPersonas();
    }
  };

  const openAvatarPicker = (p: PersonaDef) => {
    avatarTargetRef.current = p;
    avatarInputRef.current?.click();
  };

  const onAvatarPicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const target = avatarTargetRef.current;
    e.target.value = ""; // allow re-picking the same file
    if (!file || !target) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Choose an image file (PNG, JPG, WebP, GIF)");
      return;
    }
    setAvatarBusyId(target.id);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/personas/${target.id}/avatar`, { method: "POST", body: fd });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? `Upload failed (${res.status})`);
      toast.success(`Picture set for “${target.name}” — it now shows on its chat replies`);
      await fetchPersonas();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not set the picture");
    } finally {
      setAvatarBusyId(null);
      avatarTargetRef.current = null;
    }
  };

  const removePersonaAvatar = async (p: PersonaDef) => {
    setAvatarBusyId(p.id);
    try {
      await apiSend(`api/personas/${p.id}/avatar`, "DELETE");
      toast.success(`Picture removed from “${p.name}”`);
      await fetchPersonas();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove the picture");
    } finally {
      setAvatarBusyId(null);
    }
  };

  // ---- Software updates: initial check, 1s polling while a job runs ----
  const fetchUpdater = async () => {
    try {
      setUpdater(await apiGet<UpdaterPayload>("api/updater"));
    } catch {
      /* keep the last known state (e.g. server restarting after an update) */
    }
  };

  useEffect(() => {
    void fetchUpdater();
  }, []);

  const jobRunning = updater?.job.running ?? false;

  useEffect(() => {
    if (!jobRunning) return;
    setJobDismissed(false);
    const t = window.setInterval(() => void fetchUpdater(), 1000);
    return () => window.clearInterval(t);
  }, [jobRunning]);

  // Auto-scroll the progress console as new lines arrive.
  useEffect(() => {
    const box = logBoxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [updater?.job.logs.length]);

  // A finished job: success → auto-reload shortly (prod restarts the container,
  // dev picks up the new sources); failure → error text + Check again below.
  useEffect(() => {
    const j = updater?.job;
    if (!j?.done || j.running) return;
    if (handledJobAt.current === (j.startedAt ?? -1)) return;
    handledJobAt.current = j.startedAt ?? -1;
    if (j.success && !reloadTimer.current) {
      reloadTimer.current = window.setTimeout(() => window.location.reload(), 6000);
    }
  }, [updater?.job]);

  useEffect(() => {
    return () => {
      if (reloadTimer.current) window.clearTimeout(reloadTimer.current);
    };
  }, []);

  const checkNow = async () => {
    setChecking(true);
    if (updater?.job.done) setJobDismissed(true);
    await fetchUpdater();
    setChecking(false);
  };

  const startUpdate = async () => {
    const remote = updater?.check.remote;
    if (!remote) return;
    try {
      await apiSend("api/updater", "POST", { action: "update", sha: remote.sha });
      setJobDismissed(false);
      await fetchUpdater();
      toast.success("Update started");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start the update");
    }
  };

  const copyManualCommand = async () => {
    try {
      await navigator.clipboard.writeText(MANUAL_UPDATE_CMD);
      toast.success("Update command copied");
    } catch {
      toast.error("Copy failed — select the command manually");
    }
  };

  const update = (patch: Partial<MirajeSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    saveSettings(next);
  };

  const applyTheme = (theme: MirajeSettings["theme"]) => {
    update({ theme });
    const dark =
      theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
  };

  const applyAccent = (accent: string | null) => {
    update({ accent });
    if (accent) {
      document.documentElement.style.setProperty("--primary", accent);
      document.documentElement.style.setProperty("--ring", accent);
    } else {
      document.documentElement.style.removeProperty("--primary");
      document.documentElement.style.removeProperty("--ring");
    }
  };

  const setMode = async (mode: AiEngineInfo["provider"]["mode"]) => {
    try {
      await apiSend("api/ai-engine", "PUT", { provider: { mode } });
      setEngine((e) => (e ? { ...e, provider: { ...e.provider, mode } } : e));
      toast.success(
        mode === "openai"
          ? "Using your OpenAI-compatible endpoint"
          : "Using the local model"
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not switch engine");
    }
  };

  // ---- engine editor: add / edit / test / activate / delete ----

  const openAddEngine = () => {
    setEditing("new");
    setForm({ name: "", baseUrl: "", apiKey: "", model: "", contextTokens: "" });
    setFormModels([]);
    setFormTest(null);
  };

  const openEditEngine = (p: ProviderEngineInfo) => {
    setEditing(p);
    setForm({ name: p.name, baseUrl: p.baseUrl, apiKey: "", model: p.model, contextTokens: p.contextTokens ? String(p.contextTokens) : "" });
    // models of the ACTIVE engine come free with the engine fetch; otherwise
    // discover them on demand via Test.
    setFormModels(p.id === activeProviderId ? engine?.provider.openaiModels ?? [] : []);
    setFormTest(null);
  };

  const closeEditor = () => {
    setEditing(null);
    setFormTest(null);
  };

  /** Test the endpoint in the form + fetch its model catalog into the combobox. */
  const testEngine = async () => {
    if (!form.baseUrl.trim()) {
      setFormTest({ ok: false, message: "Enter a base URL first" });
      return;
    }
    setFormTesting(true);
    setFormTest(null);
    try {
      const res = await apiSend<{ ok: boolean; models?: string[]; message: string }>("api/ai-engine", "POST", {
        baseUrl: form.baseUrl,
        apiKey: form.apiKey || undefined,
        ...(editing !== "new" ? { providerId: (editing as ProviderEngineInfo).id } : {}),
        ...(form.model ? { model: form.model } : {}),
      });
      if (res.models?.length) setFormModels(res.models);
      setFormTest({ ok: res.ok, message: res.message });
    } catch (err) {
      setFormTest({ ok: false, message: err instanceof Error ? err.message : "Connection failed" });
    } finally {
      setFormTesting(false);
    }
  };

  /** Create or update the engine; optionally activate it. */
  const saveEngine = async (activate: boolean) => {
    if (!form.name.trim()) {
      toast.error("Give the engine a name");
      return;
    }
    if (!form.baseUrl.trim()) {
      toast.error("Enter the base URL of the endpoint");
      return;
    }
    setFormSaving(true);
    try {
      if (editing === "new") {
        await apiSend("api/providers", "POST", {
          name: form.name,
          baseUrl: form.baseUrl,
          apiKey: form.apiKey || undefined,
          model: form.model || undefined,
          contextTokens: form.contextTokens.trim() ? Number(form.contextTokens) : 0,
          // the FIRST engine saved becomes the active one automatically
          activate: activate || providers.length === 0,
        });
        toast.success(`Engine “${form.name.trim()}” saved${activate || providers.length === 0 ? " and activated" : ""}`);
      } else {
        await apiSend(`api/providers/${(editing as ProviderEngineInfo).id}`, "PATCH", {
          name: form.name,
          baseUrl: form.baseUrl,
          apiKey: form.apiKey || undefined,
          model: form.model || undefined,
          contextTokens: form.contextTokens.trim() ? Number(form.contextTokens) : 0,
          activate,
        });
        toast.success(`Engine “${form.name.trim()}” updated`);
      }
      closeEditor();
      await fetchEngine();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save the engine");
    } finally {
      setFormSaving(false);
    }
  };

  /** Switch the active engine (mirrors it into the live provider settings). */
  const activateEngine = async (id: string) => {
    if (id === activeProviderId) return;
    try {
      await apiSend("api/providers", "PUT", { id });
      await fetchEngine();
      const p = providers.find((x) => x.id === id);
      toast.success(`“${p?.name ?? "Engine"}” is now the active AI engine`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not activate the engine");
    }
  };

  const deleteEngine = async (p: ProviderEngineInfo) => {
    if (!window.confirm(`Delete engine “${p.name}”? Its saved API key is removed too.`)) return;
    try {
      await apiSend(`api/providers/${p.id}`, "DELETE");
      if (editing !== null && editing !== "new" && (editing as ProviderEngineInfo).id === p.id) closeEditor();
      await fetchEngine();
      toast.success(`Engine “${p.name}” deleted`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete the engine");
    }
  };

  const pickLocalModel = async (file: string) => {
    try {
      await apiSend("api/cookbook/models", "POST", { action: "use", file });
      setEngine((e) => (e ? { ...e, provider: { ...e.provider, mode: "local", localFile: file } } : e));
      toast.success(`Chat engine set to ${file}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not select model");
    }
  };

  const saveSearch = async (patch: Partial<AiEngineInfo["search"]>) => {
    if (!engine) return;
    const next = { ...engine.search, ...patch };
    setEngine({ ...engine, search: next });
    try {
      await apiSend("api/ai-engine", "PUT", { search: patch });
    } catch {
      toast.error("Could not save search settings");
    }
  };

  const testSearch = async () => {
    setSearchTesting(true);
    setSearchTest(null);
    try {
      const mcp = engine?.search.engine === "mcp";
      const res = await apiSend<SearchTestResult>("api/search/test", "POST", {
        q: "openai news",
        engine: engine?.search.engine,
        ...(mcp ? { mcpUrl: engine.search.mcpUrl, mcpToken: engine.search.mcpToken, mcpTool: engine.search.mcpTool } : {}),
      });
      setSearchTest(res);
    } catch (err) {
      setSearchTest({
        ok: false,
        engine: "",
        fellBack: false,
        count: 0,
        titles: [],
        error: err instanceof Error ? err.message : "Search test failed",
      });
    } finally {
      setSearchTesting(false);
    }
  };

  const setEffort = async (value: string) => {
    if (!engine) return;
    const prev = engine.agent?.maxRounds ?? "10";
    setEngine({ ...engine, agent: { ...(engine.agent ?? { label: "", apiPacing: "7000" }), maxRounds: value } });
    try {
      await apiSend("api/ai-engine", "PUT", { agent: { maxRounds: value } });
      const labels: Record<string, string> = {
        "5": "Quick — up to 5 tool rounds",
        "10": "Standard — up to 10 tool rounds",
        "25": "Thorough — up to 25 tool rounds",
        "60": "Relentless — up to 60 tool rounds",
        infinite: "Infinite — works until the task is 100% done or you press Stop",
      };
      toast.success(`Task effort: ${labels[value] ?? value}`);
    } catch {
      setEngine({ ...engine, agent: { ...(engine.agent ?? { label: "", apiPacing: "7000" }), maxRounds: prev } });
      toast.error("Could not save the effort setting");
    }
  };

  const setPacing = async (value: string) => {
    if (!engine) return;
    const prev = engine.agent?.apiPacing ?? "7000";
    setEngine({ ...engine, agent: { ...(engine.agent ?? { label: "" }), apiPacing: value } });
    try {
      await apiSend("api/ai-engine", "PUT", { agent: { apiPacing: value } });
      const labels: Record<string, string> = {
        "0": "Off — no pause",
        "3000": "3 seconds",
        "5000": "5 seconds",
        "7000": "7 seconds",
        "10000": "10 seconds",
        "15000": "15 seconds",
      };
      toast.success(`API pacing: ${labels[value] ?? value}`);
    } catch {
      setEngine({ ...engine, agent: { ...(engine.agent ?? { label: "" }), apiPacing: prev } });
      toast.error("Could not save the pacing setting");
    }
  };

  const toggleLearning = async (v: boolean) => {
    if (!engine) return;
    setEngine({ ...engine, learning: v });
    try {
      await apiSend("api/ai-engine", "PUT", { learning: v });
      toast.success(v ? "Passive learning on — Miraje will remember and improve" : "Passive learning off");
    } catch {
      toast.error("Could not save");
    }
  };

  const exportBackup = async () => {
    try {
      const backup = await apiGet<unknown>("api/backup");
      downloadText(
        `miraje-backup-${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(backup, null, 2),
        "application/json"
      );
      toast.success("Backup exported");
    } catch {
      toast.error("Backup failed");
    }
  };

  const importBackup = async (file: File) => {
    setImporting(true);
    try {
      const text = await file.text();
      const data = JSON.parse(text) as unknown;
      await apiSend("api/backup", "POST", data);
      toast.success("Workspace restored — reloading…");
      setTimeout(() => window.location.reload(), 800);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Import failed");
    } finally {
      setImporting(false);
    }
  };

  const mode = engine?.provider.mode ?? "openai";
  const modeOptions = [
    { id: "openai" as const, label: "OpenAI-compatible", icon: Plug, hint: "Any /v1/chat/completions API" },
    { id: "local" as const, label: "Local model", icon: Cpu, hint: "GGUF from your Cookbook" },
  ];

  return (
    <div className="h-full overflow-y-auto" data-testid="settings-view">
      <div className="max-w-3xl mx-auto p-6 md:p-10 space-y-6">
        <header>
          <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
          <p className="text-sm text-muted-foreground mt-1">Tune Miraje to your taste. Everything saves instantly.</p>
        </header>

        {/* AI Engine */}
        <Card className="rounded-xl">
          <CardContent className="p-6 space-y-5">
            <div className="flex items-center gap-2">
              <BrainCircuit className="size-4 text-primary" />
              <h2 className="text-sm font-semibold">AI engine</h2>
              <span className="text-xs text-muted-foreground">powers chat, research and every AI assist</span>
            </div>

            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Engine mode">
              {modeOptions.map((opt) => {
                const Icon = opt.icon;
                const active = mode === opt.id;
                return (
                  <button
                    key={opt.id}
                    role="radio"
                    aria-checked={active}
                    onClick={() => void setMode(opt.id)}
                    className={cn(
                      "rounded-lg border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none",
                      active ? "border-primary/50 bg-primary/10" : "border-border hover:bg-accent/60"
                    )}
                  >
                    <div className="flex items-center gap-2 text-sm font-medium">
                      <Icon className="size-3.5" />
                      {opt.label}
                      {active && <Check className="size-3 text-primary ml-auto" />}
                    </div>
                    <div className="text-xs text-muted-foreground mt-1">{opt.hint}</div>
                  </button>
                );
              })}
            </div>

            {mode === "openai" && (
              <div className="space-y-3 rounded-lg border border-border p-4">
                {/* Saved engines list — capped height + scroll so the card never grows unbounded */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label className="text-xs text-muted-foreground">
                      Saved engines <span className="ml-1 opacity-70">click one to use it</span>
                    </Label>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1.5 rounded-lg text-xs"
                      onClick={openAddEngine}
                    >
                      <Plus className="size-3.5" /> Add engine
                    </Button>
                  </div>
                  {providers.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                      No engines saved yet — add your first OpenAI-compatible endpoint (OpenAI, OpenRouter,
                      Groq, Ollama, LM Studio…).
                    </p>
                  ) : (
                    <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1" role="radiogroup" aria-label="Saved engines">
                      {providers.map((p) => {
                        const active = p.id === activeProviderId;
                        return (
                          <div
                            key={p.id}
                            className={cn(
                              "group flex items-center gap-2 rounded-lg border px-3 py-2 transition-colors",
                              active ? "border-primary/50 bg-primary/10" : "border-border hover:bg-accent/60"
                            )}
                          >
                            <button
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => void activateEngine(p.id)}
                              className="flex min-w-0 flex-1 flex-col items-start text-left"
                            >
                              <span className="flex w-full items-center gap-1.5 text-sm font-medium">
                                {p.name}
                                {active && (
                                  <Badge className="rounded-full px-1.5 py-0 text-[10px] font-medium">Active</Badge>
                                )}
                              </span>
                              <span className="w-full truncate font-mono text-[11px] text-muted-foreground">
                                {p.baseUrl}
                                {p.model ? ` · ${p.model}` : ""}
                                {p.hasKey ? " · key saved" : ""}
                              </span>
                            </button>
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`Edit ${p.name}`}
                                className="size-7 rounded-md"
                                onClick={() => openEditEngine(p)}
                              >
                                <Pencil className="size-3.5" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`Delete ${p.name}`}
                                className="size-7 rounded-md text-muted-foreground hover:text-destructive"
                                onClick={() => void deleteEngine(p)}
                              >
                                <Trash2 className="size-3.5" />
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Engine editor — a CENTERED modal: with many saved engines the
                    old inline form opened below the fold and looked like the
                    “Add engine” button did nothing at all. */}
                <Dialog open={editing !== null} onOpenChange={(open) => { if (!open) closeEditor(); }}>
                  <DialogContent className="sm:max-w-2xl rounded-xl">
                    <DialogHeader>
                      <DialogTitle>{editing === "new" ? "New engine" : `Edit “${form.name}”`}</DialogTitle>
                      <DialogDescription>
                        Connect any OpenAI-compatible endpoint. Keys are stored server-side only.
                      </DialogDescription>
                    </DialogHeader>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-2">
                        <Label htmlFor="eng-name" className="text-xs text-muted-foreground">Name</Label>
                        <Input
                          id="eng-name"
                          placeholder="e.g. Groq, OpenRouter, Ollama"
                          value={form.name}
                          onChange={(e) => setForm({ ...form, name: e.target.value })}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="eng-url" className="text-xs text-muted-foreground">
                          Base URL (OpenAI-compatible /v1)
                        </Label>
                        <Input
                          id="eng-url"
                          placeholder="https://api.openai.com/v1 · http://127.0.0.1:11434/v1"
                          value={form.baseUrl}
                          onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                        />
                      </div>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-2">
                        <Label htmlFor="eng-key" className="text-xs text-muted-foreground">
                          API key{" "}
                          {editing !== null && editing !== "new" && (editing as ProviderEngineInfo).hasKey
                            ? "(saved — leave blank to keep)"
                            : "(optional)"}
                        </Label>
                        <Input
                          id="eng-key"
                          type="password"
                          autoComplete="off"
                          placeholder={editing !== null && editing !== "new" && (editing as ProviderEngineInfo).hasKey ? "••••••••" : "sk-…"}
                          value={form.apiKey}
                          onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="eng-model" className="text-xs text-muted-foreground">
                          Model — pick from the list or type any name
                        </Label>
                        <div className="flex gap-2">
                          <Input
                            id="eng-model"
                            list="engine-model-options"
                            placeholder="e.g. llama3.2, gpt-4o-mini, qwen2.5:7b"
                            value={form.model}
                            onChange={(e) => setForm({ ...form, model: e.target.value })}
                            className="font-mono"
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            className="shrink-0 gap-1.5 rounded-lg"
                            onClick={() => void testEngine()}
                            disabled={formTesting || !form.baseUrl.trim()}
                          >
                            {formTesting ? (
                              <Loader2 className="size-3.5 animate-spin" />
                            ) : (
                              <RefreshCw className="size-3.5" />
                            )}
                            <span className="hidden sm:inline">{formTesting ? "Testing…" : "Test"}</span>
                          </Button>
                        </div>
                        <datalist id="engine-model-options">
                          {formModels.map((m) => (
                            <option key={m} value={m} />
                          ))}
                        </datalist>
                        {formModels.length > 0 && (
                          <p className="text-[11px] text-muted-foreground">
                            {formModels.length} models found — start typing to filter, or enter any name
                            manually.
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="eng-context" className="text-xs text-muted-foreground">
                        Context window (tokens) — leave empty to auto-detect
                      </Label>
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          id="eng-context"
                          type="number"
                          inputMode="numeric"
                          min={0}
                          step={1024}
                          placeholder="auto (128k, 200k, 1M…)"
                          value={form.contextTokens}
                          onChange={(e) => setForm({ ...form, contextTokens: e.target.value })}
                          className="w-44 font-mono"
                        />
                        <span className="text-[11px] text-muted-foreground">
                          Detected: {engine?.context?.tokens ? `${engine.context.tokens.toLocaleString("en-US")} tokens (${engine.context.source})` : "unknown"}
                          {engine?.context?.learned ? " — learned from the provider's own limit error" : ""}
                        </span>
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        Miraje reads the window from the provider&apos;s model list when available, otherwise from the model name.
                        Set it here when your endpoint does not publish it — the context bar and the agent&apos;s compaction budget use it.
                      </p>
                    </div>
                    {formTest && (
                      <p className={cn("text-xs", formTest.ok ? "text-primary" : "text-destructive")}>
                        {formTest.message}
                      </p>
                    )}
                    <DialogFooter className="mt-2 gap-wrap gap-2 flex-col sm:flex-row">
                      <Button
                        size="sm"
                        onClick={() => void saveEngine(false)}
                        disabled={formSaving}
                        className="gap-2 rounded-lg"
                      >
                        {formSaving && <Loader2 className="size-3.5 animate-spin" />}
                        {editing === "new" ? "Save engine" : "Save changes"}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void saveEngine(true)}
                        disabled={formSaving}
                        className="gap-2 rounded-lg"
                      >
                        <CheckCircle2 className="size-3.5" /> Save & use
                      </Button>
                      <Button size="sm" variant="ghost" onClick={closeEditor} disabled={formSaving} className="rounded-lg">
                        Cancel
                      </Button>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>

                <p className="text-xs text-muted-foreground">
                  Works with OpenAI, OpenRouter, Groq, Together, Ollama, LM Studio, llama.cpp server, vLLM —
                  anything speaking the OpenAI chat format. Save as many engines as you like and switch
                  between them anytime — images attached in Chat go straight to vision-capable models.
                </p>
              </div>
            )}

            {mode === "local" && (
              <div className="space-y-3 rounded-lg border border-border p-4">
                {localModels.length ? (
                  <div className="space-y-2">
                    <Label className="text-xs text-muted-foreground">Active GGUF model</Label>
                    <div className="max-h-44 overflow-y-auto space-y-1.5 pr-1">
                      {localModels.map((m) => (
                        <button
                          key={m.file}
                          onClick={() => void pickLocalModel(m.file)}
                          className={cn(
                            "w-full flex items-center gap-2 rounded-lg border px-3 h-9 text-left text-sm transition-colors",
                            engine?.provider.localFile === m.file || m.loaded
                              ? "border-primary/50 bg-primary/10"
                              : "border-border hover:bg-accent/60"
                          )}
                        >
                          <span className="font-mono text-xs truncate flex-1">{m.file}</span>
                          <span className="text-xs text-muted-foreground">{m.sizeGB} GB</span>
                          {(engine?.provider.localFile === m.file || m.loaded) && <Check className="size-3.5 text-primary" />}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">No GGUF models installed yet.</p>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  className="gap-2 rounded-lg"
                  onClick={() => setView("cookbook")}
                >
                  Open Cookbook <ChevronRight className="size-3.5" />
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Web search */}
        <Card className="rounded-xl">
          <CardContent className="p-6 space-y-4">
            <div className="flex items-center gap-2">
              <Search className="size-4 text-primary" />
              <h2 className="text-sm font-semibold">Web search</h2>
              <span className="text-xs text-muted-foreground">used by chat tools and Deep Research</span>
            </div>
            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">Search engine</Label>
              <Select
                value={engine?.search.engine ?? "duckduckgo"}
                onValueChange={(v) => void saveSearch({ engine: v })}
              >
                <SelectTrigger className="h-9" aria-label="Search engine">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SEARCH_ENGINES.map((e) => (
                    <SelectItem key={e.id} value={e.id}>{e.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {engine?.search.engine === "searxng" && (
              <div className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="searxng" className="text-xs text-muted-foreground">SearXNG instance URL</Label>
                  <div className="flex gap-2">
                    <Input
                      id="searxng"
                      placeholder="http://searx.local:8080 (JSON format must be enabled)"
                      value={engine.search.searxngUrl}
                      onChange={(e) => setEngine({ ...engine, search: { ...engine.search, searxngUrl: e.target.value } })}
                      onBlur={(e) => void saveSearch({ searxngUrl: e.target.value })}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      className="gap-1.5 shrink-0 rounded-lg"
                      onClick={() => void testSearxngUrl()}
                      disabled={sxTesting}
                    >
                      {sxTesting ? <Loader2 className="size-3.5 animate-spin" /> : <Plug className="size-3.5" />}
                      Test
                    </Button>
                  </div>
                  {sxTest && (
                    <p className={cn("text-xs", sxTest.ok ? "text-primary" : "text-destructive")}>
                      {sxTest.ok
                        ? `Instance works — returned ${sxTest.count ?? 0} results for a test query.`
                        : `Test failed: ${sxTest.error ?? "unknown error"}`}
                    </p>
                  )}
                </div>

                {/* Managed one-click install card */}
                <div className="rounded-lg border border-border p-4 space-y-3">
                  <div className="flex items-start gap-2">
                    <Server className="mt-0.5 size-4 shrink-0 text-primary" />
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="text-sm font-medium">Don&apos;t have a SearXNG instance?</p>
                      <p className="text-xs text-muted-foreground">
                        Miraje can install a private one with Docker, wire up its URL automatically and keep it
                        running across reboots. Uninstalling removes only the container Miraje created.
                      </p>
                    </div>
                  </div>

                  {sxStatus?.docker.available === false && (
                    <p className="text-xs text-destructive">
                      Docker is not available here ({sxStatus.docker.error}). Install Docker on the host machine, then
                      try again — or point Miraje at an existing instance above.
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    {sxStatus?.container === "running" && sxStatus.managed && (
                      <>
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-1 text-[11px] text-foreground">
                          <CheckCircle2 className="size-3 text-primary" />
                          Installed by Miraje — running{sxStatus.reachable ? " · healthy" : ""}
                        </span>
                        {sxConfirmRemove ? (
                          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                            Remove it?
                            <Button size="sm" variant="destructive" className="h-7 rounded-lg" onClick={() => void uninstallSearxng()} disabled={sxInstalling}>
                              Yes, uninstall
                            </Button>
                            <Button size="sm" variant="ghost" className="h-7" onClick={() => setSxConfirmRemove(false)}>
                              Cancel
                            </Button>
                          </span>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 gap-1.5 rounded-lg text-xs text-muted-foreground"
                            onClick={() => setSxConfirmRemove(true)}
                            disabled={sxInstalling}
                          >
                            <Trash2 className="size-3" />
                            Uninstall
                          </Button>
                        )}
                      </>
                    )}
                    {sxStatus?.container === "running" && sxStatus.managed === false && (
                      <span className="text-xs text-muted-foreground">A "{sxStatus.effectiveUrl?.replace(/^https?:\/\//, "").split(":")[0]}"-named container already exists and is not managed by Miraje.</span>
                    )}
                    {(sxStatus?.container === "missing" || sxStatus?.container === "exited") && (
                      <Button
                        size="sm"
                        className="gap-2 rounded-lg"
                        onClick={() => void installSearxng()}
                        disabled={sxInstalling}
                      >
                        {sxInstalling ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Download className="size-3.5" />
                        )}
                        {sxStatus.container === "exited" ? "Reinstall SearXNG" : "Install SearXNG automatically"}
                      </Button>
                    )}
                    {sxLoading && !sxStatus && (
                      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Loader2 className="size-3 animate-spin" /> Checking…
                      </span>
                    )}
                  </div>

                  {sxLines.length > 0 && (
                    <div className="max-h-32 overflow-y-auto rounded-md border border-border/70 bg-secondary/30 px-3 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
                      {sxLines.map((l, i) => (
                        <p key={i} className="whitespace-pre-wrap">{l}</p>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
            {engine?.search.engine === "brave" && (
              <div className="space-y-2">
                <Label htmlFor="brave" className="text-xs text-muted-foreground">Brave Search API key</Label>
                <Input
                  id="brave"
                  type="password"
                  placeholder="BSA…"
                  value={engine.search.braveKey}
                  onChange={(e) => setEngine({ ...engine, search: { ...engine.search, braveKey: e.target.value } })}
                  onBlur={(e) => void saveSearch({ braveKey: e.target.value })}
                />
              </div>
            )}
            {engine?.search.engine === "tavily" && (
              <div className="space-y-2">
                <Label htmlFor="tavily" className="text-xs text-muted-foreground">Tavily API key</Label>
                <Input
                  id="tavily"
                  type="password"
                  placeholder="tvly-…"
                  value={engine.search.tavilyKey}
                  onChange={(e) => setEngine({ ...engine, search: { ...engine.search, tavilyKey: e.target.value } })}
                  onBlur={(e) => void saveSearch({ tavilyKey: e.target.value })}
                />
              </div>
            )}
            {engine?.search.engine === "mcp" && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="mcpUrl" className="text-xs text-muted-foreground">MCP server URL</Label>
                  <Input
                    id="mcpUrl"
                    placeholder="https://your-host/mcp — Streamable HTTP endpoint"
                    value={engine.search.mcpUrl}
                    onChange={(e) => setEngine({ ...engine, search: { ...engine.search, mcpUrl: e.target.value } })}
                    onBlur={(e) => void saveSearch({ mcpUrl: e.target.value })}
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="mcpToken" className="text-xs text-muted-foreground">MCP auth token (optional)</Label>
                    <Input
                      id="mcpToken"
                      type="password"
                      placeholder="Bearer token (optional)"
                      value={engine.search.mcpToken}
                      onChange={(e) => setEngine({ ...engine, search: { ...engine.search, mcpToken: e.target.value } })}
                      onBlur={(e) => void saveSearch({ mcpToken: e.target.value })}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="mcpTool" className="text-xs text-muted-foreground">MCP tool name (optional)</Label>
                    <Input
                      id="mcpTool"
                      placeholder="auto-detect (tools/list)"
                      value={engine.search.mcpTool}
                      onChange={(e) => setEngine({ ...engine, search: { ...engine.search, mcpTool: e.target.value } })}
                      onBlur={(e) => void saveSearch({ mcpTool: e.target.value })}
                    />
                  </div>
                </div>
              </>
            )}
            <div className="flex flex-wrap items-start gap-3">
              <Button
                size="sm"
                variant="outline"
                className="h-9 shrink-0 gap-2 rounded-lg"
                onClick={() => void testSearch()}
                disabled={searchTesting}
              >
                {searchTesting ? <Loader2 className="size-3.5 animate-spin" /> : <Search className="size-3.5" />}
                Test search
              </Button>
              {searchTest && !searchTesting ? (
                searchTest.ok ? (
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                      ✓ {searchTest.count} result{searchTest.count === 1 ? "" : "s"} via {searchTest.engine}
                      {searchTest.fellBack ? " (fell back)" : ""}
                    </p>
                    {searchTest.titles.slice(0, 3).map((t, i) => (
                      <p key={i} className="truncate text-xs text-muted-foreground">· {t}</p>
                    ))}
                  </div>
                ) : (
                  <p className="min-w-0 flex-1 text-xs text-destructive">
                    ✗ {searchTest.error || "No results — check the engine settings above"}
                  </p>
                )
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              The chosen engine is used exactly as configured — if it fails, the error surfaces honestly here and in
              chat, so you always know what to fix.
            </p>
          </CardContent>
        </Card>

        {/* Server health (anti-freeze watchdog) */}
        <ServerHealthCard />

        {/* Cloudflare bypass */}
        <Card className="rounded-xl">
          <CardContent className="p-6 space-y-4">
            <div className="flex items-center gap-2">
              <ShieldCheck className="size-4 text-primary" />
              <h2 className="text-sm font-semibold">Cloudflare bypass</h2>
              <span className="text-xs text-muted-foreground">
                goes around "Just a moment…" walls when fetching or downloading
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={cfInfo?.enabled ? "secondary" : "destructive"} className="gap-1">
                {cfInfo?.enabled ? "enabled" : "disabled (MIRAJE_CF_BYPASS=0)"}
              </Badge>
              {cfInfo?.browser.available ? (
                <Badge variant="secondary" className="gap-1">
                  <CheckCircle2 className="size-3" />
                  browser solver {cfInfo.browser.headful ? "(headful" : "(headless"}
                  {cfInfo.browser.xvfb ? " + virtual display)" : ")"}
                </Badge>
              ) : (
                <Badge variant="outline" className="gap-1">
                  <AlertTriangle className="size-3" /> no browser solver — install chromium or paste a clearance
                </Badge>
              )}
              {cfInfo?.flaresolverr.configured ? (
                <Badge variant="secondary">FlareSolverr: {cfInfo.flaresolverr.url}</Badge>
              ) : null}
            </div>

            <p className="text-xs text-muted-foreground">
              When a fetch or download hits a Cloudflare challenge, Miraje automatically tries: the solved-cookie cache →
              a clearance you paste below → a FlareSolverr service (FLARESOLVERR_URL) → a headful Chromium that clicks
              the "Verify you are human" checkbox. Solved clearances are reused for ~25 minutes. From heavily-scored
              server IPs the automatic solve can fail — the pasted clearance is then the reliable route.
            </p>

            {cfInfo && (cfInfo.stats.solves > 0 || cfInfo.clearances.length > 0 || cfInfo.manual.length > 0) ? (
              <div className="rounded-lg border border-border p-3 space-y-2" aria-label="Bypass activity">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <ShieldCheck className="size-3" /> {cfInfo.stats.passed}/{cfInfo.stats.solves} challenges passed
                  </span>
                  {cfInfo.stats.lastSolveAt ? (
                    <span className="inline-flex items-center gap-1">
                      <Clock className="size-3" /> last: {cfInfo.stats.lastOrigin?.replace(/^https?:\/\//, "")} ·{" "}
                      {cfInfo.stats.lastVia ?? "failed"} · {relativeTime(new Date(cfInfo.stats.lastSolveAt).toISOString())}
                    </span>
                  ) : null}
                </div>
                {(cfInfo.manual.length > 0 || cfInfo.clearances.length > 0) && (
                  <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1" role="list" aria-label="Active clearances">
                    {cfInfo.manual.map((c) => (
                      <div key={`m-${c.origin}`} className="flex items-center gap-2 rounded-md bg-muted/50 px-2.5 py-1.5" role="listitem">
                        <KeyRound className="size-3.5 shrink-0 text-primary" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium">
                            {c.host ?? c.origin} <span className="text-muted-foreground">· pasted {c.ageMin} min ago</span>
                          </p>
                          <p className="truncate text-[11px] text-muted-foreground">{c.cookiePreview}</p>
                        </div>
                        <Button variant="ghost" size="icon" className="size-7" aria-label={`Remove clearance for ${c.host ?? c.origin}`} onClick={() => void deleteCfClearance(c.origin)}>
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    ))}
                    {cfInfo.clearances.map((c) => (
                      <div key={`a-${c.origin}`} className="flex items-center gap-2 rounded-md bg-muted/30 px-2.5 py-1.5" role="listitem">
                        <ShieldCheck className="size-3.5 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs">
                            {c.origin.replace(/^https?:\/\//, "")}{" "}
                            <span className="text-muted-foreground">
                              · solved ({c.source}) · valid {c.expiresMin} min
                            </span>
                          </p>
                        </div>
                        <Button variant="ghost" size="icon" className="size-7" aria-label={`Remove clearance for ${c.origin}`} onClick={() => void deleteCfClearance(c.origin)}>
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" className="h-8" onClick={() => setCfAdding(true)}>
                <Plus className="size-3.5" /> Paste a clearance
              </Button>
              <Button variant="ghost" size="sm" className="h-8 text-xs text-muted-foreground" onClick={() => void refreshCf()}>
                <RefreshCw className="size-3.5" /> Refresh status
              </Button>
            </div>

            <p className="text-[11px] text-muted-foreground">
              How to get a clearance: open the walled site once in your normal browser, press F12 → Network tab → click
              any request to the site → copy the <code>cf_clearance=…</code> value from the request Cookie header (and
              the User-Agent). Paste both here — Miraje reuses them for ~45 minutes.
            </p>
          </CardContent>
        </Card>

        {/* Personas */}
        <Card className="rounded-xl">
          <CardContent className="p-6 space-y-4">
            <div className="flex items-center gap-2">
              <Users className="size-4 text-primary" />
              <h2 className="text-sm font-semibold">Personas</h2>
              <span className="text-xs text-muted-foreground">
                personalities for new chats — the default applies when you start a conversation
              </span>
            </div>

            <div className="grid gap-1.5 sm:grid-cols-2" role="list" aria-label="Available personas">
              {personas.map((p) => {
                const isDefault = p.id === defaultPersonaId;
                return (
                  <div
                    key={p.id}
                    role="listitem"
                    className={cn(
                      "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-3 py-1.5",
                      isDefault ? "border-emerald-500/40 bg-emerald-500/5" : "border-border"
                    )}
                  >
                    <span
                      className={cn(
                        "flex shrink-0 items-center justify-center overflow-hidden",
                        p.avatarUrl
                          ? "size-8 rounded-full border border-border"
                          : "size-8 rounded-lg border border-border bg-secondary/60"
                      )}
                      aria-hidden
                    >
                      {p.avatarUrl ? (
                        <img src={p.avatarUrl} alt="" className="size-full object-cover" />
                      ) : (
                        <span className="text-sm">{p.emoji}</span>
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm" title={p.name}>{p.name}</span>
                    {isDefault && (
                      <span className="flex shrink-0 items-center gap-1 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                        <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
                        Default
                      </span>
                    )}
                    {p.builtin ? (
                      <Badge variant="outline" className="shrink-0 text-[10px] text-muted-foreground">Built-in</Badge>
                    ) : (
                      <Badge className="shrink-0 border border-primary/30 bg-primary/15 text-[10px] text-primary">Custom</Badge>
                    )}
                    <span className="flex shrink-0 items-center gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Set a profile picture for ${p.name}`}
                        title="Profile picture (used in chat)"
                        className="size-7 rounded-lg text-muted-foreground hover:text-foreground"
                        onClick={() => openAvatarPicker(p)}
                        disabled={avatarBusyId === p.id}
                      >
                        {avatarBusyId === p.id ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <ImagePlus className="size-3" />
                        )}
                      </Button>
                      {p.avatarUrl && (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove the picture from ${p.name}`}
                          title="Remove picture"
                          className="size-7 rounded-lg text-muted-foreground hover:text-destructive"
                          onClick={() => void removePersonaAvatar(p)}
                          disabled={avatarBusyId === p.id}
                        >
                          <ImageOff className="size-3" />
                        </Button>
                      )}
                      {!p.builtin && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Edit ${p.name}`}
                            className="size-7 rounded-lg text-muted-foreground hover:text-foreground"
                            onClick={() => openPersonaForm(p)}
                          >
                            <Pencil className="size-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Delete ${p.name}`}
                            className="size-7 rounded-lg text-muted-foreground hover:text-destructive"
                            onClick={() => void deletePersona(p)}
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </>
                      )}
                    </span>
                  </div>
                );
              })}
              {!personas.length && <p className="text-sm text-muted-foreground">Loading personas…</p>}
            </div>

            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-0 flex-1 space-y-1.5">
                <Label htmlFor="defaultPersona" className="text-xs text-muted-foreground">Default for new chats</Label>
                <Select value={defaultPersonaId} onValueChange={(v) => void changeDefaultPersona(v)}>
                  <SelectTrigger id="defaultPersona" className="h-9" aria-label="Default persona for new chats">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="max-h-64">
                    {personas.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        <span className="mr-1.5">{p.emoji}</span>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {!personaFormOpen && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-9 shrink-0 gap-2 rounded-lg"
                  onClick={() => openPersonaForm()}
                >
                  <Plus className="size-3.5" /> Add persona
                </Button>
              )}
            </div>

            {personaFormOpen && (
              <div className="space-y-3 rounded-lg border border-border p-4" aria-label={editingPersona ? "Edit persona" : "New persona"}>
                <div className="grid gap-3 sm:grid-cols-[1fr_5rem]">
                  <div className="space-y-2">
                    <Label htmlFor="personaName" className="text-xs text-muted-foreground">Name</Label>
                    <Input
                      id="personaName"
                      placeholder="e.g. Linux Wizard"
                      value={personaName}
                      onChange={(e) => setPersonaName(e.target.value.slice(0, 60))}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="personaEmoji" className="text-xs text-muted-foreground">Emoji</Label>
                    <Input
                      id="personaEmoji"
                      placeholder="✧"
                      value={personaEmoji}
                      onChange={(e) => setPersonaEmoji(Array.from(e.target.value)[0] ?? "")}
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="personaSystem" className="text-xs text-muted-foreground">System prompt</Label>
                  <Textarea
                    id="personaSystem"
                    placeholder="How should this persona behave?"
                    value={personaSystem}
                    onChange={(e) => setPersonaSystem(e.target.value)}
                    className="min-h-24 resize-none text-xs"
                  />
                </div>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    className="gap-2 rounded-lg"
                    onClick={() => void savePersona()}
                    disabled={personaBusy || !personaName.trim()}
                  >
                    {personaBusy && <Loader2 className="size-3.5 animate-spin" />}
                    {editingPersona ? "Save changes" : "Create persona"}
                  </Button>
                  <Button size="sm" variant="outline" className="rounded-lg" onClick={closePersonaForm} disabled={personaBusy}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}

            <p className="text-xs text-muted-foreground">
              Custom personas are saved in your workspace and appear in the chat composer next to the built-ins.
              Give any persona a profile picture — it is used as its avatar on chat replies.
            </p>
            <input
              ref={avatarInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="hidden"
              tabIndex={-1}
              aria-hidden
              onChange={(e) => void onAvatarPicked(e)}
            />
          </CardContent>
        </Card>

        {/* Agent effort */}
        <Card className="rounded-xl">
          <CardContent className="p-6 space-y-4">
            <div className="flex items-center gap-2">
              <Gauge className="size-4 text-primary" />
              <h2 className="text-sm font-semibold">Task effort</h2>
            </div>
            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">How hard should Miraje work on each task?</Label>
              <Select
                value={engine?.agent?.maxRounds ?? "10"}
                onValueChange={(v) => void setEffort(v)}
              >
                <SelectTrigger className="h-9 w-full max-w-sm rounded-lg" aria-label="Task effort">
                  <SelectValue placeholder="Standard" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="5">Quick — up to 5 tool rounds</SelectItem>
                  <SelectItem value="10">Standard — up to 10 tool rounds</SelectItem>
                  <SelectItem value="25">Thorough — up to 25 tool rounds</SelectItem>
                  <SelectItem value="60">Relentless — up to 60 tool rounds</SelectItem>
                  <SelectItem value="infinite">Infinite — until 100% done or you press Stop</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Controls how many tool steps (searches, skill runs, file fixes, downloads) the agent may spend on one
                request before it must wrap up. <span className="font-medium">Infinite</span> keeps working — reading
                skills, repairing broken scripts, retrying failures — until the task is fully complete or you press
                Stop in the chat.
              </p>
            </div>
            <Separator />
            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">API pacing — pause between AI requests</Label>
              <Select
                value={engine?.agent?.apiPacing ?? "7000"}
                onValueChange={(v) => void setPacing(v)}
              >
                <SelectTrigger className="h-9 w-full max-w-sm rounded-lg" aria-label="API pacing">
                  <SelectValue placeholder="7 seconds" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="0">Off — no pause (fast endpoints)</SelectItem>
                  <SelectItem value="3000">3 seconds</SelectItem>
                  <SelectItem value="5000">5 seconds</SelectItem>
                  <SelectItem value="7000">7 seconds (recommended for free tiers)</SelectItem>
                  <SelectItem value="10000">10 seconds</SelectItem>
                  <SelectItem value="15000">15 seconds</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Minimum pause between requests to the AI endpoint. Free/rate-limited APIs reject back-to-back calls
                and stall long multi-step tasks — pacing keeps every request inside the limit so the task runs to
                100% without interruptions. The pause also applies automatically (and adapts) whenever the endpoint
                reports a rate limit, even when set to Off.
              </p>
            </div>
          </CardContent>
        </Card>

        {/* Learning & skills */}
        <Card className="rounded-xl">
          <CardContent className="p-6 space-y-4">
            <div className="flex items-center gap-2">
              <BrainCircuit className="size-4 text-primary" />
              <h2 className="text-sm font-semibold">Passive learning & skills</h2>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
              <div>
                <div className="text-sm">Let Miraje learn in the background</div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  After chats, Miraje quietly extracts durable facts to your Brain and — when a need repeats — writes
                  new skills (instructions + scripts) into your skills folder.
                </p>
              </div>
              <Switch
                checked={engine?.learning ?? true}
                onCheckedChange={(v) => void toggleLearning(v)}
                aria-label="Passive learning"
              />
            </div>
            {engine?.lastLearning ? (
              <p className="text-xs text-muted-foreground">Last learned: <span className="font-mono">{engine.lastLearning}</span></p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" className="gap-2 rounded-lg" onClick={() => setView("skills")}>
                Manage skills <ChevronRight className="size-3.5" />
              </Button>
              <Button size="sm" variant="outline" className="gap-2 rounded-lg" onClick={() => setView("brain")}>
                Open Brain <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Software updates */}
        <Card className="rounded-xl">
          <CardContent className="p-6 space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <RefreshCw className="size-4 text-primary" />
              <h2 className="text-sm font-semibold">Software Updates</h2>
              <Badge variant="outline" className="ml-auto font-mono text-[10px]" title="Currently running commit">
                {updater?.check.local?.sha ? updater.check.local.sha.slice(0, 7) : "unknown"}
              </Badge>
            </div>

            {!updater ? (
              <p className="text-sm text-muted-foreground">Last checked: never</p>
            ) : (
              <>
                {updater.check.error ? (
                  <p className="flex items-start gap-2 text-sm text-destructive">
                    <AlertTriangle className="size-4 shrink-0 mt-0.5" />
                    <span>{updater.check.error}</span>
                  </p>
                ) : updater.check.upToDate ? (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <CheckCircle2 className="size-4 text-emerald-500 shrink-0" />
                      <span>You&apos;re up to date</span>
                      {updater.check.remote && (
                        <span className="font-mono text-xs text-muted-foreground">
                          ({updater.check.remote.sha.slice(0, 7)} · {updater.check.remote.date ? relativeTime(updater.check.remote.date) : "latest"})
                        </span>
                      )}
                    </div>
                    {updater.check.note && <p className="text-xs text-muted-foreground">{updater.check.note}</p>}
                  </div>
                ) : updater.check.remote ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge className="border border-amber-500/30 bg-amber-500/15 text-amber-600 dark:text-amber-400">Update available</Badge>
                      <span className="text-sm text-muted-foreground">
                        {updater.check.newCommits.length} new {updater.check.newCommits.length === 1 ? "commit" : "commits"}
                      </span>
                    </div>
                    <ul className="space-y-1.5">
                      {updater.check.newCommits.slice(0, 5).map((c) => (
                        <li key={c.sha} className="flex items-baseline gap-2 text-xs min-w-0">
                          <span className="font-mono text-primary shrink-0">{c.sha.slice(0, 7)}</span>
                          <span className="text-muted-foreground shrink-0">{c.date ? relativeTime(c.date) : ""}</span>
                          <span className="min-w-0 flex-1 truncate" title={c.message}>{c.message}</span>
                        </li>
                      ))}
                    </ul>
                    {updater.check.newCommits.length > 5 && (
                      <p className="text-xs text-muted-foreground">+ {updater.check.newCommits.length - 5} more…</p>
                    )}
                  </div>
                ) : null}

                {/* Self-update unavailable (e.g. no git in this installation) — show the manual path */}
                {!updater.check.canSelfUpdate && !updater.check.upToDate && !updater.check.error && (
                  <div className="space-y-2 rounded-lg border border-border p-3">
                    <p className="text-xs text-muted-foreground">
                      Self-update isn&apos;t available in this installation (git repo or tooling missing). Update manually:
                    </p>
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <pre className="min-w-0 flex-1 overflow-x-auto rounded-lg bg-secondary px-2.5 py-2 text-xs">{MANUAL_UPDATE_CMD}</pre>
                      <Button size="sm" variant="outline" className="h-9 shrink-0 gap-2 rounded-lg" onClick={() => void copyManualCommand()}>
                        <Copy className="size-3.5" /> Copy
                      </Button>
                    </div>
                  </div>
                )}

                {/* Running job: live progress console */}
                {jobRunning && (
                  <div
                    ref={logBoxRef}
                    aria-label="Update progress log"
                    aria-live="polite"
                    className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed"
                  >
                    {updater.job.logs.map((l, i) => (
                      <div key={i} className="break-words">{l || "\u00A0"}</div>
                    ))}
                  </div>
                )}

                {/* Finished job result */}
                {!jobRunning && updater.job.done && updater.job.startedAt !== null && !jobDismissed && (
                  updater.job.success ? (
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {updater.job.willRestart ? "Updated — restarting…" : "Update applied — restart your dev server"}
                      </span>
                      <Button size="sm" variant="outline" className="h-9 rounded-lg" onClick={() => window.location.reload()}>
                        Reload now
                      </Button>
                    </div>
                  ) : updater.job.error ? (
                    <p className="flex items-start gap-2 text-sm text-destructive">
                      <AlertTriangle className="size-4 shrink-0 mt-0.5" />
                      <span>Update failed: {updater.job.error}</span>
                    </p>
                  ) : null
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-9 gap-2 rounded-lg"
                    onClick={() => void checkNow()}
                    disabled={checking || jobRunning}
                  >
                    {checking ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                    {updater ? "Check again" : "Check for updates"}
                  </Button>
                  {updater.check.canSelfUpdate && !updater.check.upToDate && !updater.check.error && updater.check.remote && (
                    <Button size="sm" className="h-9 gap-2 rounded-lg" onClick={() => void startUpdate()} disabled={checking || jobRunning}>
                      {jobRunning ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
                      {jobRunning ? `Updating to ${updater.job.targetSha?.slice(0, 7) ?? "…"}…` : "Update now"}
                    </Button>
                  )}
                </div>

                <p className="text-xs text-muted-foreground">
                  Last checked: {relativeTime(updater.check.checkedAt)} · source: github.com/D-K-oss/Miraje
                </p>
              </>
            )}
          </CardContent>
        </Card>

        {/* Appearance */}
        <Card className="rounded-xl">
          <CardContent className="p-6 space-y-5">
            <h2 className="text-sm font-semibold">Appearance</h2>

            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">Theme</Label>
              <div className="flex gap-2" role="radiogroup" aria-label="Theme">
                {([
                  { id: "light" as const, label: "Light", icon: Sun },
                  { id: "dark" as const, label: "Dark", icon: Moon },
                  { id: "system" as const, label: "System", icon: Monitor },
                ]).map((opt) => {
                  const Icon = opt.icon;
                  const active = hydrated && settings.theme === opt.id;
                  return (
                    <button
                      key={opt.id}
                      role="radio"
                      aria-checked={active}
                      onClick={() => applyTheme(opt.id)}
                      className={cn(
                        "flex items-center gap-2 rounded-lg border px-4 h-9 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none",
                        active
                          ? "border-primary/50 bg-primary/10 text-foreground"
                          : "border-border text-muted-foreground hover:bg-accent/60"
                      )}
                    >
                      <Icon className="size-3.5" />
                      {opt.label}
                      {active && <Check className="size-3 text-primary" />}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">Accent</Label>
              <div className="flex flex-wrap gap-2">
                {ACCENTS.map((a) => {
                  const active = hydrated && settings.accent === a.oklch;
                  return (
                    <button
                      key={a.name}
                      onClick={() => applyAccent(active ? null : a.oklch)}
                      title={a.name}
                      aria-label={`Accent ${a.name}`}
                      aria-pressed={active}
                      className={cn(
                        "size-8 rounded-full border-2 transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring outline-none flex items-center justify-center",
                        active ? "border-foreground" : "border-transparent"
                      )}
                      style={{ backgroundColor: a.preview }}
                    >
                      {active && <Check className="size-3.5 text-black/70" />}
                    </button>
                  );
                })}
                {/* Custom accent — any color the user wants */}
                <div
                  className={cn(
                    "flex h-8 items-center gap-1.5 rounded-full border-2 px-1.5 transition-transform hover:scale-105",
                    hydrated && customAccent && !ACCENTS.some((a) => a.oklch === settings.accent)
                      ? "border-foreground"
                      : "border-border/60"
                  )}
                  title="Custom accent color"
                >
                  <label className="relative flex size-5 cursor-pointer items-center justify-center overflow-hidden rounded-full" style={{ backgroundColor: customAccent || "#d9a066" }}>
                    <input
                      type="color"
                      aria-label="Custom accent color"
                      value={customAccent || "#d9a066"}
                      onChange={(e) => {
                        setCustomAccent(e.target.value);
                        applyAccent(e.target.value);
                      }}
                      className="absolute inset-0 size-full cursor-pointer opacity-0"
                    />
                  </label>
                  {hydrated && customAccent && !ACCENTS.some((a) => a.oklch === settings.accent) && (
                    <Check className="size-3 text-foreground" />
                  )}
                </div>
              </div>
            </div>

            <Separator />

            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">Interface font size</Label>
              <div className="flex gap-2" role="radiogroup" aria-label="Interface font size">
                {([
                  { id: 0.9, label: "Small" },
                  { id: 1, label: "Default" },
                  { id: 1.1, label: "Large" },
                  { id: 1.25, label: "Larger" },
                ]).map((opt) => {
                  const active = hydrated && Math.abs((settings.fontScale ?? 1) - opt.id) < 0.01;
                  return (
                    <button
                      key={opt.label}
                      role="radio"
                      aria-checked={active}
                      onClick={() => update({ fontScale: opt.id })}
                      className={cn(
                        "flex items-center gap-1.5 rounded-lg border px-3.5 h-9 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none",
                        active
                          ? "border-primary/50 bg-primary/10 text-foreground"
                          : "border-border text-muted-foreground hover:bg-accent/60"
                      )}
                    >
                      <span className={opt.id === 0.9 ? "text-xs" : opt.id === 1.1 ? "text-base" : opt.id === 1.25 ? "text-lg" : "text-sm"}>
                        Aa
                      </span>
                      {opt.label}
                      {active && <Check className="size-3 text-primary" />}
                    </button>
                  );
                })}
              </div>
              <p className="text-[11px] text-muted-foreground">Scales the whole interface — text, buttons and spacing.</p>
            </div>

            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">Interface typeface</Label>
              <div className="flex gap-2" role="radiogroup" aria-label="Interface typeface">
                {FONT_FAMILIES.map((opt) => {
                  const active = hydrated && (settings.fontFamily ?? "sans") === opt.id;
                  return (
                    <button
                      key={opt.id}
                      role="radio"
                      aria-checked={active}
                      onClick={() => update({ fontFamily: opt.id })}
                      style={{ fontFamily: opt.css }}
                      className={cn(
                        "flex h-9 items-center rounded-lg border px-4 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none",
                        active
                          ? "border-primary/50 bg-primary/10 text-foreground"
                          : "border-border text-muted-foreground hover:bg-accent/60"
                      )}
                    >
                      {opt.label}
                      {active && <Check className="ml-1.5 size-3 text-primary" />}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">Corner radius</Label>
              <div className="flex gap-2" role="radiogroup" aria-label="Corner radius">
                {RADIUS_OPTS.map((opt) => {
                  const active = hydrated && (settings.radius ?? "soft") === opt.id;
                  return (
                    <button
                      key={opt.id}
                      role="radio"
                      aria-checked={active}
                      onClick={() => update({ radius: opt.id })}
                      style={{ borderRadius: opt.px }}
                      className={cn(
                        "flex h-9 items-center gap-1.5 border px-4 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none",
                        active
                          ? "border-primary/50 bg-primary/10 text-foreground"
                          : "border-border text-muted-foreground hover:bg-accent/60"
                      )}
                    >
                      {opt.label}
                      {active && <Check className="size-3 text-primary" />}
                    </button>
                  );
                })}
              </div>
              <p className="text-[11px] text-muted-foreground">How rounded cards, buttons and inputs are.</p>
            </div>

            <Separator />

            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">Chat width</Label>
              <div className="flex gap-2" role="radiogroup" aria-label="Chat width">
                {CHAT_WIDTH_OPTS.map((opt) => {
                  const active = hydrated && (settings.chatWidth ?? "medium") === opt.id;
                  return (
                    <button
                      key={opt.id}
                      role="radio"
                      aria-checked={active}
                      onClick={() => update({ chatWidth: opt.id })}
                      className={cn(
                        "flex h-9 items-center gap-1.5 rounded-lg border px-4 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none",
                        active
                          ? "border-primary/50 bg-primary/10 text-foreground"
                          : "border-border text-muted-foreground hover:bg-accent/60"
                      )}
                    >
                      {opt.label}
                      {active && <Check className="size-3 text-primary" />}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground">Message style</Label>
              <div className="flex gap-2" role="radiogroup" aria-label="Message style">
                {([
                  { id: "bubble" as const, label: "Bubbles", hint: "Rounded bubbles" },
                  { id: "flat" as const, label: "Flat", hint: "Minimal lines" },
                ]).map((opt) => {
                  const active = hydrated && (settings.bubbleStyle ?? "bubble") === opt.id;
                  return (
                    <button
                      key={opt.id}
                      role="radio"
                      aria-checked={active}
                      onClick={() => update({ bubbleStyle: opt.id })}
                      title={opt.hint}
                      className={cn(
                        "flex h-9 items-center gap-1.5 rounded-lg border px-4 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none",
                        active
                          ? "border-primary/50 bg-primary/10 text-foreground"
                          : "border-border text-muted-foreground hover:bg-accent/60"
                      )}
                    >
                      {opt.label}
                      {active && <Check className="size-3 text-primary" />}
                    </button>
                  );
                })}
              </div>
              <p className="text-[11px] text-muted-foreground">How your own messages look in conversations.</p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="displayName" className="text-xs text-muted-foreground">Your name (for greetings)</Label>
                <Input
                  id="displayName"
                  placeholder="e.g. Alex"
                  value={settings.displayName}
                  onChange={(e) => update({ displayName: e.target.value.slice(0, 40) })}
                />
              </div>
              <div className="space-y-2">
                <Label className="text-xs text-muted-foreground">Composer</Label>
                <div className="flex items-center justify-between rounded-lg border border-border px-3 h-9">
                  <span className="text-sm">Enter sends message</span>
                  <Switch
                    checked={settings.sendOnEnter}
                    onCheckedChange={(v) => update({ sendOnEnter: v })}
                    aria-label="Enter sends message"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label className="text-xs text-muted-foreground">Layout</Label>
                <div className="flex items-center justify-between rounded-lg border border-border px-3 h-9">
                  <span className="text-sm">Show status footer</span>
                  <Switch
                    checked={settings.showFooter}
                    onCheckedChange={(v) => update({ showFooter: v })}
                    aria-label="Show status footer"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label className="text-xs text-muted-foreground">Chat</Label>
                <div className="flex items-center justify-between rounded-lg border border-border px-3 h-9">
                  <span className="text-sm">Show message timestamps</span>
                  <Switch
                    checked={settings.showTimestamps}
                    onCheckedChange={(v) => update({ showTimestamps: v })}
                    aria-label="Show message timestamps"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label className="text-xs text-muted-foreground">Sidebar</Label>
                <div className="flex items-center justify-between rounded-lg border border-border px-3 h-9">
                  <span className="text-sm">Start compact (icon-only)</span>
                  <Switch
                    checked={settings.compactSidebar}
                    onCheckedChange={(v) => update({ compactSidebar: v })}
                    aria-label="Start compact sidebar"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label className="text-xs text-muted-foreground">Motion</Label>
                <div className="flex items-center justify-between rounded-lg border border-border px-3 h-9">
                  <span className="text-sm">Reduce motion</span>
                  <Switch
                    checked={settings.reduceMotion}
                    onCheckedChange={(v) => update({ reduceMotion: v })}
                    aria-label="Reduce motion"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label className="text-xs text-muted-foreground">Notifications</Label>
                <div className="flex items-center justify-between rounded-lg border border-border px-3 h-9">
                  <span className="text-sm">Task-complete popups</span>
                  <Switch
                    checked={settings.taskNotifications ?? true}
                    onCheckedChange={(v) => update({ taskNotifications: v })}
                    aria-label="Task complete notifications"
                  />
                </div>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Data */}
        <Card className="rounded-xl">
          <CardContent className="p-6 space-y-4">
            <h2 className="text-sm font-semibold">Your data</h2>
            <p className="text-xs text-muted-foreground">
              Miraje is local-first: everything lives in your own database. Export a full backup any time —
              restore it on any Miraje instance.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void exportBackup()} className="gap-2 rounded-lg">
                <Download className="size-3.5" /> Export backup
              </Button>

              <label className="cursor-pointer">
                <input
                  type="file"
                  accept="application/json"
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void importBackup(f);
                    e.target.value = "";
                  }}
                  aria-label="Import backup file"
                />
                <span className="inline-flex items-center gap-2 rounded-lg border border-input bg-background px-3 h-8 text-sm font-medium hover:bg-accent hover:text-accent-foreground transition-colors">
                  <Upload className="size-3.5" /> {importing ? "Restoring…" : "Import backup"}
                </span>
              </label>

              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="ghost" size="sm" className="gap-2 rounded-lg text-destructive hover:text-destructive">
                    <Trash2 className="size-3.5" /> Export guide
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Self-hosting notes</AlertDialogTitle>
                    <AlertDialogDescription asChild>
                      <div className="text-sm space-y-2 text-muted-foreground">
                        <p>Miraje ships with a Dockerfile and docker-compose.yml:</p>
                        <pre className="text-xs bg-secondary rounded-lg p-3 overflow-x-auto text-foreground">git clone https://github.com/D-K-oss/Miraje.git
cd Miraje
docker compose up -d</pre>
                        <p>Then open <span className="text-foreground">http://localhost:8000</span>. Data, skills and models persist in the mounted volumes.</p>
                      </div>
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Close</AlertDialogCancel>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </CardContent>
        </Card>

        {/* About */}
        <Card className="rounded-xl">
          <CardContent className="p-6">
            <div className="flex items-center gap-4">
              <div className="logo-tile size-14 overflow-hidden border border-border bg-card shadow-xs">
                <Image src="/miraje-logo.png" alt="Miraje logo" width={56} height={56} className="size-full object-cover" />
              </div>
              <div>
                <div className="font-semibold">Miraje <span className="text-primary">v2.0</span></div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  A self-hosted AI workspace with an agentic core: skills, local models, any OpenAI-compatible
                  endpoint, web search and passive learning. Minimal, elegant, yours.
                </p>
              </div>
              <div className="ml-auto hidden sm:block">
                <Select defaultValue="en">
                  <SelectTrigger className="w-28 h-8 text-xs" aria-label="Language">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="en">English</SelectItem>
                    <SelectItem value="it">Italiano</SelectItem>
                    <SelectItem value="fr">Français</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Paste a Cloudflare clearance */}
      <Dialog open={cfAdding} onOpenChange={setCfAdding}>
        <DialogContent className="sm:max-w-lg rounded-xl">
          <DialogHeader>
            <DialogTitle>Paste a Cloudflare clearance</DialogTitle>
            <DialogDescription>
              Open the walled site once in your normal browser, then copy the request Cookie header (F12 → Network →
              any request to the site) and your browser&apos;s User-Agent. Miraje replays them on every fetch and
              download for that site.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="cf-origin">Site</Label>
              <Input
                id="cf-origin"
                placeholder="https://example.com"
                value={cfForm.origin}
                onChange={(e) => setCfForm((f) => ({ ...f, origin: e.target.value }))}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cf-cookie">Cookie (must contain cf_clearance=…)</Label>
              <Textarea
                id="cf-cookie"
                placeholder="cf_clearance=abc123…; __cf_bm=xyz…"
                rows={3}
                className="font-mono text-xs"
                value={cfForm.cookie}
                onChange={(e) => setCfForm((f) => ({ ...f, cookie: e.target.value }))}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cf-ua">Your browser&apos;s User-Agent</Label>
              <Input
                id="cf-ua"
                placeholder="Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/1xx"
                className="font-mono text-xs"
                value={cfForm.ua}
                onChange={(e) => setCfForm((f) => ({ ...f, ua: e.target.value }))}
              />
              <p className="text-[11px] text-muted-foreground">
                The clearance only validates together with the exact User-Agent it was issued for — copy it from the
                same request (Headers → User-Agent).
              </p>
            </div>
            {cfFormError ? <p className="text-xs text-destructive">{cfFormError}</p> : null}
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setCfAdding(false)} disabled={cfSaving}>
              Cancel
            </Button>
            <Button onClick={() => void addCfClearance()} disabled={cfSaving}>
              {cfSaving ? <Loader2 className="size-4 animate-spin" /> : <KeyRound className="size-4" />} Save clearance
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
