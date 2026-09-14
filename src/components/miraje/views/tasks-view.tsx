"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import {
  CalendarDays,
  Check,
  CheckCircle2,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  Wand2,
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
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { apiGet, apiSend } from "@/lib/miraje/api";
import type { TaskItem } from "@/lib/miraje/types";
import { cn } from "@/lib/utils";

type TaskPriority = TaskItem["priority"];
type TaskFilter = "all" | "open" | "done";

const PRIORITY_ORDER: Record<TaskPriority, number> = { high: 0, medium: 1, low: 2 };
const PRIORITY_DOT: Record<TaskPriority, string> = {
  high: "bg-destructive",
  medium: "bg-amber-500",
  low: "bg-muted-foreground/40",
};

function isOverdue(task: TaskItem): boolean {
  if (!task.dueDate || task.done) return false;
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return task.dueDate < today;
}

function formatDue(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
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

export default function TasksView() {
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [quickTitle, setQuickTitle] = useState("");
  const [quickPriority, setQuickPriority] = useState<TaskPriority>("medium");
  const [quickDue, setQuickDue] = useState("");
  const [adding, setAdding] = useState(false);
  const [clearing, setClearing] = useState(false);

  // Goal breakdown dialog
  const [goalOpen, setGoalOpen] = useState(false);
  const [goal, setGoal] = useState("");
  const [goalBusy, setGoalBusy] = useState(false);
  const [goalTasks, setGoalTasks] = useState<string[] | null>(null);
  const [goalSel, setGoalSel] = useState<Record<number, boolean>>({});
  const [addingGoal, setAddingGoal] = useState(false);

  // Initial load
  useEffect(() => {
    let cancelled = false;
    apiGet<TaskItem[]>("/api/tasks")
      .then((items) => {
        if (cancelled) return;
        setTasks(items);
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) {
          setLoading(false);
          toast.error("Failed to load tasks");
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const { openTasks, doneTasks } = useMemo(() => {
    const open = tasks
      .filter((t) => !t.done)
      .sort(
        (a, b) =>
          PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
          b.createdAt.localeCompare(a.createdAt),
      );
    const done = tasks
      .filter((t) => t.done)
      .sort((a, b) => (b.completedAt ?? b.createdAt).localeCompare(a.completedAt ?? a.createdAt));
    return { openTasks: open, doneTasks: done };
  }, [tasks]);

  const visible = filter === "open" ? openTasks : filter === "done" ? doneTasks : [...openTasks, ...doneTasks];
  const doneCount = doneTasks.length;
  const total = tasks.length;
  const pct = total === 0 ? 0 : Math.round((doneCount / total) * 100);

  async function addTask() {
    const title = quickTitle.trim();
    if (!title || adding) return;
    setAdding(true);
    try {
      const created = await apiSend<TaskItem>("/api/tasks", "POST", {
        title,
        priority: quickPriority,
        dueDate: quickDue,
      });
      setTasks((prev) => [created, ...prev]);
      setQuickTitle("");
      setQuickDue("");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not add task");
    } finally {
      setAdding(false);
    }
  }

  async function toggleTask(task: TaskItem, done: boolean) {
    setTasks((prev) =>
      prev.map((t) =>
        t.id === task.id
          ? { ...t, done, completedAt: done ? new Date().toISOString() : null }
          : t,
      ),
    );
    try {
      const updated = await apiSend<TaskItem>(`/api/tasks/${task.id}`, "PATCH", { done });
      setTasks((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
    } catch {
      setTasks((prev) => prev.map((t) => (t.id === task.id ? task : t)));
      toast.error("Could not update task");
    }
  }

  async function renameTask(task: TaskItem, title: string) {
    setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, title } : t)));
    try {
      const updated = await apiSend<TaskItem>(`/api/tasks/${task.id}`, "PATCH", { title });
      setTasks((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
    } catch {
      setTasks((prev) => prev.map((t) => (t.id === task.id ? task : t)));
      toast.error("Could not update task");
    }
  }

  async function deleteTask(task: TaskItem) {
    try {
      await apiSend(`/api/tasks/${task.id}`, "DELETE");
      setTasks((prev) => prev.filter((t) => t.id !== task.id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete task");
    }
  }

  async function clearDone() {
    const finished = tasks.filter((t) => t.done);
    if (finished.length === 0) {
      toast.error("No completed tasks to clear");
      return;
    }
    setClearing(true);
    try {
      await Promise.all(finished.map((t) => apiSend(`/api/tasks/${t.id}`, "DELETE")));
      const ids = new Set(finished.map((t) => t.id));
      setTasks((prev) => prev.filter((t) => !ids.has(t.id)));
      toast.success(
        `Cleared ${finished.length} completed task${finished.length === 1 ? "" : "s"}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not clear tasks");
    } finally {
      setClearing(false);
    }
  }

  function openGoalDialog() {
    setGoal("");
    setGoalTasks(null);
    setGoalSel({});
    setGoalOpen(true);
  }

  async function extractGoal() {
    const text = goal.trim();
    if (!text || goalBusy) return;
    setGoalBusy(true);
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
      setGoalTasks(list);
      setGoalSel(sel);
      if (list.length === 0) toast.error("No tasks found — try describing concrete steps");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "AI request failed");
    } finally {
      setGoalBusy(false);
    }
  }

  async function addSelectedGoals() {
    if (!goalTasks) return;
    const chosen = goalTasks.filter((_, i) => goalSel[i]);
    if (chosen.length === 0) {
      toast.error("Select at least one task");
      return;
    }
    setAddingGoal(true);
    try {
      const created = await Promise.all(
        chosen.map((title) => apiSend<TaskItem>("/api/tasks", "POST", { title, priority: "medium" })),
      );
      setTasks((prev) => [...created, ...prev]);
      toast.success(`Added ${chosen.length} task${chosen.length === 1 ? "" : "s"}`);
      setGoalOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not add tasks");
    } finally {
      setAddingGoal(false);
    }
  }

  const emptyMessage =
    total === 0
      ? { title: "No tasks yet", body: "Add one above, or let AI break down a goal." }
      : filter === "open"
        ? { title: "All clear", body: "No open tasks — enjoy the calm." }
        : { title: "Nothing completed yet", body: "Finished tasks will collect here." };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Quick add */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void addTask();
        }}
        className="flex flex-wrap items-center gap-2 px-4 pt-4 pb-3 md:px-6"
      >
        <Input
          value={quickTitle}
          onChange={(e) => setQuickTitle(e.target.value)}
          placeholder="Add a task…  Enter"
          aria-label="New task title"
          className="h-9 min-w-44 flex-1"
        />
        <Select value={quickPriority} onValueChange={(v) => setQuickPriority(v as TaskPriority)}>
          <SelectTrigger size="sm" className="w-[108px]" aria-label="Priority for new task">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(["low", "medium", "high"] as const).map((p) => (
              <SelectItem key={p} value={p}>
                <span className="flex items-center gap-2">
                  <span aria-hidden className={cn("size-2 rounded-full", PRIORITY_DOT[p])} />
                  <span className="capitalize">{p}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          type="date"
          value={quickDue}
          onChange={(e) => setQuickDue(e.target.value)}
          aria-label="Due date for new task"
          className="h-9 w-36"
        />
        <Button
          type="submit"
          size="icon"
          className="size-9"
          aria-label="Add task"
          disabled={adding || quickTitle.trim().length === 0}
        >
          {adding ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-9"
          aria-label="Break down a goal with AI"
          title="Break down a goal"
          onClick={openGoalDialog}
        >
          <Wand2 className="size-4" />
        </Button>
      </form>

      {/* Filters + progress */}
      <div className="flex flex-wrap items-center gap-2 px-4 pb-3 md:px-6">
        <div className="flex items-center gap-0.5 rounded-lg bg-muted/50 p-0.5" role="group" aria-label="Filter tasks">
          {(
            [
              ["all", `All · ${total}`],
              ["open", `Open · ${total - doneCount}`],
              ["done", `Done · ${doneCount}`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
              className={cn(
                "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                filter === key
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-3">
          <span className="text-xs text-muted-foreground">
            {doneCount} of {total} done
          </span>
          <Progress value={pct} className="hidden h-1.5 w-28 sm:block" aria-label="Completion progress" />
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs text-muted-foreground hover:text-destructive"
            onClick={() => void clearDone()}
            disabled={clearing || doneCount === 0}
          >
            {clearing ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            Clear completed
          </Button>
        </div>
      </div>

      {/* Task list */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-6 md:px-4">
        {loading ? (
          <div className="mx-auto max-w-3xl space-y-2">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-11 rounded-lg" />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <div className="flex size-14 items-center justify-center rounded-2xl border bg-card">
              <CheckCircle2 className="size-6 text-muted-foreground" />
            </div>
            <div>
              <p className="text-sm font-medium">{emptyMessage.title}</p>
              <p className="mt-1 text-xs text-muted-foreground">{emptyMessage.body}</p>
            </div>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl">
            {visible.map((task) => {
              const showDivider =
                filter === "all" && openTasks.length > 0 && task.id === doneTasks[0]?.id;
              return (
                <Fragment key={task.id}>
                  {showDivider && (
                    <div className="flex items-center gap-2 px-3 py-2 text-[11px] tracking-wide text-muted-foreground uppercase">
                      <span aria-hidden className="h-px flex-1 bg-border" />
                      Completed
                      <span aria-hidden className="h-px flex-1 bg-border" />
                    </div>
                  )}
                  <TaskRow
                    task={task}
                    onToggle={(t, done) => void toggleTask(t, done)}
                    onDelete={(t) => void deleteTask(t)}
                    onRename={(t, title) => void renameTask(t, title)}
                  />
                </Fragment>
              );
            })}
          </div>
        )}
      </div>

      {/* Break down a goal */}
      <Dialog
        open={goalOpen}
        onOpenChange={(open) => {
          if (!open) setGoalOpen(false);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-base">Break down a goal</DialogTitle>
            <DialogDescription>
              Describe what you want to achieve — Miraje turns it into concrete tasks.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="e.g. Plan the team offsite in Lisbon next month"
            aria-label="Goal description"
            className="min-h-24 resize-none"
          />
          {goalTasks !== null && (
            <div className="max-h-56 overflow-y-auto rounded-lg border p-3">
              {goalTasks.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No tasks found — try being more concrete.
                </p>
              ) : (
                <div className="space-y-1.5">
                  {goalTasks.map((task, i) => (
                    <label key={i} className="flex items-center gap-2.5 text-sm">
                      <Checkbox
                        checked={goalSel[i] ?? true}
                        onCheckedChange={(v) => setGoalSel((s) => ({ ...s, [i]: v === true }))}
                        aria-label={`Include task: ${task}`}
                      />
                      <span className="min-w-0 flex-1">{task}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setGoalOpen(false)}>
              Cancel
            </Button>
            {goalTasks === null ? (
              <Button
                size="sm"
                onClick={() => void extractGoal()}
                disabled={goalBusy || goal.trim().length === 0}
              >
                {goalBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Wand2 className="size-3.5" />}
                Extract tasks
              </Button>
            ) : (
              <Button size="sm" onClick={() => void addSelectedGoals()} disabled={addingGoal}>
                {addingGoal ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                Add selected
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function TaskRow({
  task,
  onToggle,
  onDelete,
  onRename,
}: {
  task: TaskItem;
  onToggle: (task: TaskItem, done: boolean) => void;
  onDelete: (task: TaskItem) => void;
  onRename: (task: TaskItem, title: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(task.title);
  const overdue = isOverdue(task);

  function commit() {
    setEditing(false);
    const title = value.trim();
    if (title && title !== task.title) onRename(task, title);
  }

  return (
    <div className="group anim-fade-up flex items-center gap-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-accent/40">
      <Checkbox
        checked={task.done}
        onCheckedChange={(v) => onToggle(task, v === true)}
        aria-label={task.done ? `Reopen task: ${task.title}` : `Complete task: ${task.title}`}
      />
      <span
        aria-hidden
        title={`${task.priority} priority`}
        className={cn("size-2 shrink-0 rounded-full", PRIORITY_DOT[task.priority])}
      />
      {editing ? (
        <Input
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") {
              setValue(task.title);
              setEditing(false);
            }
          }}
          aria-label="Task title"
          className="h-7 flex-1 text-sm"
        />
      ) : (
        <span
          onDoubleClick={() => {
            setValue(task.title);
            setEditing(true);
          }}
          className={cn(
            "min-w-0 flex-1 cursor-text truncate text-sm",
            task.done && "text-muted-foreground line-through",
          )}
        >
          {task.title}
        </span>
      )}
      {task.dueDate && (
        <span
          className={cn(
            "flex shrink-0 items-center gap-1 text-xs",
            overdue ? "text-destructive" : "text-muted-foreground",
          )}
        >
          <CalendarDays className="size-3" />
          {formatDue(task.dueDate)}
          {overdue && <span className="sr-only">(overdue)</span>}
        </span>
      )}
      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label={`Edit task: ${task.title}`}
          onClick={() => {
            setValue(task.title);
            setEditing(true);
          }}
        >
          <Pencil className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-destructive"
          aria-label={`Delete task: ${task.title}`}
          onClick={() => onDelete(task)}
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
