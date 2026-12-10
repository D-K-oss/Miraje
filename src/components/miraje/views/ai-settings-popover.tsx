"use client";

// Miraje — AI settings panel (chat header, top right): a free-floating,
// DRAGGABLE window instead of a cramped anchored popover. Grab the header to
// move it anywhere, pull the corner grip to widen it — it stays open while you
// chat so knobs can be tuned mid-conversation. The sliders themselves are
// draggable too (thumb + track-click jump) and save on release. Every
// model-level knob in one place — task effort, API pacing, temperature,
// output-token floor and context depth. Saves via PUT /api/ai-engine;
// position/size persist locally.

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { toast } from "sonner";
import { GripVertical, Loader2, SlidersHorizontal, X } from "lucide-react";

import { apiGet, apiSend } from "@/lib/miraje/api";
import type { AiEngineInfo } from "@/lib/miraje/types";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";

const EFFORT_OPTIONS = [
  { value: "5", label: "Quick — 5 rounds" },
  { value: "10", label: "Standard — 10 rounds" },
  { value: "25", label: "Thorough — 25 rounds" },
  { value: "60", label: "Relentless — 60 rounds" },
  { value: "infinite", label: "Infinite — until done / Stop" },
];

const PACING_OPTIONS = [
  { value: "0", label: "Off" },
  { value: "3000", label: "3 s" },
  { value: "5000", label: "5 s" },
  { value: "7000", label: "7 s" },
  { value: "10000", label: "10 s" },
  { value: "15000", label: "15 s" },
];

interface AgentState {
  maxRounds: string;
  apiPacing: string;
  temperature: string; // "auto" | "0"–"2"
  maxTokens: number;
  maxHistory: number; // 0 = model profile default
}

const DEFAULTS: AgentState = {
  maxRounds: "10",
  apiPacing: "7000",
  temperature: "0.7",
  maxTokens: 8192,
  maxHistory: 0,
};

/* ------------------------- floating window geometry ------------------------- */

const POS_KEY = "miraje.aiSettings.pos";
const MIN_W = 320;
const MAX_W = 640;

interface PanelPos {
  x: number;
  y: number;
  w: number;
}

function clampPos(p: PanelPos, vw: number, vh: number): PanelPos {
  const w = Math.max(MIN_W, Math.min(p.w, vw - 16));
  return {
    w,
    // keep the header (drag handle + close button) always reachable
    x: Math.max(8 - w + 72, Math.min(p.x, vw - 72)),
    y: Math.max(8, Math.min(p.y, vh - 44)),
  };
}

