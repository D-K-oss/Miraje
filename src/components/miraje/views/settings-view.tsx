"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { loadSettings, saveSettings, DEFAULT_SETTINGS, type MirajeSettings } from "@/lib/miraje/store";
import { apiGet, apiSend, downloadText } from "@/lib/miraje/api";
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
import { Download, Upload, Trash2, Sun, Moon, Monitor, Check } from "lucide-react";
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

export function SettingsView() {
  const [settings, setSettings] = useState<MirajeSettings>(DEFAULT_SETTINGS);
  const [hydrated, setHydrated] = useState(false);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    setSettings(loadSettings());
    setHydrated(true);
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

  return (
    <div className="h-full overflow-y-auto" data-testid="settings-view">
      <div className="max-w-3xl mx-auto p-6 md:p-10 space-y-6">
        <header>
          <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
          <p className="text-sm text-muted-foreground mt-1">Tune Miraje to your taste. Everything saves instantly.</p>
        </header>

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
                        <p>Then open <span className="text-foreground">http://localhost:8000</span>. Data persists in the mounted volume.</p>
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
                <div className="font-semibold">Miraje <span className="text-primary">v1.0</span></div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  A self-hosted AI workspace — chat, deep research, documents, notes, tasks, calendar,
                  gallery, brain and mail. Minimal, elegant, yours.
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
