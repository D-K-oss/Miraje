"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import {
  ArrowLeft,
  Blocks,
  Bot,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  Globe,
  Folder,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { apiGet, apiSend, relativeTime } from "@/lib/miraje/api";
import type {
  ScriptRunResult,
  SkillFileNode,
  SkillItem,
  SkillType,
  SkillsResponse,
} from "@/lib/miraje/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

type SkillFilter = "all" | "instructions" | "tools" | "learned" | "hermes";
type ToolLanguage = "none" | "python" | "node" | "shell";

const CONTENT_CAP = 20000;

const TYPE_META: Record<SkillType, { icon: LucideIcon; label: string }> = {
  instructions: { icon: FileText, label: "instructions" },
  tool: { icon: Terminal, label: "tool" },
  folder: { icon: Folder, label: "folder" },
};

const FILTER_OPTIONS: { value: SkillFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "instructions", label: "Instructions" },
  { value: "tools", label: "Tools" },
  { value: "learned", label: "AI-learned" },
  { value: "hermes", label: "Hermes" },
];

/** Doc files that the server can actually PATCH instructions into. */
const EDITABLE_DOC_NAMES = new Set(["skill.md", "skill.txt"]);

/** Human name of the interpreter a tool language needs. */
function runtimeName(language: string): string {
  if (language === "bun-ts") return "bun";
  if (language === "shell") return "bash";
  if (language === "other") return "a supported interpreter";
  return language;
}

/** Loose instruction skills are single files (id ends with an extension) — the
 *  server can only PATCH instructions for skill.md / skill.txt inside folders. */
function isLooseFile(id: string): boolean {
  return /\.[a-z0-9]+$/i.test(id);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return "<1 KB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function TypeBadge({ type }: { type: SkillType }) {
  const meta = TYPE_META[type];
  const Icon = meta.icon;
  return (
    <Badge variant="outline" className="gap-1 px-1.5 font-normal text-muted-foreground">
      <Icon className="size-3" aria-hidden />
      {meta.label}
    </Badge>
  );
}

function LearnedBadge() {
  return (
    <Badge className="gap-1 border-emerald-500/30 bg-emerald-500/10 px-1.5 font-normal text-emerald-600 dark:text-emerald-400">
      <Sparkles className="size-3" aria-hidden />
      learned
    </Badge>
  );
}

function HermesBadge() {
  return (
    <Badge className="gap-1 border-violet-500/30 bg-violet-500/10 px-1.5 font-normal text-violet-600 dark:text-violet-400">
      <Bot className="size-3" aria-hidden />
      hermes
    </Badge>
  );
}

/** Recorded live in the Browser section — a browsing workflow the user
 *  performed that Miraje can replay (browser_replay). */
function BrowserLearnedBadge() {
  return (
    <Badge className="gap-1 border-amber-500/30 bg-amber-500/10 px-1.5 font-normal text-amber-600 dark:text-amber-400">
      <Globe className="size-3" aria-hidden />
      browser-learned
    </Badge>
  );
}

function MetaChip({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1 text-xs text-muted-foreground">
      <Icon className="size-3.5" aria-hidden />
      {children}
    </span>
  );
}

