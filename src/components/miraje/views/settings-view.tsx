"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { loadSettings, saveSettings, DEFAULT_SETTINGS, useMiraje, type MirajeSettings } from "@/lib/miraje/store";
import { apiGet, apiSend, downloadText } from "@/lib/miraje/api";
import type { AiEngineInfo, LocalModel } from "@/lib/miraje/types";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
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
  Download,
  Upload,
  Trash2,
  Sun,
  Moon,
  Monitor,
  Check,
  Cloud,
  Plug,
  Cpu,
  Search,
  BrainCircuit,
  Loader2,
  ChevronRight,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

const ACCENTS: { name: string; oklch: string; preview: string }[] = [
  { name: "Sand (default)", oklch: "oklch(0.73 0.1 68)", preview: "#d9a066" },
  { name: "Ember", oklch: "oklch(0.68 0.13 45)", preview: "#d07a4e" },
  { name: "Moss", oklch: "oklch(0.7 0.11 140)", preview: "#8fae6f" },
  { name: "Sea", oklch: "oklch(0.68 0.09 200)", preview: "#6fa5ad" },
  { name: "Orchid", oklch: "oklch(0.7 0.11 320)", preview: "#c483c4" },
  { name: "Rosewood", oklch: "oklch(0.65 0.12 20)", preview: "#c46a5e" },
];

const SEARCH_ENGINES = [
  { id: "duckduckgo", label: "DuckDuckGo (default — no key needed)" },
  { id: "builtin", label: "Built-in engine (bundled with Miraje)" },
  { id: "searxng", label: "SearXNG (self-hosted instance)" },
  { id: "brave", label: "Brave Search API" },
  { id: "tavily", label: "Tavily API" },
];

