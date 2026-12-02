"use client";

// Miraje — Explore: a Windows 11-style file explorer for the workspace.
// Toolbar (back/forward/up/refresh, breadcrumb address bar, search, view
// toggle, sort, new, preview pane) over an icon grid or details list.
// Single click selects (and previews when the pane is open), double click
// opens — folders navigate, files land in the preview/editor pane. Keyboard:
// Enter opens, Delete deletes, Escape clears, Backspace goes up.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpDown,
  ArrowUp,
  Bug,
  Check,
  ChevronRight,
  Download,
  Eye,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  File as FileIcon,
  Folder,
  FolderOpen,
  LayoutGrid,
  List as ListIcon,
  Loader2,
  MessageSquareText,
  PanelRight,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneDark } from "react-syntax-highlighter/dist/esm/styles/prism";
import { apiGet, apiSend, relativeTime } from "@/lib/miraje/api";

/* ------------------------------- types ------------------------------- */

interface Entry {
  name: string;
  path: string;
  type: "file" | "dir";
  size: number;
  ext: string;
  kind: "image" | "video" | "audio" | "pdf" | "text" | "code" | "archive" | "other";
  modifiedAt: string;
}

interface ListResponse {
  path: string;
  entries: Entry[];
  stats: { files: number; folders: number; bytes: number };
}

type AssistMode = "improve" | "debug" | "continue" | "explain" | "custom";
type ViewMode = "grid" | "list";
type SortBy = "name" | "date" | "type" | "size";

interface SortState {
  by: SortBy;
  asc: boolean;
}

const LANGUAGES: { label: string; ext: string }[] = [
  { label: "Plain text", ext: "txt" },
  { label: "Markdown", ext: "md" },
  { label: "JavaScript", ext: "js" },
  { label: "TypeScript", ext: "ts" },
  { label: "React (JSX)", ext: "jsx" },
  { label: "React (TSX)", ext: "tsx" },
  { label: "Python", ext: "py" },
  { label: "HTML", ext: "html" },
  { label: "CSS", ext: "css" },
  { label: "Shell", ext: "sh" },
  { label: "JSON", ext: "json" },
  { label: "YAML", ext: "yaml" },
  { label: "C", ext: "c" },
  { label: "C++", ext: "cpp" },
  { label: "Java", ext: "java" },
  { label: "Rust", ext: "rs" },
  { label: "Go", ext: "go" },
  { label: "SQL", ext: "sql" },
  { label: "CSV", ext: "csv" },
];

/** Map a file extension to a Prism language id (best effort). */
const PRISM_LANG: Record<string, string> = {
  js: "javascript", jsx: "jsx", ts: "typescript", tsx: "tsx", py: "python",
  rb: "ruby", go: "go", rs: "rust", c: "c", cpp: "cpp", cs: "csharp",
  java: "java", kt: "kotlin", swift: "swift", php: "php", sh: "bash",
  bash: "bash", zsh: "bash", ps1: "powershell", lua: "lua", sql: "sql",
  html: "markup", css: "css", scss: "scss", vue: "markup", svelte: "markup",
  json: "json", yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini", env: "ini",
  md: "markdown", markdown: "markdown", csv: "csv", tsv: "csv", xml: "markup",
  txt: "text", log: "text", dockerfile: "docker", makefile: "makefile",
};