function DetailSkeleton() {
  return (
    <div className="mx-auto max-w-3xl space-y-5 px-4 py-4 lg:px-8">
      <div className="h-6 w-48 animate-pulse rounded-md bg-muted/70" />
      <div className="h-4 w-72 animate-pulse rounded-md bg-muted/70" />
      <div className="h-10 w-full animate-pulse rounded-xl bg-muted/50" />
      <div className="h-28 w-full animate-pulse rounded-xl bg-muted/50" />
      <div className="h-20 w-full animate-pulse rounded-xl bg-muted/50" />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* File tree                                                           */
/* ------------------------------------------------------------------ */

function FileTree({
  nodes,
  path,
  depth,
  expanded,
  activePath,
  onToggleDir,
  onOpenFile,
}: {
  nodes: SkillFileNode[];
  path: string;
  depth: number;
  expanded: Set<string>;
  activePath: string | null;
  onToggleDir: (path: string) => void;
  onOpenFile: (name: string, path: string) => void;
}) {
  return (
    <ul className={cn(depth > 0 && "ml-3 border-l border-border/70 pl-2")}>
      {nodes.map((node) => {
        const childPath = path ? `${path}/${node.name}` : node.name;
        if (node.type === "dir") {
          const open = expanded.has(childPath);
          return (
            <li key={childPath}>
              <button
                type="button"
                onClick={() => onToggleDir(childPath)}
                aria-expanded={open}
                className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-sm transition-colors hover:bg-accent/50"
              >
                <ChevronRight
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground transition-transform",
                    open && "rotate-90"
                  )}
                  aria-hidden
                />
                <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{node.name}</span>
              </button>
              {open && node.children && node.children.length > 0 && (
                <FileTree
                  nodes={node.children}
                  path={childPath}
                  depth={depth + 1}
                  expanded={expanded}
                  activePath={activePath}
                  onToggleDir={onToggleDir}
                  onOpenFile={onOpenFile}
                />
              )}
            </li>
          );
        }
        return (
          <li key={childPath}>
            <button
              type="button"
              onClick={() => onOpenFile(node.name, childPath)}
              className={cn(
                "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-sm transition-colors hover:bg-accent/50",
                activePath === childPath && "bg-accent"
              )}
            >
              <span className="size-3.5 shrink-0" aria-hidden />
              <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{node.name}</span>
              {typeof node.size === "number" && (
                <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                  {formatSize(node.size)}
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/* ------------------------------------------------------------------ */
/* List row                                                            */
/* ------------------------------------------------------------------ */

function SkillRow({
  skill,
  selected,
  onOpen,
}: {
  skill: SkillItem;
  selected: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-current={selected || undefined}
      className={cn(
        "w-full rounded-xl border px-3 py-2.5 text-left transition-colors",
        selected
          ? "border-primary/30 bg-accent"
          : "border-transparent bg-card hover:border-border hover:bg-accent/40",
        !skill.enabled && "opacity-60"
      )}
    >
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{skill.name}</span>
        {skill.source === "auto" && <LearnedBadge />}
        {skill.source === "hermes" && <HermesBadge />}
        {skill.source === "learned" && <BrowserLearnedBadge />}
      </span>
      {skill.description && (
        <span className="mt-0.5 line-clamp-1 block text-xs text-muted-foreground">
          {skill.description}
        </span>
      )}
      <span className="mt-1.5 flex items-center gap-2">
        <TypeBadge type={skill.type} />
        {skill.usage > 0 && (
          <span className="ml-auto inline-flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
            <Zap className="size-3" aria-hidden />
            {skill.usage}
          </span>
        )}
      </span>
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Skills view                                                         */
/* ------------------------------------------------------------------ */

export default function SkillsView() {
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [workspacePath, setWorkspacePath] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [rescanning, setRescanning] = useState(false);

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<SkillFilter>("all");

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ skill: SkillItem; fileContents: Record<string, string> } | null>(null);

  // Create dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newInstructions, setNewInstructions] = useState("");
  const [newLanguage, setNewLanguage] = useState<ToolLanguage>("none");
  const [creating, setCreating] = useState(false);

  // Delete confirmation
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Instructions editor
  const [editingInstructions, setEditingInstructions] = useState(false);
  const [draftInstructions, setDraftInstructions] = useState("");
  const [savingInstructions, setSavingInstructions] = useState(false);

  // Run console
  const [runTool, setRunTool] = useState<string | null>(null);
  const [argsText, setArgsText] = useState("{}");
  const [stdinText, setStdinText] = useState("");
  const [running, setRunning] = useState(false);
  const [runResult, setRunResult] = useState<ScriptRunResult | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  // File browser
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const [openFile, setOpenFile] = useState<{ name: string; path: string; content: string | null } | null>(null);

  /* ---------------- data ---------------- */

  const load = useCallback(async (silent = false): Promise<boolean> => {
    if (!silent) setLoading(true);
    try {
      const data = await apiGet<SkillsResponse>("/api/skills");
      const list = Array.isArray(data.skills) ? data.skills : [];
      setSkills(list);
      setWorkspacePath(data.workspacePath ?? "");
      setLoadError(false);
      // Keep the selection in sync with the fresh list (drop deleted skills).
      setSelectedId((prev) => (prev && list.some((s) => s.id === prev) ? prev : null));
      setDetail((prev) => {
        if (!prev) return prev;
        const fresh = list.find((s) => s.id === prev.skill.id);
        return fresh ? { ...prev, skill: fresh } : null;
      });
      return true;
    } catch (err) {
      setLoadError(true);
      toast.error("Could not load skills", { description: errorMessage(err) });
      return false;
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openSkill = useCallback(async (id: string) => {
    setSelectedId(id);
    setDetailLoading(true);
    setDetailError(null);
    setDetail(null);
    setEditingInstructions(false);
    setExpandedDirs(new Set());
    setOpenFile(null);
    setRunTool(null);
    setRunResult(null);
    setRunError(null);
    try {
      const data = await apiGet<{ skill: SkillItem; fileContents: Record<string, string> }>(
        `/api/skills/${encodeURIComponent(id)}`
      );
      setDetail({ skill: data.skill, fileContents: data.fileContents ?? {} });
    } catch (err) {
      setDetailError(errorMessage(err));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const handleRescan = async () => {
    setRescanning(true);
    const ok = await load(true);
    setRescanning(false);
    if (ok) toast.success("Rescanned");
  };

  const copyPath = async () => {
    if (!workspacePath) return;
    try {
      await navigator.clipboard.writeText(workspacePath);
      toast.success("Workspace path copied");
    } catch {
      toast.error("Could not copy to clipboard");
    }
  };

  /* ---------------- mutations ---------------- */

  const toggleEnabled = async (target: SkillItem, next: boolean) => {
    const apply = (enabled: boolean) => {
      setSkills((prev) => prev.map((s) => (s.id === target.id ? { ...s, enabled } : s)));
      setDetail((prev) =>
        prev && prev.skill.id === target.id ? { ...prev, skill: { ...prev.skill, enabled } } : prev
      );
    };
    apply(next);
    try {
      await apiSend<{ ok: boolean }>(`/api/skills/${encodeURIComponent(target.id)}`, "PATCH", {
        enabled: next,
      });
      toast.success(`Skill ${next ? "enabled" : "disabled"} — Miraje will use it in chat`);
    } catch (err) {
      apply(!next);
      toast.error("Could not update skill", { description: errorMessage(err) });
    }
  };

  const saveInstructions = async () => {
    if (!detail) return;
    setSavingInstructions(true);
    try {
      await apiSend<{ ok: boolean }>(
        `/api/skills/${encodeURIComponent(detail.skill.id)}`,
        "PATCH",
        { instructions: draftInstructions }
      );
      setDetail((prev) =>
        prev ? { ...prev, skill: { ...prev.skill, instructions: draftInstructions } } : prev
      );
      setEditingInstructions(false);
      toast.success("Instructions saved");
      void load(true);
    } catch (err) {
      toast.error("Could not save instructions", { description: errorMessage(err) });
    } finally {
      setSavingInstructions(false);
    }
  };

  const deleteSkill = async () => {
    if (!detail) return;
    setDeleting(true);
    try {
      await apiSend<{ ok: boolean }>(
        `/api/skills/${encodeURIComponent(detail.skill.id)}`,
        "DELETE"
      );
      toast.success("Skill deleted");
      setConfirmDeleteOpen(false);
      setSelectedId(null);
      setDetail(null);
      await load(true);
    } catch (err) {
      toast.error("Could not delete skill", { description: errorMessage(err) });
    } finally {
      setDeleting(false);
    }
  };

  const createSkill = async () => {
    const name = newName.trim();
    if (!name) {
      toast.error("Give the skill a name first");
      return;
    }
    setCreating(true);
    try {
      const res = await apiSend<{ ok: boolean; skill: SkillItem | null }>("/api/skills", "POST", {
        name,
        description: newDescription.trim() || undefined,
        instructions: newInstructions.trim() || undefined,
        toolLanguage: newLanguage === "none" ? undefined : newLanguage,
      });
      toast.success("Skill created");
      setCreateOpen(false);
      setNewName("");
      setNewDescription("");
      setNewInstructions("");
      setNewLanguage("none");
      await load(true);
      if (res.skill?.id) void openSkill(res.skill.id);
    } catch (err) {
      toast.error("Could not create skill", { description: errorMessage(err) });
    } finally {
      setCreating(false);
    }
  };

  /* ---------------- run console ---------------- */

  const openRunConsole = (toolName: string) => {
    setRunTool(toolName);
    setArgsText("{}");
    setStdinText("");
    setRunResult(null);
    setRunError(null);
  };

  const runSkill = async () => {
    if (!detail || !runTool) return;
    let args: unknown = {};
    const trimmed = argsText.trim();
    if (trimmed) {
      try {
        args = JSON.parse(trimmed);
      } catch {
        toast.error("Arguments must be valid JSON");
        return;
      }
    }
    setRunning(true);
    setRunError(null);
    setRunResult(null);
    try {
      const result = await apiSend<ScriptRunResult>(
        `/api/skills/${encodeURIComponent(detail.skill.id)}`,
        "POST",
        { tool: runTool, args, input: stdinText }
      );
      setRunResult(result);
    } catch (err) {
      setRunError(errorMessage(err));
    } finally {
      setRunning(false);
    }
  };

  /* ---------------- file browser ---------------- */

  const toggleDir = (path: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleOpenFile = (name: string, path: string) => {
    const content = detail?.fileContents[name];
    setOpenFile({
      name,
      path,
      content: typeof content === "string" ? content : null,
    });
  };

  /* ---------------- derived ---------------- */

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return skills.filter((s) => {
      if (filter === "instructions" && s.type !== "instructions") return false;
      if (filter === "tools" && s.type !== "tool" && s.tools.length === 0) return false;
      if (filter === "learned" && s.source !== "auto" && s.source !== "learned") return false;
      if (filter === "hermes" && s.source !== "hermes") return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.tools.some((t) => t.name.toLowerCase().includes(q))
      );
    });
  }, [skills, filter, search]);

  const skill = detail?.skill ?? null;
  // The server can only PATCH instructions into a skill.md / skill.txt inside
  // a skill folder — synthesized Hermes instructions and loose files are
  // shown read-only.
  const canEditInstructions = Boolean(
    skill &&
      skill.hasInstructions &&
      !isLooseFile(skill.id) &&
      skill.files.some(
        (f) => f.type === "file" && EDITABLE_DOC_NAMES.has(f.name.toLowerCase())
      )
  );

  /* ---------------- render ---------------- */

  return (
    <div className="flex h-full flex-col pb-6">
      {/* Top bar */}
      <header className="shrink-0 space-y-2.5 border-b border-border px-4 py-4 lg:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-lg font-semibold tracking-tight">Skills</h1>
          {!loading && (
            <Badge variant="secondary" className="font-normal text-muted-foreground">
              {skills.length} {skills.length === 1 ? "skill" : "skills"}
            </Badge>
          )}
          <div className="ml-auto flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void handleRescan()} disabled={rescanning}>
              <RefreshCw className={cn("size-3.5", rescanning && "animate-spin")} aria-hidden />
              Rescan
            </Button>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" aria-hidden />
              New skill
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-muted-foreground">
          <span>Drop files into</span>
          {workspacePath ? (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <code className="max-w-[11rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground/80 sm:max-w-[18rem] lg:max-w-md">
                    {workspacePath}
                  </code>
                </TooltipTrigger>
                <TooltipContent className="max-w-md break-all font-mono">{workspacePath}</TooltipContent>
              </Tooltip>
              <Button
                variant="ghost"
                size="icon"
                className="size-6 text-muted-foreground hover:text-foreground"
                aria-label="Copy workspace path"
                onClick={() => void copyPath()}
              >
                <Copy className="size-3.5" aria-hidden />
              </Button>
            </>
          ) : (
            <span className="inline-block h-5 w-36 animate-pulse rounded bg-muted align-middle" aria-hidden />
          )}
          <span>— Miraje reads instructions (.txt/.md) and scripts (.py/.js/.sh) and can run them for you.</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full max-w-xs">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, description, tools…"
              className="h-9 pl-8"
              aria-label="Search skills"
            />
          </div>
          <Select value={filter} onValueChange={(v) => setFilter(v as SkillFilter)}>
            <SelectTrigger className="h-9 w-40" aria-label="Filter skills">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FILTER_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </header>

      {/* Body */}
      {loading ? (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 lg:w-80">
          {Array.from({ length: 7 }).map((_, i) => (
            <div key={i} className="h-[4.5rem] animate-pulse rounded-xl bg-muted/50" />
          ))}
        </div>
      ) : loadError && skills.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3">
          <p className="text-sm text-muted-foreground">Could not load skills.</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="size-3.5" aria-hidden />
            Retry
          </Button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {/* List */}
          <nav
            aria-label="Skills list"
            className={cn(
              "w-full min-h-0 shrink-0 flex-col gap-2 overflow-y-auto p-3 lg:flex lg:w-72 lg:border-r lg:border-border",
              selectedId ? "hidden" : "flex"
            )}
          >
            {filtered.length === 0 ? (
              skills.length === 0 ? (
                <div className="flex flex-col items-center gap-2 px-4 py-12 text-center">
                  <Blocks className="size-8 text-muted-foreground/50" aria-hidden />
                  <p className="text-sm text-muted-foreground">No skills yet.</p>
                  <p className="text-xs text-muted-foreground/80">
                    Add files to the workspace folder or create one here.
                  </p>
                  <p className="text-xs text-muted-foreground/80">
                    Drop a “Hermes_skills” folder into the workspace (data/workspace or
                    data/workspace/skills) to import Hermes skills automatically.
                  </p>
                  <Button variant="outline" size="sm" className="mt-1" onClick={() => setCreateOpen(true)}>
                    <Plus className="size-3.5" aria-hidden />
                    New skill
                  </Button>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-1.5 px-4 py-10 text-center">
                  <Search className="size-6 text-muted-foreground/50" aria-hidden />
                  <p className="text-xs text-muted-foreground">No skills match the current search or filter.</p>
                </div>
              )
            ) : (
              filtered.map((s) => (
                <SkillRow key={s.id} skill={s} selected={selectedId === s.id} onOpen={() => void openSkill(s.id)} />
              ))
            )}
          </nav>

          {/* Detail */}
          <section
            aria-label="Skill detail"
            className={cn(
              "min-h-0 min-w-0 flex-1 overflow-y-auto",
              selectedId ? "block" : "hidden lg:block"
            )}
          >
            {!selectedId ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
                <Blocks className="size-10 text-muted-foreground/40" aria-hidden />
                <p className="text-sm text-muted-foreground">Select a skill to inspect it.</p>
                <Button variant="outline" size="sm" onClick={() => setCreateOpen(true)}>
                  <Plus className="size-3.5" aria-hidden />
                  New skill
                </Button>
              </div>
            ) : detailError ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
                <p className="max-w-sm text-sm text-muted-foreground">
                  Could not load this skill: {detailError}
                </p>
                <Button variant="outline" size="sm" onClick={() => void openSkill(selectedId)}>
                  <RefreshCw className="size-3.5" aria-hidden />
                  Retry
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setSelectedId(null)}>
                  Back to list
                </Button>
              </div>
            ) : !detail || !skill ? (
              <DetailSkeleton />
            ) : (
              <div className="mx-auto max-w-3xl space-y-6 px-4 py-4 lg:px-8">
                <Button
                  variant="ghost"
                  size="sm"
                  className="-ml-2 text-muted-foreground lg:hidden"
                  onClick={() => setSelectedId(null)}
                >
                  <ArrowLeft className="size-4" aria-hidden />
                  Back
                </Button>

                {/* Header */}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg font-semibold tracking-tight">{skill.name}</h2>
                      <TypeBadge type={skill.type} />
                      {skill.source === "auto" && <LearnedBadge />}
                      {skill.source === "hermes" && <HermesBadge />}
                      {skill.source === "learned" && <BrowserLearnedBadge />}
                    </div>
                    {skill.description && (
                      <p className="mt-1 text-sm text-muted-foreground">{skill.description}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Switch
                        checked={skill.enabled}
                        onCheckedChange={(v) => void toggleEnabled(skill, v)}
                        aria-label={`${skill.enabled ? "Disable" : "Enable"} ${skill.name}`}
                      />
                      {skill.enabled ? "Enabled" : "Disabled"}
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-8 text-muted-foreground hover:text-red-500"
                      aria-label={`Delete ${skill.name}`}
                      onClick={() => setConfirmDeleteOpen(true)}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  </div>
                </div>

                {/* Meta chips */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <MetaChip icon={Clock}>Updated {relativeTime(skill.updatedAt)}</MetaChip>
                  <MetaChip icon={Zap}>
                    {skill.usage} {skill.usage === 1 ? "use" : "uses"}
                  </MetaChip>
                  <MetaChip icon={Terminal}>
                    {skill.tools.length} {skill.tools.length === 1 ? "tool" : "tools"}
                  </MetaChip>
                </div>

                {/* Tools */}
                {skill.tools.length > 0 && (
                  <section className="space-y-2">
                    <h3 className="text-sm font-medium">Tools</h3>
                    <div className="space-y-2">
                      {skill.tools.map((t) => (
                        <div
                          key={t.relPath}
                          className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border bg-card px-3 py-2.5"
                        >
                          <Terminal className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                          <span className="font-mono text-sm">{t.name}</span>
                          <Badge variant="outline" className="font-normal text-muted-foreground">
                            {t.language}
                          </Badge>
                          {t.available ? (
                            <span className="inline-flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400">
                              <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
                              ready
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-400">
                              <span className="size-1.5 rounded-full bg-amber-500" aria-hidden />
                              interpreter missing (install {runtimeName(t.language)})
                            </span>
                          )}
                          <Button
                            variant="outline"
                            size="sm"
                            className="ml-auto"
                            disabled={!t.available}
                            title={t.available ? undefined : "Interpreter missing"}
                            onClick={() => openRunConsole(t.name)}
                          >
                            <Play className="size-3.5" aria-hidden />
                            Run
                          </Button>
                        </div>
                      ))}
                    </div>

                    {/* Run console */}
                    {runTool && (
                      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
                        <div className="flex items-center gap-2">
                          <Play className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                          <span className="min-w-0 text-sm font-medium">
                            Run <span className="font-mono">{runTool}</span>
                          </span>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="ml-auto size-6 text-muted-foreground"
                            aria-label="Close run console"
                            onClick={() => {
                              setRunTool(null);
                              setRunResult(null);
                              setRunError(null);
                            }}
                          >
                            <X className="size-3.5" aria-hidden />
                          </Button>
                        </div>
                        <div className="space-y-1">
                          <label htmlFor="skill-run-args" className="text-xs text-muted-foreground">
                            Arguments (JSON)
                          </label>
                          <Textarea
                            id="skill-run-args"
                            value={argsText}
                            onChange={(e) => setArgsText(e.target.value)}
                            rows={3}
                            placeholder={'{"text": "hello"}'}
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1">
                          <label htmlFor="skill-run-stdin" className="text-xs text-muted-foreground">
                            stdin (optional, text piped in)
                          </label>
                          <Input
                            id="skill-run-stdin"
                            value={stdinText}
                            onChange={(e) => setStdinText(e.target.value)}
                            placeholder="Optional text piped to the script"
                          />
                        </div>
                        <div className="flex items-center gap-2">
                          <Button size="sm" onClick={() => void runSkill()} disabled={running}>
                            {running ? (
                              <Loader2 className="size-3.5 animate-spin" aria-hidden />
                            ) : (
                              <Play className="size-3.5" aria-hidden />
                            )}
                            {running ? "Running…" : "Run"}
                          </Button>
                          {runError && (
                            <span className="min-w-0 text-xs text-red-600 dark:text-red-400">{runError}</span>
                          )}
                        </div>
                        {runResult && (
                          <div className="space-y-2 border-t border-border pt-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="outline" className="font-normal tabular-nums text-muted-foreground">
                                {runResult.durationMs} ms
                              </Badge>
                              <Badge
                                variant="outline"
                                className={cn(
                                  "font-normal tabular-nums",
                                  runResult.exitCode === 0
                                    ? "border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                                    : "border-red-500/30 text-red-600 dark:text-red-400"
                                )}
                              >
                                exit {runResult.exitCode ?? "—"}
                              </Badge>
                              {runResult.runtime && (
                                <Badge variant="outline" className="font-normal text-muted-foreground">
                                  {runResult.runtime}
                                </Badge>
                              )}
                              {runResult.timedOut && (
                                <Badge className="border-amber-500/30 bg-amber-500/10 font-normal text-amber-600 dark:text-amber-400">
                                  timed out
                                </Badge>
                              )}
                            </div>
                            {runResult.stdout && (
                              <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed">
                                {runResult.stdout}
                              </pre>
                            )}
                            {runResult.stderr && (
                              <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-red-500/30 bg-red-500/10 p-3 font-mono text-xs leading-relaxed text-red-600 dark:text-red-400">
                                {runResult.stderr}
                              </pre>
                            )}
                            {!runResult.stdout && !runResult.stderr && (
                              <p className="text-xs text-muted-foreground">The script produced no output.</p>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                )}

                {/* Instructions */}
                <section className="space-y-2">
                  <div className="flex items-center gap-2">
                    <h3 className="flex-1 text-sm font-medium">Instructions</h3>
                    {canEditInstructions && !editingInstructions && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 text-muted-foreground hover:text-foreground"
                        onClick={() => {
                          setDraftInstructions(skill.instructions || "");
                          setEditingInstructions(true);
                        }}
                      >
                        <Pencil className="size-3.5" aria-hidden />
                        Edit
                      </Button>
                    )}
                  </div>
                  {editingInstructions ? (
                    <div className="space-y-2">
                      <Textarea
                        value={draftInstructions}
                        onChange={(e) => setDraftInstructions(e.target.value)}
                        rows={10}
                        className="font-mono text-xs"
                        aria-label="Edit instructions"
                      />
                      <div className="flex items-center gap-2">
                        <Button size="sm" onClick={() => void saveInstructions()} disabled={savingInstructions}>
                          {savingInstructions && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
                          Save
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setEditingInstructions(false)}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : skill.hasInstructions ? (
                    <div className="whitespace-pre-wrap rounded-xl border border-border bg-card p-4 text-sm leading-relaxed">
                      {skill.instructions || "This skill has an instructions file, but it is empty."}
                    </div>
                  ) : skill.type === "instructions" ? (
                    <p className="rounded-xl border border-dashed border-border px-4 py-3 text-xs text-muted-foreground">
                      No instructions yet. Add a skill.md or skill.txt file to this skill folder so Miraje
                      knows how to use it.
                    </p>
                  ) : null}
                </section>

                {/* Files */}
                <section className="space-y-2">
                  <h3 className="text-sm font-medium">Files</h3>
                  {skill.files.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No files in this skill folder.</p>
                  ) : (
                    <div className="rounded-xl border border-border bg-card p-2">
                      <FileTree
                        nodes={skill.files}
                        path=""
                        depth={0}
                        expanded={expandedDirs}
                        activePath={openFile?.path ?? null}
                        onToggleDir={toggleDir}
                        onOpenFile={handleOpenFile}
                      />
                    </div>
                  )}
                  {openFile && (
                    <div className="rounded-xl border border-border bg-card p-3">
                      <div className="flex items-center gap-2">
                        <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                          {openFile.path}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-6 text-muted-foreground"
                          aria-label="Close file preview"
                          onClick={() => setOpenFile(null)}
                        >
                          <X className="size-3.5" aria-hidden />
                        </Button>
                      </div>
                      {openFile.content !== null ? (
                        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed">
                          {openFile.content.length > CONTENT_CAP
                            ? `${openFile.content.slice(0, CONTENT_CAP)}\n… truncated`
                            : openFile.content}
                        </pre>
                      ) : (
                        <p className="mt-2 rounded-lg bg-muted p-3 text-xs text-muted-foreground">
                          Preview not available for this file (too large or unreadable).
                        </p>
                      )}
                    </div>
                  )}
                </section>

                {/* Footer hint */}
                <div className="flex items-start gap-2.5 rounded-xl border border-border bg-card/60 px-4 py-3">
                  <Bot className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    The AI can discover these skills in chat via{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">use_skill</code> /{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">run_skill</code> tools and will
                    load instructions on demand.
                  </p>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* Create dialog */}
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) {
            setNewName("");
            setNewDescription("");
            setNewInstructions("");
            setNewLanguage("none");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>New skill</DialogTitle>
            <DialogDescription>
              Creates a folder in the skills workspace with the files you choose.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="skill-new-name" className="text-xs font-medium text-muted-foreground">
                Name
              </label>
              <Input
                id="skill-new-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g. Weekly report"
                autoFocus
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="skill-new-description" className="text-xs font-medium text-muted-foreground">
                Description
              </label>
              <Input
                id="skill-new-description"
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
                placeholder="What is this skill for? (optional)"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="skill-new-instructions" className="text-xs font-medium text-muted-foreground">
                Instructions (optional)
              </label>
              <Textarea
                id="skill-new-instructions"
                value={newInstructions}
                onChange={(e) => setNewInstructions(e.target.value)}
                rows={4}
                placeholder="Guidance Miraje will follow when using this skill…"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="skill-new-language" className="text-xs font-medium text-muted-foreground">
                Starter tool
              </label>
              <Select value={newLanguage} onValueChange={(v) => setNewLanguage(v as ToolLanguage)}>
                <SelectTrigger id="skill-new-language" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">None — instructions only</SelectItem>
                  <SelectItem value="python">Python script (tool.py)</SelectItem>
                  <SelectItem value="node">Node script (tool.js)</SelectItem>
                  <SelectItem value="shell">Shell script (tool.sh)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setCreateOpen(false)} disabled={creating}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void createSkill()} disabled={creating || !newName.trim()}>
              {creating && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <Dialog open={confirmDeleteOpen} onOpenChange={setConfirmDeleteOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete skill?</DialogTitle>
            <DialogDescription>
              {skill
                ? `“${skill.name}” and all of its files will be permanently removed from the workspace.`
                : "This skill and all of its files will be permanently removed."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDeleteOpen(false)} disabled={deleting}>
              Cancel
            </Button>
            <Button variant="destructive" size="sm" onClick={() => void deleteSkill()} disabled={deleting}>
              {deleting && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
