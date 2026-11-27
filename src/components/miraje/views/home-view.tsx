"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { motion, useReducedMotion, type Variants } from "framer-motion";
import { Area, AreaChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import {
  ArrowRight,
  ArrowUpRight,
  Brain,
  CalendarDays,
  CheckSquare,
  ChefHat,
  Clock,
  FileImage,
  FolderOpen,
  Github,
  ImageIcon,
  Mail,
  MessageSquare,
  MessageSquarePlus,
  NotebookPen,
  Sparkles,
  StickyNote,
  Telescope,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { loadSettings, useMiraje } from "@/lib/miraje/store";
import { apiGet, apiSend, relativeTime } from "@/lib/miraje/api";
import type { AppStats, TaskItem, EventItem, ResearchItem, ChatSessionMeta, ViewId } from "@/lib/miraje/types";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

/* ------------------------------ usage types ------------------------------ */

interface LatestAction {
  label: string;
  detail?: string;
  at: string;
  refUrl?: string;
}

interface UsageInfo {
  counts: Record<string, number>;
  latest: Partial<Record<string, LatestAction>>;
  activity: { day: string; count: number }[];
  totals: {
    agentRuns: number;
    toolCalls: number;
    workspaceFiles: number;
    workspaceBytes: number;
    attachments: number;
  };
}

/** Sections that can surface as adaptive evidence cards. */
const SECTION_META: Record<string, { label: string; icon: LucideIcon; view: ViewId; quick: string }> = {
  github: { label: "GitHub", icon: Github, view: "github", quick: "Open GitHub" },
  calendar: { label: "Calendar", icon: CalendarDays, view: "calendar", quick: "Open calendar" },
  chat: { label: "Chat", icon: MessageSquare, view: "chat", quick: "Open chat" },
  tasks: { label: "Tasks", icon: CheckSquare, view: "tasks", quick: "Open tasks" },
  explore: { label: "Explore", icon: FolderOpen, view: "explore", quick: "Browse files" },
  research: { label: "Research", icon: Telescope, view: "research", quick: "New research" },
  notes: { label: "Notes", icon: StickyNote, view: "notes", quick: "Open notes" },
  gallery: { label: "Gallery", icon: ImageIcon, view: "gallery", quick: "Open gallery" },
  mail: { label: "Mail", icon: Mail, view: "mail", quick: "Open mail" },
  skills: { label: "Skills", icon: Wrench, view: "skills", quick: "Open skills" },
  brain: { label: "Brain", icon: Brain, view: "brain", quick: "Open brain" },
  cookbook: { label: "Cookbook", icon: ChefHat, view: "cookbook", quick: "Open cookbook" },
};

/* ------------------------------ animations ------------------------------ */

const stagger: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.06, delayChildren: 0.05 } },
};

const rise: Variants = {
  hidden: { opacity: 0, y: 14 },
  show: { opacity: 1, y: 0, transition: { duration: 0.45, ease: [0.22, 1, 0.36, 1] } },
};

