"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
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
  Loader2,
  MessageSquareText,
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

function KindIcon({ kind, className }: { kind: Entry["kind"]; className?: string }) {
  const map = {
    image: FileImage, video: FileVideo, audio: FileAudio, pdf: FileText,
    code: FileCode2, text: FileText, archive: FileArchive, other: FileIcon,
  } as const;
  const Icon = map[kind] ?? FileIcon;
  return <Icon className={className} aria-hidden />;
}

const TEXTY: Entry["kind"][] = ["text", "code"];

/* ------------------------------- component ------------------------------- */

export function ExploreView() {
  const [list, setList] = useState<ListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("");
  const [dirPath, setDirPath] = useState("");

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

  const navigate = (dir: string) => {
    setFilter("");
    void refresh(dir);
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
    if (!list) return [];
    const q = filter.trim().toLowerCase();
    return q ? list.entries.filter((e) => e.name.toLowerCase().includes(q)) : list.entries;
  }, [list, filter]);

  const parent = dirPath.includes("/") ? dirPath.slice(0, dirPath.lastIndexOf("/")) : "";

  const fileUrl = (path: string, download = false) =>
    `/api/explore/file?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;

  return (
    <div className="h-full flex min-h-0" data-testid="explore-view">
      {/* ------------------------------ file list ------------------------------ */}
      <div className="w-full max-w-full sm:w-80 sm:min-w-72 border-r border-border flex flex-col min-h-0 bg-card/30">
        {/* toolbar */}
        <div className="p-3 border-b border-border space-y-2.5">
          <div className="flex items-center gap-1.5">
            <Button variant="outline" size="icon" className="size-8 rounded-lg" aria-label="Parent folder" disabled={!dirPath} onClick={() => navigate(parent)}>
              <ArrowUp className="size-4" />
            </Button>
            <div className="flex-1 relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" aria-hidden />
              <Input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter files…"
                className="h-8 pl-8 text-sm rounded-lg"
                aria-label="Filter files"
              />
            </div>
            <Button variant="outline" size="icon" className="size-8 rounded-lg" aria-label="Refresh" onClick={() => void refresh(dirPath)}>
              <RefreshCw className={cn("size-4", loading && "animate-spin")} />
            </Button>
          </div>
          <div className="flex gap-1.5">
            <Button size="sm" className="h-8 flex-1 gap-1.5 rounded-lg text-xs" onClick={() => { setNewFileName(""); setNewFileOpen(true); }}>
              <Plus className="size-3.5" /> New file
            </Button>
            <Button size="sm" variant="outline" className="h-8 flex-1 gap-1.5 rounded-lg text-xs" onClick={() => { setNewFolderName(""); setNewFolderOpen(true); }}>
              <Folder className="size-3.5" /> New folder
            </Button>
          </div>
        </div>

        {/* breadcrumb */}
        <div className="px-3 py-2 border-b border-border flex items-center gap-0.5 overflow-x-auto text-xs text-muted-foreground whitespace-nowrap">
          {crumbs.map((c, i) => (
            <span key={c.path + i} className="flex items-center gap-0.5">
              {i > 0 && <ChevronRight className="size-3 opacity-50" aria-hidden />}
              <button className="hover:text-foreground transition-colors" onClick={() => navigate(c.path)}>
                {c.label}
              </button>
            </span>
          ))}
          {list && (
            <span className="ml-auto pl-2 shrink-0 text-[10px] opacity-70">
              {list.stats.files} files · {humanSize(list.stats.bytes)}
            </span>
          )}
        </div>

        {/* entries */}
        <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
          {loading && !list ? (
            <div className="space-y-1.5 p-1">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="h-10 rounded-lg bg-muted animate-pulse" />
              ))}
            </div>
          ) : visible.length === 0 ? (
            <div className="p-4 text-center text-xs text-muted-foreground">
              {filter ? "No files match the filter." : "This folder is empty — create a file or folder above."}
            </div>
          ) : (
            visible.map((entry) => {
              const active = openFile?.path === entry.path;
              return (
                <div
                  key={entry.path}
                  className={cn(
                    "group flex items-center gap-2 rounded-lg px-2.5 h-10 transition-colors",
                    active ? "bg-primary/10" : "hover:bg-accent/60"
                  )}
                >
                  <button
                    className="flex items-center gap-2 flex-1 min-w-0 text-left h-full"
                    onClick={() => void openEntry(entry)}
                    aria-label={`Open ${entry.name}`}
                  >
                    {entry.type === "dir" ? (
                      <FolderOpen className="size-4 text-primary shrink-0" aria-hidden />
                    ) : (
                      <KindIcon kind={entry.kind} className={cn("size-4 shrink-0", active ? "text-primary" : "text-muted-foreground")} />
                    )}
                    <span className="flex flex-col min-w-0">
                      <span className={cn("truncate text-sm", active && "text-primary")}>{entry.name}</span>
                      {entry.type === "file" && (
                        <span className="text-[10px] text-muted-foreground truncate">
                          {humanSize(entry.size)} · {relativeTime(entry.modifiedAt)}
                        </span>
                      )}
                    </span>
                  </button>
                  <button
                    aria-label={`Delete ${entry.name}`}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity p-1.5 rounded-md text-muted-foreground hover:text-destructive"
                    onClick={() => setConfirmDelete(entry)}
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* ------------------------------ preview pane ------------------------------ */}
      {/* On mobile it becomes a full-screen overlay when a file is open. */}
      <div
        className={cn(
          "flex-col min-h-0 min-w-0 bg-background",
          openFile
            ? "fixed inset-0 z-40 flex sm:static sm:z-auto sm:flex-1"
            : "hidden sm:flex sm:flex-1"
        )}
      >
        {!openFile ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 text-muted-foreground p-8">
            <div className="logo-tile size-16 overflow-hidden border border-border bg-card shadow-xs">
              <img src="/miraje-logo.png" alt="" className="size-full object-cover" />
            </div>
            <p className="text-sm">Select a file to preview it, or create a new one.</p>
            <p className="text-xs opacity-70 max-w-sm text-center">
              Codes, PDFs, videos, images, archives — everything in the workspace folder.
              The AI can help you write, improve and debug any file.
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
