"use client";

// Miraje — AI settings popover (chat header, top right): every model-level
// knob in one place — task effort, API pacing, temperature, output-token
// floor and context depth. Saves instantly via PUT /api/ai-engine.

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Loader2, SlidersHorizontal } from "lucide-react";

import { apiGet, apiSend } from "@/lib/miraje/api";
import type { AiEngineInfo } from "@/lib/miraje/types";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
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

  const load = useCallback(async () => {
    try {
      const info = await apiGet<AiEngineInfo>("/api/ai-engine");
      setAgent({
        maxRounds: info.agent.maxRounds ?? "10",
        apiPacing: info.agent.apiPacing ?? "7000",
        temperature: info.agent.temperature ?? "0.7",
        maxTokens: info.agent.maxTokens ?? 8192,
        maxHistory: info.agent.maxHistory ?? 0,
      });
      setEngineLine(engineSummary(info));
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
        toast.success(note);
      } catch (err) {
        setAgent(agent); // revert
        toast.error(err instanceof Error ? err.message : "Could not save the setting");
      } finally {
        setSaving(false);
      }
    },
    [agent]
  );

  const tempAuto = agent.temperature === "auto";
  const tempValue = tempAuto ? 0.7 : Math.max(0, Math.min(2, Number(agent.temperature) || 0.7));

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="AI settings"
          aria-expanded={open}
          className={cnTrigger(open)}
        >
          <SlidersHorizontal className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-4">
        <div className="mb-3 flex items-center gap-2">
          <SlidersHorizontal className="size-3.5 text-primary" />
          <p className="text-xs font-semibold">AI settings</p>
          {saving && <Loader2 className="ml-auto size-3 animate-spin text-muted-foreground" />}
        </div>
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
                value={[agent.maxTokens]}
                min={512}
                max={32768}
                step={512}
                onValueCommit={(v) => save({ maxTokens: v[0] }, `Output tokens: ${v[0].toLocaleString()}`)}
                aria-label="Output tokens"
                className="py-1"
              />
              <p className="text-[10px] text-muted-foreground">
                Per-reply token budget. Reasoning models need headroom (8k+) to fit thinking + tool calls.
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
                onValueCommit={(v) => save({ maxHistory: v[0] }, v[0] === 0 ? "Context window: auto (model default)" : `Context window: last ${v[0]} messages`)}
                aria-label="Context window"
                className="py-1"
              />
              <p className="text-[10px] text-muted-foreground">
                How many past messages are sent. 0 = the model profile&apos;s default. Bigger = coherent long tasks, more tokens.
              </p>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function cnTrigger(active: boolean): string {
  return [
    "size-8 rounded-lg",
    active ? "text-primary" : "text-muted-foreground hover:text-foreground",
  ].join(" ");
}
