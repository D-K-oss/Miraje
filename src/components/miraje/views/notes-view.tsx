"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CircleDashed,
  ListChecks,
  Loader2,
  Pin,
  PinOff,
  Plus,
  Search,
  Sparkles,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { apiGet, apiSend, relativeTime, wordCount } from "@/lib/miraje/api";
import type { NoteItem } from "@/lib/miraje/types";
import { cn } from "@/lib/utils";

type NoteDraft = { id: string; title: string; content: string; color: string };

const SAVE_DEBOUNCE_MS = 600;

const NOTE_COLORS: { id: string; label: string; dot: string; strip: string }[] = [
  { id: "default", label: "No color", dot: "bg-muted-foreground/25", strip: "" },
  { id: "amber", label: "Amber", dot: "bg-amber-500", strip: "bg-amber-500/30" },
  { id: "rose", label: "Rose", dot: "bg-rose-500", strip: "bg-rose-500/30" },
  { id: "emerald", label: "Emerald", dot: "bg-emerald-500", strip: "bg-emerald-500/30" },
  { id: "violet", label: "Violet", dot: "bg-violet-500", strip: "bg-violet-500/30" },
];

function colorMeta(id: string) {
  return NOTE_COLORS.find((c) => c.id === id) ?? NOTE_COLORS[0];
}

function sortNotes(notes: NoteItem[]): NoteItem[] {
  return [...notes].sort((a, b) =>
    a.pinned === b.pinned
      ? b.updatedAt.localeCompare(a.updatedAt)
      : a.pinned
        ? -1
        : 1,
  );
}

// Parse a plain JSON array of task strings out of an LLM answer.
function parseTaskList(raw: string): string[] {
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) text = fenced[1].trim();
  const arrayMatch = text.match(/\[[\s\S]*\]/);
  if (arrayMatch) text = arrayMatch[0];
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
  } catch {
    return [];
  }
}