function prismLang(name: string): string {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : name.toLowerCase();
  return PRISM_LANG[ext] ?? "text";
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const KIND_LABEL: Record<Entry["kind"], string> = {
  image: "Image", video: "Video", audio: "Audio", pdf: "PDF",
  code: "Code", text: "Text", archive: "Archive", other: "File",
};

/** Win11-style tinted tile per file kind. */
const KIND_TILE: Record<Entry["kind"], string> = {
  image: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  video: "bg-violet-500/10 text-violet-600 dark:text-violet-400",
  audio: "bg-pink-500/10 text-pink-600 dark:text-pink-400",
  pdf: "bg-red-500/10 text-red-600 dark:text-red-400",
  code: "bg-teal-500/10 text-teal-600 dark:text-teal-400",
  text: "bg-slate-500/10 text-slate-600 dark:text-slate-300",
  archive: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
  other: "bg-muted text-muted-foreground",
};

function KindIcon({ kind, className }: { kind: Entry["kind"]; className?: string }) {
  const map = {
    image: FileImage, video: FileVideo, audio: FileAudio, pdf: FileText,
    code: FileCode2, text: FileText, archive: FileArchive, other: FileIcon,
  } as const;
  const Icon = map[kind] ?? FileIcon;
  return <Icon className={className} aria-hidden />;
}

const TEXTY: Entry["kind"][] = ["text", "code"];

/* ---------------------- persisted view preferences ---------------------- */

const VIEW_KEY = "miraje.explore.view";
const SORT_KEY = "miraje.explore.sort";
const PREVIEW_KEY = "miraje.explore.preview";

function loadViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function loadSort(): SortState {
  try {
    const raw = localStorage.getItem(SORT_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<SortState>;
      if (p && ["name", "date", "type", "size"].includes(String(p.by)) && typeof p.asc === "boolean") {
        return { by: p.by as SortBy, asc: p.asc };
      }
    }
  } catch {
    /* fall through */
  }
  return { by: "name", asc: true };
}

function loadPreview(): boolean {
  try {
    return localStorage.getItem(PREVIEW_KEY) !== "0";
  } catch {
    return true;
  }
}

function compareEntries(a: Entry, b: Entry, sort: SortState): number {
  if (a.type !== b.type) return a.type === "dir" ? -1 : 1; // folders always first
  const dir = sort.asc ? 1 : -1;
  const byName = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  switch (sort.by) {
    case "size":
      return (a.size - b.size || byName) * dir;
    case "date": {
      const ad = new Date(a.modifiedAt).getTime();
      const bd = new Date(b.modifiedAt).getTime();
      return (ad - bd || byName) * dir;
    }
    case "type":
      return (a.ext.localeCompare(b.ext) || byName) * dir;
    case "name":
    default:
      return byName * dir;
  }
}

/* ------------------------------- component ------------------------------- */

export function ExploreView() {
  const [list, setList] = useState<ListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("");
  const [dirPath, setDirPath] = useState("");

  // navigation history (back/forward)
  const [hist, setHist] = useState<string[]>([""]);
  const [histIdx, setHistIdx] = useState(0);

  // explorer chrome
  const [view, setView] = useState<ViewMode>(loadViewMode);
  const [sort, setSort] = useState<SortState>(loadSort);
  const [previewOn, setPreviewOn] = useState(loadPreview);
  const [sel, setSel] = useState<string | null>(null);

  // currently open file (loaded metadata + text when editable)
  const [openFile, setOpenFile] = useState<Entry | null>(null);
  const [fileText, setFileText] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  // AI assist
  const [assistOpen, setAssistOpen] = useState(false);
  const [assistMode, setAssistMode] = useState<AssistMode>("improve");
  const [assistInstruction, setAssistInstruction] = useState("");
  const [assistRunning, setAssistRunning] = useState(false);
  const [assistResult, setAssistResult] = useState<{ content: string; explanation: string } | null>(null);
  const [explanation, setExplanation] = useState<string | null>(null);

  // dialogs
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFileName, setNewFileName] = useState("");
  const [newFileLang, setNewFileLang] = useState("Plain text");
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<Entry | null>(null);

  const editorRef = useRef<HTMLTextAreaElement>(null);

  /* ---------------------------- data loading ---------------------------- */

  const refresh = useCallback(async (dir: string) => {
    setLoading(true);
    try {
      const res = await apiGet<ListResponse>(`api/explore?path=${encodeURIComponent(dir)}`);
      setList(res);
      setDirPath(res.path);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not open the folder");
      setList(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh("");
  }, [refresh]);

  /** Navigate + push onto the back/forward history. */
  const navigate = (dir: string) => {
    if (dir === dirPath) return;
    setFilter("");
    setSel(null);
    setHist((prev) => [...prev.slice(0, histIdx + 1), dir]);
    setHistIdx((i) => i + 1);
    void refresh(dir);
  };

  /** Move in history without pushing (back / forward). */
  const jumpTo = (dir: string) => {
    setFilter("");
    setSel(null);
    void refresh(dir);
  };

  const goBack = () => {
    if (histIdx <= 0) return;
    const i = histIdx - 1;
    setHistIdx(i);
    jumpTo(hist[i]);
  };

  const goForward = () => {
    if (histIdx >= hist.length - 1) return;
    const i = histIdx + 1;
    setHistIdx(i);
    jumpTo(hist[i]);
  };

  const parent = dirPath.includes("/") ? dirPath.slice(0, dirPath.lastIndexOf("/")) : "";
  const goUp = () => {
    if (dirPath) navigate(parent);
  };

  const openEntry = useCallback(async (entry: Entry) => {
    if (entry.type === "dir") {
      navigate(entry.path);
      return;
    }
    setOpenFile(entry);
    setEditing(false);
    setFileText(null);
    setExplanation(null);
    setAssistResult(null);
    if (TEXTY.includes(entry.kind)) {
      setFileLoading(true);
      try {
        const res = await apiSend<{ content: string; size: number }>("api/explore", "PATCH", {
          action: "read",
          path: entry.path,
        });
        setFileText(res.content);
        setDraft(res.content);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not read the file");
        setOpenFile(null);
      } finally {
        setFileLoading(false);
      }
    }
  }, []);

  /* ------------------------- explorer interactions ------------------------- */

  /** Single click: select (preview when the pane is open; touch devices open). */
  const onSelect = (entry: Entry) => {
    setSel(entry.path);
    let coarse = false;
    try {
      coarse = window.matchMedia?.("(hover: none)").matches ?? false;
    } catch {
      /* older browsers */
    }
    if (coarse) {
      onActivate(entry);
      return;
    }
    if (entry.type === "file" && previewOn) void openEntry(entry);
  };

  /** Double click / Enter: open — folders navigate, files show in the pane. */
  const onActivate = (entry: Entry) => {
    setSel(entry.path);
    if (entry.type === "dir") {
      navigate(entry.path);
      return;
    }
    if (!previewOn) setPreviewOn(true);
    void openEntry(entry);
  };

  const onAreaKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      setSel(null);
      return;
    }
    if (e.key === "Backspace") {
      e.preventDefault();
      goUp();
      return;
    }
    const entry = visible.find((x) => x.path === sel);
    if (!entry) return;
    if (e.key === "Enter") {
      e.preventDefault();
      onActivate(entry);
    } else if (e.key === "Delete") {
      e.preventDefault();
      setConfirmDelete(entry);
    }
  };

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      /* ignore */
    }
  }, [view]);

  useEffect(() => {
    try {
      localStorage.setItem(SORT_KEY, JSON.stringify(sort));
    } catch {
      /* ignore */
    }
  }, [sort]);

  useEffect(() => {
    try {
      localStorage.setItem(PREVIEW_KEY, previewOn ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [previewOn]);

  /* ------------------------------ mutations ------------------------------ */

  const save = async () => {
    if (!openFile) return;
    setSaving(true);
    try {
      await apiSend("api/explore", "PUT", { path: openFile.path, content: draft });
      setFileText(draft);
      setDirty(false);
      toast.success(`Saved ${openFile.name}`);
      void refresh(dirPath);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save");
    } finally {
      setSaving(false);
    }
  };

  const createFile = async () => {
    const name = newFileName.trim();
    if (!name) {
      toast.error("Give the file a name");
      return;
    }
    const lang = LANGUAGES.find((l) => l.label === newFileLang);
    const finalName = name.includes(".") ? name : `${name}.${lang?.ext ?? "txt"}`;
    setCreating(true);
    try {
      const res = await apiSend<{ entry: Entry }>("api/explore", "POST", {
        path: dirPath,
        name: finalName,
        type: "file",
        language: newFileLang,
      });
      setNewFileOpen(false);
      setNewFileName("");
      await refresh(dirPath);
      setSel(res.entry.path);
      if (!previewOn) setPreviewOn(true);
      void openEntry(res.entry);
      toast.success(`${finalName} created`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create the file");
    } finally {
      setCreating(false);
    }
  };

  const createFolder = async () => {
    const name = newFolderName.trim();
    if (!name) {
      toast.error("Give the folder a name");
      return;
    }
    setCreating(true);
    try {
      await apiSend("api/explore", "POST", { path: dirPath, name, type: "folder" });
      setNewFolderOpen(false);
      setNewFolderName("");
      await refresh(dirPath);
      toast.success(`Folder “${name}” created`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create the folder");
    } finally {
      setCreating(false);
    }
  };

  const removeEntry = async (entry: Entry) => {
    try {
      await apiSend(`api/explore?path=${encodeURIComponent(entry.path)}`, "DELETE");
      if (openFile?.path === entry.path) {
        setOpenFile(null);
        setFileText(null);
        setEditing(false);
      }
      setConfirmDelete(null);
      setSel(null);
      await refresh(dirPath);
      toast.success(`${entry.type === "dir" ? "Folder" : "File"} “${entry.name}” deleted`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete");
    }
  };

  /* ------------------------------ AI assist ------------------------------ */

  const runAssist = async () => {
    if (!openFile || fileText === null) return;
    if (assistMode === "custom" && !assistInstruction.trim()) {
      toast.error("Describe what the AI should do");
      return;
    }
    setAssistRunning(true);
    setAssistResult(null);
    try {
      const res = await apiSend<{ content: string; explanation: string }>("api/explore/assist", "POST", {
        path: openFile.path,
        content: editing ? draft : fileText,
        mode: assistMode,
        instruction: assistInstruction || undefined,
      });
      if (assistMode === "explain") {
        setExplanation(res.explanation || res.content);
        setAssistOpen(false);
      } else {
        setAssistResult(res);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The AI engine failed");
    } finally {
      setAssistRunning(false);
    }
  };

  const applyAssist = () => {
    if (!assistResult?.content) return;
    if (assistMode === "continue") {
      const next = `${draft}\n${assistResult.content}`;
      setDraft(next);
    } else {
      setDraft(assistResult.content);
    }
    setDirty(true);
    setEditing(true);
    setAssistResult(null);
    setAssistOpen(false);
    toast.success("AI suggestion applied — review and save");
  };

  /* ------------------------------- rendering ------------------------------- */

  const crumbs = useMemo(() => {
    const parts = dirPath ? dirPath.split("/") : [];
    return [{ label: "workspace", path: "" }, ...parts.map((p, i) => ({ label: p, path: parts.slice(0, i + 1).join("/") }))];
  }, [dirPath]);

  const visible = useMemo(() => {
    if (!list) return [] as Entry[];
    const q = filter.trim().toLowerCase();
    const out = q ? list.entries.filter((e) => e.name.toLowerCase().includes(q)) : [...list.entries];
    out.sort((a, b) => compareEntries(a, b, sort));
    return out;
  }, [list, filter, sort]);

  const selEntry = useMemo(() => visible.find((e) => e.path === sel) ?? null, [visible, sel]);

  const fileUrl = (path: string, download = false) =>
    `/api/explore/file?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;

  const setSortBy = (by: SortBy) => {
    setSort((cur) => (cur.by === by ? { ...cur, asc: !cur.asc } : { by, asc: true }));
  };

  const folderTile = (
    <Folder
      className="size-12 fill-amber-300 text-amber-500 dark:fill-amber-400/80 dark:text-amber-500"
      strokeWidth={1.25}
      aria-hidden
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="explore-view">
      {/* ------------------------------ toolbar ------------------------------ */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-2">
        <div className="flex shrink-0 items-center gap-0.5">
          <Button variant="ghost" size="icon" aria-label="Back" disabled={histIdx <= 0} onClick={goBack} className="size-8 rounded-lg text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" />
          </Button>
          <Button variant="ghost" size="icon" aria-label="Forward" disabled={histIdx >= hist.length - 1} onClick={goForward} className="size-8 rounded-lg text-muted-foreground hover:text-foreground">
            <ArrowRight className="size-4" />
          </Button>
          <Button variant="ghost" size="icon" aria-label="Parent folder" disabled={!dirPath} onClick={goUp} className="size-8 rounded-lg text-muted-foreground hover:text-foreground">
            <ArrowUp className="size-4" />
          </Button>
          <Button variant="ghost" size="icon" aria-label="Refresh" onClick={() => void refresh(dirPath)} className="size-8 rounded-lg text-muted-foreground hover:text-foreground">
            <RefreshCw className={cn("size-4", loading && "animate-spin")} />
          </Button>
        </div>

        {/* breadcrumb address bar */}
        <nav
          aria-label="Location"
          className="flex min-w-40 flex-1 basis-52 items-center gap-0.5 overflow-x-auto whitespace-nowrap rounded-lg border border-border bg-card px-2 py-1.5 text-xs"
        >
          {crumbs.map((c, i) => {
            const last = i === crumbs.length - 1;
            return (
              <span key={c.path + i} className="flex shrink-0 items-center">
                {i > 0 && <ChevronRight className="size-3 shrink-0 text-muted-foreground/60" aria-hidden />}
                <button
                  className={cn(
                    "flex items-center gap-1 rounded px-1 py-0.5 transition-colors",
                    last ? "font-medium text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  )}
                  onClick={() => navigate(c.path)}
                  aria-current={last ? "page" : undefined}
                >
                  {i === 0 && <Folder className="size-3.5 shrink-0 fill-amber-300 text-amber-500 dark:fill-amber-400/80" aria-hidden />}
                  {c.label}
                </button>
              </span>
            );
          })}
        </nav>

        {/* search */}
        <div className="relative w-36 shrink-0 sm:w-52">
          <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Search"
            className="h-8 rounded-lg pl-8 text-xs"
            aria-label="Search files"
          />
        </div>

        {/* view toggle */}
        <div className="flex shrink-0 items-center rounded-lg border border-border p-0.5" role="group" aria-label="View mode">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Icons view"
            aria-pressed={view === "grid"}
            onClick={() => setView("grid")}
            className={cn("size-7 rounded-md", view === "grid" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground")}
          >
            <LayoutGrid className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Details list view"
            aria-pressed={view === "list"}
            onClick={() => setView("list")}
            className={cn("size-7 rounded-md", view === "list" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground")}
          >
            <ListIcon className="size-4" />
          </Button>
        </div>

        {/* sort */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Sort" title={`Sort by ${sort.by} (${sort.asc ? "ascending" : "descending"})`} className="size-8 rounded-lg text-muted-foreground hover:text-foreground">
              <ArrowUpDown className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {([
              { by: "name" as SortBy, label: "Name" },
              { by: "date" as SortBy, label: "Date modified" },
              { by: "type" as SortBy, label: "Type" },
              { by: "size" as SortBy, label: "Size" },
            ]).map((o) => (
              <DropdownMenuItem key={o.by} onClick={() => setSortBy(o.by)} className="gap-2 text-xs">
                <span className="flex size-3.5 items-center justify-center">
                  {sort.by === o.by && <Check className="size-3.5 text-primary" />}
                </span>
                {o.label}
                {sort.by === o.by && <span className="ml-auto text-[10px] text-muted-foreground">{sort.asc ? "↑" : "↓"}</span>}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        {/* preview pane toggle */}
        <Button
          variant="ghost"
          size="icon"
          aria-label="Toggle preview pane"
          aria-pressed={previewOn}
          title={previewOn ? "Hide preview pane" : "Show preview pane"}
          onClick={() => setPreviewOn((v) => !v)}
          className={cn("size-8 rounded-lg", previewOn ? "text-primary" : "text-muted-foreground hover:text-foreground")}
        >
          <PanelRight className="size-4" />
        </Button>

        {/* new */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" className="h-8 shrink-0 gap-1.5 rounded-lg text-xs">
              <Plus className="size-3.5" /> New
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => { setNewFileName(""); setNewFileOpen(true); }} className="gap-2 text-xs">
              <FileText className="size-3.5" /> File…
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => { setNewFolderName(""); setNewFolderOpen(true); }} className="gap-2 text-xs">
              <Folder className="size-3.5" /> Folder…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* --------------------------- main explorer --------------------------- */}
      <div className="flex min-h-0 min-w-0 flex-1">
        {/* file area */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div
            className="min-h-0 flex-1 overflow-auto focus:outline-none"
            aria-label="Files"
            tabIndex={0}
            onKeyDown={onAreaKeyDown}
          >
            {loading && !list ? (
              view === "grid" ? (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-1 p-3">
                  {Array.from({ length: 12 }).map((_, i) => (
                    <div key={i} className="flex flex-col items-center gap-2 rounded-lg p-2.5">
                      <div className="size-12 animate-pulse rounded-lg bg-muted" />
                      <div className="h-3 w-4/5 animate-pulse rounded bg-muted" />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="space-y-1.5 p-3">
                  {Array.from({ length: 10 }).map((_, i) => (
                    <div key={i} className="h-8 animate-pulse rounded-lg bg-muted" />
                  ))}
                </div>
              )
            ) : visible.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-muted-foreground">
                <Folder className="size-12 fill-amber-300/40 text-amber-500/70" strokeWidth={1.25} aria-hidden />
                <p className="text-sm">{filter ? "Nothing matches the search." : "This folder is empty"}</p>
                <p className="text-xs opacity-70">
                  {filter ? "Try a different search." : "Create something with the New button, or drop files into Chat."}
                </p>
              </div>
            ) : view === "grid" ? (
              <div
                className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-1 p-3"
                role="list"
                aria-label={`Items in ${dirPath || "workspace"}`}
              >
                {visible.map((entry) => {
                  const selected = sel === entry.path;
                  return (
                    <div key={entry.path} className="group relative" role="listitem">
                      <button
                        type="button"
                        onClick={() => onSelect(entry)}
                        onDoubleClick={() => onActivate(entry)}
                        aria-label={`${entry.type === "dir" ? "Folder" : KIND_LABEL[entry.kind]} ${entry.name}`}
                        aria-current={selected ? "true" : undefined}
                        title={entry.type === "file" ? `${entry.name} · ${humanSize(entry.size)} · ${relativeTime(entry.modifiedAt)}` : entry.name}
                        className={cn(
                          "flex w-full flex-col items-center gap-1.5 rounded-lg p-2.5 text-center outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                          selected ? "bg-primary/15 ring-1 ring-primary/30" : "hover:bg-accent/60"
                        )}
                      >
                        {entry.type === "dir" ? (
                          folderTile
                        ) : (
                          <span className={cn("flex size-11 items-center justify-center rounded-lg", KIND_TILE[entry.kind])}>
                            <KindIcon kind={entry.kind} className="size-7" />
                          </span>
                        )}
                        <span className={cn("w-full break-all text-xs leading-snug line-clamp-2", selected && "text-primary")}>
                          {entry.name}
                        </span>
                      </button>
                      <button
                        aria-label={`Delete ${entry.name}`}
                        title={`Delete ${entry.name}`}
                        className="absolute right-1 top-1 rounded-md bg-card/90 p-1 text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
                        onClick={() => setConfirmDelete(entry)}
                      >
                        <Trash2 className="size-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-2" role="list" aria-label={`Items in ${dirPath || "workspace"}`}>
                {/* details header — click a column to sort, Win11-style */}
                <div className="grid grid-cols-[minmax(0,1fr)_72px] items-center gap-2 rounded-lg px-2 pb-1 pt-1.5 text-[11px] font-medium text-muted-foreground sm:grid-cols-[minmax(0,1fr)_96px_96px_72px]">
                  <button type="button" className="flex items-center gap-1 text-left hover:text-foreground" onClick={() => setSortBy("name")}>
                    Name
                    {sort.by === "name" && <span className="text-primary">{sort.asc ? "↑" : "↓"}</span>}
                  </button>
                  <button type="button" className="hidden text-left hover:text-foreground sm:block" onClick={() => setSortBy("date")}>
                    Date modified
                    {sort.by === "date" && <span className="text-primary">{sort.asc ? "↑" : "↓"}</span>}
                  </button>
                  <button type="button" className="hidden text-left hover:text-foreground sm:block" onClick={() => setSortBy("type")}>
                    Type
                    {sort.by === "type" && <span className="text-primary">{sort.asc ? "↑" : "↓"}</span>}
                  </button>
                  <button type="button" className="text-right hover:text-foreground" onClick={() => setSortBy("size")}>
                    Size
                    {sort.by === "size" && <span className="text-primary">{sort.asc ? "↑" : "↓"}</span>}
                  </button>
                </div>
                {visible.map((entry) => {
                  const selected = sel === entry.path;
                  return (
                    <div
                      key={entry.path}
                      role="listitem"
                      className={cn(
                        "group grid grid-cols-[minmax(0,1fr)_72px] items-center gap-2 rounded-lg px-2 py-1.5 transition-colors sm:grid-cols-[minmax(0,1fr)_96px_96px_72px]",
                        selected ? "bg-primary/15" : "hover:bg-accent/60"
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => onSelect(entry)}
                        onDoubleClick={() => onActivate(entry)}
                        aria-label={`${entry.type === "dir" ? "Folder" : KIND_LABEL[entry.kind]} ${entry.name}`}
                        className="flex min-w-0 items-center gap-2 text-left"
                      >
                        {entry.type === "dir" ? (
                          <FolderOpen className="size-4 shrink-0 fill-amber-300 text-amber-500 dark:fill-amber-400/80" aria-hidden />
                        ) : (
                          <KindIcon kind={entry.kind} className={cn("size-4 shrink-0", selected ? "text-primary" : "text-muted-foreground")} />
                        )}
                        <span className={cn("truncate text-sm", selected && "text-primary")}>{entry.name}</span>
                      </button>
                      <span className="hidden truncate text-[11px] text-muted-foreground sm:block">
                        {new Date(entry.modifiedAt).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" })}
                      </span>
                      <span className="hidden truncate text-[11px] text-muted-foreground sm:block">
                        {entry.type === "dir" ? "Folder" : KIND_LABEL[entry.kind]}
                      </span>
                      <span className="truncate text-right text-[11px] text-muted-foreground">
                        {entry.type === "file" ? humanSize(entry.size) : ""}
                      </span>
                      <button
                        aria-label={`Delete ${entry.name}`}
                        className="absolute right-1 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
                        onClick={() => setConfirmDelete(entry)}
                      >
                        <Trash2 className="size-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* status bar */}
          <div className="flex h-7 shrink-0 items-center gap-2 overflow-hidden border-t border-border px-3 text-[11px] text-muted-foreground" aria-label="Folder status">
            {/* pl on mobile clears the collapsed-sidebar avatar that docks bottom-left */}
            <span className="shrink-0 pl-9 sm:pl-0">
              {visible.length} item{visible.length === 1 ? "" : "s"}
            </span>
            {filter && (
              <span className="shrink-0 text-primary">· filtered</span>
            )}
            {selEntry && (
              <span className="min-w-0 truncate">
                · “{selEntry.name}” selected{selEntry.type === "file" ? ` · ${humanSize(selEntry.size)}` : ""}
              </span>
            )}
            {list && (
              <span className="ml-auto hidden shrink-0 sm:block">
                {list.stats.folders} folders · {list.stats.files} files · {humanSize(list.stats.bytes)}
              </span>
            )}
          </div>
        </div>

        {/* ------------------------------ preview pane ------------------------------ */}
        {previewOn && (
          <div
            className={cn(
              "min-h-0 min-w-0 flex-col bg-background",
              openFile
                ? "fixed inset-0 z-40 flex sm:static sm:z-auto sm:w-[26rem] sm:flex-1 sm:max-w-[45%] sm:border-l sm:border-border"
                : "hidden sm:flex sm:w-[26rem] sm:flex-1 sm:max-w-[45%] sm:border-l sm:border-border"
            )}
          >
            {!openFile ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 text-muted-foreground p-8">
                <div className="logo-tile size-16 overflow-hidden border border-border bg-card shadow-xs">
                  <img src="/miraje-logo.png" alt="" className="size-full object-cover" />
                </div>
                <p className="text-sm">Select a file to preview it.</p>
                <p className="text-xs opacity-70 max-w-sm text-center">
                  Single click previews here; double-click opens. Codes, PDFs, videos, images, archives — everything in the workspace folder, with AI assist for writing and debugging.
                </p>
              </div>
            ) : (
              <>
                {/* file header */}
                <div className="flex items-center gap-2 px-4 py-2.5 border-b border-border bg-card/30">
                  <KindIcon kind={openFile.kind} className="size-4 text-primary shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{openFile.name}</p>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {openFile.path} · {humanSize(openFile.size)} · {relativeTime(openFile.modifiedAt)}
                    </p>
                  </div>
                  {TEXTY.includes(openFile.kind) && (
                    <>
                      {editing ? (
                        <>
                          {dirty && <Badge variant="outline" className="text-[10px] rounded-full">unsaved</Badge>}
                          <Button size="sm" className="h-8 gap-1.5 rounded-lg text-xs" onClick={() => void save()} disabled={saving}>
                            {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />} Save
                          </Button>
                          <Button size="sm" variant="outline" className="h-8 gap-1.5 rounded-lg text-xs" onClick={() => { setEditing(false); setDraft(fileText ?? ""); setDirty(false); }} disabled={saving}>
                            <Eye className="size-3.5" /> View
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button size="sm" variant="outline" className="h-8 gap-1.5 rounded-lg text-xs" onClick={() => { setEditing(true); setDraft(fileText ?? ""); setDirty(false); }}>
                            <Pencil className="size-3.5" /> Edit
                          </Button>
                          <Button size="sm" variant="outline" className="h-8 gap-1.5 rounded-lg text-xs" onClick={() => { setAssistMode("improve"); setAssistResult(null); setAssistOpen(true); }}>
                            <Sparkles className="size-3.5" /> AI assist
                          </Button>
                        </>
                      )}
                    </>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 size-8 rounded-lg"
                    aria-label="Close file"
                    onClick={() => { setOpenFile(null); setFileText(null); setExplanation(null); setEditing(false); }}
                  >
                    <X className="size-4" />
                  </Button>
                </div>

                {/* content */}
                <div className="flex-1 overflow-auto min-h-0">
                  {fileLoading ? (
                    <div className="p-6 space-y-2">
                      {Array.from({ length: 6 }).map((_, i) => (
                        <div key={i} className="h-5 w-3/4 rounded bg-muted animate-pulse" />
                      ))}
                    </div>
                  ) : openFile.kind === "image" ? (
                    <div className="h-full flex items-center justify-center p-4">
                      <img
                        src={fileUrl(openFile.path)}
                        alt={openFile.name}
                        className="max-h-full max-w-full object-contain rounded-lg shadow-sm"
                      />
                    </div>
                  ) : openFile.kind === "video" ? (
                    <div className="h-full flex items-center justify-center p-4 bg-black/5">
                      <video controls className="max-h-full max-w-full rounded-lg shadow-sm" src={fileUrl(openFile.path)} preload="metadata">
                        <track kind="captions" />
                      </video>
                    </div>
                  ) : openFile.kind === "audio" ? (
                    <div className="h-full flex flex-col items-center justify-center gap-4 p-4">
                      <FileAudio className="size-14 text-muted-foreground" aria-hidden />
                      <audio controls src={fileUrl(openFile.path)} className="w-full max-w-md" />
                    </div>
                  ) : openFile.kind === "pdf" ? (
                    <iframe
                      title={openFile.name}
                      src={fileUrl(openFile.path)}
                      className="w-full h-full border-0 bg-white"
                    />
                  ) : TEXTY.includes(openFile.kind) ? (
                    editing ? (
                      <Textarea
                        ref={editorRef}
                        value={draft}
                        onChange={(e) => { setDraft(e.target.value); setDirty(true); }}
                        spellCheck={false}
                        className="w-full h-full resize-none rounded-none border-0 font-mono text-sm leading-relaxed focus-visible:ring-0 bg-transparent"
                        aria-label={`Editing ${openFile.name}`}
                      />
                    ) : (
                      <div className="p-0">
                        <SyntaxHighlighter
                          language={prismLang(openFile.name)}
                          style={oneDark}
                          showLineNumbers
                          customStyle={{ margin: 0, background: "transparent", fontSize: "0.8125rem", padding: "1rem 1rem 1.5rem" }}
                          codeTagProps={{ style: { fontFamily: "var(--font-mono, ui-monospace), monospace" } }}
                        >
                          {fileText ?? ""}
                        </SyntaxHighlighter>
                      </div>
                    )
                  ) : (
                    <div className="h-full flex flex-col items-center justify-center gap-3 text-muted-foreground p-8">
                      <FileArchive className="size-12" aria-hidden />
                      <p className="text-sm font-medium text-foreground">{openFile.name}</p>
                      <p className="text-xs">{humanSize(openFile.size)} · {openFile.ext.toUpperCase()} file — no inline preview</p>
                      <Button asChild size="sm" variant="outline" className="gap-1.5 rounded-lg text-xs">
                        <a href={fileUrl(openFile.path, true)} download={openFile.name}>
                          <Download className="size-3.5" /> Download
                        </a>
                      </Button>
                    </div>
                  )}
                </div>

                {/* AI explanation panel */}
                {explanation && (
                  <div className="border-t border-border bg-primary/[0.04] p-4 max-h-56 overflow-y-auto">
                    <div className="flex items-center justify-between mb-1.5">
                      <p className="text-xs font-semibold flex items-center gap-1.5">
                        <MessageSquareText className="size-3.5 text-primary" aria-hidden /> AI explanation
                      </p>
                      <Button variant="ghost" size="icon" className="size-6 rounded-md" aria-label="Close explanation" onClick={() => setExplanation(null)}>
                        <X className="size-3.5" />
                      </Button>
                    </div>
                    <p className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">{explanation}</p>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* ------------------------------ dialogs ------------------------------ */}

      {/* New file */}
      <Dialog open={newFileOpen} onOpenChange={setNewFileOpen}>
        <DialogContent className="sm:max-w-md rounded-xl">
          <DialogHeader>
            <DialogTitle>New file</DialogTitle>
            <DialogDescription>
              Pick a programming language — a starter template is pre-filled. Leave the extension out and it is added automatically.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="new-file-name" className="text-xs text-muted-foreground">File name</Label>
              <Input
                id="new-file-name"
                placeholder={LANGUAGES.find((l) => l.label === newFileLang)?.ext ? `e.g. script.${LANGUAGES.find((l) => l.label === newFileLang)!.ext}` : "e.g. notes"}
                value={newFileName}
                onChange={(e) => setNewFileName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void createFile(); }}
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs text-muted-foreground">Language / format</Label>
              <Select value={newFileLang} onValueChange={setNewFileLang}>
                <SelectTrigger className="rounded-lg" aria-label="Programming language">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="max-h-64 overflow-y-auto">
                  {LANGUAGES.map((l) => (
                    <SelectItem key={l.label} value={l.label}>
                      {l.label} <span className="text-muted-foreground text-xs">.{l.ext}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Saving in any format works — just type the extension yourself (e.g. <span className="font-mono">data.csv</span>).
            </p>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setNewFileOpen(false)} className="rounded-lg">Cancel</Button>
            <Button onClick={() => void createFile()} disabled={creating} className="gap-2 rounded-lg">
              {creating && <Loader2 className="size-3.5 animate-spin" />} Create file
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* New folder */}
      <Dialog open={newFolderOpen} onOpenChange={setNewFolderOpen}>
        <DialogContent className="sm:max-w-sm rounded-xl">
          <DialogHeader>
            <DialogTitle>New folder</DialogTitle>
            <DialogDescription>Created inside {dirPath || "workspace root"}.</DialogDescription>
          </DialogHeader>
          <Input
            placeholder="e.g. projects"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void createFolder(); }}
            aria-label="Folder name"
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setNewFolderOpen(false)} className="rounded-lg">Cancel</Button>
            <Button onClick={() => void createFolder()} disabled={creating} className="gap-2 rounded-lg">
              {creating && <Loader2 className="size-3.5 animate-spin" />} Create folder
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirm */}
      <Dialog open={confirmDelete !== null} onOpenChange={(open) => { if (!open) setConfirmDelete(null); }}>
        <DialogContent className="sm:max-w-sm rounded-xl">
          <DialogHeader>
            <DialogTitle>Delete “{confirmDelete?.name}”?</DialogTitle>
            <DialogDescription>
              {confirmDelete?.type === "dir"
                ? "The folder and everything inside it are removed permanently."
                : "The file is removed permanently."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmDelete(null)} className="rounded-lg">Cancel</Button>
            <Button variant="destructive" onClick={() => confirmDelete && void removeEntry(confirmDelete)} className="gap-2 rounded-lg">
              <Trash2 className="size-3.5" /> Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* AI assist */}
      <Dialog open={assistOpen} onOpenChange={setAssistOpen}>
        <DialogContent className="sm:max-w-lg rounded-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Sparkles className="size-4 text-primary" aria-hidden /> AI assist — {openFile?.name}
            </DialogTitle>
            <DialogDescription>
              The active AI engine reads the file and acts on it. {assistMode !== "explain" && assistMode !== "custom" ? "You review the result before it is applied." : ""}
            </DialogDescription>
          </DialogHeader>

          {!assistResult ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-1.5">
                {([
                  { id: "improve", label: "Improve", icon: Wand2 },
                  { id: "debug", label: "Debug / fix", icon: Bug },
                  { id: "continue", label: "Continue writing", icon: ChevronRight },
                  { id: "explain", label: "Explain", icon: MessageSquareText },
                ] as const).map((opt) => {
                  const Icon = opt.icon;
                  return (
                    <button
                      key={opt.id}
                      onClick={() => setAssistMode(opt.id as AssistMode)}
                      className={cn(
                        "flex items-center gap-2 rounded-lg border p-2.5 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none",
                        assistMode === opt.id ? "border-primary/50 bg-primary/10" : "border-border hover:bg-accent/60"
                      )}
                    >
                      <Icon className="size-3.5 text-primary" aria-hidden /> {opt.label}
                    </button>
                  );
                })}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="assist-instruction" className="text-xs text-muted-foreground">
                  Instruction (optional — required for a custom request)
                </Label>
                <Textarea
                  id="assist-instruction"
                  placeholder={assistMode === "custom" ? "e.g. add error handling to every function…" : "e.g. make it more concise, keep the API the same…"}
                  value={assistInstruction}
                  onChange={(e) => setAssistInstruction(e.target.value)}
                  className="min-h-20 text-sm"
                />
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-xs font-semibold flex items-center gap-1.5">
                <Check className="size-3.5 text-primary" aria-hidden /> AI suggestion ready — {humanSize(assistResult.content.length)} of text
              </p>
              <div className="max-h-64 overflow-y-auto rounded-lg border border-border bg-muted/30 p-3">
                <pre className="text-[11px] font-mono whitespace-pre-wrap break-words">{assistResult.content.slice(0, 4000)}</pre>
              </div>
              <div className="flex items-center gap-2">
                <Progress value={Math.min(100, (assistResult.content.length / Math.max(1, (fileText ?? "").length || assistResult.content.length)) * 100)} className="h-1 flex-1" />
                <span className="text-[10px] text-muted-foreground shrink-0">
                  {assistMode === "continue" ? "appended below" : "replaces the file"}
                </span>
              </div>
            </div>
          )}

          <DialogFooter>
            {assistResult ? (
              <>
                <Button variant="ghost" onClick={() => setAssistResult(null)} className="rounded-lg">Discard</Button>
                <Button onClick={applyAssist} className="gap-2 rounded-lg">
                  <Check className="size-3.5" /> Apply to file
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" onClick={() => setAssistOpen(false)} className="rounded-lg">Cancel</Button>
                <Button onClick={() => void runAssist()} disabled={assistRunning} className="gap-2 rounded-lg">
                  {assistRunning ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                  {assistRunning ? "Thinking…" : "Run AI"}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
