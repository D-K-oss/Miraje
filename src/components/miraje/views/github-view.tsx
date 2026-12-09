"use client";

/**
 * Miraje — GitHub section (under Documents).
 *
 * Connect the GitHub account (Personal Access Token — GitHub removed password
 * auth in 2021 and has no Google sign-in, so a PAT is the only real path for
 * self-hosted tools). Once connected the AI manages the repositories (owned +
 * collaborator): code, commits, branches, PRs, merges, forks, changelogs —
 * and everything it did is shown here per repository with status, links and
 * per-repo task lists.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowLeft,
  BookText,
  GitBranch,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  ExternalLink,
  FileText,
  Folder,
  Map as MapIcon,
  CircleDot,
  GitCommitHorizontal,
  GitFork,
  GitPullRequest,
  Github,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
  XCircle,
  Bot,
} from "lucide-react";

import { apiGet, apiSend, relativeTime } from "@/lib/miraje/api";
import { useMiraje } from "@/lib/miraje/store";
import { useChatStream } from "@/lib/miraje/chat-stream";
import type {
  GithubAccountInfo,
  GithubActivityItem,
  GithubBranch,
  GithubCommit,
  GithubPullRequest,
  GithubRepoDetail,
  GithubRepoItem,
  GithubStatusResponse,
  GithubTreeEntry,
  TaskItem,
} from "@/lib/miraje/types";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

/* ------------------------------- helpers -------------------------------- */

function KindIcon({ kind }: { kind: string }) {
  const cls = "size-3.5 shrink-0";
  switch (kind) {
    case "commit":
      return <GitCommitHorizontal className={cls} />;
    case "branch":
      return <GitBranch className={cls} />;
    case "pull_request":
      return <GitPullRequest className={cls} />;
    case "merge":
      return <GitPullRequest className={cls} />;
    case "fork":
      return <GitFork className={cls} />;
    case "changelog":
      return <BookText className={cls} />;
    case "issue":
      return <CircleDot className={cls} />;
    default:
      return <Github className={cls} />;
  }
}

function StatusBadge({ status }: { status: string }) {
  if (status === "done")
    return (
      <Badge className="gap-1 border-emerald-500/30 bg-emerald-500/10 font-normal text-emerald-600 dark:text-emerald-400">
        <Check className="size-2.5" /> done
      </Badge>
    );
  if (status === "failed")
    return <Badge className="gap-1 border-destructive/30 bg-destructive/10 font-normal text-destructive">failed</Badge>;
  if (status === "running" || status === "pending")
    return (
      <Badge variant="outline" className="gap-1 font-normal text-amber-600 dark:text-amber-400">
        <Loader2 className="size-2.5 animate-spin" /> {status}
      </Badge>
    );
  return <Badge variant="outline" className="font-normal text-muted-foreground">{status}</Badge>;
}

function CheckDot({ status, conclusion }: { status: string; conclusion: string | null }) {
  const ok = conclusion === "success" || conclusion === "skipped";
  const bad = conclusion === "failure" || conclusion === "cancelled" || conclusion === "timed_out";
  const running = status === "in_progress" || status === "queued";
  if (ok) return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />;
  if (bad) return <XCircle className="size-3.5 shrink-0 text-destructive" />;
  if (running) return <Loader2 className="size-3.5 shrink-0 animate-spin text-amber-500" />;
  return <Clock className="size-3.5 shrink-0 text-muted-foreground" />;
}

/* ---------------------------- connect screen ---------------------------- */