/** Number that counts up when it mounts (respects reduced motion). */
function CountUp({ value, className }: { value: number; className?: string }) {
  const [display, setDisplay] = useState(0);
  const raf = useRef<number | null>(null);
  const reduce = useReducedMotion();

  useEffect(() => {
    if (reduce) return; // reduced motion: render the value as-is
    let t0: number | null = null;
    const step = (ts: number) => {
      if (t0 === null) t0 = ts;
      const p = Math.min(1, (ts - t0) / 700);
      const eased = 1 - Math.pow(1 - p, 3);
      setDisplay(Math.round(value * eased));
      if (p < 1) raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => {
      if (raf.current) cancelAnimationFrame(raf.current);
    };
  }, [value, reduce]);

  return <span className={cn("tabular-nums", className)}>{(reduce ? value : display).toLocaleString()}</span>;
}

/* ------------------------------ component ------------------------------ */

export function HomeView() {
  const { setView, openChat, openResearch } = useMiraje();
  const reduce = useReducedMotion();
  const [stats, setStats] = useState<AppStats | null>(null);
  const [usage, setUsage] = useState<UsageInfo | null>(null);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [research, setResearch] = useState<ResearchItem[]>([]);
  const [chats, setChats] = useState<ChatSessionMeta[]>([]);
  const [name, setName] = useState("");
  const [creatingChat, setCreatingChat] = useState(false);

  useEffect(() => {
    setName(loadSettings().displayName);
    const load = async () => {
      try {
        const [st, u, t, e, r, c] = await Promise.all([
          apiGet<AppStats>("api/stats"),
          apiGet<UsageInfo>("api/usage"),
          apiGet<TaskItem[]>("api/tasks"),
          apiGet<EventItem[]>("api/events"),
          apiGet<ResearchItem[]>("api/research"),
          apiGet<ChatSessionMeta[]>("api/chat/sessions"),
        ]);
        setStats(st);
        setUsage(u);
        setTasks(t);
        setEvents(e);
        setResearch(r);
        setChats(c);
      } catch {
        toast.error("Could not load dashboard");
      }
    };
    void load();
  }, []);

  const today = new Date().toISOString().slice(0, 10);
  const openTasks = tasks.filter((t) => !t.done);
  const todaysEvents = events.filter((e) => e.date === today);
  const doneRate = stats && stats.tasksOpen + stats.tasksDone > 0
    ? Math.round((stats.tasksDone / (stats.tasksOpen + stats.tasksDone)) * 100)
    : 0;

  const hour = new Date().getHours();
  const greeting = hour < 5 ? "Still up" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

  /** Adaptive: the user's two most-used sections, in evidence. */
  const topSections = useMemo(() => {
    if (!usage) return [];
    const ranked = Object.entries(usage.counts)
      .filter(([id]) => SECTION_META[id])
      .sort((a, b) => b[1] - a[1]);
    // prefer sections that also have a recorded latest-action
    const withLatest = ranked.filter(([id]) => usage.latest[id]);
    const picks = (withLatest.length >= 2 ? withLatest : ranked).slice(0, 2);
    return picks.map(([id, count]) => ({ id, count, latest: usage.latest[id] }));
  }, [usage]);

  const newChat = async () => {
    setCreatingChat(true);
    try {
      const session = await apiSend<{ id: string }>("api/chat/sessions", "POST", {});
      openChat(session.id);
    } catch {
      toast.error("Could not create chat");
    } finally {
      setCreatingChat(false);
    }
  };

  const quickActions: { label: string; icon: LucideIcon; onClick: () => void }[] = [
    { label: "New chat", icon: MessageSquarePlus, onClick: () => void newChat() },
    { label: "Deep research", icon: Telescope, onClick: () => setView("research") },
    { label: "Explore files", icon: FolderOpen, onClick: () => setView("explore") },
    { label: "Generate image", icon: ImageIcon, onClick: () => setView("gallery") },
  ];

  const motionProps = reduce ? {} : { variants: stagger, initial: "hidden" as const, animate: "show" as const };
  const riseProps = reduce ? {} : { variants: rise };

  const activityMax = Math.max(1, ...(usage?.activity.map((a) => a.count) ?? [1]));

  return (
    <div className="h-full overflow-y-auto" data-testid="home-view">
      <motion.div className="max-w-5xl mx-auto p-6 md:p-10 space-y-8" {...motionProps}>
        {/* ------------------------------- hero ------------------------------- */}
        <motion.section {...riseProps} className="relative flex flex-col md:flex-row md:items-center gap-6">
          <div className="logo-tile size-20 overflow-hidden border border-border bg-card shadow-xs shrink-0">
            <Image src="/miraje-logo.png" alt="Miraje logo" width={80} height={80} className="size-full object-cover" priority />
          </div>
          <div className="flex-1">
            <h1 className="text-2xl md:text-3xl font-semibold tracking-tight">
              {greeting}{name ? `, ${name}` : ""}
            </h1>
            <p className="text-muted-foreground mt-1.5 text-sm md:text-base">
              {stats ? (
                <>
                  {stats.messages.toLocaleString()} messages · {stats.words.toLocaleString()} words ·{" "}
                  {(usage?.totals.toolCalls ?? 0).toLocaleString()} tool calls · {stats.memories} memories
                </>
              ) : (
                "warming up your workspace…"
              )}
            </p>
          </div>
          <Button onClick={() => void newChat()} disabled={creatingChat} className="rounded-full gap-2 shrink-0 group">
            <MessageSquarePlus className="size-4 transition-transform group-hover:-rotate-6" />
            {creatingChat ? "Starting…" : "Start chatting"}
          </Button>
        </motion.section>

        {/* ------------------- adaptive evidence (top sections) ------------------- */}
        {topSections.length > 0 && (
          <motion.section {...riseProps} aria-label="Your most-used sections" className="grid md:grid-cols-2 gap-4">
            {topSections.map(({ id, count, latest }) => {
              const meta = SECTION_META[id];
              if (!meta) return null;
              const Icon = meta.icon;
              return (
                <button
                  key={id}
                  onClick={() => setView(meta.view)}
                  className="group relative overflow-hidden rounded-xl border border-border bg-card p-5 text-left transition-all hover:border-primary/40 hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring outline-none"
                >
                  <div className="absolute -right-10 -top-10 size-32 rounded-full bg-primary/[0.07] blur-2xl transition-opacity group-hover:opacity-100 opacity-60" aria-hidden />
                  <div className="flex items-center gap-3">
                    <span className="flex items-center justify-center size-10 rounded-lg bg-primary/15 transition-transform group-hover:scale-105">
                      <Icon className="size-5 text-primary" aria-hidden />
                    </span>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold flex items-center gap-2">
                        {meta.label}
                        <span className="text-[10px] font-normal text-muted-foreground">{count} visits</span>
                      </p>
                    </div>
                    <ArrowUpRight className="size-4 text-muted-foreground transition-all group-hover:text-primary group-hover:translate-x-0.5 group-hover:-translate-y-0.5" aria-hidden />
                  </div>
                  <div className="mt-3.5 min-h-[38px]">
                    {latest ? (
                      <>
                        <p className="truncate text-sm text-foreground/90">{latest.label}</p>
                        <p className="text-xs text-muted-foreground mt-0.5 flex items-center gap-1.5">
                          <Clock className="size-3 shrink-0" aria-hidden />
                          {relativeTime(latest.at)}
                          {latest.detail && <span className="truncate">· {latest.detail}</span>}
                        </p>
                      </>
                    ) : (
                      <p className="text-xs text-muted-foreground">No recent activity recorded yet.</p>
                    )}
                  </div>
                  <p className="mt-3 text-[11px] text-primary/80 font-medium">{meta.quick} →</p>
                </button>
              );
            })}
          </motion.section>
        )}

        {/* ---------------------------- quick actions ---------------------------- */}
        <motion.section {...riseProps} aria-label="Quick actions" className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {quickActions.map((action) => {
            const Icon = action.icon;
            return (
              <button
                key={action.label}
                onClick={action.onClick}
                className="group flex items-center gap-3 rounded-xl border border-border bg-card p-4 text-left hover:bg-accent/60 hover:border-primary/30 transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none"
              >
                <span className="flex items-center justify-center size-9 rounded-lg bg-secondary group-hover:bg-primary/15 transition-colors">
                  <Icon className="size-4 text-primary" aria-hidden />
                </span>
                <span className="text-sm font-medium">{action.label}</span>
              </button>
            );
          })}
        </motion.section>

        {/* ------------------------- activity + numbers ------------------------- */}
        <motion.section {...riseProps} aria-label="Workspace activity" className="grid md:grid-cols-3 gap-4">
          <Card className="rounded-xl md:col-span-2 overflow-hidden">
            <CardContent className="p-5">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-sm font-semibold flex items-center gap-2">
                  <Zap className="size-4 text-primary" aria-hidden /> Activity — last 14 days
                </h2>
                <span className="text-xs text-muted-foreground">messages sent</span>
              </div>
              <div className="h-36">
                {usage ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={usage.activity} margin={{ top: 2, right: 0, bottom: 0, left: 0 }}>
                      <defs>
                        <linearGradient id="homeActivity" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.35} />
                          <stop offset="100%" stopColor="var(--primary)" stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <XAxis
                        dataKey="day"
                        tickFormatter={(v: string) => v.slice(8)}
                        tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                        axisLine={false}
                        tickLine={false}
                        interval="preserveStartEnd"
                        minTickGap={18}
                      />
                      <YAxis hide domain={[0, activityMax]} />
                      <Tooltip
                        cursor={{ stroke: "var(--muted-foreground)", strokeDasharray: "3 3" }}
                        contentStyle={{
                          background: "var(--popover)",
                          border: "1px solid var(--border)",
                          borderRadius: 10,
                          fontSize: 12,
                          color: "var(--popover-foreground)",
                        }}
                        labelFormatter={(v: string) => v.slice(5)}
                      />
                      <Area type="monotone" dataKey="count" stroke="var(--primary)" strokeWidth={2} fill="url(#homeActivity)" />
                    </AreaChart>
                  </ResponsiveContainer>
                ) : (
                  <div className="h-full w-full rounded-lg bg-muted animate-pulse" />
                )}
              </div>
            </CardContent>
          </Card>

          <Card className="rounded-xl">
            <CardContent className="p-5 grid grid-cols-2 gap-x-4 gap-y-5 content-center">
              {[
                { label: "Agent runs", value: usage?.totals.agentRuns ?? 0, icon: Sparkles },
                { label: "Tool calls", value: usage?.totals.toolCalls ?? 0, icon: Wrench },
                { label: "Files", value: usage?.totals.workspaceFiles ?? 0, icon: FolderOpen },
                { label: "Downloads", value: usage?.totals.attachments ?? 0, icon: NotebookPen },
              ].map((s) => {
                const Icon = s.icon;
                return (
                  <div key={s.label}>
                    <Icon className="size-3.5 text-muted-foreground mb-1.5" aria-hidden />
                    <div className="text-xl font-semibold leading-none">
                      <CountUp value={s.value} />
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-1">{s.label}</div>
                  </div>
                );
              })}
            </CardContent>
          </Card>
        </motion.section>

        {/* ------------------------------ stats grid ------------------------------ */}
        <motion.section {...riseProps} aria-label="Workspace statistics">
          <div className="grid grid-cols-3 md:grid-cols-6 gap-3">
            {stats
              ? (
                [
                  { label: "Chats", value: stats.chats, icon: MessageSquare, view: "chat" as ViewId },
                  { label: "Notes", value: stats.notes, icon: StickyNote, view: "notes" as ViewId },
                  { label: "Open tasks", value: stats.tasksOpen, icon: CheckSquare, view: "tasks" as ViewId },
                  { label: "Research", value: stats.research, icon: Telescope, view: "research" as ViewId },
                  { label: "Images", value: stats.images, icon: FileImage, view: "gallery" as ViewId },
                  { label: "Memories", value: stats.memories, icon: Brain, view: "brain" as ViewId },
                ] as const
              ).map((s) => {
                  const Icon = s.icon;
                  return (
                    <button
                      key={s.label}
                      onClick={() => setView(s.view)}
                      className="rounded-xl border border-border bg-card p-3.5 text-left hover:bg-accent/60 hover:border-primary/30 transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none"
                    >
                      <Icon className="size-3.5 text-muted-foreground mb-2" aria-hidden />
                      <div className="text-xl font-semibold leading-none">
                        <CountUp value={s.value} />
                      </div>
                      <div className="text-[11px] text-muted-foreground mt-1">{s.label}</div>
                    </button>
                  );
                })
              : Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="rounded-xl border border-border bg-card p-3.5 h-[86px] animate-pulse" />
                ))}
          </div>
        </motion.section>

        {/* --------------------------- bottom card grid --------------------------- */}
        <div className="grid md:grid-cols-2 gap-6">
          {/* Tasks today */}
          <motion.div {...riseProps}>
            <Card className="rounded-xl h-full">
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-semibold flex items-center gap-2">
                    <CheckSquare className="size-4 text-primary" aria-hidden /> Tasks
                  </h2>
                  <button onClick={() => setView("tasks")} className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1" aria-label="Open tasks">
                    All tasks <ArrowRight className="size-3" />
                  </button>
                </div>
                {stats && (
                  <div className="mb-3">
                    <div className="flex justify-between text-[11px] text-muted-foreground mb-1.5">
                      <span>{stats.tasksDone} completed</span>
                      <span>{doneRate}%</span>
                    </div>
                    <Progress value={doneRate} className="h-1.5" />
                  </div>
                )}
                <ul className="space-y-2">
                  {openTasks.slice(0, 4).map((t) => (
                    <li key={t.id} className="flex items-center gap-2 text-sm">
                      <span
                        className={cn(
                          "size-1.5 rounded-full shrink-0",
                          t.priority === "high" ? "bg-red-500" : t.priority === "medium" ? "bg-amber-500" : "bg-muted-foreground/40"
                        )}
                        aria-hidden
                      />
                      <span className="truncate">{t.title}</span>
                      {t.dueDate && t.dueDate <= today && (
                        <span className="text-[10px] text-red-500 shrink-0">due</span>
                      )}
                    </li>
                  ))}
                  {openTasks.length === 0 && (
                    <li className="text-xs text-muted-foreground py-2">All clear. Enjoy the calm. ◈</li>
                  )}
                </ul>
              </CardContent>
            </Card>
          </motion.div>

          {/* Today + recent */}
          <motion.div {...riseProps}>
            <Card className="rounded-xl h-full">
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-semibold flex items-center gap-2">
                    <CalendarDays className="size-4 text-primary" aria-hidden /> Today
                  </h2>
                  <button onClick={() => setView("calendar")} className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1" aria-label="Open calendar">
                    Calendar <ArrowRight className="size-3" />
                  </button>
                </div>
                <ul className="space-y-2 min-h-[72px]">
                  {todaysEvents.slice(0, 4).map((e) => (
                    <li key={e.id} className="flex items-center gap-2 text-sm">
                      <span className="text-xs text-primary tabular-nums w-10 shrink-0">{e.time || "all-day"}</span>
                      <span className="truncate">{e.title}</span>
                    </li>
                  ))}
                  {todaysEvents.length === 0 && (
                    <li className="text-xs text-muted-foreground py-2">Nothing scheduled today.</li>
                  )}
                </ul>
              </CardContent>
            </Card>
          </motion.div>

          {/* Recent chats */}
          <motion.div {...riseProps}>
            <Card className="rounded-xl h-full">
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-semibold flex items-center gap-2">
                    <MessageSquare className="size-4 text-primary" aria-hidden /> Recent chats
                  </h2>
                  <button onClick={() => setView("chat")} className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1" aria-label="Open chat">
                    Open chat <ArrowRight className="size-3" />
                  </button>
                </div>
                <ul className="space-y-2">
                  {chats.slice(0, 4).map((c) => (
                    <li key={c.id}>
                      <button onClick={() => openChat(c.id)} className="w-full text-left group">
                        <div className="flex items-baseline gap-2">
                          <span className="truncate text-sm group-hover:text-primary transition-colors">{c.title}</span>
                          <span className="text-[10px] text-muted-foreground shrink-0">{relativeTime(c.updatedAt)}</span>
                        </div>
                      </button>
                    </li>
                  ))}
                  {chats.length === 0 && (
                    <li className="text-xs text-muted-foreground py-2">No conversations yet.</li>
                  )}
                </ul>
              </CardContent>
            </Card>
          </motion.div>

          {/* Recent research */}
          <motion.div {...riseProps}>
            <Card className="rounded-xl h-full">
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-semibold flex items-center gap-2">
                    <Telescope className="size-4 text-primary" aria-hidden /> Research
                  </h2>
                  <button onClick={() => setView("research")} className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1" aria-label="Open research">
                    Deep Research <ArrowRight className="size-3" />
                  </button>
                </div>
                <ul className="space-y-2">
                  {research.slice(0, 4).map((r) => (
                    <li key={r.id}>
                      <button onClick={() => openResearch(r.id)} className="w-full text-left group flex items-baseline gap-2">
                        <span
                          className={cn(
                            "size-1.5 rounded-full shrink-0",
                            r.status === "done" ? "bg-emerald-500" : r.status === "running" ? "bg-amber-500 animate-pulse" : "bg-red-500"
                          )}
                          aria-hidden
                        />
                        <span className="truncate text-sm group-hover:text-primary transition-colors">{r.query}</span>
                        <span className="text-[10px] text-muted-foreground shrink-0">{relativeTime(r.updatedAt)}</span>
                      </button>
                    </li>
                  ))}
                  {research.length === 0 && (
                    <li className="text-xs text-muted-foreground py-2">
                      <span className="flex items-center gap-1">
                        <Sparkles className="size-3 text-primary" /> Try a deep research query.
                      </span>
                    </li>
                  )}
                </ul>
              </CardContent>
            </Card>
          </motion.div>
        </div>
      </motion.div>
    </div>
  );
}
