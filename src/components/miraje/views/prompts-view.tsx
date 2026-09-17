"use client";

import { useEffect, useState } from "react";
import { apiGet, apiSend, relativeTime } from "@/lib/miraje/api";
import type { PromptItem } from "@/lib/miraje/types";
import { useMiraje } from "@/lib/miraje/store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Plus, Search, Trash2, Pencil, Copy, Check } from "lucide-react";
import { toast } from "sonner";

const CATEGORIES = ["general", "writing", "code", "analysis", "creative"];

export function PromptsView() {
  const { setView } = useMiraje();
  const [prompts, setPrompts] = useState<PromptItem[]>([]);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Partial<PromptItem> | null>(null);
  const [saving, setSaving] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const load = async () => {
    try {
      setPrompts(await apiGet<PromptItem[]>("api/prompts"));
    } catch {
      toast.error("Could not load prompts");
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const save = async () => {
    if (!editing?.title?.trim() || !editing?.content?.trim()) {
      toast.error("Title and content are required");
      return;
    }
    setSaving(true);
    try {
      if (editing.id) {
        await apiSend(`api/prompts/${editing.id}`, "PATCH", editing);
      } else {
        await apiSend("api/prompts", "POST", editing);
      }
      setEditing(null);
      await load();
      toast.success("Prompt saved");
    } catch {
      toast.error("Save failed");
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await apiSend(`api/prompts/${id}`, "DELETE");
      setPrompts((p) => p.filter((x) => x.id !== id));
      toast.success("Prompt deleted");
    } catch {
      toast.error("Delete failed");
    }
  };

  const copy = async (p: PromptItem) => {
    try {
      await navigator.clipboard.writeText(p.content);
      setCopiedId(p.id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      toast.error("Clipboard unavailable");
    }
  };

  const filtered = prompts.filter(
    (p) =>
      p.title.toLowerCase().includes(query.toLowerCase()) ||
      p.content.toLowerCase().includes(query.toLowerCase()) ||
      p.category.toLowerCase().includes(query.toLowerCase())
  );

  return (
    <div className="h-full overflow-y-auto" data-testid="prompts-view">
      <div className="max-w-4xl mx-auto p-6 md:p-10 space-y-6">
        <header className="flex flex-wrap items-center gap-3">
          <div className="flex-1 min-w-52">
            <h1 className="text-2xl font-semibold tracking-tight">Prompt library</h1>
            <p className="text-sm text-muted-foreground mt-1">
              Reusable prompts, one click away in every chat.
            </p>
          </div>
          <Button onClick={() => setEditing({ category: "general" })} className="gap-2 rounded-full">
            <Plus className="size-4" /> New prompt
          </Button>
        </header>

        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" aria-hidden />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search prompts…"
            className="pl-9 rounded-xl"
            aria-label="Search prompts"
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          {filtered.map((p) => (
            <article
              key={p.id}
              className="group rounded-xl border border-border bg-card p-4 flex flex-col gap-2 hover:bg-accent/40 transition-colors anim-fade-up"
            >
              <div className="flex items-start justify-between gap-2">
                <h2 className="text-sm font-medium leading-snug">{p.title}</h2>
                <Badge variant="secondary" className="text-[10px] shrink-0">{p.category}</Badge>
              </div>
              <p className="text-xs text-muted-foreground line-clamp-3 leading-relaxed flex-1 whitespace-pre-wrap">
                {p.content}
              </p>
              <div className="flex items-center justify-between pt-1">
                <span className="text-[10px] text-muted-foreground">{relativeTime(p.createdAt)}</span>
                <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity focus-within:opacity-100">
                  <Button variant="ghost" size="icon" className="size-7" onClick={() => void copy(p)} aria-label="Copy prompt">
                    {copiedId === p.id ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                  </Button>
                  <Button variant="ghost" size="icon" className="size-7" onClick={() => setEditing(p)} aria-label="Edit prompt">
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" className="size-7 text-destructive hover:text-destructive" onClick={() => void remove(p.id)} aria-label="Delete prompt">
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            </article>
          ))}
        </div>

        {filtered.length === 0 && (
          <div className="text-center py-20 text-muted-foreground">
            <p className="text-sm">No prompts yet.</p>
            <Button variant="outline" size="sm" className="mt-3 rounded-full" onClick={() => setEditing({ category: "general" })}>
              <Plus className="size-3.5 mr-1.5" /> Create your first prompt
            </Button>
          </div>
        )}

        <p className="text-xs text-muted-foreground">
          Tip: open a chat and hit the book icon in the composer to use any prompt instantly — or come back later from the{" "}
          <button onClick={() => setView("chat")} className="text-primary hover:underline">
            chat
          </button>{" "}
          view.
        </p>
      </div>

      {/* Editor dialog */}
      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing?.id ? "Edit prompt" : "New prompt"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder="Title — e.g. Weekly review"
              value={editing?.title ?? ""}
              onChange={(e) => setEditing((p) => ({ ...p, title: e.target.value }))}
              aria-label="Prompt title"
            />
            <div className="flex flex-wrap gap-1.5">
              {CATEGORIES.map((c) => (
                <button
                  key={c}
                  onClick={() => setEditing((p) => ({ ...p, category: c }))}
                  className={`text-[11px] rounded-full border px-2.5 py-1 transition-colors ${
                    editing?.category === c
                      ? "border-primary/50 bg-primary/10 text-foreground"
                      : "border-border text-muted-foreground hover:bg-accent/60"
                  }`}
                  aria-pressed={editing?.category === c}
                >
                  {c}
                </button>
              ))}
            </div>
            <Textarea
              placeholder="The prompt text… use {{variables}} if you like."
              rows={8}
              value={editing?.content ?? ""}
              onChange={(e) => setEditing((p) => ({ ...p, content: e.target.value }))}
              aria-label="Prompt content"
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            <Button onClick={() => void save()} disabled={saving}>
              {saving ? "Saving…" : "Save prompt"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
