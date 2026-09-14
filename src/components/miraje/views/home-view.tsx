"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { useMiraje, loadSettings } from "@/lib/miraje/store";
import { apiGet, apiSend, relativeTime } from "@/lib/miraje/api";
import type { AppStats, TaskItem, EventItem, ResearchItem, ChatSessionMeta } from "@/lib/miraje/types";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  MessageSquarePlus,
  FilePlus2,
  Telescope,
  ImageIcon,
  CheckSquare,
  CalendarDays,
  FileText,
  MessageSquare,
  Sparkles,
  ArrowRight,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

interface StatCard {
  label: string;
  value: number;
  icon: LucideIcon;
  view: "chat" | "documents" | "notes" | "tasks" | "research" | "gallery";
}

export function HomeView() {
  const { setView, openChat, openResearch } = useMiraje();
  const [stats, setStats] = useState<AppStats | null>(null);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [research, setResearch] = useState<ResearchItem[]>([]);
  const [chats, setChats] = useState<ChatSessionMeta[]>([]);
  const [name, setName] = useState("");
  const [creatingChat, setCreatingChat] = useState(false);

  useEffect(() => {
    const s = loadSettings();
    setName(s.displayName);
    const load = async () => {
      try {
        const [st, t, e, r, c] = await Promise.all([
          apiGet<AppStats>("api/stats"),
          apiGet<TaskItem[]>("api/tasks"),
          apiGet<EventItem[]>("api/events"),
          apiGet<ResearchItem[]>("api/research"),
          apiGet<ChatSessionMeta[]>("api/chat/sessions"),
        ]);
        setStats(st);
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

  const statCards: StatCard[] = stats
    ? [
        { label: "Chats", value: stats.chats, icon: MessageSquare, view: "chat" },
        { label: "Documents", value: stats.documents, icon: FileText, view: "documents" },
        { label: "Notes", value: stats.notes, icon: FileText, view: "notes" },
        { label: "Open tasks", value: stats.tasksOpen, icon: CheckSquare, view: "tasks" },
        { label: "Research", value: stats.research, icon: Telescope, view: "research" },
        { label: "Images", value: stats.images, icon: ImageIcon, view: "gallery" },
      ]
    : [];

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
    { label: "New document", icon: FilePlus2, onClick: () => setView("documents") },
    { label: "Generate image", icon: ImageIcon, onClick: () => setView("gallery") },
  ];

  return (
    <div className="h-full overflow-y-auto" data-testid="home-view">
      <div className="max-w-5xl mx-auto p-6 md:p-10 space-y-8">
        {/* Hero */}
        <section className="flex flex-col md:flex-row md:items-center gap-6 anim-fade-up">
          <div className="arch-frame inline-flex items-center justify-center border border-border bg-card p-5 w-fit">
            <Image src="/miraje-logo.png" alt="Miraje logo" width={64} height={64} className="rounded-xl" priority />
          </div>
          <div className="flex-1">
            <h1 className="text-2xl md:text-3xl font-semibold tracking-tight">
              {greeting}{name ? `, ${name}` : ""}
            </h1>
            <p className="text-muted-foreground mt-1.5 text-sm md:text-base">
              Your workspace is {stats ? "ready" : "warming up"} — {stats ? (
                <>
                  {stats.messages} messages, {stats.words.toLocaleString()} words, {stats.memories} memories.
                </>
              ) : (
                "loading your workspace…"
              )}
            </p>
          </div>
          <Button onClick={() => void newChat()} disabled={creatingChat} className="rounded-full gap-2 shrink-0">
            <MessageSquarePlus className="size-4" />
            {creatingChat ? "Starting…" : "Start chatting"}
          </Button>
        </section>

        {/* Quick actions */}
        <section aria-label="Quick actions" className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {quickActions.map((action) => {
            const Icon = action.icon;
            return (
              <button
                key={action.label}
                onClick={action.onClick}
                className="group flex items-center gap-3 rounded-xl border border-border bg-card p-4 text-left hover:bg-accent/60 transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none"
              >
                <span className="flex items-center justify-center size-9 rounded-lg bg-secondary group-hover:bg-primary/15 transition-colors">
                  <Icon className="size-4 text-primary" aria-hidden />
                </span>
                <span className="text-sm font-medium">{action.label}</span>
              </button>
            );
          })}
        </section>

        {/* Stats */}
        <section aria-label="Workspace statistics">
          <div className="grid grid-cols-3 md:grid-cols-6 gap-3">
            {stats
              ? statCards.map((s) => {
                  const Icon = s.icon;
                  return (
                    <button
                      key={s.label}
                      onClick={() => setView(s.view)}
                      className="rounded-xl border border-border bg-card p-3.5 text-left hover:bg-accent/60 transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none"
                    >
                      <Icon className="size-3.5 text-muted-foreground mb-2" aria-hidden />
                      <div className="text-xl font-semibold tabular-nums leading-none">{s.value}</div>
                      <div className="text-[11px] text-muted-foreground mt-1">{s.label}</div>
                    </button>
                  );
                })
              : Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="rounded-xl border border-border bg-card p-3.5 h-[86px] animate-pulse" />
                ))}
          </div>
        </section>

        <div className="grid md:grid-cols-2 gap-6">
          {/* Tasks today */}
          <Card className="rounded-xl">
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

          {/* Today + recent */}
          <Card className="rounded-xl">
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

          {/* Recent chats */}
          <Card className="rounded-xl">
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

          {/* Recent research */}
          <Card className="rounded-xl">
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
        </div>
      </div>
    </div>
  );
}