function ConnectCard({ onConnected }: { onConnected: () => void }) {
  const [token, setToken] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async () => {
    if (!token.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/github/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: token.trim(), name: name.trim(), email: email.trim() }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string; repos?: number } | null;
      if (!res.ok) throw new Error(data?.error ?? `Connection failed (${res.status})`);
      toast.success(`GitHub connected — ${data?.repos ?? 0} repositories synced`);
      onConnected();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Connection failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-5 px-4 py-10 sm:py-16">
      <div className="flex flex-col items-center gap-3 text-center">
        <div className="flex size-14 items-center justify-center rounded-2xl border border-border bg-card shadow-xs">
          <Github className="size-7" />
        </div>
        <div>
          <h1 className="text-lg font-medium tracking-tight">Connect your GitHub account</h1>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            Miraje then manages your repositories itself — coding, commits, branches, pull
            requests, merges, forks and changelogs — including every repository the account
            is a collaborator on.
          </p>
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card p-5 shadow-xs">
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="gh-token" className="text-xs font-medium text-muted-foreground">
              Personal Access Token
            </label>
            <Input
              id="gh-token"
              type="password"
              autoComplete="off"
              placeholder="ghp_… or github_pat_…"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void connect()}
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              GitHub removed account <em>password</em> login for API access in August 2021 and
              offers no Google sign-in for external tools — a token is the secure one-click
              path. Create one at{" "}
              <a
                href="https://github.com/settings/tokens?type=beta"
                target="_blank"
                rel="noreferrer"
                className="text-primary underline underline-offset-2"
              >
                github.com/settings/tokens
              </a>{" "}
              with <span className="font-mono">repo</span> access (Contents + Pull requests,
              read &amp; write).
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="gh-name" className="text-xs font-medium text-muted-foreground">
                Display name <span className="opacity-60">(optional)</span>
              </label>
              <Input id="gh-name" placeholder="e.g. Alex" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="gh-email" className="text-xs font-medium text-muted-foreground">
                Commit email <span className="opacity-60">(optional)</span>
              </label>
              <Input id="gh-email" type="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
          </div>
          {error && (
            <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          )}
          <Button onClick={() => void connect()} disabled={busy || !token.trim()} className="w-full rounded-lg">
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Github className="size-4" />}
            {busy ? "Verifying & syncing repositories…" : "Connect GitHub"}
          </Button>
          <p className="text-center text-[11px] text-muted-foreground">
            The token is stored locally on your machine and is only ever sent to api.github.com.
          </p>
        </div>
      </div>

      <div className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
        {[
          "Full repository management: push, commit, PR, merge, fork",
          "Owned repos and everything you collaborate on",
          "Changelog generation from real commit history",
          "CI verifications shown per pull request",
        ].map((t) => (
          <p key={t} className="flex items-start gap-2 rounded-lg border border-border/70 bg-card/50 px-3 py-2">
            <Check className="mt-0.5 size-3.5 shrink-0 text-primary" />
            {t}
          </p>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------ repo detail ----------------------------- */

interface RepoMapFileEntry {
  path: string;
  size: number;
}

interface RepoMapData {
  fullName: string;
  defaultBranch: string;
  files: RepoMapFileEntry[];
  count: number;
  truncated: boolean;
  treeSha: string;
  updatedAt: string | null;
}

/** The cached repository map — the WHOLE default-branch file list inspected
 *  once. The same cache the AI gets in context on GitHub tasks, so it knows
 *  immediately which files to work on. Searchable here, re-scannable when
 *  the default branch moved. */
function RepoMapPanel({ repoId }: { repoId: string }) {
  const [map, setMap] = useState<RepoMapData | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [q, setQ] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await apiGet<{ map: RepoMapData | null }>(`/api/github/repos/${repoId}/map`);
      setMap(res.map);
    } catch {
      /* the file browser below still works without the map */
    } finally {
      setLoading(false);
    }
  }, [repoId]);

  useEffect(() => {
    void load();
  }, [load]);

  const scan = async () => {
    setScanning(true);
    try {
      const res = await apiSend<{ map: RepoMapData }>(`/api/github/repos/${repoId}/map`, "POST", {});
      setMap(res.map);
      toast.success(`Repository inspected — ${res.map.count} file${res.map.count === 1 ? "" : "s"} cached`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not scan the repository");
    } finally {
      setScanning(false);
    }
  };

  const filtered = q.trim()
    ? map?.files.filter((f) => f.path.toLowerCase().includes(q.trim().toLowerCase())) ?? []
    : map?.files ?? [];

  if (loading) {
    return (
      <div className="mb-4 rounded-xl border border-border/70 bg-card/50 px-3.5 py-3 text-sm text-muted-foreground">
        <Loader2 className="mr-2 size-3.5 animate-spin" /> Loading the repository map…
      </div>
    );
  }

  return (
    <section
      aria-label="Repository map"
      className="mb-4 overflow-hidden rounded-xl border border-border/70 bg-card/50"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3.5 py-2.5">
        <MapIcon className="size-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">Repository map</p>
          <p className="text-[11px] leading-4 text-muted-foreground">
            {map ? (
              <>
                Inspected once · {map.count} file{map.count === 1 ? "" : "s"} on <span className="font-mono">{map.defaultBranch}</span>
                {map.updatedAt ? ` · ${relativeTime(map.updatedAt)}` : ""}
                {map.truncated ? " · very large repo (list truncated)" : ""} — this cached index is what the AI sees on GitHub tasks, so it jumps straight to the right files.
              </>
            ) : (
              "Not inspected yet — scan it once and every AI task on this repository starts with the full file list."
            )}
          </p>
        </div>
        <div className="relative w-full sm:w-56">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={map ? `Search ${map.count} files…` : "Search files…"}
            disabled={!map}
            className="h-8 rounded-lg pl-8 text-xs"
            aria-label="Search the repository map"
          />
        </div>
        <Button
          variant="outline"
          size="sm"
          className="h-8 shrink-0 rounded-lg text-xs"
          disabled={scanning}
          onClick={() => void scan()}
        >
          {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          {scanning ? "Scanning…" : map ? "Re-scan" : "Inspect repository"}
        </Button>
      </div>
      {map && filtered.length > 0 && (
        <ul
          aria-label="Cached repository files"
          className="max-h-64 space-y-px overflow-y-auto border-t border-border/60 px-2 py-1.5"
        >
          {filtered.slice(0, 400).map((f) => (
            <li
              key={f.path}
              className="flex items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-secondary/50"
            >
              <FileText className="size-3 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-mono">{f.path}</span>
              <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">
                {f.size >= 1000 ? `${(f.size / 1000).toFixed(1)} kB` : `${f.size} B`}
              </span>
            </li>
          ))}
          {filtered.length > 400 && (
            <li className="px-1.5 py-1 text-[11px] text-muted-foreground">
              … {filtered.length - 400} more file{filtered.length - 400 === 1 ? "" : "s"} — refine the search.
            </li>
          )}
        </ul>
      )}
      {map && q.trim() && filtered.length === 0 && (
        <p className="border-t border-border/60 px-3.5 py-3 text-xs text-muted-foreground">
          No cached file matches “{q.trim()}”.
        </p>
      )}
    </section>
  );
}

function FileBrowser({ repoId, defaultBranch, branches }: { repoId: string; defaultBranch: string; branches: GithubBranch[] }) {
  const [branch, setBranch] = useState(defaultBranch);
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<GithubTreeEntry[] | null>(null);
  const [file, setFile] = useState<{ path: string; content: string; truncated: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Fetch a directory listing. State updates happen after the await, so the
  // effect below never triggers synchronous setState (React Compiler lint).
  const load = useCallback(
    async (b: string, p: string) => {
      try {
        const res = await apiGet<{ entries: GithubTreeEntry[] }>(
          `/api/github/repos/${repoId}/browse?branch=${encodeURIComponent(b)}&path=${encodeURIComponent(p)}`
        );
        setEntries(res.entries);
        setFile(null);
        setError(null);
      } catch (err) {
        setEntries([]);
        setError(err instanceof Error ? err.message : "Could not browse the repository");
      } finally {
        setLoading(false);
      }
    },
    [repoId]
  );

  useEffect(() => {
    void load(branch, "");
  }, [branch, load]);

  const changeBranch = (b: string) => {
    setLoading(true);
    setPath("");
    setBranch(b);
  };

  const openEntry = (e: GithubTreeEntry) => {
    if (e.type === "dir") {
      setLoading(true);
      setPath(e.path);
      void load(branch, e.path);
    } else {
      setLoading(true);
      setError(null);
      void (async () => {
        try {
          const res = await apiGet<{ file: { path: string; content: string; truncated: boolean } }>(
            `/api/github/repos/${repoId}/browse?branch=${encodeURIComponent(branch)}&path=${encodeURIComponent(e.path)}&file=1`
          );
          setFile(res.file);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not read the file");
        } finally {
          setLoading(false);
        }
      })();
    }
  };

  const crumbs = path ? path.split("/") : [];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={branch} onValueChange={changeBranch}>
          <SelectTrigger size="sm" aria-label="Branch" className="h-8 w-44 rounded-lg border-border/70 text-xs">
            <GitBranch className="size-3.5 text-muted-foreground" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(branches.length ? branches.map((b) => b.name) : [defaultBranch]).slice(0, 100).map((b) => (
              <SelectItem key={b} value={b} className="text-xs font-mono">
                {b}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-xs text-muted-foreground">
          <button
            type="button"
            onClick={() => {
              setPath("");
              void load(branch, "");
            }}
            className="shrink-0 rounded px-1 py-0.5 font-mono hover:bg-accent hover:text-foreground"
          >
            {defaultBranch}
          </button>
          {crumbs.map((c, i) => (
            <span key={`${c}-${i}`} className="flex shrink-0 items-center gap-1">
              <ChevronRight className="size-3 opacity-50" />
              <button
                type="button"
                onClick={() => {
                  const p = crumbs.slice(0, i + 1).join("/");
                  setPath(p);
                  void load(branch, p);
                }}
                className="rounded px-1 py-0.5 font-mono hover:bg-accent hover:text-foreground"
              >
                {c}
              </button>
            </span>
          ))}
        </div>
      </div>

      {loading && (
        <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Loading…
        </div>
      )}
      {error && !loading && (
        <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>
      )}

      {file ? (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5">
            <FileText className="size-3.5 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{file.path}</span>
            {file.truncated && (
              <Badge variant="outline" className="font-normal text-amber-600 dark:text-amber-400">
                truncated
              </Badge>
            )}
            <Button variant="ghost" size="icon" aria-label="Close file" onClick={() => setFile(null)} className="size-7 rounded-md">
              <X className="size-3.5" />
            </Button>
          </div>
          <ScrollArea className="max-h-[60vh]">
            <pre className="whitespace-pre p-3 font-mono text-[11px] leading-relaxed">{file.content}</pre>
          </ScrollArea>
        </div>
      ) : (
        !loading &&
        entries && (
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            {entries.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-muted-foreground">Empty directory.</p>
            ) : (
              <ul className="max-h-[60vh] divide-y divide-border/60 overflow-y-auto">
                {entries.map((e) => (
                  <li key={e.path}>
                    <button
                      type="button"
                      onClick={() => openEntry(e)}
                      className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-sm transition-colors hover:bg-accent/50"
                    >
                      {e.type === "dir" ? (
                        <Folder className="size-4 shrink-0 text-primary/70" />
                      ) : (
                        <FileText className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{e.name}</span>
                      {e.type === "file" && e.size > 0 && (
                        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                          {e.size > 1024 ? `${Math.ceil(e.size / 1024)} KB` : `${e.size} B`}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )
      )}
    </div>
  );
}

function RepoTasks({ list }: { list: string }) {
  const [tasks, setTasks] = useState<TaskItem[] | null>(null);
  const [title, setTitle] = useState("");

  useEffect(() => {
    let cancelled = false;
    apiGet<TaskItem[]>("/api/tasks")
      .then((all) => {
        if (!cancelled) setTasks(all.filter((t) => t.list === list));
      })
      .catch(() => {
        if (!cancelled) setTasks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [list]);

  const add = async () => {
    const t = title.trim();
    if (!t) return;
    setTitle("");
    try {
      const created = await apiSend<TaskItem>("/api/tasks", "POST", { title: t, list });
      setTasks((prev) => [created, ...(prev ?? [])]);
    } catch {
      toast.error("Could not add the task");
    }
  };

  const toggle = async (t: TaskItem) => {
    try {
      const updated = await apiSend<TaskItem>(`/api/tasks/${t.id}`, "PATCH", { done: !t.done });
      setTasks((prev) => (prev ?? []).map((x) => (x.id === t.id ? updated : x)));
    } catch {
      toast.error("Could not update the task");
    }
  };

  const remove = async (t: TaskItem) => {
    try {
      await apiSend(`/api/tasks/${t.id}`, "DELETE");
      setTasks((prev) => (prev ?? []).filter((x) => x.id !== t.id));
    } catch {
      toast.error("Could not delete the task");
    }
  };

  const open = (tasks ?? []).filter((t) => !t.done);
  const done = (tasks ?? []).filter((t) => t.done);

  return (
    <div className="space-y-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
        className="flex gap-2"
      >
        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a task for the AI to do on this repository…"
          aria-label="New repository task"
          className="h-9 rounded-lg text-sm"
        />
        <Button type="submit" size="sm" variant="outline" disabled={!title.trim()} className="h-9 rounded-lg px-3">
          <Plus className="size-4" /> Add
        </Button>
      </form>

      {tasks === null ? (
        <div className="space-y-2 py-2">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-10 animate-pulse rounded-lg bg-muted" />
          ))}
        </div>
      ) : tasks.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          No tasks yet — add what needs to be done, then ask the AI in chat to work on them.
        </p>
      ) : (
        <div className="space-y-4">
          {open.length > 0 && (
            <ul className="space-y-1.5">
              {open.map((t) => (
                <li key={t.id} className="flex items-center gap-2.5 rounded-lg border border-border bg-card px-3 py-2">
                  <button
                    type="button"
                    onClick={() => void toggle(t)}
                    aria-label={`Complete "${t.title}"`}
                    className="size-4 shrink-0 rounded border border-border transition-colors hover:border-primary"
                  />
                  <span className="min-w-0 flex-1 truncate text-sm">{t.title}</span>
                  <button
                    type="button"
                    onClick={() => void remove(t)}
                    aria-label={`Delete "${t.title}"`}
                    className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {done.length > 0 && (
            <div>
              <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Completed
              </p>
              <ul className="space-y-1.5">
                {done.map((t) => (
                  <li key={t.id} className="flex items-center gap-2.5 rounded-lg border border-border/60 bg-card/50 px-3 py-2">
                    <button
                      type="button"
                      onClick={() => void toggle(t)}
                      aria-label={`Reopen "${t.title}"`}
                      className="flex size-4 shrink-0 items-center justify-center rounded border border-primary bg-primary text-primary-foreground"
                    >
                      <Check className="size-3" />
                    </button>
                    <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground line-through">{t.title}</span>
                    <button
                      type="button"
                      onClick={() => void remove(t)}
                      aria-label={`Delete "${t.title}"`}
                      className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-destructive"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RepoDetail({
  repoId,
  onBack,
  initial,
}: {
  repoId: string;
  onBack: () => void;
  initial: GithubRepoItem;
}) {
  const { setChatPrefill, openChat } = useMiraje();
  const [data, setData] = useState<GithubRepoDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const aliveRef = useRef(true);

  const load = useCallback(async () => {
    try {
      const res = await apiGet<GithubRepoDetail>(`/api/github/repos/${repoId}`);
      if (!aliveRef.current) return;
      setData(res);
      setError(null);
    } catch (err) {
      if (aliveRef.current) setError(err instanceof Error ? err.message : "Could not load the repository");
    }
  }, [repoId]);

  // Initial fetch + auto-refresh every 20 s (PRs open→closed→merged, commits,
  // activity) while the user is looking at the repo — skipped when the tab is hidden.
  useEffect(() => {
    aliveRef.current = true;
    // Kick the initial load from a macrotask so the effect body itself doesn't
    // call setState synchronously (react-hooks/set-state-in-effect); the
    // cleanup cancels it if the component unmounts before it fires.
    const t0 = window.setTimeout(() => void load(), 0);
    const iv = window.setInterval(() => {
      if (document.hidden) return;
      void load();
    }, 20_000);
    return () => {
      aliveRef.current = false;
      window.clearTimeout(t0);
      window.clearInterval(iv);
    };
  }, [load]);

  const repo = data?.repo ?? initial;

  const askAi = () => {
    setChatPrefill(
      `Work on the GitHub repository ${repo.fullName} (default branch: ${repo.defaultBranch}): `
    );
    openChat(null);
  };

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-5 sm:px-6">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onBack} className="h-8 rounded-lg px-2 text-xs text-muted-foreground">
          <ArrowLeft className="size-3.5" /> All repositories
        </Button>
        <div className="flex-1" />
        <Button variant="outline" size="sm" onClick={askAi} className="h-8 rounded-lg text-xs">
          <MessageSquare className="size-3.5" /> Ask AI to work on this
        </Button>
        <a href={repo.htmlUrl} target="_blank" rel="noreferrer">
          <Button variant="outline" size="sm" className="h-8 rounded-lg text-xs">
            <ExternalLink className="size-3.5" /> GitHub
          </Button>
        </a>
      </div>

      <div className="mb-4">
        <h1 className="flex flex-wrap items-center gap-2 font-mono text-lg font-medium tracking-tight">
          {repo.fullName}
          {repo.private && <Badge variant="outline" className="font-normal text-amber-600 dark:text-amber-400">private</Badge>}
          {repo.fork && (
            <Badge variant="outline" className="gap-1 font-normal text-muted-foreground">
              <GitFork className="size-2.5" /> fork
            </Badge>
          )}
          <Badge variant="outline" className="font-normal text-muted-foreground">{repo.role}</Badge>
        </h1>
        {repo.description && <p className="mt-1 text-sm text-muted-foreground">{repo.description}</p>}
      </div>

      {error && (
        <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>
      )}
      {!data && !error && (
        <div className="space-y-3 py-4">
          <div className="h-24 animate-pulse rounded-xl bg-muted" />
          <div className="h-24 animate-pulse rounded-xl bg-muted" />
        </div>
      )}

      {data && (
        <Tabs defaultValue="overview" className="gap-4">
          <TabsList className="h-9 rounded-lg">
            <TabsTrigger value="overview" className="rounded-md text-xs">Overview</TabsTrigger>
            <TabsTrigger value="code" className="rounded-md text-xs">Code</TabsTrigger>
            <TabsTrigger value="issues" className="rounded-md text-xs">Issues</TabsTrigger>
            <TabsTrigger value="pulls" className="rounded-md text-xs">
              Pull requests
              {data.pulls.filter((p) => p.state === "open").length > 0 && (
                <span className="ml-1.5 rounded-full bg-primary/15 px-1.5 text-[10px] font-medium text-primary">
                  {data.pulls.filter((p) => p.state === "open").length}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="tasks" className="rounded-md text-xs">
              Tasks
              {repo.openTasks > 0 && (
                <span className="ml-1.5 rounded-full bg-primary/15 px-1.5 text-[10px] font-medium text-primary">
                  {repo.openTasks}
                </span>
              )}
            </TabsTrigger>
          </TabsList>

          {/* Overview — what the AI worked on + recent commits */}
          <TabsContent value="overview" className="space-y-5">
            <section aria-label="AI activity">
              <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                AI activity
              </h2>
              {data.activity.length === 0 ? (
                <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
                  Nothing yet. Ask the AI in chat to code, commit, open a PR or update the
                  changelog on this repository — everything it does shows up here.
                </p>
              ) : (
                <ul className="max-h-96 space-y-1.5 overflow-y-auto pr-1">
                  {data.activity.map((a) => (
                    <li key={a.id} className="flex items-start gap-2.5 rounded-xl border border-border bg-card px-3.5 py-2.5">
                      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-secondary/70">
                        <KindIcon kind={a.kind} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">
                          {a.refUrl ? (
                            <a href={a.refUrl} target="_blank" rel="noreferrer" className="hover:text-primary hover:underline">
                              {a.title}
                            </a>
                          ) : (
                            a.title
                          )}
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                          <span className="capitalize">{a.kind.replace("_", " ")}</span>
                          {a.detail && <span className="truncate">· {a.detail}</span>}
                          <span>· {relativeTime(a.createdAt)}</span>
                          {a.sessionId && (
                            <button
                              type="button"
                              onClick={() => useMiraje.getState().openChat(a.sessionId)}
                              className="text-primary hover:underline"
                            >
                              from chat
                            </button>
                          )}
                        </p>
                      </div>
                      <StatusBadge status={a.status} />
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-label="Recent commits">
              <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Recent commits
              </h2>
              {data.commits.length === 0 ? (
                <p className="text-sm text-muted-foreground">No commits found.</p>
              ) : (
                <ul className="max-h-80 space-y-1 overflow-y-auto pr-1">
                  {data.commits.map((c: GithubCommit) => (
                    <li key={c.sha} className="flex items-center gap-2.5 rounded-lg border border-border/70 bg-card/60 px-3 py-2">
                      <GitCommitHorizontal className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate text-sm">{c.message}</span>
                      <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:inline">{c.author}</span>
                      <a
                        href={c.url}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 rounded bg-secondary/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:text-foreground"
                        title="Open commit on GitHub"
                      >
                        {c.sha.slice(0, 7)}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </TabsContent>

          {/* Code — cached repo map + branch/file browser */}
          <TabsContent value="code" className="space-y-4">
            <RepoMapPanel repoId={repoId} />
            <FileBrowser repoId={repoId} defaultBranch={repo.defaultBranch} branches={data.branches} />
          </TabsContent>

          {/* Issues — assign one to the coding agent (issue → pull request) */}
          <TabsContent value="issues">
            <IssuesPanel repoId={repoId} fullName={repo.fullName} defaultBranch={repo.defaultBranch} />
          </TabsContent>

          {/* Pull requests + verifications */}
          <TabsContent value="pulls">
            {data.pulls.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
                No pull requests yet.
              </p>
            ) : (
              <ul className="max-h-[60vh] space-y-1.5 overflow-y-auto pr-1">
                {data.pulls.map((p) => (
                  <li key={p.number} className="rounded-xl border border-border bg-card px-3.5 py-3">
                    <div className="flex items-start gap-2.5">
                      <GitPullRequest
                        className={cn(
                          "mt-0.5 size-4 shrink-0",
                          p.state === "open" ? "text-emerald-500" : p.merged ? "text-violet-500" : "text-muted-foreground"
                        )}
                      />
                      <div className="min-w-0 flex-1">
                        <a
                          href={p.url}
                          target="_blank"
                          rel="noreferrer"
                          className="block truncate text-sm font-medium hover:text-primary hover:underline"
                        >
                          <span className="font-mono text-xs text-muted-foreground">#{p.number}</span> {p.title}
                        </a>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          <span className="font-mono">{p.head}</span> → <span className="font-mono">{p.base}</span>
                          {p.user && ` · by ${p.user}`} · {relativeTime(p.createdAt)}
                          {p.draft && " · draft"}
                          {p.merged && " · merged"}
                        </p>
                        {p.checks && p.checks.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {p.checks.map((c) => (
                              <span
                                key={c.name}
                                title={`${c.name}: ${c.conclusion ?? c.status}`}
                                className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary/50 px-2 py-0.5 text-[11px] text-muted-foreground"
                              >
                                <CheckDot status={c.status} conclusion={c.conclusion} />
                                {c.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      {p.state === "open" && !p.merged && (
                        <Badge className="border-emerald-500/30 bg-emerald-500/10 font-normal text-emerald-600 dark:text-emerald-400">
                          open
                        </Badge>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </TabsContent>

          {/* Tasks — per repository (reuses the Tasks model) */}
          <TabsContent value="tasks">
            <RepoTasks list={`github:${repo.fullName}`} />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

/* --------------------- issues → pull requests (agent) -------------------- */

interface IssueRow {
  number: number;
  title: string;
  url: string;
  author: string;
  comments: number;
  labels: string[];
  state?: "open" | "closed" | string;
}

interface IssueTask {
  id: string;
  number: number;
  sessionId: string;
  status: "running" | "done" | "stopped" | "failed" | string;
  prUrl: string;
  prNumber: number;
  error: string;
  startedAt: string;
  finishedAt: string | null;
}

interface AssignResponse {
  task: IssueTask;
  sessionId: string;
  sessionTitle: string;
  prompt: string;
}

const ISSUE_BRANCH_LABEL = "Assign to Miraje";

function IssueTaskBadge({ task }: { task: IssueTask }) {
  if (task.status === "running") {
    return (
      <Badge variant="secondary" className="gap-1 font-normal">
        <Loader2 className="size-3 animate-spin" /> working — follow in chat
      </Badge>
    );
  }
  if (task.prUrl) {
    return (
      <a href={task.prUrl} target="_blank" rel="noreferrer" className="inline-flex">
        <Badge className="gap-1 border-emerald-500/30 bg-emerald-500/10 font-normal text-emerald-600 dark:text-emerald-400">
          <GitPullRequest className="size-3" /> pull request #{task.prNumber} opened
        </Badge>
      </a>
    );
  }
  if (task.status === "done") {
    return (
      <Badge variant="outline" className="font-normal">
        finished — no pull request opened
      </Badge>
    );
  }
  if (task.status === "stopped") {
    return (
      <Badge variant="outline" className="font-normal text-amber-600 dark:text-amber-400">
        interrupted — continue in chat
      </Badge>
    );
  }
  return (
    <Badge variant="destructive" className="font-normal" title={task.error}>
      failed
    </Badge>
  );
}

/** The Copilot-style flow: pick an issue, Miraje implements it on a branch and
 *  opens a pull request. Work happens in a normal chat (live activity, to-do
 *  plan, transcript); this panel tracks the issue → chat → PR link. */
function IssuesPanel({ repoId, fullName, defaultBranch }: { repoId: string; fullName: string; defaultBranch: string }) {
  const [issues, setIssues] = useState<IssueRow[] | null>(null);
  const [tasks, setTasks] = useState<IssueTask[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [assigning, setAssigning] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [issueState, setIssueState] = useState<"open" | "all" | "closed">("open");

  const load = useCallback(
    async (tasksOnly: boolean) => {
      try {
        const res = await apiGet<{ issues: IssueRow[] | null; tasks: IssueTask[] }>(
          `/api/github/issues?repoId=${encodeURIComponent(repoId)}${tasksOnly ? "&tasksOnly=1" : `&state=${issueState}`}`
        );
        if (res.issues) setIssues(res.issues);
        setTasks(res.tasks);
        setError(null);
      } catch (err) {
        if (!tasksOnly) setError(err instanceof Error ? err.message : "Could not load issues");
      }
    },
    [repoId, issueState]
  );

  useEffect(() => {
    setIssues(null);
    setTasks([]);
    void load(false);
  }, [load]);

  const anyRunning = tasks.some((t) => t.status === "running");
  useEffect(() => {
    if (!anyRunning) return;
    const iv = window.setInterval(() => void load(true), 6000);
    return () => window.clearInterval(iv);
  }, [anyRunning, load]);

  // Auto-refresh the full list every 20 s while the panel is mounted — the AI
  // (or anyone) may close issues or open new ones; skipped while the tab is hidden.
  useEffect(() => {
    const iv = window.setInterval(() => {
      if (document.hidden) return;
      void load(false);
    }, 20_000);
    return () => window.clearInterval(iv);
  }, [load]);

  const byNumber = new Map(tasks.map((t) => [t.number, t]));

  const assign = async (issue: IssueRow) => {
    setAssigning(issue.number);
    try {
      const res = await fetch("/api/github/issues/assign", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoId, number: issue.number }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<AssignResponse> & { error?: string; activeTask?: IssueTask };
      if (res.status === 409 && data.sessionId) {
        // Already in progress (another tab / earlier click) — open that chat.
        toast.info(`Miraje is already working on #${issue.number}`);
        useMiraje.getState().openChat(data.sessionId);
        return;
      }
      if (!res.ok || !data.sessionId || !data.prompt) throw new Error(data.error || `Could not assign issue #${issue.number}`);
      const userMessage = {
        id: crypto.randomUUID(),
        sessionId: data.sessionId,
        role: "user" as const,
        content: data.prompt,
        model: "",
        createdAt: new Date().toISOString(),
      };
      useChatStream.getState().startStream({
        sessionId: data.sessionId,
        content: data.prompt,
        attachmentIds: [],
        userMessage,
        model: "miraje-core",
        sessionTitle: data.sessionTitle,
      });
      toast.success(`Miraje is on issue #${issue.number} — watch it work in Chat`);
      void load(true);
      useMiraje.getState().openChat(data.sessionId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not assign the issue");
    } finally {
      setAssigning(null);
    }
  };

  const filtered = (issues ?? []).filter(
    (i) =>
      !query.trim() ||
      i.title.toLowerCase().includes(query.trim().toLowerCase()) ||
      String(i.number) === query.trim().replace("#", "") ||
      i.labels.some((l) => l.toLowerCase().includes(query.trim().toLowerCase()))
  );

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-card/60 p-4">
        <div className="flex flex-wrap items-start gap-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Bot className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">Assign an issue to Miraje</p>
            <p className="mt-0.5 text-sm text-muted-foreground">
              Pick an open issue. Miraje reads it, explores <span className="font-mono text-xs">{fullName}</span>, implements the
              change on a <span className="font-mono text-xs">miraje/issue-N</span> branch based on{" "}
              <span className="font-mono text-xs">{defaultBranch}</span>, commits and opens a pull request that closes the issue.
              You watch every step live in Chat and can stop or continue the task there.
            </p>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter issues by title, label or #number"
            aria-label="Filter issues"
            className="h-8 rounded-lg pl-8 text-xs"
          />
        </div>
        <div
          className="flex items-center gap-0.5 self-center rounded-lg border border-border bg-secondary/40 p-0.5"
          role="group"
          aria-label="Filter issues by state"
        >
          {(["open", "all", "closed"] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setIssueState(s)}
              aria-pressed={issueState === s}
              className={cn(
                "h-7 rounded-md px-2.5 text-xs capitalize transition-colors",
                issueState === s
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {s}
            </button>
          ))}
        </div>
        <Button variant="outline" size="sm" className="h-8 rounded-lg text-xs" onClick={() => void load(false)}>
          <RefreshCw className="size-3.5" /> Refresh
        </Button>
        {anyRunning && (
          <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin" /> {tasks.filter((t) => t.status === "running").length} issue task
            {tasks.filter((t) => t.status === "running").length === 1 ? "" : "s"} running — status refreshes automatically
          </span>
        )}
      </div>

      {error && <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}

      {!issues && !error && (
        <div className="space-y-2">
          <div className="h-14 animate-pulse rounded-xl bg-muted" />
          <div className="h-14 animate-pulse rounded-xl bg-muted" />
          <div className="h-14 animate-pulse rounded-xl bg-muted" />
        </div>
      )}

      {issues && issues.length === 0 && (
        <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
          {issueState === "open"
            ? "No open issues in this repository. Create one on GitHub, then refresh here."
            : issueState === "closed"
              ? "No closed issues in this repository."
              : "No issues in this repository."}
        </p>
      )}

      {issues && issues.length > 0 && filtered.length === 0 && (
        <p className="text-sm text-muted-foreground">No issue matches “{query}”.</p>
      )}

      {issues && filtered.length > 0 && (
        <ul className="max-h-[60vh] space-y-2 overflow-y-auto pr-1" aria-label="Issues">
          {filtered.map((i) => {
            const task = byNumber.get(i.number);
            const running = task?.status === "running";
            return (
              <li key={i.number} className="rounded-xl border border-border bg-card px-3.5 py-3">
                <div className="flex flex-wrap items-start gap-3">
                  <CircleDot className="mt-0.5 size-4 shrink-0 text-emerald-500" />
                  <div className="min-w-0 flex-1">
                    <a href={i.url} target="_blank" rel="noreferrer" className="block break-words text-sm font-medium hover:text-primary hover:underline">
                      <span className="font-mono text-xs text-muted-foreground">#{i.number}</span> {i.title}
                      {i.state === "closed" && (
                        <Badge variant="outline" className="ml-1.5 align-middle font-normal text-muted-foreground">
                          closed
                        </Badge>
                      )}
                    </a>
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                      {i.author && <span>opened by {i.author}</span>}
                      {i.comments > 0 && <span>· {i.comments} comment{i.comments === 1 ? "" : "s"}</span>}
                      {i.labels.map((l) => (
                        <span key={l} className="rounded-full border border-border bg-secondary/60 px-1.5 py-px text-[10px]">
                          {l}
                        </span>
                      ))}
                    </p>
                    {task && (
                      <p className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        <IssueTaskBadge task={task} />
                        <span>started {relativeTime(task.startedAt)}</span>
                        <button
                          type="button"
                          onClick={() => useMiraje.getState().openChat(task.sessionId)}
                          className="inline-flex items-center gap-1 text-primary hover:underline"
                        >
                          <MessageSquare className="size-3" /> open chat
                        </button>
                      </p>
                    )}
                  </div>
                  {i.state !== "closed" && (
                    <Button
                      variant={task?.prUrl ? "outline" : "default"}
                      size="sm"
                      className="h-8 shrink-0 rounded-lg text-xs"
                      disabled={running || assigning !== null}
                      onClick={() => void assign(i)}
                      aria-label={`${ISSUE_BRANCH_LABEL}: issue #${i.number}`}
                    >
                      {assigning === i.number ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : running ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Bot className="size-3.5" />
                      )}
                      {running ? "Working…" : task ? "Run again" : ISSUE_BRANCH_LABEL}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {tasks.length > 0 && (
        <section aria-label="Recent issue tasks">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Recent issue tasks</h3>
          <ul className="space-y-1.5">
            {[...tasks]
              .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
              .slice(0, 8)
              .map((t) => (
                <li key={t.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-card/60 px-3 py-2 text-xs">
                  <span className="font-mono text-muted-foreground">#{t.number}</span>
                  <a href={`https://github.com/${fullName}/issues/${t.number}`} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate hover:text-primary hover:underline">
                    {issues?.find((i) => i.number === t.number)?.title ?? `issue #${t.number}`}
                  </a>
                  <IssueTaskBadge task={t} />
                  <button
                    type="button"
                    onClick={() => useMiraje.getState().openChat(t.sessionId)}
                    className="text-primary hover:underline"
                  >
                    chat
                  </button>
                </li>
              ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/* ------------------------------ main view ------------------------------- */

export default function GithubView() {
  const [status, setStatus] = useState<GithubStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [query, setQuery] = useState("");
  const [openRepoId, setOpenRepoId] = useState<string | null>(null);
  const openRepoRef = useRef<string | null>(null);
  openRepoRef.current = openRepoId;

  const refresh = useCallback(async () => {
    try {
      const res = await apiGet<GithubStatusResponse>("/api/github");
      setStatus(res);
      // If the open repo vanished (disconnect), drop back to the list.
      if (openRepoRef.current && !res.repos.some((r) => r.id === openRepoRef.current)) {
        setOpenRepoId(null);
      }
    } catch {
      /* keep the last known state */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Keep activity fresh while the section is open (AI may be working in chat).
  useEffect(() => {
    if (!status?.connected) return;
    const t = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(t);
  }, [status?.connected, refresh]);

  const sync = async () => {
    setSyncing(true);
    try {
      const res = await apiSend<{ count: number }>("/api/github/sync", "POST");
      toast.success(`${res.count} repositories in sync`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setSyncing(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm("Disconnect the GitHub account? Repositories and activity records are removed from Miraje (nothing is deleted on GitHub).")) return;
    try {
      await apiSend("/api/github", "DELETE");
      setOpenRepoId(null);
      await refresh();
      toast.success("GitHub disconnected");
    } catch {
      toast.error("Could not disconnect");
    }
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Loading GitHub…
      </div>
    );
  }

  if (!status?.connected) {
    return <ConnectCard onConnected={() => void refresh()} />;
  }

  const account = status.account as GithubAccountInfo;

  // Repo detail sub-page
  if (openRepoId) {
    const initial = status.repos.find((r) => r.id === openRepoId);
    if (initial) {
      return <RepoDetail key={openRepoId} repoId={openRepoId} initial={initial} onBack={() => setOpenRepoId(null)} />;
    }
  }

  const q = query.trim().toLowerCase();
  const repos = status.repos.filter(
    (r) => !q || r.fullName.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)
  );
  const totalActivity = status.repos.reduce((n, r) => n + r.activityCount, 0);

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-5 sm:px-6">
      {/* Account header */}
      <div className="mb-5 flex flex-wrap items-center gap-3">
        {account.avatarUrl ? (
          <img src={account.avatarUrl} alt={account.login} className="size-11 rounded-full border border-border bg-card" />
        ) : (
          <div className="flex size-11 items-center justify-center rounded-full border border-border bg-card">
            <Github className="size-5" />
          </div>
        )}
        <div className="min-w-0">
          <p className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
            <span className="truncate">{account.name || account.login}</span>
            <a
              href={account.htmlUrl || `https://github.com/${account.login}`}
              target="_blank"
              rel="noreferrer"
              className="shrink-0 truncate font-mono text-xs text-muted-foreground hover:text-primary"
            >
              @{account.login}
            </a>
          </p>
          <p className="truncate text-xs text-muted-foreground">
            {status.repos.length} repositories · {totalActivity} AI actions
            {account.plan ? ` · ${account.plan} plan` : ""}
          </p>
        </div>
        <div className="flex-1" />
        <Button variant="outline" size="sm" onClick={() => void sync()} disabled={syncing} className="h-8 rounded-lg text-xs">
          {syncing ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          Sync
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void disconnect()}
          className="h-8 rounded-lg text-xs text-destructive hover:text-destructive"
        >
          Disconnect
        </Button>
      </div>

      {/* Recent global activity */}
      {status.recentActivity.length > 0 && (
        <section aria-label="Recent AI activity" className="mb-5">
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Latest AI work
          </h2>
          <ul className="flex gap-2 overflow-x-auto pb-1">
            {status.recentActivity.slice(0, 8).map((a) => {
              const repo = status.repos.find((r) => r.id === a.repoId);
              return (
                <li
                  key={a.id}
                  className="flex w-64 shrink-0 items-start gap-2 rounded-xl border border-border bg-card px-3 py-2"
                >
                  <KindIcon kind={a.kind} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium">{a.title}</p>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {repo ? repo.fullName : a.kind} · {relativeTime(a.createdAt)}
                    </p>
                  </div>
                  <StatusBadge status={a.status} />
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* What the AI can do — instructions + one-click example prompts */}
      <section aria-label="What the AI can do on GitHub" className="mb-5 rounded-xl border border-border bg-card p-4">
        <div className="mb-1 flex items-center gap-2">
          <MessageSquare className="size-4 text-primary" />
          <h2 className="text-sm font-semibold">What the AI can do here</h2>
        </div>
        <p className="mb-3 text-xs text-muted-foreground">
          Open the Chat section and just ask — the AI works GitHub by itself: reading and writing code, feature
          branches, commits, pull requests, merges, diffs, CI logs, issues, forks and changelogs. Pushing an update is
          one call for the AI (branch + commits + verified PR together), it can consult a built-in GitHub cheat-sheet
          whenever it is unsure, and interrupted tasks resume automatically — rate limits and provider cuts wait and
          continue instead of killing the work, and a “Continue task” button picks the job back up with the full memory
          of what it already did. Click an example to try it:
        </p>
        <div className="grid gap-1.5 sm:grid-cols-2">
          {[
            "List my repositories and summarize what changed recently",
            "Fix the bug in src/app.ts on owner/repo and open a pull request with the fix",
            "Push an update to owner/repo: add a README section and open a PR for it",
            "Review the latest commits of owner/repo and compare them with the previous version",
            "Show the diff between main and the newest branch on owner/repo",
            "Read the failing CI logs on owner/repo, find the cause, fix it and open a PR",
            "Verify the state of PR #1 on owner/repo: is it merged, mergeable, are checks green?",
            "Search owner/repo for where the config is parsed and explain it",
            "Open an issue on owner/repo describing the failing build for the maintainers",
            "Update the changelog of owner/repo from its recent commits",
          ].map((prompt) => (
            <button
              key={prompt}
              type="button"
              onClick={() => {
                useMiraje.getState().setChatPrefill(prompt.replace("owner/repo", status.repos[0]?.fullName ?? "owner/repo"));
                useMiraje.getState().openChat(null);
              }}
              className="rounded-lg border border-border/70 bg-background px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            >
              <ChevronRight className="mr-1 inline size-3 align-[-1px] text-primary" />
              {prompt}
            </button>
          ))}
        </div>
      </section>

      <Separator className="mb-5" />

      {/* Repo list */}
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-sm font-semibold">Repositories</h2>
        <div className="flex-1" />
        <div className="relative w-56">
          <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search repositories"
            aria-label="Search repositories"
            className="h-8 rounded-lg border-border/70 pl-8 text-xs"
          />
        </div>
      </div>

      {repos.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-4 py-12 text-center">
          <p className="text-sm text-muted-foreground">
            {status.repos.length === 0
              ? "No repositories found for this account — press Sync, or check the token's access."
              : "No matches."}
          </p>
        </div>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2">
          {repos.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => setOpenRepoId(r.id)}
                className="flex h-full w-full flex-col gap-1.5 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:border-primary/40"
              >
                <span className="flex w-full items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-sm font-medium">{r.fullName}</span>
                  {r.private ? (
                    <Badge variant="outline" className="shrink-0 font-normal text-amber-600 dark:text-amber-400">
                      private
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
                      public
                    </Badge>
                  )}
                  {r.role !== "owner" && (
                    <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
                      {r.role}
                    </Badge>
                  )}
                </span>
                {r.description && (
                  <span className="line-clamp-2 min-h-8 text-xs text-muted-foreground">{r.description}</span>
                )}
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <GitBranch className="size-3" /> {r.defaultBranch}
                  </span>
                  {r.activityCount > 0 && (
                    <span className="flex items-center gap-1 text-primary">
                      <Github className="size-3" /> {r.activityCount} AI actions
                    </span>
                  )}
                  {r.openTasks > 0 && (
                    <span className="flex items-center gap-1">
                      <CheckCircle2 className="size-3" /> {r.openTasks} open tasks
                    </span>
                  )}
                  {r.pushedAt && <span>· pushed {relativeTime(r.pushedAt)}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
