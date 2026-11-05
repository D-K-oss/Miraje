"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import {
  AlignLeft,
  Check,
  Download,
  Eye,
  FileText,
  ListTree,
  Loader2,
  PenLine,
  Pin,
  Plus,
  Search,
  Sparkles,
  TextQuote,
  Trash2,
  Type,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { toast } from "sonner";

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
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  apiGet,
  apiSend,
  downloadText,
  relativeTime,
  wordCount,
} from "@/lib/miraje/api";
import type { DocumentItem } from "@/lib/miraje/types";
import { cn } from "@/lib/utils";

type DocDraft = { id: string; title: string; content: string; tags: string };
type SaveState = "idle" | "dirty" | "saving" | "saved";
type AiAction = "continue" | "improve" | "summarize" | "outline" | "title";
type AiPreview = { kind: "summarize" | "outline" | "title"; body: string };

const SAVE_DEBOUNCE_MS = 600;

function toDraft(doc: DocumentItem): DocDraft {
  return { id: doc.id, title: doc.title, content: doc.content, tags: doc.tags };
}

function sortDocs(docs: DocumentItem[]): DocumentItem[] {
  return [...docs].sort((a, b) =>
    a.pinned === b.pinned
      ? b.updatedAt.localeCompare(a.updatedAt)
      : a.pinned
        ? -1
        : 1,
  );
}