function loadPos(): PanelPos | null {
  try {
    const raw = localStorage.getItem(POS_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<PanelPos>;
    if (typeof p.x !== "number" || typeof p.y !== "number" || typeof p.w !== "number") return null;
    return clampPos({ x: p.x, y: p.y, w: p.w }, window.innerWidth, window.innerHeight);
  } catch {
    return null;
  }
}

function savePos(p: PanelPos) {
  try {
    localStorage.setItem(POS_KEY, JSON.stringify(p));
  } catch {
    /* private mode etc. — position just won't persist */
  }
}

function engineSummary(info: AiEngineInfo): string {
  if (info.provider.mode === "local") {
    return info.provider.localFile || "Local GGUF model";
  }
  const host = info.provider.baseUrl
    ? info.provider.baseUrl.replace(/^https?:\/\//, "").split("/")[0]
    : "no endpoint";
  return `${host}${info.provider.model ? ` · ${info.provider.model}` : ""}`;
}

export function AiSettingsPopover() {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [agent, setAgent] = useState<AgentState>(DEFAULTS);
  const [engineLine, setEngineLine] = useState("");
  const [contextLine, setContextLine] = useState("");
  const [pos, setPos] = useState<PanelPos>(() => {
    if (typeof window === "undefined") return { x: 0, y: 0, w: 360 };
    const saved = loadPos();
    if (saved) return saved;
    const w = Math.min(360, window.innerWidth - 16);
    // default: docked under the top-right of the window
    return clampPos({ x: window.innerWidth - w - 20, y: 84, w }, window.innerWidth, window.innerHeight);
  });

  // drag/resize math runs on refs; state is just the render mirror
  const panelRef = useRef<HTMLDivElement | null>(null);

  // Last value confirmed by the server — used to revert cleanly if a
  // commit PUT fails (the optimistic local drag state is rolled back to it).
  const savedRef = useRef<AgentState>(DEFAULTS);

  const load = useCallback(async () => {
    try {
      const info = await apiGet<AiEngineInfo>("/api/ai-engine");
      const next: AgentState = {
        maxRounds: info.agent.maxRounds ?? "10",
        apiPacing: info.agent.apiPacing ?? "7000",
        temperature: info.agent.temperature ?? "0.7",
        maxTokens: info.agent.maxTokens ?? 8192,
        maxHistory: info.agent.maxHistory ?? 0,
      };
      savedRef.current = next;
      setAgent(next);
      setEngineLine(engineSummary(info));
      setContextLine(
        info.context?.tokens
          ? `${info.context.tokens.toLocaleString("en-US")} tokens (${info.context.source}${info.context.learned ? ", learned from the provider's limit error" : ""})`
          : ""
      );
      setLoaded(true);
    } catch {
      toast.error("Could not load AI settings");
    }
  }, []);

  useEffect(() => {
    if (open && !loaded) void load();
  }, [open, loaded, load]);

  const save = useCallback(
    async (patch: Partial<AgentState>, note: string) => {
      const next = { ...agent, ...patch };
      setAgent(next);
      setSaving(true);
      try {
        await apiSend("/api/ai-engine", "PUT", { agent: patch });
        savedRef.current = next;
        toast.success(note);
      } catch (err) {
        setAgent(savedRef.current); // revert to the last server-confirmed state
        toast.error(err instanceof Error ? err.message : "Could not save the setting");
      } finally {
        setSaving(false);
      }
    },
    [agent]
  );

  /* --------- slider drag helpers ---------
   * The sliders are fully controlled, and a radix Slider with no
   * `onValueChange` IGNORES mouse drags completely (pointer drags only update
   * via the change callback; keyboard arrows bypass it via the commit path).
   * So: `onValueChange` mirrors the thumb live into `agent` (drag works, the
   * value label follows, track clicks jump), and `onValueCommit` — fired once
   * on pointer release / keyboard step — persists the chosen value. No PUTs
   * mid-drag. */
  const dragTemp = useCallback(
    (patch: Partial<AgentState>) => setAgent((cur) => ({ ...cur, ...patch })),
    []
  );

  /* --------------------------- drag & resize --------------------------- */

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // never hijack clicks on the close button
    if ((e.target as HTMLElement).closest("button")) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const origin = { ...pos };
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const onMove = (ev: PointerEvent) => {
      const next = clampPos(
        { ...origin, x: origin.x + (ev.clientX - startX), y: origin.y + (ev.clientY - startY) },
        window.innerWidth,
        window.innerHeight
      );
      setPos(next);
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
      setPos((cur) => {
        savePos(cur);
        return cur;
      });
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
  };

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const originW = pos.w;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const onMove = (ev: PointerEvent) => {
      const w = Math.max(MIN_W, Math.min(MAX_W, originW + (ev.clientX - startX)));
      setPos((cur) => clampPos({ ...cur, w }, window.innerWidth, window.innerHeight));
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
      setPos((cur) => {
        savePos(cur);
        return cur;
      });
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
  };

  // Esc closes — handy when the panel covers something
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const tempAuto = agent.temperature === "auto";
  const tempValue = tempAuto ? 0.7 : Math.max(0, Math.min(2, Number(agent.temperature) || 0.7));

  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        aria-label="AI settings"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cnTrigger(open)}
      >
        <SlidersHorizontal className="size-4" />
      </Button>

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label="AI settings"
          style={{
            left: pos.x,
            top: pos.y,
            width: pos.w,
            maxHeight: "calc(100dvh - var(--panel-top) - 12px)",
            "--panel-top": `${pos.y}px`,
          } as CSSProperties}
          className="fixed z-50 flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
        >
          {/* drag handle */}
          <div
            onPointerDown={startDrag}
            style={{ touchAction: "none" }}
            className="flex cursor-grab select-none items-center gap-2 border-b border-border bg-secondary/40 px-3 py-2 active:cursor-grabbing"
          >
            <GripVertical className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <p className="text-xs font-semibold">AI settings</p>
            <span className="sr-only">Drag this header to move the panel</span>
            {saving && <Loader2 className="size-3 animate-spin text-muted-foreground" />}
            <span className="flex-1" />
            <Button
              variant="ghost"
              size="icon"
              aria-label="Close AI settings"
              onClick={() => setOpen(false)}
              className="size-6 rounded-md text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {!loaded ? (
              <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                <Loader2 className="size-3 animate-spin" /> Loading settings…
              </div>
            ) : (
              <div className="space-y-4">
                {engineLine && (
                  <p className="truncate rounded-md bg-secondary/60 px-2 py-1.5 text-[11px] text-muted-foreground">
                    Engine: {engineLine}
                  </p>
                )}

                {/* Task effort */}
                <div className="space-y-1.5">
                  <Label className="text-[11px] font-medium">Task effort</Label>
                  <Select value={agent.maxRounds} onValueChange={(v) => save({ maxRounds: v }, `Task effort: ${EFFORT_OPTIONS.find((o) => o.value === v)?.label ?? v}`)}>
                    <SelectTrigger size="sm" className="h-8 w-full rounded-lg text-xs" aria-label="Task effort">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {EFFORT_OPTIONS.map((o) => (
                        <SelectItem key={o.value} value={o.value} className="text-xs">
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-[10px] text-muted-foreground">
                    How many tool rounds the agent may spend before wrapping up.
                  </p>
                </div>

                {/* API pacing */}
                <div className="space-y-1.5">
                  <Label className="text-[11px] font-medium">API pacing</Label>
                  <Select value={agent.apiPacing} onValueChange={(v) => save({ apiPacing: v }, `API pacing: ${PACING_OPTIONS.find((o) => o.value === v)?.label ?? v}`)}>
                    <SelectTrigger size="sm" className="h-8 w-full rounded-lg text-xs" aria-label="API pacing">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PACING_OPTIONS.map((o) => (
                        <SelectItem key={o.value} value={o.value} className="text-xs">
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-[10px] text-muted-foreground">
                    Pause between API requests — protects long tasks on rate-limited endpoints.
                  </p>
                </div>

                {/* Temperature */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label className="text-[11px] font-medium">Temperature</Label>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] text-muted-foreground">Auto</span>
                      <Switch
                        checked={tempAuto}
                        onCheckedChange={(v) => save({ temperature: v ? "auto" : "0.7" }, v ? "Temperature: auto (endpoint default)" : "Temperature: 0.7")}
                        aria-label="Temperature auto"
                        className="scale-90"
                      />
                    </div>
                  </div>
                  <Slider
                    value={[tempValue]}
                    min={0}
                    max={2}
                    step={0.05}
                    disabled={tempAuto}
                    onValueChange={([v]) => dragTemp({ temperature: String(v) })}
                    onValueCommit={(v) => save({ temperature: String(v[0]) }, `Temperature: ${v[0].toFixed(2)}`)}
                    aria-label="Temperature"
                    className="py-1"
                  />
                  <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                    <span>precise</span>
                    <span className="font-medium text-foreground">{tempAuto ? "auto" : tempValue.toFixed(2)}</span>
                    <span>creative</span>
                  </div>
                  <p className="text-[10px] text-muted-foreground">
                    Lower values make tool calls more deterministic (0.2–0.8 recommended for agents).
                  </p>
                </div>

                {/* Output tokens */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label className="text-[11px] font-medium">Output tokens</Label>
                    <span className="text-[11px] font-medium text-primary">{agent.maxTokens.toLocaleString()}</span>
                  </div>
                  <Slider
                    value={[Math.max(0, Math.min(100, Math.round(10 * Math.log2(Math.max(512, agent.maxTokens) / 512))))]}
                    min={0}
                    max={100}
                    step={1}
                    onValueChange={([v]) => dragTemp({ maxTokens: Math.max(512, Math.round((512 * 2 ** (v / 10)) / 256) * 256) })}
                    onValueCommit={(v) => save({ maxTokens: Math.max(512, Math.round((512 * 2 ** (v[0] / 10)) / 256) * 256) }, `Output tokens: ${Math.max(512, Math.round((512 * 2 ** (v[0] / 10)) / 256) * 256).toLocaleString()}`)}
                    aria-label="Output tokens"
                    className="py-1"
                  />
                  <p className="text-[10px] text-muted-foreground">
                    Per-reply token budget (512 – 262k, logarithmic — the provider&apos;s own limit is the ceiling). Reasoning models need headroom (8k+) to fit thinking + tool calls.
                  </p>
                </div>

                {/* Context window (history depth) */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label className="text-[11px] font-medium">Context window</Label>
                    <span className="text-[11px] font-medium text-primary">
                      {agent.maxHistory === 0 ? "auto" : `${agent.maxHistory} msgs`}
                    </span>
                  </div>
                  <Slider
                    value={[agent.maxHistory]}
                    min={0}
                    max={100}
                    step={2}
                    onValueChange={([v]) => dragTemp({ maxHistory: v })}
                    onValueCommit={(v) => save({ maxHistory: v[0] }, v[0] === 0 ? "Context window: auto (model default)" : `Context window: last ${v[0]} messages`)}
                    aria-label="Context window"
                    className="py-1"
                  />
                  <p className="text-[10px] text-muted-foreground">
                    How many past messages are sent. 0 = the model profile&apos;s default. Bigger = coherent long tasks, more tokens.
                    {contextLine ? (
                      <>
                        {" "}Model window: <span className="text-foreground/80">{contextLine}</span> — set it per engine in Settings → AI engine.
                      </>
                    ) : null}
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* resize grip */}
          <div
            onPointerDown={startResize}
            style={{ touchAction: "none" }}
            role="separator"
            aria-label="Resize panel"
            aria-orientation="vertical"
            className="absolute bottom-0 right-0 flex size-4 cursor-ew-resize items-end justify-end text-muted-foreground/50"
          >
            <svg viewBox="0 0 16 16" className="size-3" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
              <path d="M11 3v8M6 5v6M14 1v12" />
            </svg>
          </div>
        </div>
      )}
    </>
  );
}

function cnTrigger(active: boolean): string {
  return [
    "size-8 rounded-lg",
    active ? "text-primary" : "text-muted-foreground hover:text-foreground",
  ].join(" ");
}
