"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Brain, Check, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { apiGet, apiSend, relativeTime } from "@/lib/miraje/api";
import type { MemoryFactItem } from "@/lib/miraje/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";

function tagList(tags: string): string[] {
  return tags
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

export default function BrainView() {
  const [facts, setFacts] = useState<MemoryFactItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [content, setContent] = useState("");
  const [tags, setTags] = useState("");
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editTags, setEditTags] = useState("");
  const [savingId, setSavingId] = useState(false);

  const load = useCallback(async () => {
    try {
      setFacts(await apiGet<MemoryFactItem[]>("/api/memory"));
    } catch {
      toast.error("Could not load memory");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const add = async () => {
    const c = content.trim();
    if (!c) {
      toast.error("Write something for Miraje to remember");
      return;
    }
    setAdding(true);
    try {
      const fact = await apiSend<MemoryFactItem>("/api/memory", "POST", { content: c, tags: tags.trim() });
      setFacts((prev) => [fact, ...prev]);
      setContent("");
      setTags("");
      toast.success("Memory added");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not add memory");
    } finally {
      setAdding(false);
    }
  };

  const startEdit = (fact: MemoryFactItem) => {
    setEditingId(fact.id);
    setEditContent(fact.content);
    setEditTags(fact.tags);
  };

  const saveEdit = async () => {
    if (!editingId) return;
    const c = editContent.trim();
    if (!c) {
      toast.error("Memory cannot be empty");
      return;
    }
    setSavingId(true);
    try {
      const updated = await apiSend<MemoryFactItem>(`/api/memory/${editingId}`, "PATCH", {
        content: c,
        tags: editTags.trim(),
      });
      setFacts((prev) => prev.map((f) => (f.id === updated.id ? updated : f)));
      setEditingId(null);
      toast.success("Memory updated");
    } catch {
      toast.error("Update failed");
    } finally {
      setSavingId(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await apiSend(`/api/memory/${id}`, "DELETE");
      setFacts((prev) => prev.filter((f) => f.id !== id));
      if (editingId === id) setEditingId(null);
      toast.success("Memory forgotten");
    } catch {
      toast.error("Delete failed");
    }
  };

  const q = search.trim().toLowerCase();
  const visible = q
    ? facts.filter(
        (f) =>
          f.content.toLowerCase().includes(q) ||
          f.tags.toLowerCase().includes(q) ||
          f.source.toLowerCase().includes(q)
      )
    : facts;

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="border-b border-border/60 px-5 py-4">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <h1 className="text-sm font-medium">Brain</h1>
            <Badge variant="outline" className="gap-1 rounded-full text-xs text-muted-foreground">
              <Brain className="size-3" aria-hidden />
              {facts.length} {facts.length === 1 ? "fact" : "facts"}
            </Badge>
          </div>
          <div className="relative w-52">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search memory…"
              aria-label="Search memory"
              className="h-8 rounded-lg pl-8 text-xs"
            />
          </div>
        </div>
        <p className="mx-auto mt-2 max-w-3xl text-xs leading-relaxed text-muted-foreground">
          Facts here are injected into every conversation. The assistant also learns from chat — curate what stays.
        </p>
      </div>

      {/* Add form */}
      <div className="px-5 pt-4">
        <form
          className="mx-auto flex max-w-3xl items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <Input
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="Add a memory… e.g. Prefers concise answers"
            aria-label="New memory"
            className="h-9 rounded-lg bg-card text-sm"
          />
          <Input
            value={tags}
            onChange={(e) => setTags(e.target.value)}
            placeholder="tags, comma, separated"
            aria-label="Memory tags"
            className="h-9 w-44 shrink-0 rounded-lg bg-card text-xs"
          />
          <Button type="submit" size="sm" className="h-9 shrink-0" disabled={adding || !content.trim()}>
            <Plus className="size-4" aria-hidden />
            Add
          </Button>
        </form>
      </div>

      {/* List */}
      <div className="flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-3xl">
          {loading ? (
            <div className="space-y-2">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-16 animate-pulse rounded-xl bg-accent/40" />
              ))}
            </div>
          ) : visible.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border py-16 text-center">
              <Brain className="size-10 text-muted-foreground/30" aria-hidden />
              <p className="text-sm text-muted-foreground">
                {q ? "No memories match your search." : "Teach Miraje something about you"}
              </p>
            </div>
          ) : (
            <ul className="space-y-2">
              {visible.map((fact) => {
                const isLearned = fact.source === "learned";
                if (editingId === fact.id) {
                  return (
                    <li key={fact.id} className="rounded-xl border border-primary/40 bg-card p-3">
                      <Input
                        value={editContent}
                        onChange={(e) => setEditContent(e.target.value)}
                        aria-label="Edit memory content"
                        className="h-9 rounded-lg bg-background text-sm"
                        autoFocus
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void saveEdit();
                          if (e.key === "Escape") setEditingId(null);
                        }}
                      />
                      <div className="mt-2 flex items-center gap-2">
                        <Input
                          value={editTags}
                          onChange={(e) => setEditTags(e.target.value)}
                          placeholder="tags, comma, separated"
                          aria-label="Edit memory tags"
                          className="h-7 flex-1 rounded-lg bg-background text-xs"
                        />
                        <Button variant="outline" size="icon" className="size-7" aria-label="Cancel edit" onClick={() => setEditingId(null)}>
                          <X className="size-3.5" aria-hidden />
                        </Button>
                        <Button size="icon" className="size-7" aria-label="Save memory" disabled={savingId} onClick={() => void saveEdit()}>
                          <Check className="size-3.5" aria-hidden />
                        </Button>
                      </div>
                    </li>
                  );
                }
                return (
                  <li
                    key={fact.id}
                    className="group flex items-start gap-3 rounded-xl border border-border bg-card px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm leading-snug">{fact.content}</p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {tagList(fact.tags).map((t) => (
                          <span key={t} className="rounded-full bg-accent/60 px-2 py-0.5 text-[10px] text-muted-foreground">
                            {t}
                          </span>
                        ))}
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] ${
                            isLearned ? "bg-primary/10 text-primary" : "border border-border text-muted-foreground"
                          }`}
                        >
                          {isLearned ? "learned" : "manual"}
                        </span>
                        <span className="ml-1 text-[10px] text-muted-foreground/70">{relativeTime(fact.createdAt)}</span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      <Button variant="ghost" size="icon" className="size-7" aria-label="Edit memory" onClick={() => startEdit(fact)}>
                        <Pencil className="size-3.5 text-muted-foreground" aria-hidden />
                      </Button>
                      <Button variant="ghost" size="icon" className="size-7" aria-label="Delete memory" onClick={() => void remove(fact.id)}>
                        <Trash2 className="size-3.5 text-muted-foreground hover:text-red-500" aria-hidden />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