export default function NotesView() {
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [colorFilter, setColorFilter] = useState<string | null>(null);
  const [editorDraft, setEditorDraft] = useState<NoteDraft | null>(null);
  const [aiBusy, setAiBusy] = useState<"improve" | "extract" | null>(null);
  const [rewrite, setRewrite] = useState<string | null>(null);
  const [extracted, setExtracted] = useState<string[] | null>(null);
  const [extractSel, setExtractSel] = useState<Record<number, boolean>>({});
  const [sending, setSending] = useState(false);

  const notesRef = useRef<NoteItem[]>(notes);
  const editorRef = useRef<NoteDraft | null>(editorDraft);

  useEffect(() => {
    notesRef.current = notes;
  }, [notes]);
  useEffect(() => {
    editorRef.current = editorDraft;
  }, [editorDraft]);

  // Initial load
  useEffect(() => {
    let cancelled = false;
    apiGet<NoteItem[]>("/api/notes")
      .then((items) => {
        if (cancelled) return;
        setNotes(items);
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) {
          setLoading(false);
          toast.error("Failed to load notes");
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortNotes(notes).filter((n) => {
      if (colorFilter && n.color !== colorFilter) return false;
      if (!q) return true;
      return `${n.title} ${n.content}`.toLowerCase().includes(q);
    });
  }, [notes, search, colorFilter]);

  const diffPatch = (d: NoteDraft): Partial<Pick<NoteItem, "title" | "content" | "color">> => {
    const note = notesRef.current.find((n) => n.id === d.id);
    if (!note) return {};
    const patch: Partial<Pick<NoteItem, "title" | "content" | "color">> = {};
    if (d.title !== note.title) patch.title = d.title;
    if (d.content !== note.content) patch.content = d.content;
    if (d.color !== note.color) patch.color = d.color;
    return patch;
  };

  const saveDraftNow = (d: NoteDraft) => {
    const patch = diffPatch(d);
    if (Object.keys(patch).length === 0) return;
    apiSend<NoteItem>(`/api/notes/${d.id}`, "PATCH", patch)
      .then((saved) => setNotes((prev) => prev.map((n) => (n.id === saved.id ? saved : n))))
      .catch(() => toast.error("Auto-save failed"));
  };

  // Debounced auto-save while the editor is open
  useEffect(() => {
    if (!editorDraft) return;
    const patch = diffPatch(editorDraft);
    if (Object.keys(patch).length === 0) return;
    const timer = window.setTimeout(() => saveDraftNow(editorDraft), SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [editorDraft]);

  function openEditor(note: NoteItem) {
    setEditorDraft({ id: note.id, title: note.title, content: note.content, color: note.color });
    setRewrite(null);
    setExtracted(null);
  }

  function closeEditor() {
    const d = editorRef.current;
    if (d) saveDraftNow(d);
    setEditorDraft(null);
    setRewrite(null);
    setExtracted(null);
  }

  async function createNote() {
    try {
      const note = await apiSend<NoteItem>("/api/notes", "POST", {
        title: "",
        content: "",
        color: colorFilter ?? "default",
      });
      setNotes((prev) => [note, ...prev]);
      openEditor(note);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create note");
    }
  }

  async function togglePin(note: NoteItem) {
    setNotes((prev) => prev.map((n) => (n.id === note.id ? { ...n, pinned: !note.pinned } : n)));
    try {
      const saved = await apiSend<NoteItem>(`/api/notes/${note.id}`, "PATCH", {
        pinned: !note.pinned,
      });
      setNotes((prev) => prev.map((n) => (n.id === saved.id ? saved : n)));
    } catch {
      setNotes((prev) => prev.map((n) => (n.id === note.id ? note : n)));
      toast.error("Could not update pin");
    }
  }

  async function renameNote(note: NoteItem, title: string) {
    setNotes((prev) => prev.map((n) => (n.id === note.id ? { ...n, title } : n)));
    try {
      const saved = await apiSend<NoteItem>(`/api/notes/${note.id}`, "PATCH", { title });
      setNotes((prev) => prev.map((n) => (n.id === saved.id ? saved : n)));
    } catch {
      setNotes((prev) => prev.map((n) => (n.id === note.id ? note : n)));
      toast.error("Could not rename note");
    }
  }

  async function deleteNote() {
    if (!editorDraft) return;
    const id = editorDraft.id;
    try {
      await apiSend(`/api/notes/${id}`, "DELETE");
      setEditorDraft(null);
      setNotes((prev) => prev.filter((n) => n.id !== id));
      toast.success("Note deleted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete note");
    }
  }

  async function runImprove() {
    if (!editorDraft) return;
    const text = editorDraft.content.trim();
    if (!text) {
      toast.error("Write something first");
      return;
    }
    saveDraftNow(editorDraft);
    setAiBusy("improve");
    try {
      const res = await apiSend<{ result: string }>("/api/ai", "POST", { action: "improve", text });
      const result = res.result.trim();
      if (!result) {
        toast.error("AI returned nothing — try again");
        return;
      }
      setRewrite(result);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "AI request failed");
    } finally {
      setAiBusy(null);
    }
  }

  function applyRewrite() {
    if (!rewrite || !editorDraft) return;
    setEditorDraft({ ...editorDraft, content: rewrite });
    setRewrite(null);
    toast.success("Rewrite applied");
  }

  async function runExtract() {
    if (!editorDraft) return;
    const text = editorDraft.content.trim();
    if (!text) {
      toast.error("Write something first");
      return;
    }
    saveDraftNow(editorDraft);
    setAiBusy("extract");
    try {
      const res = await apiSend<{ result: string }>("/api/ai", "POST", {
        action: "extract-tasks",
        text,
      });
      const list = parseTaskList(res.result);
      const sel: Record<number, boolean> = {};
      list.forEach((_, i) => {
        sel[i] = true;
      });
      setExtracted(list);
      setExtractSel(sel);
      if (list.length === 0) toast.error("No tasks found in this note");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "AI request failed");
    } finally {
      setAiBusy(null);
    }
  }

  async function sendToTasks() {
    if (!extracted) return;
    const titles = extracted.filter((_, i) => extractSel[i]);
    if (titles.length === 0) {
      toast.error("Select at least one task");
      return;
    }
    setSending(true);
    try {
      await Promise.all(
        titles.map((title) => apiSend("/api/tasks", "POST", { title, priority: "medium" })),
      );
      toast.success(`Added ${titles.length} task${titles.length === 1 ? "" : "s"} to Tasks`);
      setExtracted(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not send to Tasks");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Top bar */}
      <div className="flex flex-wrap items-center gap-2 px-4 pt-4 pb-3 md:px-6">
        <div className="relative min-w-40 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search notes"
            aria-label="Search notes"
            className="h-8 bg-transparent pl-8 text-xs"
          />
        </div>
        <div className="flex items-center gap-1.5" role="group" aria-label="Filter notes by color">
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label="All colors"
            aria-pressed={colorFilter === null}
            onClick={() => setColorFilter(null)}
          >
            <CircleDashed
              className={cn("size-4", colorFilter === null ? "text-primary" : "text-muted-foreground")}
            />
          </Button>
          {NOTE_COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-label={`Filter: ${c.label}`}
              aria-pressed={colorFilter === c.id}
              onClick={() => setColorFilter((cur) => (cur === c.id ? null : c.id))}
              className={cn(
                "size-4 rounded-full transition-transform hover:scale-110",
                c.dot,
                colorFilter === c.id && "ring-2 ring-primary ring-offset-2 ring-offset-background",
              )}
            />
          ))}
        </div>
        <Button size="sm" onClick={() => void createNote()}>
          <Plus className="size-3.5" /> New note
        </Button>
      </div>

      {/* Notes wall */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 md:px-6">
        {loading ? (
          <div className="grid content-start gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="h-32 rounded-xl" />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <div className="flex size-14 items-center justify-center rounded-2xl border bg-card">
              <StickyNote className="size-6 text-muted-foreground" />
            </div>
            <div>
              <p className="text-sm font-medium">
                {notes.length === 0 ? "No notes yet" : "Nothing matches"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Quick thoughts, lists, sparks — pin the ones that matter.
              </p>
            </div>
            {notes.length === 0 && (
              <Button size="sm" variant="outline" onClick={() => void createNote()}>
                <Plus className="size-3.5" /> New note
              </Button>
            )}
          </div>
        ) : (
          <div className="grid content-start gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
            {visible.map((note) => (
              <NoteCard
                key={note.id}
                note={note}
                onOpen={openEditor}
                onTogglePin={(n) => void togglePin(n)}
                onRename={(n, title) => void renameNote(n, title)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Editor dialog */}
      <Dialog
        open={editorDraft !== null}
        onOpenChange={(open) => {
          if (!open) closeEditor();
        }}
      >
        <DialogContent className="sm:max-w-lg">
          {editorDraft && (
            <>
              <DialogHeader>
                <DialogTitle asChild>
                  <Input
                    value={editorDraft.title}
                    onChange={(e) => setEditorDraft({ ...editorDraft, title: e.target.value })}
                    placeholder="Note title"
                    aria-label="Note title"
                    className="border-0 bg-transparent px-0 font-semibold shadow-none focus-visible:ring-0 dark:bg-transparent"
                  />
                </DialogTitle>
                <DialogDescription>Changes save automatically.</DialogDescription>
              </DialogHeader>

              <Textarea
                value={editorDraft.content}
                onChange={(e) => setEditorDraft({ ...editorDraft, content: e.target.value })}
                placeholder="Jot something down…"
                aria-label="Note content"
                className="min-h-40 resize-none border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 dark:bg-transparent"
              />

              <div className="flex items-center gap-2">
                {NOTE_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    aria-label={`Color: ${c.label}`}
                    aria-pressed={editorDraft.color === c.id}
                    onClick={() => setEditorDraft({ ...editorDraft, color: c.id })}
                    className={cn(
                      "size-5 rounded-full transition-transform hover:scale-110",
                      c.dot,
                      editorDraft.color === c.id &&
                        "ring-2 ring-primary ring-offset-2 ring-offset-background",
                    )}
                  />
                ))}
                <span className="ml-auto text-xs text-muted-foreground">
                  {wordCount(editorDraft.content)} words
                </span>
              </div>

              {rewrite && (
                <div className="anim-fade-up rounded-lg border bg-accent/40 p-2.5 text-xs">
                  <div className="flex items-center gap-2">
                    <Sparkles className="size-3.5 shrink-0 text-primary" />
                    <span className="truncate text-muted-foreground">
                      Apply rewrite? Suggested {wordCount(rewrite)} words.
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
                  <p className="mt-2 line-clamp-3 text-muted-foreground">{rewrite}</p>
                </div>
              )}

              {extracted && (
                <div className="rounded-lg border p-3">
                  <p className="mb-2 flex items-center gap-1.5 text-xs font-medium">
                    <ListChecks className="size-3.5 text-primary" /> Suggested tasks
                  </p>
                  {extracted.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No tasks found in this note.</p>
                  ) : (
                    <div className="max-h-40 space-y-1.5 overflow-y-auto">
                      {extracted.map((task, i) => (
                        <label key={i} className="flex items-center gap-2.5 text-sm">
                          <Checkbox
                            checked={extractSel[i] ?? true}
                            onCheckedChange={(v) =>
                              setExtractSel((s) => ({ ...s, [i]: v === true }))
                            }
                            aria-label={`Include task: ${task}`}
                          />
                          <span className="min-w-0 flex-1">{task}</span>
                        </label>
                      ))}
                    </div>
                  )}
                  {extracted.length > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="mt-2.5 w-full"
                      onClick={() => void sendToTasks()}
                      disabled={sending}
                    >
                      {sending ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <ListChecks className="size-3.5" />
                      )}
                      Send to Tasks
                    </Button>
                  )}
                </div>
              )}

              <DialogFooter className="items-center gap-2 sm:justify-between">
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  onClick={() => void deleteNote()}
                >
                  <Trash2 className="size-3.5" /> Delete
                </Button>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={aiBusy !== null}
                    onClick={() => void runImprove()}
                  >
                    {aiBusy === "improve" ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="size-3.5" />
                    )}
                    Improve
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={aiBusy !== null}
                    onClick={() => void runExtract()}
                  >
                    {aiBusy === "extract" ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <ListChecks className="size-3.5" />
                    )}
                    Extract tasks
                  </Button>
                  <Button size="sm" onClick={closeEditor}>
                    Done
                  </Button>
                </div>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function NoteCard({
  note,
  onOpen,
  onTogglePin,
  onRename,
}: {
  note: NoteItem;
  onOpen: (note: NoteItem) => void;
  onTogglePin: (note: NoteItem) => void;
  onRename: (note: NoteItem, title: string) => void;
}) {
  const meta = colorMeta(note.color);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onOpen(note)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen(note);
        }
      }}
      className="group anim-fade-up relative cursor-pointer rounded-xl border bg-card p-4 pt-5 text-left transition-colors hover:border-primary/40"
    >
      {meta.strip && (
        <span
          aria-hidden
          className={cn("absolute inset-x-0 top-0 h-[3px] rounded-t-[inherit]", meta.strip)}
        />
      )}
      <div className="flex items-start gap-2">
        <input
          key={note.title}
          defaultValue={note.title}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          onBlur={(e) => {
            const v = e.currentTarget.value.trim();
            if (v !== note.title) onRename(note, v);
          }}
          placeholder="Untitled note"
          aria-label="Note title"
          className="min-w-0 flex-1 bg-transparent text-sm font-semibold outline-none placeholder:text-muted-foreground/50"
        />
        <button
          type="button"
          aria-label={note.pinned ? "Unpin note" : "Pin note"}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin(note);
          }}
          className={cn(
            "shrink-0 rounded-md p-1 transition-opacity hover:text-foreground",
            note.pinned
              ? "text-primary opacity-100"
              : "text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
          )}
        >
          {note.pinned ? <Pin className="size-3.5 fill-current" /> : <PinOff className="size-3.5" />}
        </button>
      </div>
      <p
        className={cn(
          "mt-1.5 line-clamp-5 text-xs leading-relaxed whitespace-pre-wrap",
          note.content ? "text-foreground/80" : "text-muted-foreground/60 italic",
        )}
      >
        {note.content || "Empty note"}
      </p>
      <div className="mt-3 flex items-center justify-between text-[11px] text-muted-foreground">
        <span>{relativeTime(note.updatedAt)}</span>
        {note.content && <span>{wordCount(note.content)} words</span>}
      </div>
    </div>
  );
}
