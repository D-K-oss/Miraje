"use client";

// Miraje — Browser (EXPERIMENTAL): the web inside Miraje.
//
// A remote-browser view: a server-side Chromium renders the page, this view
// shows the live screenshot and forwards clicks / typing / scrolls /
// navigation. The address bar searches with the engine selected in Settings
// when the input is not a URL. The "AI learning" switch (top right) records
// everything the user does — the trace becomes a reusable, replayable skill
// ("browser-learned") the AI can replicate (Browser → Learned skills, or
// browser_replay from Chat).
//
// Freeze-safety: polling ONLY runs while this view is mounted and the tab is
// visible — switching sections stops every request; the server closes the
// browser on its own after ~5 idle minutes.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CircleAlert,
  FlaskConical,
  Globe,
  Keyboard,
  Loader2,
  Play,
  RotateCw,
  Search,
  Home,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useMiraje } from "@/lib/miraje/store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";

interface LiveBrowserState {
  available: boolean;
  running: boolean;
  starting: boolean;
  url: string;
  title: string;
  canBack: boolean;
  canForward: boolean;
  version: number;
  shotVersion: number;
  recording: boolean;
  recordedEvents: number;
  replay: { active: boolean; skill: string; step: number; total: number } | null;
  lastReplay: { skill: string; ok: boolean; steps: number; at: number; error?: string } | null;
  viewport: { width: number; height: number };
  lastError?: string;
}

interface LearnedSkillMeta {
  id: string;
  name: string;
  description: string;
  usage: number;
  updatedAt: string;
}

