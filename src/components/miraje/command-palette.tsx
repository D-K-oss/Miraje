"use client";

import { useEffect, useState } from "react";
import { CommandGroup, CommandEmpty, CommandInput, CommandItem, CommandList, Command } from "@/components/ui/command";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { NAV_ITEMS } from "./nav-config";
import { useMiraje } from "@/lib/miraje/store";
import { apiGet, apiSend, downloadText } from "@/lib/miraje/api";
import type { SearchHit } from "@/lib/miraje/types";
import { toast } from "sonner";
import {
  MessageSquarePlus,
  FilePlus2,
  StickyNote,
  CheckSquare,
  MoonStar,
  Download,
  Maximize,
  Search,
  CornerDownLeft,
} from "lucide-react";

export function CommandPalette() {
  const { paletteOpen, setPaletteOpen, setView, openChat, openResearch, toggleFocusMode } = useMiraje();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  // Debounced global search
  useEffect(() => {
    if (!paletteOpen) return;
    const q = query.trim();
    if (q.length < 2) {
      setHits([]);
      return;
    }
    setSearching(true);
    const t = setTimeout(async () => {
      try {
        const results = await apiGet<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`);
        setHits(results);
      } catch {
        setHits([]);
      } finally {
        setSearching(false);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [query, paletteOpen]);

  useEffect(() => {
    if (!paletteOpen) setQuery("");
  }, [paletteOpen]);

  // Global shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setPaletteOpen]);

  const run = (fn: () => void) => {
    setPaletteOpen(false);
    fn();
  };

  const newChat = async () => {
    try {
      const session = await apiSend<{ id: string }>("api/chat/sessions", "POST", {});
      run(() => openChat(session.id));
    } catch {
      toast.error("Could not create chat");
    }
  };

  const newDoc = async () => {
    try {
      const doc = await apiSend<{ id: string }>("api/documents", "POST", { title: "Untitled" });
      run(() => setView("documents"));
      toast.success("Document created");
      void doc;
    } catch {
      toast.error("Could not create document");
    }
  };

  const exportBackup = () => {
    run(async () => {
      try {
        const backup = await apiGet<unknown>("api/backup");
        downloadText(`miraje-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(backup, null, 2), "application/json");
        toast.success("Backup exported");
      } catch {
        toast.error("Backup failed");
      }
    });
  };

  const openHit = (hit: SearchHit) => {
    run(() => {
      switch (hit.type) {
        case "chat":
        case "message":
          openChat(hit.id);
          break;
        case "research":
          openResearch(hit.id);
          break;
        default:
          setView(hit.view);
      }
    });
  };

  const typeLabel: Record<SearchHit["type"], string> = {
    chat: "Chat",
    message: "Message",
    document: "Document",
    note: "Note",
    task: "Task",
    event: "Event",
    research: "Research",
    memory: "Memory",
    mail: "Mail",
    prompt: "Prompt",
  };

  return (
    <Dialog open={paletteOpen} onOpenChange={setPaletteOpen}>
      <DialogContent className="p-0 gap-0 max-w-xl overflow-hidden" aria-describedby={undefined}>
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <Command shouldFilter={!searching && hits.length === 0} className="border-0">
          <CommandInput
            placeholder="Search everything or jump to…"
            value={query}
            onValueChange={setQuery}
            className="h-12 text-sm border-b rounded-none"
          />
          <CommandList className="max-h-[380px] p-1.5">
            <CommandEmpty>
              {query.trim().length >= 2 && !searching ? (
                <span className="text-xs text-muted-foreground">No matches for “{query.trim()}”</span>
              ) : (
                <span className="text-xs text-muted-foreground">Type to search your workspace…</span>
              )}
            </CommandEmpty>

            {hits.length > 0 && (
              <CommandGroup heading="Results">
                {hits.slice(0, 12).map((hit, i) => (
                  <CommandItem key={`${hit.type}-${hit.id}-${i}`} value={`hit-${i}-${hit.title}`} onSelect={() => openHit(hit)} className="gap-2.5">
                    <Search className="size-3.5 text-muted-foreground shrink-0" />
                    <span className="truncate text-sm">{hit.title}</span>
                    <span className="truncate text-xs text-muted-foreground flex-1">{hit.snippet}</span>
                    <span className="text-[10px] uppercase tracking-wide text-muted-foreground/70 shrink-0">
                      {typeLabel[hit.type]}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            <CommandGroup heading="Go to">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                return (
                  <CommandItem key={item.id} value={`go-${item.label}`} onSelect={() => run(() => setView(item.id))} className="gap-2.5">
                    <Icon className="size-4 text-muted-foreground" />
                    <span>{item.label}</span>
                    <span className="ml-auto text-xs text-muted-foreground">{item.hint}</span>
                  </CommandItem>
                );
              })}
            </CommandGroup>

            <CommandGroup heading="Create">
              <CommandItem value="action-new-chat" onSelect={() => run(() => void newChat())} className="gap-2.5">
                <MessageSquarePlus className="size-4 text-muted-foreground" /> New chat
              </CommandItem>
              <CommandItem value="action-new-doc" onSelect={() => run(() => void newDoc())} className="gap-2.5">
                <FilePlus2 className="size-4 text-muted-foreground" /> New document
              </CommandItem>
              <CommandItem value="action-new-note" onSelect={() => run(() => setView("notes"))} className="gap-2.5">
                <StickyNote className="size-4 text-muted-foreground" /> New note
              </CommandItem>
              <CommandItem value="action-new-task" onSelect={() => run(() => setView("tasks"))} className="gap-2.5">
                <CheckSquare className="size-4 text-muted-foreground" /> New task
              </CommandItem>
            </CommandGroup>

            <CommandGroup heading="Workspace">
              <CommandItem value="action-focus" onSelect={() => run(toggleFocusMode)} className="gap-2.5">
                <Maximize className="size-4 text-muted-foreground" /> Toggle focus mode
              </CommandItem>
              <CommandItem value="action-theme" onSelect={() => run(() => {
                const html = document.documentElement;
                html.classList.toggle("dark");
                const dark = html.classList.contains("dark");
                try {
                  const raw = localStorage.getItem("miraje-settings");
                  const prefs = raw ? JSON.parse(raw) : {};
                  localStorage.setItem("miraje-settings", JSON.stringify({ ...prefs, theme: dark ? "dark" : "light" }));
                  window.dispatchEvent(new Event("miraje-theme-change"));
                } catch { /* ignore */ }
              })} className="gap-2.5">
                <MoonStar className="size-4 text-muted-foreground" /> Toggle light / dark
              </CommandItem>
              <CommandItem value="action-backup" onSelect={exportBackup} className="gap-2.5">
                <Download className="size-4 text-muted-foreground" /> Export full backup
              </CommandItem>
            </CommandGroup>
          </CommandList>
          <div className="border-t border-border px-3 py-1.5 flex items-center gap-2 text-[10px] text-muted-foreground">
            <CornerDownLeft className="size-3" /> select
            <span className="mx-1">·</span>esc close
            <span className="ml-auto">Miraje command palette</span>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