export default function DocumentsView() {
  const [docs, setDocs] = useState<DocumentItem[]>([]);
  const [draft, setDraft] = useState<DocDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [preview, setPreview] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [aiBusy, setAiBusy] = useState<AiAction | null>(null);
  const [rewrite, setRewrite] = useState<string | null>(null);
  const [aiPreview, setAiPreview] = useState<AiPreview | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [uploadingDoc, setUploadingDoc] = useState(false);

  const docsRef = useRef<DocumentItem[]>(docs);
  const draftRef = useRef<DocDraft | null>(draft);
  const titleRef = useRef<HTMLInputElement | null>(null);
  const docFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    docsRef.current = docs;
  }, [docs]);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  // Initial load
  useEffect(() => {
    let cancelled = false;
    apiGet<DocumentItem[]>("/api/documents")
      .then((items) => {
        if (cancelled) return;
        setDocs(items);
        setLoading(false);
        const first = sortDocs(items)[0];
        if (first) setDraft(toDraft(first));
      })
      .catch(() => {
        if (!cancelled) {
          setLoading(false);
          toast.error("Failed to load documents");
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const applySaved = useCallback((saved: DocumentItem) => {
    setDocs((prev) => prev.map((d) => (d.id === saved.id ? saved : d)));
    setSaveState("saved");
    setSavedAt(new Date());
  }, []);

  const diffPatch = useCallback(
    (d: DocDraft): Partial<Pick<DocumentItem, "title" | "content" | "tags">> => {
      const doc = docsRef.current.find((x) => x.id === d.id);
      if (!doc) return {};
      const patch: Partial<Pick<DocumentItem, "title" | "content" | "tags">> = {};
      if (d.title !== doc.title) patch.title = d.title;
      if (d.content !== doc.content) patch.content = d.content;
      if (d.tags !== doc.tags) patch.tags = d.tags;
      return patch;
    },
    [],
  );

  // Debounced auto-save
  useEffect(() => {
    if (!draft) return;
    const patch = diffPatch(draft);
    if (Object.keys(patch).length === 0) {
      setSaveState((s) => (s === "dirty" ? "idle" : s));
      return;
    }
    setSaveState("dirty");
    const timer = window.setTimeout(() => {
      setSaveState("saving");
      apiSend<DocumentItem>(`/api/documents/${draft.id}`, "PATCH", patch)
        .then(applySaved)
        .catch(() => {
          setSaveState("idle");
          toast.error("Auto-save failed");
        });
    }, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draft, diffPatch, applySaved]);

  // Immediate save (Cmd/Ctrl+S, switching docs, running AI)
  const flushDraft = useCallback(() => {
    const d = draftRef.current;
    if (!d) return;
    const patch = diffPatch(d);
    if (Object.keys(patch).length === 0) return;
    setSaveState("saving");
    apiSend<DocumentItem>(`/api/documents/${d.id}`, "PATCH", patch)
      .then(applySaved)
      .catch(() => {
        setSaveState("idle");
        toast.error("Auto-save failed");
      });
  }, [diffPatch, applySaved]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        flushDraft();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flushDraft]);

  const sortedDocs = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? docs.filter((d) => `${d.title} ${d.content} ${d.tags}`.toLowerCase().includes(q))
      : docs;
    return sortDocs(filtered);
  }, [docs, search]);

  const selectedDoc = draft ? (docs.find((d) => d.id === draft.id) ?? null) : null;
  const savedLabel = savedAt
    ? savedAt.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : null;

  function selectDoc(doc: DocumentItem) {
    if (draft?.id === doc.id) return;
    flushDraft();
    setDraft(toDraft(doc));
    setPreview(false);
    setRewrite(null);
  }

  async function createDoc() {
    try {
      flushDraft();
      const doc = await apiSend<DocumentItem>("/api/documents", "POST", {
        title: "Untitled",
      });
      setDocs((prev) => [doc, ...prev]);
      setDraft(toDraft(doc));
      setPreview(false);
      setRewrite(null);
      requestAnimationFrame(() => titleRef.current?.select());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create document");
    }
  }

  const pickUpload = () => docFileInputRef.current?.click();

  async function uploadFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!files.length || uploadingDoc) return;
    setUploadingDoc(true);
    try {
      const fd = new FormData();
      for (const f of files) fd.append("files", f);
      const res = await fetch("/api/documents/upload", { method: "POST", body: fd });
      const data = (await res.json().catch(() => null)) as {
        documents?: Array<{ id: string; title: string; note: string }>;
        error?: string;
      } | null;
      if (!res.ok || !data?.documents) throw new Error(data?.error ?? `Upload failed (${res.status})`);
      const fresh = await apiGet<DocumentItem[]>("/api/documents");
      setDocs(fresh);
      const first = data.documents[0];
      const created = first ? fresh.find((d) => d.id === first.id) : undefined;
      if (created) {
        setDraft(toDraft(created));
        setPreview(false);
        setRewrite(null);
      }
      const noText = data.documents.filter((d) => d.note);
      if (noText.length) {
        toast(
          `Uploaded ${data.documents.length} file${data.documents.length > 1 ? "s" : ""}. ${noText.length} had no extractable text (${noText.map((d) => d.title).join(", ")}).`
        );
      } else {
        toast.success(`Uploaded ${data.documents.length} file${data.documents.length > 1 ? "s" : ""} — AI can now cite them`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not upload the files");
    } finally {
      setUploadingDoc(false);
    }
  }

  async function deleteDoc() {
    if (!draft) return;
    const id = draft.id;
    try {
      await apiSend(`/api/documents/${id}`, "DELETE");
      setDeleteOpen(false);
      const rest = sortDocs(docsRef.current.filter((d) => d.id !== id));
      setDocs(rest);
      setDraft(rest[0] ? toDraft(rest[0]) : null);
      toast.success("Document deleted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete document");
    }
  }

  async function togglePin() {
    if (!draft || !selectedDoc) return;
    try {
      const saved = await apiSend<DocumentItem>(
        `/api/documents/${draft.id}`,
        "PATCH",
        { pinned: !selectedDoc.pinned },
      );
      setDocs((prev) => prev.map((d) => (d.id === saved.id ? saved : d)));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update pin");
    }
  }

  function exportDoc() {
    if (!draft) return;
    flushDraft();
    const name = (draft.title.trim() || "document").replace(/\s+/g, "-").toLowerCase();
    downloadText(`${name}.md`, draft.content, "text/markdown");
    toast.success("Exported as Markdown");
  }

  async function runAi(action: AiAction) {
    if (!draft) return;
    const text = draft.content.trim();
    if (!text) {
      toast.error("Write something first");
      return;
    }
    setAiBusy(action);
    try {
      const res = await apiSend<{ result: string }>("/api/ai", "POST", { action, text });
      const result = res.result.trim();
      if (!result) {
        toast.error("AI returned nothing — try again");
        return;
      }
      if (action === "continue") {
        flushDraft();
        setDraft((d) =>
          d && d.id === draft.id
            ? { ...d, content: `${d.content.replace(/\s+$/, "")}\n\n${result}` }
            : d,
        );
        toast.success("Continuation appended");
      } else if (action === "improve") {
        setRewrite(result);
      } else {
        setAiPreview({ kind: action, body: result });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "AI request failed");
    } finally {
      setAiBusy(null);
    }
  }

  function applyRewrite() {
    if (!rewrite || !draft) return;
    setDraft({ ...draft, content: rewrite });
    setRewrite(null);
    toast.success("Rewrite applied");
  }

  function insertAiPreview() {
    if (!aiPreview || !draft) return;
    if (aiPreview.kind === "title") {
      setDraft({ ...draft, title: aiPreview.body.replace(/^["'\u201c\u201d]+|["'\u201c\u201d]+$/g, "") });
    } else {
      setDraft({ ...draft, content: `${draft.content.replace(/\s+$/, "")}\n\n${aiPreview.body}` });
    }
    setAiPreview(null);
    toast.success("Inserted");
  }

  const aiItems: { action: AiAction; label: string; icon: typeof Sparkles }[] = [
    { action: "continue", label: "Continue writing", icon: TextQuote },
    { action: "improve", label: "Improve", icon: Wand2 },
    { action: "summarize", label: "Summarize", icon: AlignLeft },
    { action: "title", label: "Suggest title", icon: Type },
    { action: "outline", label: "Outline", icon: ListTree },
  ];

  return (
    <div className="flex h-full min-h-0">
      <input
        ref={docFileInputRef}
        type="file"
        multiple
        accept="image/*,.pdf,.doc,.docx,.txt,.md,.markdown,.csv,.tsv,.xlsx,.xls,.pptx,.odt,.ods,.json,.xml,.html,.htm,.log,.rtf,.py,.js,.ts,.sh,.yml,.yaml,.sql"
        className="hidden"
        onChange={uploadFiles}
        tabIndex={-1}
        aria-hidden
      />
      {/* Left — document list */}
      <aside className="hidden w-64 shrink-0 flex-col border-r md:flex">
        <div className="space-y-2 p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search documents"
              aria-label="Search documents"
              className="h-8 bg-transparent pl-8 text-xs"
            />
          </div>
          <Button size="sm" className="w-full" onClick={() => void createDoc()}>
            <Plus className="size-3.5" /> New document
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="w-full"
            onClick={pickUpload}
            disabled={uploadingDoc}
          >
            {uploadingDoc ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
            Upload files
          </Button>
        </div>
        <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" aria-label="Documents">
          {loading ? (
            <div className="space-y-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-12 rounded-lg" />
              ))}
            </div>
          ) : sortedDocs.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">
              {docs.length === 0 ? "No documents yet" : "No matches"}
            </p>
          ) : (
            sortedDocs.map((doc) => {
              const active = doc.id === draft?.id;
              return (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => selectDoc(doc)}
                  aria-current={active ? "true" : undefined}
                  className={cn(
                    "mb-0.5 w-full rounded-lg px-2.5 py-2 text-left transition-colors",
                    active ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
                  )}
                >
                  <span className="flex items-center gap-1.5">
                    {doc.pinned && <Pin className="size-3 shrink-0 text-primary" />}
                    <span className="truncate text-sm font-medium">
                      {doc.title || "Untitled"}
                    </span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span>{relativeTime(doc.updatedAt)}</span>
                    <span aria-hidden>·</span>
                    <span>{wordCount(doc.content)} words</span>
                  </span>
                </button>
              );
            })
          )}
        </nav>
      </aside>

      {/* Right — editor */}
      <div className="flex min-w-0 flex-1 flex-col">
        {draft && selectedDoc ? (
          <>
            <div className="flex flex-wrap items-center gap-1.5 px-5 pt-4 md:px-8">
              <Input
                ref={titleRef}
                value={draft.title}
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                placeholder="Untitled"
                aria-label="Document title"
                className="min-w-0 flex-1 border-0 bg-transparent px-0 text-lg font-medium shadow-none focus-visible:ring-0 dark:bg-transparent md:text-lg"
              />
              <span className="shrink-0 text-xs text-muted-foreground" aria-live="polite">
                {saveState === "saving" && <span className="anim-pulse-soft">Saving…</span>}
                {saveState === "saved" && savedLabel && `Saved · ${savedLabel}`}
              </span>
              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label={selectedDoc.pinned ? "Unpin document" : "Pin document"}
                  onClick={() => void togglePin()}
                >
                  <Pin className={cn("size-4", selectedDoc.pinned && "fill-current text-primary")} />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label={preview ? "Switch to editing" : "Switch to preview"}
                  onClick={() => setPreview((p) => !p)}
                >
                  {preview ? <PenLine className="size-4" /> : <Eye className="size-4" />}
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label="Export as Markdown"
                  onClick={exportDoc}
                >
                  <Download className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label="Upload files into Documents"
                  onClick={pickUpload}
                  disabled={uploadingDoc}
                >
                  {uploadingDoc ? <Loader2 className="size-4 animate-spin" /> : <Upload className="size-4" />}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-8"
                      aria-label="AI actions"
                      disabled={aiBusy !== null}
                    >
                      {aiBusy ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Sparkles className="size-4" />
                      )}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      AI actions
                    </DropdownMenuLabel>
                    {aiItems.map(({ action, label, icon: Icon }) => (
                      <DropdownMenuItem key={action} onSelect={() => void runAi(action)}>
                        <Icon className="size-3.5" /> {label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8 text-muted-foreground hover:text-destructive"
                  aria-label="Delete document"
                  onClick={() => setDeleteOpen(true)}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            </div>

            <div className="flex items-center px-5 pb-2 md:px-8">
              <Input
                value={draft.tags}
                onChange={(e) => setDraft({ ...draft, tags: e.target.value })}
                placeholder="Tags, comma separated"
                aria-label="Document tags"
                className="h-6 flex-1 border-0 bg-transparent px-0 text-xs shadow-none focus-visible:ring-0 dark:bg-transparent"
              />
            </div>

            {rewrite && (
              <div className="anim-fade-up flex items-center gap-2 border-y bg-accent/40 px-5 py-1.5 text-xs md:px-8">
                <Sparkles className="size-3.5 shrink-0 text-primary" />
                <span className="truncate text-muted-foreground">
                  Apply rewrite? ({wordCount(rewrite)} words suggested)
                </span>
                <span className="ml-auto flex shrink-0 gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    onClick={() => setRewrite(null)}
                  >
                    <X className="size-3" /> Discard
                  </Button>
                  <Button size="sm" className="h-6 px-2 text-xs" onClick={applyRewrite}>
                    <Check className="size-3" /> Apply
                  </Button>
                </span>
              </div>
            )}

            <div className="relative min-h-0 flex-1 px-5 pt-3 md:px-8">
              {preview ? (
                <div className="h-full overflow-y-auto pb-10">
                  {draft.content.trim() ? (
                    <div className="md-body max-w-3xl text-[15px] leading-relaxed">
                      <ReactMarkdown>{draft.content}</ReactMarkdown>
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">Nothing to preview yet.</p>
                  )}
                </div>
              ) : (
                <Textarea
                  value={draft.content}
                  onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                  placeholder="Start writing…"
                  aria-label="Document content"
                  className="h-full resize-none border-0 bg-transparent p-0 pb-10 text-base font-light leading-relaxed shadow-none focus-visible:ring-0 dark:bg-transparent"
                />
              )}
              <div className="pointer-events-none absolute right-5 bottom-2 text-xs text-muted-foreground md:right-8">
                {wordCount(draft.content)} words · {draft.content.length} chars
              </div>
            </div>
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <div className="flex size-14 items-center justify-center rounded-2xl border bg-card">
              <FileText className="size-6 text-muted-foreground" />
            </div>
            <div>
              <p className="text-sm font-medium">
                {loading
                  ? "Loading documents…"
                  : docs.length === 0
                    ? "No documents yet"
                    : "Select or create a document"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Writing-first, auto-saved, AI-assisted.
              </p>
            </div>
            {!loading && (
              <Button size="sm" variant="outline" onClick={() => void createDoc()}>
                <Plus className="size-3.5" /> New document
              </Button>
            )}
          </div>
        )}
      </div>

      {/* AI preview / insert dialog */}
      <Dialog
        open={aiPreview !== null}
        onOpenChange={(open) => {
          if (!open) setAiPreview(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-base">
              {aiPreview?.kind === "summarize"
                ? "Summary"
                : aiPreview?.kind === "outline"
                  ? "Outline"
                  : "Suggested title"}
            </DialogTitle>
            <DialogDescription>
              {aiPreview?.kind === "title"
                ? "Use this as the document title?"
                : "Insert this into the document?"}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[45vh] overflow-y-auto rounded-lg border bg-background/50 p-3 text-sm">
            {aiPreview?.kind === "title" ? (
              <p className="font-medium">{aiPreview.body}</p>
            ) : (
              <div className="md-body">
                <ReactMarkdown>{aiPreview?.body ?? ""}</ReactMarkdown>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setAiPreview(null)}>
              Close
            </Button>
            <Button size="sm" onClick={insertAiPreview}>
              Insert
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirm */}
      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-base">Delete document?</DialogTitle>
            <DialogDescription>
              &ldquo;{selectedDoc?.title || "Untitled"}&rdquo; will be permanently removed. This
              cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setDeleteOpen(false)}>
              Cancel
            </Button>
            <Button variant="destructive" size="sm" onClick={() => void deleteDoc()}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