const SPECIAL_KEYS = new Set([
  "Enter",
  "Backspace",
  "Delete",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

export function BrowserView() {
  const setView = useMiraje((s) => s.setView);

  const [state, setState] = useState<LiveBrowserState | null>(null);
  const [home, setHome] = useState("https://duckduckgo.com");
  const [shotUrl, setShotUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [addr, setAddr] = useState("");
  const [addrFocused, setAddrFocused] = useState(false);
  const [learning, setLearning] = useState(false);
  const [learnOpen, setLearnOpen] = useState(false);
  const [learnName, setLearnName] = useState("");
  const [learningBusy, setLearningBusy] = useState(false);
  const [learned, setLearned] = useState<LearnedSkillMeta[]>([]);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [typingOpen, setTypingOpen] = useState(false);
  const [typeText, setTypeText] = useState("");
  const [pollErrors, setPollErrors] = useState(0);

  const shotUrlRef = useRef<string | null>(null);
  const lastVersionRef = useRef(0);
  const chainRef = useRef<Promise<unknown>>(Promise.resolve());
  const viewportRef = useRef<HTMLDivElement>(null);

  /* ---------------- screenshot ---------------- */

  const refreshShot = useCallback(async () => {
    try {
      const res = await fetch(`/api/browser/screenshot?v=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const old = shotUrlRef.current;
      shotUrlRef.current = url;
      setShotUrl(url);
      if (old) URL.revokeObjectURL(old);
    } catch {
      /* keep the previous frame */
    }
  }, []);

  /* ---------------- state polling ---------------- */

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      if (document.hidden) return;
      try {
        const res = await fetch("/api/browser", { cache: "no-store" });
        if (!res.ok) throw new Error("state failed");
        const data = (await res.json()) as { state: LiveBrowserState; home: string };
        if (!alive) return;
        setState(data.state);
        setHome(data.home);
        setPollErrors(0);
        if (data.state.version > lastVersionRef.current || !shotUrlRef.current) {
          lastVersionRef.current = data.state.version;
          void refreshShot();
        }
      } catch {
        if (alive) setPollErrors((n) => Math.min(n + 1, 10));
      }
    };
    void poll();
    const stateId = setInterval(poll, 1400);
    // Fallback live refresh — client-side page updates (SPAs, timers) never
    // bump the server version, so keep a slow steady frame cadence.
    const shotId = setInterval(() => {
      if (!document.hidden) void refreshShot();
    }, 4000);
    const vis = () => {
      if (!document.hidden) void poll();
    };
    document.addEventListener("visibilitychange", vis);
    return () => {
      alive = false;
      clearInterval(stateId);
      clearInterval(shotId);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [refreshShot]);

  // Keep the address bar in sync with the live page (unless typing).
  useEffect(() => {
    if (!addrFocused) setAddr(state?.url ?? "");
  }, [state?.url, addrFocused]);

  /* ---------------- learned skills list ---------------- */

  const refreshLearned = useCallback(async () => {
    try {
      const res = await fetch("/api/browser/replay", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { skills: LearnedSkillMeta[] };
      setLearned(data.skills ?? []);
    } catch {
      /* panel just stays empty */
    }
  }, []);

  useEffect(() => {
    void refreshLearned();
  }, [refreshLearned]);

  /* ---------------- actions ---------------- */

  const sendAction = useCallback(
    (body: Record<string, unknown>) => {
      const run = chainRef.current.then(async () => {
        try {
          const res = await fetch("/api/browser", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          if (res.ok) {
            const data = (await res.json()) as { state?: LiveBrowserState };
            if (data.state) {
              setState(data.state);
              lastVersionRef.current = data.state.version;
            }
            await refreshShot();
          }
        } catch {
          /* transient — the poller re-syncs */
        }
      });
      chainRef.current = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
    [refreshShot]
  );

  const doAction = useCallback(
    (body: Record<string, unknown>) => {
      if (!state?.available) return;
      setBusy(true);
      void sendAction(body).finally(() => setBusy(false));
    },
    [sendAction, state?.available]
  );

  const go = (input: string) => {
    const t = input.trim();
    if (!t) return;
    doAction({ action: "navigate", input: t });
  };

  /* ---------------- wheel scrolling (non-passive) ---------------- */

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let accX = 0;
    let accY = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY && !e.deltaX) return;
      e.preventDefault();
      accX += e.deltaX; // trackpads scroll horizontally too
      accY += e.deltaY;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const dx = Math.max(-3000, Math.min(3000, Math.round(accX)));
        const dy = Math.max(-3000, Math.min(3000, Math.round(accY)));
        accX = 0;
        accY = 0;
        if (dx || dy) doAction({ action: "scroll", dx, dy });
      }, 140);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (timer) clearTimeout(timer);
    };
  }, [doAction, shotUrl]);

  /* ---------------- AI learning ---------------- */

  const toggleLearning = async (next: boolean) => {
    if (next) {
      try {
        await fetch("/api/browser/record", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ op: "start" }),
        });
        setLearning(true);
        toast.success("AI learning is ON — Miraje records your browsing steps");
      } catch {
        toast.error("Could not start learning");
      }
      return;
    }
    // Turning OFF with recorded steps → offer to learn them into a skill.
    const count = state?.recordedEvents ?? 0;
    try {
      await fetch("/api/browser/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "stop" }),
      });
    } catch {
      /* still offer the dialog */
    }
    if (count > 0) {
      setLearnName("");
      setLearnOpen(true);
    } else {
      setLearning(false);
    }
  };

  const learnNow = async () => {
    setLearningBusy(true);
    try {
      const res = await fetch("/api/browser/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "learn", name: learnName.trim() || undefined }),
      });
      const data = (await res.json()) as { ok?: boolean; skillName?: string; skillId?: string; error?: string };
      if (!res.ok || !data.ok) {
        toast.error(data.error ?? "Learning failed");
        return;
      }
      setLearning(false);
      setLearnOpen(false);
      await refreshLearned();
      setSkillsOpen(true);
      toast.success(`Skill "${data.skillName}" learned`, {
        description: "Replay it here or ask the AI to run it (browser_replay).",
        action: {
          label: "View skill",
          onClick: () => setView("skills"),
        },
      });
    } catch {
      toast.error("Learning failed");
    } finally {
      setLearningBusy(false);
    }
  };

  const discardLearning = async () => {
    try {
      await fetch("/api/browser/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "discard" }),
      });
    } catch {
      /* ignore */
    }
    setLearning(false);
    setLearnOpen(false);
    toast("Recording discarded");
  };

  /* ---------------- replay ---------------- */

  const replaySkill = async (skill: LearnedSkillMeta) => {
    try {
      const res = await fetch("/api/browser/replay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: skill.id }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        toast.error(data.error ?? "Could not start the replay");
        return;
      }
      toast.success(`Replaying "${skill.name}" — watch it run live`);
    } catch {
      toast.error("Could not start the replay");
    }
  };

  /* ---------------- render helpers ---------------- */

  const replay = state?.replay;
  const lastReplayNew =
    state?.lastReplay && Date.now() - state.lastReplay.at < 15_000 ? state.lastReplay : null;

  const onPageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!state?.running) return;
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const w = state.viewport.width || 1280;
    const h = state.viewport.height || 800;
    const x = Math.round(((e.clientX - rect.left) / rect.width) * w);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * h);
    if (x < 0 || y < 0 || x > w || y > h) return;
    doAction({ action: "click", x, y });
  };

  const onPageKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!state?.running) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1) {
      e.preventDefault();
      doAction({ action: "type", text: e.key });
    } else if (SPECIAL_KEYS.has(e.key)) {
      e.preventDefault();
      doAction({ action: "press", key: e.key });
    }
  };

  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (!state?.running) return;
    const text = e.clipboardData.getData("text");
    if (!text) return;
    e.preventDefault();
    doAction({ action: "type", text });
  };

  /* ---------------- render ---------------- */

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="browser-view">
      {/* ---------------- toolbar ---------------- */}
      <div className="flex flex-wrap items-center gap-2 border-b bg-card px-3 py-2">
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            disabled={!state?.canBack || replay?.active}
            onClick={() => doAction({ action: "back" })}
            aria-label="Go back"
            title="Back"
            className="size-8"
          >
            <ArrowLeft className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            disabled={!state?.canForward || replay?.active}
            onClick={() => doAction({ action: "forward" })}
            aria-label="Go forward"
            title="Forward"
            className="size-8"
          >
            <ArrowRight className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            disabled={!state?.running || replay?.active}
            onClick={() => doAction({ action: "reload" })}
            aria-label="Reload page"
            title="Reload"
            className="size-8"
          >
            <RotateCw className={cn("size-4", busy && "animate-spin")} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            disabled={replay?.active}
            onClick={() => go(home)}
            aria-label="Home (search engine start page)"
            title="Home"
            className="size-8"
          >
            <Home className="size-4" />
          </Button>
        </div>

        {/* address bar */}
        <form
          className="order-last flex min-w-0 flex-1 basis-full items-center gap-2 sm:order-none sm:basis-0"
          onSubmit={(e) => {
            e.preventDefault();
            go(addr);
            (e.currentTarget.querySelector("input") as HTMLInputElement | null)?.blur();
          }}
        >
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={addr}
              onChange={(e) => setAddr(e.target.value)}
              onFocus={(e) => {
                setAddrFocused(true);
                e.currentTarget.select();
              }}
              onBlur={() => setAddrFocused(false)}
              placeholder="Search or enter address"
              aria-label="Address bar — search or enter a URL"
              className="h-9 pr-3 pl-8 text-sm"
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          <Button type="submit" size="sm" variant="secondary" className="h-9" disabled={!state?.available || replay?.active}>
            Go
          </Button>
        </form>

        {/* insert-text helper */}
        <Popover open={typingOpen} onOpenChange={setTypingOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Type text into the page"
              title="Type text into the page"
              disabled={!state?.running || replay?.active}
            >
              <Keyboard className="size-4" />
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-80 p-3" align="end">
            <div className="flex flex-col gap-2">
              <p className="text-xs text-muted-foreground">
                Insert text at the focused field on the page (click an input on the page first).
              </p>
              <Input
                value={typeText}
                onChange={(e) => setTypeText(e.target.value)}
                placeholder="Text to type…"
                aria-label="Text to type into the page"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (typeText) doAction({ action: "type", text: typeText });
                    setTypeText("");
                  }
                }}
              />
              <Button
                size="sm"
                disabled={!typeText}
                onClick={() => {
                  doAction({ action: "type", text: typeText });
                  setTypeText("");
                }}
              >
                Type it
              </Button>
            </div>
          </PopoverContent>
        </Popover>

        {/* AI learning switch — top right */}
        <div className="ml-auto flex items-center gap-2.5 rounded-lg border bg-background px-3 py-1.5">
          {learning && (
            <span className="flex items-center gap-1.5 text-xs font-medium text-red-500">
              <span className="size-2 animate-pulse rounded-full bg-red-500" aria-hidden />
              {state?.recordedEvents ?? 0} steps
            </span>
          )}
          <Switch
            id="ai-learning-switch"
            checked={learning}
            onCheckedChange={(v) => void toggleLearning(v)}
            aria-label="AI learning — record my browsing to learn a replicable skill"
          />
          <label
            htmlFor="ai-learning-switch"
            className="cursor-pointer select-none text-xs font-medium"
            onClick={(e) => e.preventDefault()}
          >
            AI learning
          </label>
        </div>
      </div>

      {/* ---------------- viewport ---------------- */}
      <div className="relative min-h-0 flex-1 bg-foreground/[0.04]">
        {replay?.active && (
          <div className="absolute inset-x-0 top-0 z-10 flex items-center justify-center gap-2 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-700 backdrop-blur dark:text-amber-400">
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            Replaying skill “{replay.skill}” — step {replay.step}/{replay.total}
          </div>
        )}

        {state && !state.available ? (
          <div className="flex h-full items-center justify-center p-6">
            <div className="flex max-w-md flex-col items-center gap-3 text-center">
              <div className="flex size-12 items-center justify-center rounded-2xl border bg-card">
                <CircleAlert className="size-6 text-amber-500" />
              </div>
              <h3 className="text-base font-semibold">No browser engine on this machine</h3>
              <p className="text-sm text-muted-foreground">
                The live browser needs Chromium. The official Docker image ships with it — locally, install
                chromium (or set <code className="rounded bg-muted px-1 py-0.5 text-xs">CF_BROWSER_PATH</code>).
              </p>
            </div>
          </div>
        ) : !shotUrl ? (
          <div className="flex h-full items-center justify-center p-6">
            <div className="flex max-w-md flex-col items-center gap-3 text-center">
              <div className="flex size-12 items-center justify-center rounded-2xl border bg-card">
                {state?.starting || busy ? (
                  <Loader2 className="size-6 animate-spin text-muted-foreground" />
                ) : (
                  <Globe className="size-6 text-muted-foreground" />
                )}
              </div>
              <h3 className="text-base font-semibold">Browse the web inside Miraje</h3>
              <p className="text-sm text-muted-foreground">
                Type a URL or a search in the address bar above, then click, scroll and type on the page
                below. Flip <span className="font-medium text-foreground">AI learning</span> on and Miraje
                records what you do — and learns to replicate it as a skill.
              </p>
            </div>
          </div>
        ) : (
          <>
            {/* Absolute wrapper = a definite containing block sized by the
                OUTER relative container: the img's max-h/max-w percentages
                then resolve correctly and the frame can never overflow the
                section (it used to overlap the status bar + skills panel
                through a nested auto-height div). */}
            <div
              ref={viewportRef}
              className="absolute inset-0 flex items-center justify-center p-2 sm:p-4"
            >
              {/* Interaction handlers live on the IMG itself — its rendered
                  box is the exact scaled screenshot, so clicks map 1:1. */}
              <img
                src={shotUrl}
                alt={state?.title ? `Live page: ${state.title}` : "Live web page"}
                role="application"
                aria-label="Live web page — click, scroll and type to interact"
                tabIndex={0}
                onClick={onPageClick}
                onKeyDown={onPageKeyDown}
                onPaste={onPaste}
                className="block max-h-full max-w-full cursor-pointer select-none rounded-lg border shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
                draggable={false}
              />
            </div>
            {busy && (
              <span className="pointer-events-none absolute bottom-4 left-4 z-10 rounded-md bg-background/85 px-2 py-1 text-[11px] font-medium text-muted-foreground shadow-sm">
                working…
              </span>
            )}
          </>
        )}

        {/* scroll helpers (always available — touch has no wheel) */}
        {state?.running && shotUrl && !replay?.active && (
          <div className="absolute right-3 bottom-4 z-10 flex flex-col gap-1.5">
            <Button
              variant="secondary"
              size="icon"
              className="size-8 rounded-full shadow-md"
              aria-label="Scroll up"
              onClick={() => doAction({ action: "scroll", dx: 0, dy: -600 })}
            >
              <ArrowUp className="size-4" />
            </Button>
            <Button
              variant="secondary"
              size="icon"
              className="size-8 rounded-full shadow-md"
              aria-label="Scroll down"
              onClick={() => doAction({ action: "scroll", dx: 0, dy: 600 })}
            >
              <ArrowDown className="size-4" />
            </Button>
          </div>
        )}
      </div>

      {/* ---------------- status bar ---------------- */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t bg-card px-3 py-1.5 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Badge variant="outline" className="gap-1 px-1.5 py-0 font-normal">
            <FlaskConical className="size-2.5" aria-hidden />
            experimental
          </Badge>
        </span>
        {state?.running ? (
          <>
            <span className="max-w-[280px] truncate font-medium text-foreground">
              {state.title || hostOf(state.url) || "Untitled"}
            </span>
            {hostOf(state.url) && <span className="truncate">{hostOf(state.url)}</span>}
          </>
        ) : (
          <span>Browser idle — navigations restart it automatically.</span>
        )}
        {lastReplayNew && (
          <span className={lastReplayNew.ok ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}>
            {lastReplayNew.ok
              ? `replayed “${lastReplayNew.skill}” — ${lastReplayNew.steps} steps`
              : `replay stopped early: ${lastReplayNew.error ?? "unknown"}`}
          </span>
        )}
        {state?.lastError && <span className="truncate text-amber-600 dark:text-amber-400">{state.lastError}</span>}
        {pollErrors >= 3 && <span className="text-amber-600 dark:text-amber-400">reconnecting…</span>}
        <span className="ml-auto hidden sm:inline">click, scroll &amp; type on the page · pasting works too</span>
      </div>

      {/* ---------------- learned skills ---------------- */}
      <div className="border-t bg-card">
        <Collapsible open={skillsOpen} onOpenChange={setSkillsOpen}>
          <div className="flex items-center justify-between px-3 py-1.5">
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs text-muted-foreground">
                {skillsOpen ? <ArrowDown className="size-3.5" /> : <ArrowUp className="size-3.5" />}
                Learned skills ({learned.length})
              </Button>
            </CollapsibleTrigger>
            <span className="hidden pr-1 text-[11px] text-muted-foreground sm:inline">
              recorded in this section — replay them here or from Chat
            </span>
          </div>
          <CollapsibleContent>
            <div className="max-h-64 overflow-y-auto px-3 pb-3">
              {learned.length === 0 ? (
                <p className="py-2 text-xs text-muted-foreground">
                  Nothing learned yet. Flip <span className="font-medium text-foreground">AI learning</span> on,
                  perform a web workflow, then turn it off and save it as a skill.
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {learned.map((s) => (
                    <li
                      key={s.id}
                      className="flex flex-wrap items-center gap-2 rounded-lg border bg-background px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{s.name}</p>
                        {s.description && (
                          <p className="truncate text-xs text-muted-foreground">{s.description}</p>
                        )}
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        className="h-7 gap-1.5 text-xs"
                        disabled={replay?.active}
                        onClick={() => void replaySkill(s)}
                      >
                        <Play className="size-3" />
                        Replay
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>

      {/* ---------------- learn dialog ---------------- */}
      <Dialog open={learnOpen} onOpenChange={setLearnOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Learn this as a skill?</DialogTitle>
            <DialogDescription>
              Miraje recorded {state?.recordedEvents ?? 0} steps of your browsing. The AI generalizes them
              into a reusable skill — replayable here, and by the AI in Chat (browser_replay).
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3 py-1">
            <Input
              value={learnName}
              onChange={(e) => setLearnName(e.target.value)}
              placeholder="Skill name (e.g. Check order status)"
              aria-label="Skill name"
            />
            <p className="text-xs text-muted-foreground">
              Typed passwords are never recorded — everything else you typed and clicked is saved inside
              the skill (as generalized steps + the exact replay trace).
            </p>
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="ghost" onClick={() => void discardLearning()} disabled={learningBusy}>
              Discard
            </Button>
            <Button onClick={() => void learnNow()} disabled={learningBusy}>
              {learningBusy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Learn &amp; save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