export function SettingsView() {
  const { setView } = useMiraje();
  const [settings, setSettings] = useState<MirajeSettings>(DEFAULT_SETTINGS);
  const [hydrated, setHydrated] = useState(false);
  const [importing, setImporting] = useState(false);

  // ---- AI engine ----
  const [engine, setEngine] = useState<AiEngineInfo | null>(null);
  const [localModels, setLocalModels] = useState<LocalModel[]>([]);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [openaiModel, setOpenaiModel] = useState("");
  const [discovered, setDiscovered] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    setSettings(loadSettings());
    setHydrated(true);
    void apiGet<AiEngineInfo>("api/ai-engine")
      .then((info) => {
        setEngine(info);
        setBaseUrl(info.provider.baseUrl);
        setOpenaiModel(info.provider.model);
        setDiscovered(info.provider.openaiModels);
      })
      .catch(() => {});
    void apiGet<{ models: LocalModel[] }>("api/cookbook/models")
      .then((d) => setLocalModels(d.models ?? []))
      .catch(() => {});
  }, []);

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
        mode === "builtin"
          ? "Using the built-in Miraje engine"
          : mode === "openai"
            ? "Using your OpenAI-compatible endpoint"
            : "Using the local model"
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not switch engine");
    }
  };

  const saveOpenAi = async (thenMode: boolean) => {
    setTesting(true);
    try {
      const res = await apiSend<{ ok: boolean; models: string[]; message: string }>("api/ai-engine", "POST", {
        baseUrl,
        apiKey: apiKey || undefined,
        model: openaiModel || undefined,
      });
      setDiscovered(res.models ?? []);
      if (thenMode) {
        const model = openaiModel || res.models?.[0] || openaiModel;
        if (!openaiModel && model) {
          setOpenaiModel(model);
          await apiSend("api/ai-engine", "PUT", { provider: { mode: "openai", baseUrl, model } });
        } else {
          await apiSend("api/ai-engine", "PUT", { provider: { mode: "openai", baseUrl, apiKey, model } });
        }
        setEngine((e) => (e ? { ...e, provider: { ...e.provider, mode: "openai", baseUrl, model } } : e));
        toast.success("Endpoint saved as the active engine");
      } else {
        toast.success(res.message || "Connection works");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Connection failed");
    } finally {
      setTesting(false);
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

  const mode = engine?.provider.mode ?? "builtin";
  const modeOptions = [
    { id: "builtin" as const, label: "Built-in", icon: Cloud, hint: "Miraje cloud engine — zero setup" },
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

            <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Engine mode">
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
                <div className="space-y-2">
                  <Label htmlFor="baseUrl" className="text-xs text-muted-foreground">Base URL (OpenAI-compatible /v1)</Label>
                  <Input
                    id="baseUrl"
                    placeholder="https://api.openai.com/v1 · http://127.0.0.1:11434/v1 (Ollama)"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="apiKey" className="text-xs text-muted-foreground">API key {engine?.provider.hasKey ? "(saved)" : "(optional)"}</Label>
                    <Input
                      id="apiKey"
                      type="password"
                      placeholder={engine?.provider.hasKey ? "•••••••• (leave blank to keep)" : "sk-…"}
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                  </div>
                  <div className="space-y-2">
                    {discovered.length > 0 ? (
                      <>
                        <Label className="text-xs text-muted-foreground">Model</Label>
                        <Select value={openaiModel} onValueChange={setOpenaiModel}>
                          <SelectTrigger className="h-9" aria-label="Model">
                            <SelectValue placeholder="Pick a model" />
                          </SelectTrigger>
                          <SelectContent className="max-h-64">
                            {discovered.map((m) => (
                              <SelectItem key={m} value={m} className="text-xs font-mono">{m}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </>
                    ) : (
                      <>
                        <Label htmlFor="openaiModel" className="text-xs text-muted-foreground">Model name</Label>
                        <Input
                          id="openaiModel"
                          placeholder="e.g. llama3.2, gpt-4o-mini, qwen2.5:7b"
                          value={openaiModel}
                          onChange={(e) => setOpenaiModel(e.target.value)}
                        />
                      </>
                    )}
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" onClick={() => void saveOpenAi(false)} disabled={testing || !baseUrl.trim()} className="gap-2 rounded-lg">
                    {testing ? <Loader2 className="size-3.5 animate-spin" /> : <Plug className="size-3.5" />}
                    Test connection
                  </Button>
                  <Button size="sm" onClick={() => void saveOpenAi(true)} disabled={testing || !baseUrl.trim()} className="gap-2 rounded-lg">
                    Use this endpoint
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Works with OpenAI, OpenRouter, Groq, Together, Ollama, LM Studio, llama.cpp server, vLLM — anything
                  speaking the OpenAI chat format. Skills and web search keep working through the tool protocol.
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

            {mode === "builtin" && (
              <p className="text-xs text-muted-foreground">
                The built-in engine runs on Miraje&apos;s bundled cloud model — no configuration, keys or GPU needed.
                Switch any time; conversations stay intact.
              </p>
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
              <div className="space-y-2">
                <Label htmlFor="searxng" className="text-xs text-muted-foreground">SearXNG instance URL</Label>
                <Input
                  id="searxng"
                  placeholder="http://searx.local:8080 (JSON format must be enabled)"
                  value={engine.search.searxngUrl}
                  onChange={(e) => setEngine({ ...engine, search: { ...engine.search, searxngUrl: e.target.value } })}
                  onBlur={(e) => void saveSearch({ searxngUrl: e.target.value })}
                />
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
            <p className="text-xs text-muted-foreground">
              If the chosen engine returns nothing (network blocks, rate limits), Miraje automatically falls back to
              the built-in search so results never come back empty.
            </p>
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
              </div>
            </div>

            <Separator />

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
                        <pre className="text-xs bg-secondary rounded-lg p-3 overflow-x-auto text-foreground">git clone https://github.com/Dark4331/Miraje.git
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
              <div className="arch-frame border border-border bg-card p-2.5">
                <Image src="/miraje-logo.png" alt="Miraje logo" width={40} height={40} className="rounded-lg" />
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
    </div>
  );
}
