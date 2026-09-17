"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Archive,
  Archive as ArchiveIcon,
  Copy,
  FileText,
  Loader2,
  Mail,
  PenLine,
  Send,
  Sparkles,
  Trash2,
} from "lucide-react";
import { apiGet, apiSend, relativeTime } from "@/lib/miraje/api";
import type { MailDraftItem } from "@/lib/miraje/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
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

type Folder = MailDraftItem["folder"];

const FOLDERS: { id: Folder; label: string; icon: typeof Mail }[] = [
  { id: "drafts", label: "Drafts", icon: FileText },
  { id: "sent", label: "Sent", icon: Send },
  { id: "archive", label: "Archive", icon: Archive },
];

function parseDraftEmail(result: string): { subject: string; body: string } {
  const m = result.match(/^\s*Subject:\s*(.+?)\s*\n([\s\S]*)$/);
  if (m) return { subject: m[1].trim(), body: m[2].trim() };
  return { subject: "", body: result.trim() };
}

export default function MailView() {
  const [items, setItems] = useState<MailDraftItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [folder, setFolder] = useState<Folder>("drafts");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [draftDialogOpen, setDraftDialogOpen] = useState(false);
  const [draftDescription, setDraftDescription] = useState("");
  const [draftBusy, setDraftBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setItems(await apiGet<MailDraftItem[]>("/api/mail"));
    } catch {
      toast.error("Could not load mail");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openDraft = (item: MailDraftItem) => {
    setSelectedId(item.id);
    setTo(item.to);
    setSubject(item.subject);
    setBody(item.body);
    setEditorOpen(true);
  };

  const startCompose = () => {
    setSelectedId(null);
    setTo("");
    setSubject("");
    setBody("");
    setEditorOpen(true);
  };

  const saveDraft = async (): Promise<void> => {
    setSaving(true);
    try {
      if (selectedId) {
        const updated = await apiSend<MailDraftItem>(`/api/mail/${selectedId}`, "PATCH", { to, subject, body });
        setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      } else {
        const created = await apiSend<MailDraftItem>("/api/mail", "POST", { to, subject, body, folder: "drafts" });
        setItems((prev) => [created, ...prev]);
        setSelectedId(created.id);
      }
      toast.success("Draft saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save draft");
    } finally {
      setSaving(false);
    }
  };

  const moveTo = async (target: Folder) => {
    if (target !== "sent") {
      if (!window.confirm(`Move this email to ${target}?`)) return;
    }
    try {
      let id = selectedId;
      if (!id) {
        const created = await apiSend<MailDraftItem>("/api/mail", "POST", { to, subject, body, folder: "drafts" });
        setItems((prev) => [created, ...prev]);
        id = created.id;
        setSelectedId(created.id);
      }
      const updated = await apiSend<MailDraftItem>(`/api/mail/${id}`, "PATCH", {
        to,
        subject,
        body,
        folder: target,
      });
      setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      if (target === "sent") toast.success("Moved to Sent (no SMTP configured in this build)");
      else toast.success(`Moved to ${target === "archive" ? "Archive" : "Drafts"}`);
    } catch {
      toast.error("Could not move email");
    }
  };

  const removeDraft = async () => {
    if (!selectedId) {
      setEditorOpen(false);
      return;
    }
    if (!window.confirm("Delete this email permanently?")) return;
    try {
      await apiSend(`/api/mail/${selectedId}`, "DELETE");
      setItems((prev) => prev.filter((i) => i.id !== selectedId));
      setEditorOpen(false);
      setSelectedId(null);
      toast.success("Email deleted");
    } catch {
      toast.error("Delete failed");
    }
  };

  const copyEmail = async () => {
    try {
      await navigator.clipboard.writeText(
        `To: ${to || "(unspecified)"}\nSubject: ${subject || "(no subject)"}\n\n${body}`
      );
      toast.success("Full email copied to clipboard");
    } catch {
      toast.error("Copy failed");
    }
  };

  const runAi = async (action: "improve" | "summarize") => {
    if (!body.trim()) return;
    setAiBusy(true);
    try {
      const res = await apiSend<{ result: string }>("/api/ai", "POST", { action, text: body });
      setBody(res.result.trim());
      toast.success(action === "improve" ? "Body polished" : "Body shortened");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "AI request failed");
    } finally {
      setAiBusy(false);
    }
  };

  const generateDraft = async () => {
    const desc = draftDescription.trim();
    if (!desc) {
      toast.error("Describe what the email should say");
      return;
    }
    setDraftBusy(true);
    try {
      const res = await apiSend<{ result: string }>("/api/ai", "POST", { action: "draft-email", text: desc });
      const parsed = parseDraftEmail(res.result);
      setSubject(parsed.subject);
      setBody(parsed.body);
      setDraftDialogOpen(false);
      setDraftDescription("");
      toast.success("Draft ready — review and edit");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "AI request failed");
    } finally {
      setDraftBusy(false);
    }
  };

  const counts: Record<Folder, number> = {
    drafts: items.filter((i) => i.folder === "drafts").length,
    sent: items.filter((i) => i.folder === "sent").length,
    archive: items.filter((i) => i.folder === "archive").length,
  };
  const visible = items.filter((i) => i.folder === folder);

  return (
    <div className="h-full flex">
      {/* Folder rail */}
      <aside className="flex w-44 shrink-0 flex-col gap-1 border-r border-border/60 p-3">
        <Button size="sm" onClick={startCompose} className="mb-2">
          <PenLine className="size-4" aria-hidden />
          Compose
        </Button>
        {FOLDERS.map((f) => {
          const Icon = f.icon;
          return (
            <button
              key={f.id}
              type="button"
              onClick={() => setFolder(f.id)}
              className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${
                folder === f.id ? "bg-accent/60 font-medium" : "text-muted-foreground hover:bg-accent/40"
              }`}
            >
              <Icon className="size-4" aria-hidden />
              <span className="flex-1 text-left">{f.label}</span>
              <span className="text-xs tabular-nums text-muted-foreground">{counts[f.id]}</span>
            </button>
          );
        })}
      </aside>

      {/* Draft list */}
      <div className="flex w-72 shrink-0 flex-col border-r border-border/60">
        <div className="border-b border-border/60 px-4 py-3">
          <h1 className="text-sm font-medium capitalize">{folder}</h1>
        </div>
        <div className="flex-1 overflow-y-auto p-2">
          {loading ? (
            <div className="space-y-2">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-16 animate-pulse rounded-xl bg-accent/40" />
              ))}
            </div>
          ) : visible.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
              <Mail className="size-8 text-muted-foreground/30" aria-hidden />
              <p className="px-6 text-xs text-muted-foreground">
                Nothing in {folder} — compose something new.
              </p>
            </div>
          ) : (
            <ul className="space-y-1">
              {visible.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => openDraft(item)}
                    className={`w-full rounded-xl px-3 py-2.5 text-left transition-colors ${
                      selectedId === item.id ? "bg-accent/60" : "hover:bg-accent/40"
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {item.subject || "(no subject)"}
                      </span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {relativeTime(item.updatedAt)}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {item.to ? `To: ${item.to}` : "No recipient"}
                    </div>
                    {item.body && (
                      <p className="mt-0.5 truncate text-xs text-muted-foreground/70">
                        {item.body.replace(/\s+/g, " ").slice(0, 80)}
                      </p>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* Editor pane */}
      <div className="min-w-0 flex-1">
        {editorOpen ? (
          <div className="flex h-full flex-col">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-4 py-2.5">
              <Button variant="outline" size="sm" disabled={saving} onClick={() => void saveDraft()}>
                <FileText className="size-4" aria-hidden />
                Save draft
              </Button>
              <Button variant="outline" size="sm" disabled={saving} onClick={() => void moveTo("sent")}>
                <Send className="size-4" aria-hidden />
                Mark sent
              </Button>
              <Button
                variant="outline"
                size="sm"
                aria-label="Archive email"
                disabled={aiBusy}
                onClick={() => void moveTo("archive")}
              >
                <ArchiveIcon className="size-4" aria-hidden />
                <span className="sr-only sm:not-sr-only">Archive</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-red-500"
                onClick={() => void removeDraft()}
              >
                <Trash2 className="size-4" aria-hidden />
                Delete
              </Button>
              <div className="flex-1" />
              <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => void copyEmail()}>
                <Copy className="size-4" aria-hidden />
                Copy email
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto">
              <div className="mx-auto max-w-2xl px-5 py-5">
                <Input
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  placeholder="To — someone@example.com"
                  aria-label="To"
                  className="h-9 rounded-lg border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
                />
                <div className="border-b border-border/40" />
                <Input
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="Subject"
                  aria-label="Subject"
                  className="h-10 rounded-lg border-0 bg-transparent px-0 text-sm font-medium shadow-none focus-visible:ring-0"
                />
                <div className="border-b border-border/40" />

                {/* AI assist bar */}
                <div className="mt-3 flex items-center gap-2">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" size="sm" className="h-7 text-xs" disabled={aiBusy}>
                        {aiBusy ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden />
                        ) : (
                          <Sparkles className="size-3.5 text-primary" aria-hidden />
                        )}
                        AI assist
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start">
                      <DropdownMenuItem onSelect={() => setDraftDialogOpen(true)}>
                        <PenLine className="size-4" aria-hidden />
                        Draft from description
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={!body.trim() || aiBusy} onSelect={() => void runAi("improve")}>
                        <Sparkles className="size-4" aria-hidden />
                        Polish
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={!body.trim() || aiBusy} onSelect={() => void runAi("summarize")}>
                        <Sparkles className="size-4" aria-hidden />
                        Shorten
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  {aiBusy && <span className="text-xs text-muted-foreground anim-pulse-soft">Working…</span>}
                </div>

                <Textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder="Write your email…"
                  aria-label="Email body"
                  className="mt-3 min-h-48 resize-none rounded-lg border-0 bg-transparent p-0 text-sm shadow-none focus-visible:ring-0"
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <Mail className="size-10 text-muted-foreground/30" aria-hidden />
            <p className="max-w-xs text-sm text-muted-foreground">
              Select a draft on the left, or compose a new email and let Miraje help you write it.
            </p>
          </div>
        )}
      </div>

      {/* Draft-from-description dialog */}
      <Dialog open={draftDialogOpen} onOpenChange={setDraftDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm font-medium">Draft from description</DialogTitle>
            <DialogDescription className="text-xs">
              Describe the intent — Miraje writes the subject and body.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={draftDescription}
            onChange={(e) => setDraftDescription(e.target.value)}
            placeholder="e.g. Politely decline the meeting on Friday, suggest next Tuesday instead, keep it short"
            aria-label="Email description"
            className="min-h-28 resize-none text-sm"
            autoFocus
          />
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setDraftDialogOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={draftBusy || !draftDescription.trim()} onClick={() => void generateDraft()}>
              {draftBusy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Sparkles className="size-4" aria-hidden />}
              Generate
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
