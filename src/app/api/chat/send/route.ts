import { learnContextFromError, detectContext, recordUsage, cachedPricing, setUsageContext, clearUsageContext, budgetCharsFor, CHARS_PER_TOKEN, type UsageBreakdown } from "@/lib/miraje/context";
import { NextRequest } from "next/server";
import fsp from "node:fs/promises";
import { db } from "@/lib/db";
import {
  MODEL_CONFIGS,
  DEFAULT_MODEL,
  buildSystemPrompt,
  type LlmMessage,
  type LlmContentPart,
  type WebSearchResult,
} from "@/lib/miraje/server";
import {
  llmCompleteUnified,
  llmStreamUnified,
  getProviderSettings,
  providerSpacingWaitMs,
  type StreamHandlers,
  type StreamResult,
} from "@/lib/miraje/providers";
import { searchWeb } from "@/lib/miraje/search";
import { retrieveDocs, formatDocContext } from "@/lib/miraje/retrieval";
import { describeImage } from "@/lib/miraje/extract";
import { buildToolsPrompt, extractToolCalls, extractDraftedCalls, isGithubWriteTask, isGithubPrTask, runToolCall, canonicalToolName, type ToolCall, type ToolOutcome } from "@/lib/miraje/agent";
import { setGithubChatContext, finishIssueTasksForSession, recordGithubWork, recordPendingGithubFiles, githubWorkLogContext, prepareRepoContext, salvageCutOffPush, parkChatDraftedFiles, normalizeRepoRef, autoOpenPrsForBranches, recoverInterruptedGithubWork } from "@/lib/miraje/github";
import { setDownloadSessionContext } from "@/lib/miraje/download";
import { learnFromExchange } from "@/lib/miraje/learning";
import { getAgentEffort, effortPlan, normalizeChatEffort, getApiPacingMs, getAgentMaxTokensFloor, getAgentMaxHistory, isChatStopRequested, clearChatStop, registerRun, unregisterRun, RUN_WATCH_KEEPALIVE_MS, HARD_ROUND_CAP, HARD_RUN_CEILING_MS } from "@/lib/miraje/agent-config";
import { buildAutoSkillContext } from "@/lib/miraje/skills";
import { KNOWN_FILE_EXT_RE } from "@/lib/miraje/download";
import { buildActivityCards, extractLiveCodeDraft, liveCodeCard, WEB_PAGE_TOOLS } from "@/lib/miraje/activity";
import { captureScreenshot } from "@/lib/miraje/screenshot";
import type { ActivityCard, TaskStep } from "@/lib/miraje/types";
import { parseSteps } from "@/lib/miraje/types";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const encoder = new TextEncoder();

function sse(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/* Transient provider hiccups are worth a retry; real errors are not. */
const TRANSIENT_PROVIDER_RE =
  /empty completion|fetch failed|terminated|premature|network|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|timeout|aborted|overloaded|temporarily|too many requests|rate limit|429\b|stalled|cut off/i;

/* The provider is rate-limiting/quota-ing us — auto-resume with a growing
 * backoff instead of killing the task (free endpoints stay limited for
 * minutes; the user's task should survive that). */
const RATE_LIMIT_RE = /rate.?limit|too many requests|429\b|quota|overload|server is currently|high demand|please (?:wait|try again)|try again later|cooldown/i;

/* The prompt outgrew the model's context window — compact and retry instead
 * of dying (long tool-heavy tasks hit this on small-context models). */
const CONTEXT_LEN_RE =
  /context length|context window|context_length|too many tokens|token limit|maximum.*tokens|tokens.*exceed|exceeds.*context|prompt is too long|input too long|reduce the (?:size|length)|maximum context|max_tokens must be/i;

/* ADAPTIVE CONTEXT BUDGET — the loop keeps the prompt inside the model's
 * real context window (resolved by lib/miraje/context: manual setting, local
 * size, provider /models metadata, a limit learned from the provider's own
 * error, model name, or a 128k default). No artificial cap: a 1M-token model
 * gets a 1M-token budget; the compaction only protects models whose window
 * is genuinely smaller than the conversation. */
/** Read-result caps scale with the context budget (a 26k-char read is 7k
 *  tokens — on a 32k model three of them fill the window). */
function readCapsForBudget(budgetChars: number, scale = 1): { big: number; std: number } {
  const k = Math.max(0.5, Math.min(1, scale));
  return {
    big: Math.floor(Math.max(6_000, Math.min(60_000, budgetChars / 8)) * k),
    std: Math.floor(Math.max(3_000, Math.min(12_000, budgetChars / 30)) * k),
  };
}

/** Retry transient provider failures so one blip doesn't kill the whole task.
 * FAIL-SAFE: when a round has already EMITTED text to the user's screen, a
 * retry would duplicate it — so mid-stream failures are never retried here;
 * the loop's provider-failure path continues the task instead. Agent rounds
 * pass a max_tokens FLOOR: reasoning models must fit thinking + tool call in
 * one reply (the profile default of 1024 gets cut mid-thought). */
async function streamResilient(
  messages: LlmMessage[],
  handlers: StreamHandlers,
  signal?: AbortSignal,
  hasEmitted?: () => boolean,
  maxTokensFloor = 0
): Promise<StreamResult> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await llmStreamUnified(messages, handlers, { signal, maxTokensFloor });
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (hasEmitted?.()) throw err; // text already on screen — never duplicate
      if (attempt >= 3 || !TRANSIENT_PROVIDER_RE.test(msg)) throw err;
      // Honor a provider-stated cooldown ("7 seconds between messages").
      const cd = msg.match(/(\d+(?:\.\d+)?)\s*seconds?/i);
      const waitMs = cd ? Math.min(30_000, Math.ceil(parseFloat(cd[1]) * 1000) + 500) : 1200 * attempt;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

const STUCK_NUDGE =
  `You have now had SEVERAL tool results that were errors or useless. Do NOT keep repeating the same failing call. ` +
  `Follow the escalation ladder: (1) change ONE thing and retry; (2) web_search to research how this is normally done (API? direct link pattern? required headers?); ` +
  `(3) if no built-in tool can do it, create_skill with a complete runnable python/node script that does the job, then run_skill it; ` +
  `(4) repair crashing scripts with read_skill_file / write_skill_file. Only report failure if the task is genuinely impossible — and then say exactly why.`;

/* GitHub-specific stuck help — the failing calls are github_* tools: name the
 * concrete recovery recipe instead of the generic ladder. */
const GH_STUCK_NUDGE =
  `Your GitHub calls keep failing. STOP retrying the same call — read the exact error above and fix ITS cause: ` +
  `wrong repo name (must be "owner/name" exactly as github_list_repos shows), branch does not exist yet (create it — or better, let github_commit_files do it), ` +
  `path not found (find it with github_list_files / github_search_code first), or token/permission limits (say so explicitly if the error says so). ` +
  `The ONE-CALL flow that avoids most failures: {"name":"github_commit_files","args":{"repo":"owner/name","files":[{"path":"…","content":"…"}],"message":"…","pr_title":"…"}} — ` +
  `branch + commits + PR handled for you. Unsure? github_guide {} returns the full recipe. Do NOT give up and do NOT write a manual tutorial instead of executing.`;

/* Detects capitulation while the task clearly asked for an action and budget
   remains — the loop then injects a correction and forces the agent to use
   the tools it actually has (this is the #1 cause of "it just gives up"). */
const GIVE_UP_RE =
  /\b(cannot|can't|can not|unable to|not able to|i am unable|there is no way|you would need to|you'll need to|please download (it |the file )?(manually|yourself)|i don't have (the ability|access|file)|no (file )?system access)\b/i;
const ACTION_TASK_RE =
  /\b(download|save|fetch|get .*\b(file|video|image|model|archive|pdf)\b|grab|store|run|execute|create|write|make|build|install|add|push|commit|pull requests?|\bprs?\b|branch|merge|fork|open|update|fix|change|modify|implement|delete|remove|integrate|deploy|publish|submit|send|draft)\b/i;

/* GitHub write-intent helpers (isGithubWriteTask / isGithubPrTask) live in
   lib/miraje/agent.ts — shared with tests. Used by the verification gates:
   the answer may only end the task when the work was actually executed and
   re-checked on GitHub. READ requests must never be forced into writing. */
/** github_* calls that CHANGE state — a successful one proves real work. */
const GH_WRITE_TOOLS = new Set([
  "github_commit_files",
  "github_write_file",
  "github_edit_file",
  "github_create_pr",
  "github_create_branch",
  "github_merge_pr",
  "github_delete_file",
  "github_delete_branch",
  "github_fork",
  "github_update_changelog",
  "github_create_issue",
  "github_pr_comment",
  "github_close_pr",
]);
/** Successful calls that PROVE the task's PR exists. ONLY tools whose success
 *  means a PR was created/verified/merged — a bare github_commit_files may
 *  commit without opening any PR, and listing PRs proves nothing (those were
 *  the "task ends without the PR" false-positive proofs). */
const GH_PR_PROOF_TOOLS = new Set([
  "github_create_pr",
  "github_verify_pr",
  "github_merge_pr",
]);
/** github_* calls whose ARGS carry file contents — a FAILED call still
 *  leaves the drafted files recoverable for the manual-PR button. */
const GH_FILE_WRITE_TOOLS = new Set(["github_commit_files", "github_write_file", "github_edit_file"]);

/** github_* READ-ONLY calls — counted against the reading budget below. */
const GH_READ_TOOLS = new Set([
  "github_list_repos",
  "github_list_files",
  "github_read_file",
  "github_read_files",
  "github_search_code",
  "github_list_commits",
  "github_get_commit",
  "github_compare",
  "github_list_prs",
  "github_pr_diff",
  "github_pr_checks",
  "github_ci_logs",
  "github_verify_pr",
  "github_guide",
  "github_list_issues",
  "github_repo_info",
]);
/** How many successful github reads a WRITE task may spend before the loop
 *  force-steers the model from reading to WRITING (the "reads forever, never
 *  commits" failure). Base value; heavy repos raise it at run time (a big
 *  codebase legitimately needs more reads to LOCATE the code — the budget
 *  must not fire while the model is still finding the file to change). */
const GH_READ_BUDGET = 6;
/** Heavy-repo read budget (map ≥ 250 files or truncated): enough to locate
 *  and read the handful of files a real change touches in a 100k+ LOC repo. */
const GH_READ_BUDGET_HEAVY = 14;
/** The same budget in CHARACTERS of read results — the honest measure of
 *  "enough context": ten 26k-char file reads blow a small context window
 *  long before the call count runs out (heavy-repo reads are huge). */
const GH_READ_CHARS_BUDGET = 70_000;
const GH_READ_CHARS_BUDGET_HEAVY = 170_000;

/** github_* results whose payloads deserve a LARGER slice of the context:
 *  reading code is the whole point of the exploration phase — a 9k slice
 *  meant the model could never see a full big file, so it could never write
 *  the "full new content" a commit requires (the heavy-repo stall). */
const GH_BIG_PAYLOAD_TOOLS = new Set([
  "github_read_file",
  "github_read_files",
  "github_search_code",
]);
/** Loop payload cap: code-reading tools get 26k, everything else stays 9k. */
const GH_PAYLOAD_CAP_BIG = 26_000;
const GH_PAYLOAD_CAP_STD = 9_000;

/** Extra tool rounds granted when a GitHub write/PR task exhausts its round
 *  limit with the work NOT on GitHub yet (heavy repos legitimately need more
 *  exploration than the effort setting assumes — without this the loop wraps
 *  up mid-exploration with a "what remains" list instead of a PR). */
const GH_ROUND_GRANT = 15;
const GH_ROUND_GRANT_HEAVY = 25;

/** Grace after the SSE client disappears before the run is aborted: brief
 *  network blips must not kill a task, but a run nobody is watching must not
 *  keep launching provider calls and browsers for hours (zombie loops were
 *  the #1 container-freeze path — `push` silently swallowed the gone client
 *  and the loop ran to the 500-round cap). */
const CLIENT_GONE_GRACE_MS = 120_000;

/** Upper bound of the live answer bubble the server mirrors for the client
 *  (chars). Above it the oldest half is dropped (mirrored with one replace). */
const BUBBLE_CAP = 240_000;

function looksLikeGiveUp(reply: string, userTask: string): boolean {
  if (!reply || reply.length > 4000) return false; // real answers are rarely a short refusal
  return GIVE_UP_RE.test(reply) && ACTION_TASK_RE.test(userTask);
}

/* Detects "planning without acting" — the model narrates WHAT it would do
   (or even drafts the tool JSON as prose) but never emits a real tool block.
   This is the classic reasoning-model failure: it burns its whole budget on
   the plan, the task ends with a to-do list and nothing was actually done. */
const JSON_DRAFT_RE = /```(?:json|js|javascript)?\s*\{[\s\S]{0,400}?"(?:name|tool|action)"\s*:/i;
const PLAN_ONLY_RE =
  /\b(i will|i'll|next step|step \d[:.)]|first,|then i|my plan|the plan is|let me|drafting|i am going to|i'm going to|strategy:|approach:|proposed (?:steps|plan)|action items)\b/i;

function looksLikePlanOnly(reply: string, userTask: string): boolean {
  if (!reply || !ACTION_TASK_RE.test(userTask)) return false;
  if (reply.length < 150) return false; // short replies are real answers
  if (JSON_DRAFT_RE.test(reply)) return true; // drafted a tool call in prose instead of emitting it
  // A how-to/tutorial with code steps but no executed work is also plan-only.
  if (/how to\b|step-by-step|here'?s (?:how|the plan)|follow these steps/i.test(reply)) return true;
  return PLAN_ONLY_RE.test(reply) && reply.length > 400; // long planning prose, no action
}

/* The opening of a tool-call fence. While the model is writing prose we stream
   every token live; the moment this marker starts forming we withhold the tail
   so raw tool JSON never reaches the user's screen. */
const TOOL_FENCE_MARK = "```tool";
const FENCE_HOLD_BACK = 8; // chars withheld until they are provably not the marker

/* ------------------------------------------------------------------ */
/* Process trace — everything the agent did on the way to the answer  */
/* (phases, tool calls, thinking). Persisted on the assistant message */
/* so the "Process" panel survives chat switches and page reloads.    */
/* ------------------------------------------------------------------ */

export interface TracePhase {
  phase: string;
  detail?: string;
  at: number;
}

export interface TraceTool {
  id: string;
  name: string;
  detail?: string;
  ok?: boolean;
  summary?: string;
  at: number;
}

export interface AgentTrace {
  startedAt: number;
  durationMs: number;
  rounds: number;
  stopped: boolean;
  phases: TracePhase[];
  tools: TraceTool[];
  reasoning: string;
  /** workspace skills auto-selected for this task (name + match score). */
  skills?: { id: string; name: string; score: number; reasons: string[] }[];
  /** live activity cards — pages read (with screenshots), code written,
   *  GitHub operations — the visible "what the agent is doing" trail. */
  activities?: ActivityCard[];
  /** live task plan — the model's to-do list + the executed-actions log. */
  steps?: TaskStep[];
}

const TRACE_PHASE_CAP = 240;
const TRACE_TOOL_CAP = 120;
const TRACE_REASONING_CAP = 24_000;
const TRACE_ACTIVITY_CAP = 40;

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const sessionId = body?.sessionId as string | undefined;
  const content = (body?.content as string | undefined)?.trim();
  const regenerate = Boolean(body?.regenerate);
  /** Resume an interrupted run: no new user message is persisted — the route
   *  injects a continuation instruction and the agent picks up where it stopped
   *  (the “Continue task” button after a failed run). */
  const continueTask = Boolean(body?.continue);
  const toolsEnabled = body?.tools !== false;
  const attachmentIds = Array.isArray(body?.attachmentIds)
    ? (body.attachmentIds as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 8)
    : [];

  if (!sessionId || (!regenerate && !continueTask && !content && !attachmentIds.length)) {
    return new Response(JSON.stringify({ error: "sessionId and content (or attachments) are required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const session = await db.chatSession.findUnique({
    where: { id: sessionId },
    include: { messages: { orderBy: { createdAt: "asc" } } },
  });
  if (!session) {
    return new Response(JSON.stringify({ error: "Session not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  /* ---- FAIL-SAFE: one live run per session, server-enforced ------------
   * The client queues its own tasks, but a page reload, a second tab or a
   * resent message would otherwise start a SECOND agent loop on the same
   * session: two loops share the provider spacing, trip each other's rate
   * limits, sit in growing backoff ladders for minutes and double the DB /
   * memory pressure — the "third task froze, then everything was stuck"
   * failure. The registry is also the re-attach anchor for a reloaded UI
   * (GET /api/chat/active keeps showing the live run + its to-do list). */
  const runSnap = registerRun(sessionId, sessionId);
  if (!runSnap) {
    return new Response(
      JSON.stringify({
        error: "A task is already running in this conversation — press Stop first, or watch it in the chat.",
        activeRun: true,
      }),
      { status: 409, headers: { "Content-Type": "application/json" } }
    );
  }
  // The slot is ALWAYS released: when the pre-stream section throws it is
  // unregistered here; once the stream is live, the stream's own finally
  // releases it when the agent loop ends.
  try {
    return await (async (): Promise<Response> => {

  let userMessage: { id: string } | null = null;
  if (!regenerate && !continueTask) {
    const created = await db.message.create({
      data: { sessionId, role: "user", content: content ?? "", model: "" },
    });
    userMessage = { id: created.id };
    if (attachmentIds.length) {
      // Claim only unlinked attachments (prevents cross-session hijacking).
      await db.attachment.updateMany({
        where: { id: { in: attachmentIds }, messageId: null },
        data: { messageId: created.id },
      });
    }
  }

  // Attachments travel with the anchor user message (created above, or the
  // last user message when regenerating).
  const anchorUserMessageId = regenerate
    ? session.messages.filter((m) => m.role === "user").slice(-1)[0]?.id ?? null
    : userMessage?.id ?? null;
  const attRows = anchorUserMessageId
    ? await db.attachment.findMany({ where: { messageId: anchorUserMessageId }, orderBy: { createdAt: "asc" } })
    : [];

  const profile = MODEL_CONFIGS[session.model] ? session.model : DEFAULT_MODEL;
  const cfg = MODEL_CONFIGS[profile];

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      /* ---- client-gone watchdog ----------------------------------------
       * The old `push` swallowed enqueue failures silently ("client gone"),
       * so an agent run whose tab was closed kept looping — up to 500 rounds
       * of provider calls + browser launches nobody watched. Now the moment
       * the connection is really gone (grace period for blips), the loop
       * aborts cleanly and saves the transcript for "Continue task". */
      let clientGoneAt = 0;
      try {
        // Next.js fires this when the browser disconnects mid-request.
        req.signal?.addEventListener(
          "abort",
          () => {
            if (!clientGoneAt) clientGoneAt = Date.now();
          },
          { once: true }
        );
      } catch {
        /* signal unavailable in this runtime — enqueue failures still catch it */
      }
      /* Token coalescing — `delta`/`thinking` events are buffered for ≤50 ms
       * and flushed as ONE event. A reasoning model at max output tokens
       * otherwise emits 50-100 tiny SSE events per second, and every one of
       * them re-rendered the whole (growing) chat bubble in the browser —
       * the UI-side half of the "long task freezes the app" report: at a
       * 260k-char bubble the tab's main thread was blocked >50% of the time.
       * Ordering is preserved: every other event flushes the buffer first,
       * and the stream end flushes too. */
      const pendingDeltas: string[] = [];
      const pendingThinking: string[] = [];
      let flushTimer: NodeJS.Timeout | null = null;
      const enqueue = (event: string, data: unknown) => {
        try {
          controller.enqueue(sse(event, data));
        } catch {
          if (!clientGoneAt) {
            clientGoneAt = Date.now();
            runSnap.clientGoneAt = clientGoneAt; /* client gone */
          }
        }
      };
      const flushPending = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (pendingDeltas.length) {
          const text = pendingDeltas.join("");
          pendingDeltas.length = 0;
          enqueue("delta", { text });
        }
        if (pendingThinking.length) {
          const text = pendingThinking.join("");
          pendingThinking.length = 0;
          enqueue("thinking", { text });
        }
      };
      const scheduleFlush = () => {
        if (flushTimer) return;
        flushTimer = setTimeout(flushPending, 50);
        flushTimer.unref?.();
      };
      const push = (event: string, data: unknown) => {
        if (event === "delta") {
          const text = (data as { text?: string } | null)?.text;
          if (text) pendingDeltas.push(text);
          scheduleFlush();
          return;
        }
        if (event === "thinking") {
          const text = (data as { text?: string } | null)?.text;
          if (text) pendingThinking.push(text);
          scheduleFlush();
          return;
        }
        flushPending();
        enqueue(event, data);
      };

      type SourceRef = WebSearchResult & { kind?: "web" | "doc" | "attachment"; ref?: string };
      const collectedSources: SourceRef[] = [];

      // GitHub activity rows link back to the chat that triggered them.
      setGithubChatContext(sessionId);
      setUsageContext(sessionId, "chat");
      // Download progress cards tag with the session that started them.
      setDownloadSessionContext(sessionId);

      // ---- process trace (persisted with the assistant message) ----
      const runStartedAt = Date.now();
      const tracePhases: TracePhase[] = [];
      const traceTools: TraceTool[] = [];
      let reasoningAccum = "";
      const notePhase = (phase: string, detail?: string) => {
        if (tracePhases.length < TRACE_PHASE_CAP) {
          tracePhases.push({ phase, detail: detail || undefined, at: Date.now() });
        }
      };
      const noteToolStart = (id: string, name: string, args: unknown) => {
        let detail = "";
        try {
          detail = JSON.stringify(args ?? {}).slice(0, 140);
        } catch {
          detail = "";
        }
        if (traceTools.length < TRACE_TOOL_CAP) {
          traceTools.push({ id, name, detail: detail || undefined, at: Date.now() });
        }
      };
      const noteToolEnd = (id: string, ok: boolean, summary: string) => {
        const t = traceTools.find((x) => x.id === id && x.ok === undefined);
        if (t) {
          t.ok = ok;
          t.summary = summary.slice(0, 200);
        }
      };
      /** status push that ALSO lands in the persisted trace AND the run
       * registry (re-attached clients poll it via /api/chat/active). */
      const pushStatus = (payload: { phase: string; detail?: string; deep?: boolean }) => {
        notePhase(payload.phase, payload.detail);
        runSnap.phase = payload.phase;
        runSnap.detail = payload.detail ?? "";
        runSnap.updatedAt = Date.now();
        push("status", payload);
      };

      // ---- live activity cards (web pages + screenshots, code being written,
      // GitHub operations) — pushed as `activity` SSE events, upserted by id,
      // and persisted with the trace so they survive reloads. ----
      const traceActivities: ActivityCard[] = [];
      const emitActivity = (card: ActivityCard) => {
        const i = traceActivities.findIndex((c) => c.id === card.id);
        if (i >= 0) traceActivities[i] = card;
        else if (traceActivities.length < TRACE_ACTIVITY_CAP) traceActivities.push(card);
        push("activity", { card });
      };
      const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

      // ---- live task plan (to-do list + action log) ----
      // "todo" steps come from the model (the optional "plan" array attached
      // to tool calls); "log" steps are the executed actions. Both ride the
      // SSE stream as full-replace `steps` events, persist with the trace and
      // on the AgentRun row — the "what it did / what it'll do next" panel.
      const taskSteps: TaskStep[] = [];
      // The registry snapshot shares THIS array — pollers (/api/chat/active)
      // serialize whatever it currently holds (live view after a reload).
      runSnap.steps = taskSteps;
      const emitSteps = () => push("steps", { steps: taskSteps.slice(0, 120) });
      const stepKey = (label: string) => label.trim().toLowerCase().replace(/[.!\s]+$/g, "");
      /** Merge a fresh "plan" array from a tool call into the to-do list:
       *  steps that vanished from the plan are completed; new ones are added;
       *  the first pending one is the active step. */
      const setPlan = (plan: string[]) => {
        const fresh = plan.map((s) => s.trim()).filter(Boolean).slice(0, 10);
        if (!fresh.length) return;
        const freshKeys = new Set(fresh.map(stepKey));
        for (const t of taskSteps) {
          if (t.kind !== "todo" || t.status === "done") continue;
          if (!freshKeys.has(stepKey(t.label))) {
            t.status = "done"; // dropped from the plan — the model finished it
            t.at = Date.now();
          }
        }
        fresh.forEach((label, i) => {
          const key = stepKey(label);
          const existing = taskSteps.find(
            (t) => t.kind === "todo" && stepKey(t.label) === key
          );
          if (existing) {
            if (i === 0) existing.status = "active";
          } else {
            taskSteps.push({
              kind: "todo",
              id: `todo-${taskSteps.length}`,
              label,
              status: i === 0 ? "active" : "pending",
              at: Date.now(),
            });
          }
        });
        // Exactly one active step: the first not-done one.
        const open = taskSteps.filter((t) => t.kind === "todo" && t.status !== "done");
        if (open.length) {
          open[0].status = "active";
          for (const s of open.slice(1)) s.status = "pending";
        }
        emitSteps();
      };
      /** Append an executed action to the activity log (bounded). */
      const logStep = (label: string, ok: boolean, detail: string) => {
        taskSteps.push({
          kind: "log",
          id: `log-${taskSteps.length}`,
          label,
          status: ok ? "done" : "error",
          detail: detail.slice(0, 160),
          at: Date.now(),
        });
        // Bound the log: keep the newest 100 entries, always keep all todos.
        const logs = taskSteps.filter((t) => t.kind === "log");
        if (logs.length > 100) {
          const drop = new Set(logs.slice(0, logs.length - 100));
          for (let i = taskSteps.length - 1; i >= 0; i--) {
            if (drop.has(taskSteps[i]!)) taskSteps.splice(i, 1);
          }
        }
        emitSteps();
      };

      const attachmentNames = attRows.map((a) => a.name).join(", ");
      const finalUserContent =
        content ??
        (attachmentNames
          ? `Files sent by the user: ${attachmentNames}`
          : session.messages.filter((m) => m.role === "user").slice(-1)[0]?.content ?? "");

      // Hoisted so the outer catch can persist the interrupted-run transcript
      // (assigned once the AgentRun row exists inside the try below).
      let finishRunStatus: ((status: string, error?: string) => void) | null = null;

      try {
        // Title generation runs CONCURRENTLY with the answer — it must never
        // block or delay a single token of the reply (the old code awaited it
        // first, which froze the UI on "Naming the conversation…").
        if (session.title === "New chat" && finalUserContent) {
          void (async () => {
            try {
              const title = await llmCompleteUnified(
                [
                  {
                    role: "system",
                    content:
                      "Write a concise chat title (3-6 words) for a conversation starting with the given message. Reply with the title only, no quotes, no punctuation at the end.",
                  },
                  { role: "user", content: finalUserContent.slice(0, 500) },
                ],
                { thinking: false, maxTokens: 30, kind: "title" }
              );
              const clean = title.replace(/^["'\s]+|["'\s.]+$/g, "").slice(0, 60);
              if (clean) {
                await db.chatSession.update({ where: { id: sessionId }, data: { title: clean } });
                push("title", { title: clean });
              }
            } catch {
              /* title is best-effort */
            }
          })();
        }

        // Pre-search grounding when the session has web search enabled.
        // Deep Search mode supersedes it with a multi-angle sweep.
        let searchContext = "";
        if (session.deepSearch && finalUserContent) {
          pushStatus({ phase: "search", detail: finalUserContent.slice(0, 70), deep: true });
          try {
            const angles = [
              finalUserContent,
              `${finalUserContent} — background, key facts and data`,
              `${finalUserContent} — analysis, criticism and differing views`,
            ];
            const seenUrls = new Set<string>();
            const deepResults: WebSearchResult[] = [];
            for (let a = 0; a < angles.length; a++) {
              if (deepResults.length >= 12) break;
              pushStatus({ phase: "search", detail: `sweep ${a + 1}/${angles.length} — ${finalUserContent.slice(0, 50)}`, deep: true });
              try {
                const { results } = await searchWeb(angles[a], 5);
                for (const r of results) {
                  if (seenUrls.has(r.url)) continue;
                  seenUrls.add(r.url);
                  deepResults.push(r);
                  if (deepResults.length >= 12) break;
                }
              } catch {
                /* one angle failing is fine */
              }
            }
            if (deepResults.length) {
              pushStatus({ phase: "search", detail: `${deepResults.length} results found`, deep: true });
              searchContext =
                `Deep Search — multi-angle web results for the user's question (cite each as [n] when used):\n` +
                deepResults.map((r, i) => `[${i + 1}] ${r.title} (${r.host})\n${r.snippet}`).join("\n\n");
              deepResults.forEach((r, i) =>
                collectedSources.push({ ...r, kind: "web", ref: String(i + 1) })
              );
              push("sources", {
                results: deepResults.map((r, i) => ({ ...r, kind: "web", ref: String(i + 1) })),
              });
            } else {
              pushStatus({ phase: "search-failed", detail: "no results" });
            }
          } catch {
            pushStatus({ phase: "search-failed" });
          }
        } else if (session.webSearch && finalUserContent) {
          pushStatus({ phase: "search", detail: finalUserContent.slice(0, 70) });
          try {
            const { results, engine } = await searchWeb(finalUserContent, 6);
            if (results.length) {
              pushStatus({ phase: "search", detail: `${results.length} results via ${engine}` });
              searchContext =
                `Web search results (${engine}) for the user's question (cite naturally as [n] when used):\n` +
                results
                  .map((r, i) => `[${i + 1}] ${r.title} (${r.host})\n${r.snippet}`)
                  .join("\n\n");
              results.forEach((r, i) => collectedSources.push({ ...r, kind: "web", ref: String(i + 1) }));
              push("sources", { results: results.map((r, i) => ({ ...r, kind: "web", ref: String(i + 1) })) });
            } else {
              pushStatus({ phase: "search-failed", detail: "no results" });
            }
          } catch {
            pushStatus({ phase: "search-failed" });
          }
        }

        // Document retrieval (RAG): best excerpts from the user's Documents
        // library and past attachments, always on when the library matches.
        let docContext = "";
        if (finalUserContent) {
          try {
            const chunks = await retrieveDocs(finalUserContent, { limit: 4 });
            if (chunks.length) {
              docContext = formatDocContext(chunks);
              push("sources", {
                results: chunks.map((c) => ({
                  title: c.title,
                  url: "",
                  snippet: c.text.slice(0, 180),
                  host: "",
                  date: "",
                  kind: "doc" as const,
                  ref: c.ref,
                })),
              });
              for (const c of chunks) {
                collectedSources.push({
                  title: c.title,
                  url: "",
                  snippet: c.text.slice(0, 180),
                  host: "",
                  date: "",
                  kind: "doc",
                  ref: c.ref,
                });
              }
            }
          } catch {
            /* retrieval optional */
          }
        }

        // Files attached to this very message: full text (or vision
        // description) goes into the prompt with [An] citation labels.
        // Images additionally travel as REAL image parts on the user message
        // (below) whenever the active engine can accept them — the model sees
        // the actual pixels, not just a second-hand description.
        const providerCfg = await getProviderSettings();
        const visionCapable = providerCfg.mode === "openai";
        const imageParts: LlmContentPart[] = [];
        let imageBudget = 8 * 1024 * 1024; // base64 chars (~6 MB of raw images)
        let imagesSkipped = 0;
        if (visionCapable) {
          for (const a of attRows) {
            if (a.kind !== "image" || !a.path) continue;
            try {
              const b64 = (await fsp.readFile(a.path)).toString("base64");
              if (b64.length > imageBudget) {
                imagesSkipped++;
                continue;
              }
              imageBudget -= b64.length;
              imageParts.push({
                type: "image_url",
                image_url: { url: `data:${a.mime || "image/png"};base64,${b64}` },
              });
            } catch {
              /* unreadable file — the text description still applies */
            }
          }
        }
        let attachmentContext = "";
        if (imagesSkipped > 0) {
          pushStatus({
            phase: "thinking",
            detail: `${imagesSkipped} image${imagesSkipped > 1 ? "s" : ""} too large to attach — using descriptions`,
          });
        }
        if (attRows.length) {
          const parts: string[] = [];
          let budget = 50_000;
          for (let i = 0; i < attRows.length; i++) {
            const a = attRows[i];
            const ref = `A${i + 1}`;
            let body = (a.text ?? "").trim();
            const attached = imageParts.length > 0 && a.kind === "image";
            if (!body && a.kind === "image" && a.path) {
              body = await describeImage(a.path, a.mime).catch(() => "");
              if (body) void db.attachment.update({ where: { id: a.id }, data: { text: body } });
            }
            collectedSources.push({
              title: a.name,
              url: a.kind === "image" ? `/api/attachments/${a.id}/file` : "",
              snippet: body.slice(0, 180) || "(image)",
              host: "",
              date: "",
              kind: "attachment",
              ref,
            });
            const capped = body.slice(0, Math.min(10_000, Math.max(0, budget)));
            budget -= capped.length;
            if (attached) {
              parts.push(
                capped
                  ? `[${ref}] ${a.name} (image — the actual image is attached to this message; below is an auxiliary description):
${capped}`
                  : `[${ref}] ${a.name} (image — the actual image is attached to this message)`
              );
            } else {
              parts.push(
                capped
                  ? `[${ref}] ${a.name} (${a.kind}):
${capped}`
                  : `[${ref}] ${a.name} (${a.kind}) — saved to the workspace, but no readable text could be extracted from it.`
              );
            }
          }
          attachmentContext =
            "Files the user attached to this message (cite inline as [A1], [A2], … when you use them):\n\n" +
            parts.join("\n\n");
        }

        // Smart skill surfacing: read every workspace skill, score it against
        // the user's request and hand the best match(es) to the model with
        // full instructions — so the RIGHT skill is used, not a guessed one.
        let skillContext = "";
        let skillMatches: { id: string; name: string; score: number; reasons: string[] }[] = [];
        if (toolsEnabled && finalUserContent) {
          pushStatus({ phase: "skills", detail: "matching workspace skills" });
          try {
            const auto = await buildAutoSkillContext(finalUserContent);
            skillContext = auto.text;
            skillMatches = auto.matches;
            if (auto.matches.length) {
              // Visible selection: which skill Miraje picked and why.
              pushStatus({
                phase: "skills",
                detail: `selected: ${auto.matches.map((m) => `${m.name} (score ${m.score})`).join(", ")}`,
              });
              push("skill_match", { matches: auto.matches });
            } else {
              pushStatus({ phase: "skills", detail: "no matching skill — built-in tools only" });
            }
          } catch {
            /* skills dir unavailable — continue without auto-surfacing */
          }
        }

        const history: LlmMessage[] = session.messages
          .filter((m) => m.role === "user" || m.role === "assistant")
          .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

        if (regenerate) {
          while (history.length && history[history.length - 1].role === "assistant") history.pop();
        } else {
          const finalText =
            content || "(the user sent only file attachments — they are listed in the attached-file context above)";
          history.push({
            role: "user",
            // Multimodal: the images ride ON the user message itself so any
            // vision-capable model sees the actual pixels.
            content: imageParts.length
              ? [{ type: "text", text: finalText }, ...imageParts]
              : finalText,
          });
        }

        // FAIL-SAFE — GitHub context blocks: on follow-ups and Continue runs the
        // agent gets (a) the conversation's own GitHub history (files read,
        // files modified, branches, PRs) so it builds on its work instead of
        // repeating it, and (b) the cached REPO MAP — the whole file list
        // inspected once — so it knows immediately which files to work on.
        // Only when the task smells like GitHub work.
        let ghLogContext = "";
        let ghMapContext = "";
        // Heavy-repo detection (from the cached repo map): scales the loop's
        // read budget, payload caps and round grants at run time.
        let ghHeavy = false;
        let ghMapFiles = 0;
        try {
          const githubish =
            isGithubWriteTask(finalUserContent) ||
            isGithubPrTask(finalUserContent) ||
            /\bgithub\b|pull request|\bpr\b|repositor|commit|branch/i.test(finalUserContent) ||
            continueTask;
          if (githubish) {
            ghLogContext = await githubWorkLogContext(sessionId);
            // The map is built INLINE on the first task for a repo (one
            // git-trees call) so THIS run gets the file list + heft — the
            // first heavy-repo task is where the stall lived.
            const ghPrep = await prepareRepoContext(sessionId, finalUserContent);
            ghMapContext = ghPrep.mapContext;
            ghHeavy = ghPrep.heft?.heavy ?? false;
            ghMapFiles = ghPrep.heft?.files ?? 0;
            if (ghPrep.heft) {
              pushStatus({
                phase: "thinking",
                detail: `repo map ready — ${ghMapFiles} files${ghHeavy ? " (heavy-repo mode: bigger read/round budgets)" : ""}`,
              });
            }
          }
        } catch {
          /* the context is an accelerator, never a blocker */
        }

        // Task-scoped prompt: a GitHub task gets the GitHub tool catalog without
        // the download/mail tutorial (≈3.5k chars less per round); download
        // tasks and everything else keep the full protocol.
        const taskProfile: "default" | "github" | "download" = /\b(down(?:load|fetch)|grab|save|\.zip|\.stl|\.mp4|\.pdf|video|torrent|dataset)\b/i.test(finalUserContent || "")
          ? "download"
          : /\bgithub\b|pull request|\bpr\b|repositor|\bcommit|\bbranch|\bfork\b|merge|changelog/i.test(finalUserContent || "") ||
              /[\w.-]+\/[\w.-]+/.test(finalUserContent || "")
            ? "github"
            : "default";
        /* ------------------------- agent loop ------------------------- */
        // Effort: the chat's own selector (default | none | medium | high)
        // layered on the global Task-effort setting. "infinite"/"high" have
        // NO round cap and NO time ceiling — the loop runs until the task is
        // done, the user presses Stop, or the client-gone guard ends it.
        const effort = await getAgentEffort();
        const plan = effortPlan(normalizeChatEffort(session.effort), effort, await getAgentMaxTokensFloor().catch(() => 8192));
        const [system, toolsPrompt] = await Promise.all([
          buildSystemPrompt(session.persona, session.systemPrompt, true),
          buildToolsPrompt(toolsEnabled, taskProfile),
        ]);
        // AI-settings overrides: chat history depth (0 = profile default).
        const agentMaxHistory = await getAgentMaxHistory().catch(() => 0);
        const historyLimit = agentMaxHistory > 0 ? agentMaxHistory : cfg.maxHistory;

        const llmMessages: LlmMessage[] = [
          { role: "system", content: system },
          ...(plan.instruction ? [{ role: "system" as const, content: plan.instruction }] : []),
          ...(searchContext ? [{ role: "system" as const, content: searchContext }] : []),
          ...(docContext ? [{ role: "system" as const, content: docContext }] : []),
          ...(attachmentContext ? [{ role: "system" as const, content: attachmentContext }] : []),
          ...(session.deepSearch
            ? [
                {
                  role: "system" as const,
                  content:
                    "DEEP SEARCH MODE: investigate this question thoroughly before answering. Use web_search and read_page to go deeper on the most promising leads, cross-check at least two independent sources, and read pages when snippets are not enough. Then write a structured answer: a short synthesis up front, key findings, and caveats. Cite every factual claim inline as [n] (web), [D1] (documents) or [A1] (attachments). Depth beats speed.",
                },
              ]
            : []),
          ...(skillContext ? [{ role: "system" as const, content: skillContext }] : []),
          ...(ghLogContext ? [{ role: "system" as const, content: ghLogContext }] : []),
          ...(ghMapContext ? [{ role: "system" as const, content: ghMapContext }] : []),
          { role: "system" as const, content: toolsPrompt },
          // Keep the newest turn (it may carry the images) even when the
          // history is longer than the window. "Context window" in the AI
          // settings popover overrides the profile default (0 = auto).
          ...(history.length > historyLimit
            ? [...history.slice(-(historyLimit - 1)), history[history.length - 1]]
            : history),
        ];

        /* ------------------------- agent loop ------------------------- */
                // Deep Search earns a larger tool budget so the agent can actually
        // investigate instead of answering from the pre-search alone.
        const deepMinRounds = session.deepSearch ? 12 : 0;
        // FAIL-SAFE — round-limit extension for GitHub work: a heavy repo
        // legitimately needs more exploration rounds than the effort setting
        // assumes. When a GitHub write/PR task hits its limit with the work
        // NOT on GitHub yet, the loop grants extra rounds (see the grant in
        // the loop body) instead of wrapping up with "what remains" — the
        // "it kept saying it would do it next, no PR ever appeared" failure.
        let roundLimit = plan.unlimited ? Number.POSITIVE_INFINITY : Math.min(Math.max(plan.rounds ?? 10, deepMinRounds), HARD_ROUND_CAP);
        let roundExtensions = 0; // grants already spent
        const maxRoundExtensions = plan.unlimited ? Number.POSITIVE_INFINITY : ghHeavy ? 2 : 1;
        const MAX_VERIFY_GATES = plan.unlimited ? 4 : 2;
        let roundsUsed = 0;
        let usedTools = 0;
        let stoppedByUser = false;
        let consecutiveFailures = 0; // tool rounds that errored/were useless
        let providerFailures = 0; // empty/failed model calls mid-loop
        let rateLimitWaits = 0; // backoff waits already spent on rate limits
        let budgetExhausted = false;
        let giveUpRetries = 0; // capitulation corrections injected
        let actNudges = 0; // "stop planning, ACT" corrections injected
        let rescueAttempted = false; // server-side auto-rescue (URL in user msg)
        let clientAbandoned = false; // the SSE client vanished mid-run

        /* ---------- GitHub verification state (the "did it actually
         * happen?" gates) ---------- */
        const ghWriteTask = isGithubWriteTask(finalUserContent);
        const ghPrTask = isGithubPrTask(finalUserContent);
        const ghBranchesWritten = new Set<string>(); // branches this run committed/branched on
        const ghRunStartedAt = new Date(); // gate-2 proof: PR activity created DURING this run
        let ghToolTouched = false; // any github_* call was attempted
        let ghWriteOk = false; // a state-changing github_* call succeeded
        let ghPrProof = false; // a call succeeded that proves the PR exists
        let ghLastRepo = ""; // repo arg of the most recent github_* call
        let verifyGates = 0; // verification corrections injected (shared cap)
        let ghFailures = 0; // failed github_* calls (error-aware nudges)
        let ghReadCalls = 0; // successful github READ calls (reading budget)
        let ghReadChars = 0; // characters of read results (the honest context measure)
        let ghBigReads = false; // a read came back CUT (big files → edit, don't rewrite)
        let ghReadNudges = 0; // "stop reading, WRITE" corrections injected
        // Reading budget scales with repo size: a heavy repo needs more reads
        // to LOCATE the code before the write phase can start.
        const ghReadBudget = ghHeavy ? GH_READ_BUDGET_HEAVY : GH_READ_BUDGET;
        const ghReadCharsBudget = ghHeavy ? GH_READ_CHARS_BUDGET_HEAVY : GH_READ_CHARS_BUDGET;
        /** The write recipe the corrections hand the model: existing/big
         *  files → surgical edits; otherwise the full-content push. */
        const ghWriteRecipe = () =>
          ghBigReads || ghHeavy
            ? {
                tool: "github_edit_file",
                json: `{"name":"github_edit_file","args":{"repo":"${ghLastRepo || "owner/name"}","path":"<existing file>","edits":[{"old":"…2-5 exact lines copied from your read (no \"N| \" numbers)…","new":"…replacement…"}],"message":"fix: what changed","pr_title":"Short title","pr_body":"What and why"}}`,
                why: "the files are big / were read in ranges — send only the lines that change, never a whole file",
              }
            : {
                tool: "github_commit_files",
                json: `{"name":"github_commit_files","args":{"repo":"${ghLastRepo || "owner/name"}","files":[{"path":"src/file.ts","content":"…full new file content…"}],"message":"fix: what changed","pr_title":"Short title","pr_body":"What and why"}}`,
                why: "one call = branch + commits + verified PR",
              };
        let ceilingAnnounced = false; // wall-clock budget exhausted (wrap-up)
        let ceilingWriteUsed = false; // the one push still allowed at the ceiling
        // GitHub write tasks get a longer ceiling: rate-limit backoffs alone
        // can eat an hour, and a task that is still working must not be cut.
        const runCeilingMs = plan.unlimited ? Number.POSITIVE_INFINITY : ghWriteTask || ghPrTask ? 2 * 60 * 60_000 : HARD_RUN_CEILING_MS;
        const ghRepoOf = (args: Record<string, unknown>): string => {
          const raw =
            (typeof args.repo === "string" && args.repo) ||
            (typeof args.repository === "string" && args.repository) ||
            (typeof args.full_name === "string" && args.full_name) ||
            (typeof args.url === "string" && args.url) ||
            "";
          return raw.trim();
        };
        /** Shared side-effect bookkeeping for EVERY executed github_* call —
         *  BOTH the main tool path and the drafted-step rescue path go through
         *  it: work log (never repeat work), pending-file recovery (a failed
         *  write keeps its drafted contents for the manual-PR button), branch
         *  tracking and the verification-gate state. */
        const noteGithubCall = (
          name: string,
          args: Record<string, unknown> | undefined,
          outcome: ToolOutcome
        ): void => {
          const callNameNorm = name.toLowerCase().replace(/[\s-]+/g, "_");
          if (!callNameNorm.startsWith("github_")) return;
          ghToolTouched = true;
          const repoArg = ghRepoOf(args ?? {});
          if (repoArg) ghLastRepo = repoArg;
          // Branches this run touched (from args AND the tool's own report) —
          // gate 2 matches open PRs against THESE, so someone else's PR can
          // never pass for this task's PR.
          const branches = [
            typeof args?.branch === "string" ? (args.branch as string) : "",
            typeof args?.head === "string" ? (args.head as string) : "",
            outcome.payload.match(/branch "([^"]+)"/)?.[1] ?? "",
            outcome.payload.match(/pushed to [\w.-]+\/[\w.-]+:([\w./-]+)/)?.[1] ?? "",
          ];
          for (const b of branches) if (b) ghBranchesWritten.add(b);
          if (outcome.ok) {
            if (GH_READ_TOOLS.has(callNameNorm) || GH_READ_TOOLS.has(name)) {
              ghReadCalls++;
              ghReadChars += outcome.payload.length;
              // A ranged/cut read means big files: full-file rewrites would
              // never fit the output limit — steer to surgical edits.
              if (/SHOWING 1–\d+|lines \d+–\d+ of \d+|this file has \d+ lines/i.test(outcome.payload)) ghBigReads = true;
            }
            if (GH_WRITE_TOOLS.has(callNameNorm) || GH_WRITE_TOOLS.has(name)) ghWriteOk = true;
            if (GH_PR_PROOF_TOOLS.has(callNameNorm) || GH_PR_PROOF_TOOLS.has(name)) ghPrProof = true;
          } else {
            ghFailures++;
          }
          void recordGithubWork(sessionId, name, args ?? {}, Boolean(outcome.ok), outcome.summary).catch(() => {});
          if (GH_FILE_WRITE_TOOLS.has(callNameNorm) || GH_FILE_WRITE_TOOLS.has(name)) {
            void recordPendingGithubFiles(sessionId, args ?? {}, Boolean(outcome.ok)).catch(() => {});
          }
        };

        /* FAIL-SAFE — typed follow-ups after an interruption ("continue",
         * "do the pull request now", …): when the PREVIOUS user task's run
         * died (error/stopped), its saved AgentRun transcript is spliced in
         * BEFORE the new message so the model knows EXACTLY what was already
         * done (files read, branches created, PR numbers) instead of starting
         * blind and re-planning from zero — the "it gets dumb when cut"
         * failure. Gated on continuation-ish phrasing or a very recent cut. */
        if (!regenerate && !continueTask && content && session.messages.length) {
          try {
            const prevAnchor = session.messages.filter((m) => m.role === "user").slice(-1)[0]?.id;
            if (prevAnchor) {
              const interrupted = await db.agentRun.findFirst({
                where: {
                  sessionId,
                  anchorUserMessageId: prevAnchor,
                  status: { in: ["error", "stopped"] },
                },
                orderBy: { createdAt: "desc" },
              });
              const hintsAtContinuation =
                /\b(continue|resume|carry on|keep going|go on|finish|retry|try again|same task|the task|where you left|left off)\b/i.test(
                  content
                );
              const cutRecently =
                interrupted && Date.now() - interrupted.updatedAt.getTime() < 15 * 60 * 1000;
              if (interrupted?.tail && (hintsAtContinuation || cutRecently)) {
                const savedTail = JSON.parse(interrupted.tail) as {
                  role: string;
                  content: string;
                }[];
                if (Array.isArray(savedTail) && savedTail.length) {
                  const transcript = savedTail
                    .filter((m) => m && typeof m.content === "string" && m.content)
                    .slice(-40)
                    .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 4000)}`)
                    .join("\n\n---\n\n")
                    .slice(-60_000);
                  if (transcript) {
                    llmMessages.splice(llmMessages.length - 1, 0, {
                      role: "user",
                      content:
                        `[PRIOR ATTEMPT — transcript of your previous interrupted run on this task]\n` +
                        `The task this new message refers to was interrupted BEFORE it was complete. Here is EXACTLY what was already done:\n\n` +
                        `${transcript}\n\n` +
                        `Rules for the new message below:\n` +
                        `- Do NOT redo completed steps. If unsure whether the LAST action landed, VERIFY it (github_verify_pr / github_list_prs / re-read the file) instead of redoing it.\n` +
                        `- Continue from where the transcript stops and finish the task with your tools.`,
                    });
                    pushStatus({
                      phase: "thinking",
                      detail: "restored the interrupted task's context",
                    });
                  }
                }
              }
            }
          } catch {
            /* transcript replay is best-effort */
          }
        }

        /* ---------------- AgentRun: persistent task state ----------------
         * The in-loop transcript (assistant tool calls, TOOL RESULT messages,
         * recovery notes) is saved after EVERY round, so an interrupted task
         * (rate limit, provider cut, crash) can be resumed with the model
         * knowing EXACTLY what it already did — branches, files, PR numbers. */
        const anchorUserMessageId =
          userMessage?.id ??
          (session.messages.filter((m) => m.role === "user").slice(-1)[0]?.id ?? "");
        let baseLen = llmMessages.length; // everything above = rebuilt context
        let agentRunId: string | null = null;
        let resumedFromTranscript = false;
        try {
          if (continueTask) {
            // Replay the interrupted run's in-loop transcript.
            const prev = await db.agentRun.findFirst({
              where: { sessionId, anchorUserMessageId, status: { in: ["error", "stopped"] } },
              orderBy: { createdAt: "desc" },
            });
            if (prev?.tail) {
              try {
                const savedTail = JSON.parse(prev.tail) as { role: "user" | "assistant" | "system"; content: string }[];
                if (Array.isArray(savedTail) && savedTail.length) {
                  llmMessages.push(
                    ...savedTail.filter((m) => m && typeof m.content === "string" && m.content)
                  );
                  resumedFromTranscript = true;
                }
              } catch {
                /* corrupt tail — fall back to a fresh continue */
              }
            }
            // The interrupted run's to-do list / action log survives the
            // resume — the panel continues where it left off.
            try {
              for (const s of parseSteps((prev as { steps?: string } | null)?.steps)) {
                taskSteps.push(s);
              }
              if (taskSteps.length) emitSteps();
            } catch {
              /* steps are decoration — never fail the continue */
            }
          }
          const run = await db.agentRun.create({
            data: { sessionId, status: "running", anchorUserMessageId, rounds: 0 },
          });
          agentRunId = run.id;
          runSnap.runId = run.id;
          // Superseded interrupted runs of the same task are stale — the
          // transcript now lives in THIS row (copied above on continue).
          void db.agentRun
            .deleteMany({
              where: { sessionId, anchorUserMessageId, status: { in: ["error", "stopped"] }, id: { not: run.id } },
            })
            .catch(() => {});
        } catch {
          /* transcript persistence is best-effort — the chat works without it */
        }
        const finishRun = (status: string, error = "") => {
          if (!agentRunId) return;
          const tail = llmMessages.slice(baseLen).map((m) => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content.slice(0, 14_000) : "",
          }));
          // Cap the tail from the FRONT: keep the newest ~140k chars of work.
          let total = 0;
          let cut = 0;
          for (let i = tail.length - 1; i >= 0; i--) {
            total += tail[i].content.length;
            if (total > 140_000) {
              cut = i + 1;
              break;
            }
          }
          void db.agentRun
            .update({
              where: { id: agentRunId },
              data: { status, error: error.slice(0, 500), tail: JSON.stringify(tail.slice(cut)), rounds: roundsUsed, steps: JSON.stringify(taskSteps.slice(0, 120)) },
            })
            .catch(() => {});
          if (status === "done") {
            // A finished task no longer needs its (or older) run rows.
            void db.agentRun
              .deleteMany({
                where: { sessionId, anchorUserMessageId, status: "done", id: { not: agentRunId } },
              })
              .catch(() => {});
          }
        };
        const saveRunTail = () => finishRun("running");
        finishRunStatus = finishRun;

        // The continuation instruction rides ON TOP of the replayed transcript.
        if (continueTask) {
          llmMessages.push({
            role: "user",
            content: resumedFromTranscript
              ? "[CONTINUE] The previous attempt on this task was interrupted (provider/rate-limit/timeout) BEFORE it was complete. " +
                "Above is the exact transcript of everything you already did. Resume from there:\n" +
                "- Do NOT redo completed steps. If unsure whether the LAST action landed, VERIFY it (github_verify_pr / github_list_prs / re-read the file) instead of redoing it.\n" +
                "- Finish the remaining work with your tools, then write the final answer summarizing EVERYTHING that was done (including the steps from before the interruption)."
              : "[CONTINUE] The previous attempt on this task was interrupted before it was complete (provider/rate-limit/timeout). " +
                "Resume EXACTLY where it stopped: do NOT redo steps already completed (verify them if unsure), finish the remaining work with your tools, " +
                "and then write the final answer. The last assistant message may be a partial result — continue from it, do not repeat it.",
          });
        }

        // Context-window fail-safes ------------------------------------------------
        let contextCompactions = 0;
        // Long GitHub runs survive more compactions than the old fixed 4:
        // heavy-repo exploration reads a lot, and dying at compaction #5 with
        // a PR half-open was exactly the "stops for no reason" pattern.
        const maxContextCompactions = plan.unlimited ? Number.POSITIVE_INFINITY : ghWriteTask || ghPrTask ? 12 : 6;
        // The model's real context window (manual setting / local size /
        // provider metadata / learned limit / model name / 128k default).
        const contextInfo = await detectContext({ mode: providerCfg.mode, baseUrl: providerCfg.baseUrl, apiKey: providerCfg.apiKey, model: providerCfg.model, contextSize: providerCfg.contextSize }).catch(() => null);
        /* ADAPTIVE CONTEXT BUDGET — the loop keeps the prompt inside a char
         * budget so small-context providers never see a 600k-char prompt
         * (heavy-repo reads are huge; the old 600k proactive threshold was
         * reached only after the provider had already 400'd). The budget
         * starts conservative for a 128k model and LEARNS the real limit from
         * the provider's own "context length" error (most state the number). */
        let contextBudgetChars = budgetCharsFor(contextInfo?.tokens || 131_072);
        const contextLabel = () => (contextInfo ? `${contextInfo.tokens.toLocaleString("en-US")} tokens (${contextInfo.source})` : "unknown");
        /** Drop the OLDEST in-loop tool exchanges (kept as a one-line digest
         *  with the files they touched) so the prompt fits small context
         *  windows. System blocks and the newest exchanges within ~45% of the
         *  budget are always kept (at least 2, at most 14). */
        const compactContext = (tight = false) => {
          const sysEnd = llmMessages.findIndex((m) => m.role !== "system");
          const tailStart = Math.max(baseLen, sysEnd < 0 ? 0 : sysEnd);
          const tailArr = llmMessages.slice(tailStart);
          const keepBytes = Math.floor(contextBudgetChars * (tight ? 0.3 : 0.45));
          let keptBytes = 0;
          let keepN = 0;
          for (let i = tailArr.length - 1; i >= 0; i--) {
            const c = typeof tailArr[i].content === "string" ? tailArr[i].content.length : 0;
            if (keepN >= 2 && keptBytes + c > keepBytes) break;
            if (keepN >= 14) break;
            keptBytes += c;
            keepN++;
          }
          if (tailArr.length > keepN) {
            const dropped = tailArr.slice(0, tailArr.length - keepN);
            const kept = tailArr.slice(-keepN);
            const digest = dropped
              .map((m) => {
                const c = typeof m.content === "string" ? m.content : "";
                if (m.role === "assistant") {
                  const tm = c.match(/"name"\s*:\s*"([\w.-]+)"/);
                  return tm ? `- called ${tm[1]}` : "- (assistant step)";
                }
                const tool = c.match(/^TOOL RESULT for ([\w-]+) \(ok=(\w+)\)/);
                if (tool) {
                  const files = [...c.matchAll(/^(?:FILE|File) ([^ @\n]+) @/gm)].map((x) => x[1]);
                  const uniq = [...new Set(files)].slice(0, 6);
                  return `- ${tool[2] === "true" ? "read" : "FAILED call"} ${tool[1]}${uniq.length ? ` → ${uniq.join(", ")} (content dropped — re-read a range if needed)` : ""}`;
                }
                const first = c.split("\n").find((l) => l.trim());
                return `- ${(first ?? "").slice(0, 110)}`;
              })
              .join("\n");
            llmMessages.splice(
              tailStart,
              tailArr.length,
              {
                role: "user",
                content:
                  `[CONTEXT COMPACTION] The earlier steps of this task were summarized to free context space. What was already done:\n${digest}\n\nContinue the task from the recent steps below — do not redo the summarized ones.`,
              },
              ...kept
            );
          }
          // A single huge tool result (a 20k-char file read) can exceed the
          // whole keep budget by itself — truncate the kept results instead
          // of leaving the prompt over the limit (compaction was a no-op
          // whenever the tail held only 1-2 giant messages).
          const perMsg = Math.max(2_000, Math.floor((keepBytes * 2) / Math.max(1, keepN)));
          for (let i = tailStart; i < llmMessages.length; i++) {
            const m = llmMessages[i];
            const c = typeof m.content === "string" ? m.content : "";
            if (c.length > perMsg && /^TOOL RESULT for /.test(c)) {
              llmMessages[i] = {
                role: "user",
                content: c.slice(0, perMsg) + `\n[CONTENT TRUNCATED to ${Math.round(perMsg / 1000)}k chars by context compaction — re-read the exact range you need with github_read_file start/end before editing]`,
              };
            }
          }
          // Still over budget → the overflow comes from the chat history
          // itself (long conversations): keep only the newest turns.
          if (llmChars() > contextBudgetChars * 0.9 && baseLen - Math.max(sysEnd, 0) > 2) {
            const sysEndSafe = sysEnd < 0 ? 0 : sysEnd;
            const histLen = baseLen - sysEndSafe;
            const keptHist = llmMessages.slice(sysEndSafe, baseLen).slice(-2);
            llmMessages.splice(sysEndSafe, histLen, ...keptHist);
            baseLen = sysEndSafe + keptHist.length;
          }
        };
        const llmChars = () => llmMessages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);

        /** Sleep that the Stop button can interrupt at any moment. */
        const abortableSleep = (ms: number, sid: string) =>
          new Promise<void>((resolve) => {
            const t0 = Date.now();
            const iv = setInterval(() => {
              if (stopController.signal.aborted || isChatStopRequested(sid) || Date.now() - t0 >= ms) {
                clearInterval(iv);
                resolve();
              }
            }, 400);
          });

        // The stop button aborts the in-flight provider stream immediately.
        const stopController = new AbortController();

        // Live-bubble bookkeeping: `clientBubble` mirrors exactly what the
        // user sees streaming in the chat right now (narration + answer).
        let clientBubble = "";
        const pushDelta = (text: string) => {
          if (!text) return;
          // Long runs must not grow this mirror without bound (memory). The
          // cap is mirrored to the client with ONE replace so the server's
          // belief of the client's text stays exact (deltas stay append-only).
          if (clientBubble.length + text.length > BUBBLE_CAP) {
            clientBubble = clientBubble.slice(-BUBBLE_CAP / 2) + text;
            runSnap.streamTail = clientBubble.slice(-600);
            runSnap.updatedAt = Date.now();
            pushReplace(clientBubble);
            return;
          }
          clientBubble += text;
          runSnap.streamTail = clientBubble.slice(-600);
          runSnap.updatedAt = Date.now();
          push("delta", { text });
        };
        const pushReplace = (text: string) => {
          clientBubble = text;
          runSnap.streamTail = clientBubble.slice(-600);
          push("replace", { text });
        };

        // ---- live code streaming ----
        // While the model types a file-writing tool call (```tool JSON), the
        // content string it is producing is extracted from the PARTIAL text
        // and streamed into a live coding card — the user literally watches
        // the file being written, token by token. Throttled (a card per
        // ~250 ms / ~48 chars) — the final executed call replaces the draft.
        const liveCodeThrottle = { at: 0, len: -1, path: "" };
        const maybeEmitLiveCode = (roundText: string, round: number) => {
          try {
            const draft = extractLiveCodeDraft(roundText);
            if (!draft || (!draft.code && !draft.path)) return;
            const now = Date.now();
            const changedEnough = draft.path !== liveCodeThrottle.path || draft.code.length - liveCodeThrottle.len >= 48;
            if (!changedEnough || now - liveCodeThrottle.at < 250) return;
            liveCodeThrottle.at = now;
            liveCodeThrottle.len = draft.code.length;
            liveCodeThrottle.path = draft.path;
            const repo = roundText.match(/"repo"\s*:\s*"([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)"/)?.[1];
            const branch = roundText.match(/"branch"\s*:\s*"([^"\\\n]{1,80})"/)?.[1];
            const target =
              repo && branch ? `${repo} · ${branch}` : repo || (draft.tool === "create_skill" || draft.tool === "write_skill_file" ? "workspace skill" : "writing…");
            emitActivity(liveCodeCard(`code-R${round}-0`, draft, target));
          } catch {
            /* live view only — never disturb the round */
          }
        };

        /**
         * One streamed model round. Tokens flow to the user's screen as the
         * model writes them (real token streaming). When the model starts a
         * tool-call fence the raw JSON is withheld and the bubble is
         * reconciled to the pre-tool narration. Resolves with the FULL raw
         * reply (tool blocks included), the round's internal reasoning (so
         * token-cut continuations can resume from the thinking tail), the
         * provider's finish reason, and whether `text` is actually surfaced
         * reasoning (no visible content was produced).
         */
        const streamRound = async (): Promise<{
          text: string;
          reasoning: string;
          textIsReasoning: boolean;
          stopped: boolean;
          finishReason?: string;
          usage?: UsageBreakdown;
        }> => {
          const prefix = clientBubble; // narration from earlier rounds
          let roundText = "";
          let sent = 0;
          let fenceSeen = false;
          let emittedAny = false;

          const onContent = (d: string) => {
            if (isChatStopRequested(sessionId)) {
              if (!stopController.signal.aborted) stopController.abort();
              return;
            }
            if (d) emittedAny = true;
            roundText += d;
            if (fenceSeen) {
              // Inside a tool-call fence: keep streaming the LIVE coding view
              // (the file content the model is typing inside the tool JSON).
              maybeEmitLiveCode(roundText, roundsUsed);
              return;
            }
            const idx = roundText.indexOf(TOOL_FENCE_MARK);
            if (idx >= 0) {
              fenceSeen = true;
              // Reconcile the bubble to the narration before the fence. The
              // client already holds prefix + everything pushed so far, so
              // only the remainder is sent — a full `replace` of a 200k-char
              // bubble on every tool round used to be most of a long run's
              // SSE traffic AND a full re-parse of the bubble in the browser.
              const target = prefix + roundText.slice(0, idx);
              if (target.startsWith(clientBubble)) pushDelta(target.slice(clientBubble.length));
              else pushReplace(target);
              return;
            }
            // Withhold a small tail — it may be the start of the fence marker.
            const safe = Math.max(0, roundText.length - FENCE_HOLD_BACK);
            if (safe > sent) {
              pushDelta(roundText.slice(sent, safe));
              sent = safe;
            }
          };
          const onReasoning = (d: string) => {
            if (d) emittedAny = true;
            if (reasoningAccum.length < TRACE_REASONING_CAP) reasoningAccum += d;
            push("thinking", { text: d });
          };

          try {
            const res = await streamResilient(
              llmMessages,
              { onContent, onReasoning },
              // 10 min guard per round; the stop button aborts sooner.
              AbortSignal.any([stopController.signal, AbortSignal.timeout(600_000)]),
              () => emittedAny,
              tokensFloor
            );
            if (!fenceSeen) {
              const rest = res.text.slice(sent);
              if (rest) pushDelta(rest);
            }
            return {
              text: res.text,
              reasoning: res.reasoning ?? "",
              textIsReasoning: Boolean(res.textIsReasoning),
              stopped: false,
              finishReason: res.finishReason,
              usage: res.usage,
            };
          } catch (err) {
            if (stopController.signal.aborted && isChatStopRequested(sessionId)) {
              // User pressed Stop: keep whatever was already on screen.
              return { text: roundText, reasoning: "", textIsReasoning: false, stopped: true };
            }
            throw err;
          }
        };

        /* LAST-CHANCE WRITE ROUND — the provider keeps failing and the task
         * is about to die with NOTHING on GitHub. Before giving up, the loop
         * compacts the context hard and gives the model ONE minimal round to
         * push the change (the smaller prompt also survives token-based rate
         * limits and timeouts the big prompt could not). Returns true when a
         * write landed; the loop then continues normally. */
        let lastChanceRounds = 0;
        const lastChanceWriteRound = async (): Promise<boolean> => {
          lastChanceRounds++;
          try {
            compactContext(true);
            llmMessages.push({
              role: "user",
              content:
                `[LAST CHANCE] The provider kept failing and this task is about to be interrupted with NOTHING on GitHub yet. The context above was compacted. ` +
                `You have ONE reply: push your change to GitHub NOW as a single \`\`\`tool block — ${ghWriteRecipe().json} ` +
                `(copy the "old" lines from the file content still visible above; a new file → github_commit_files with its full content). ` +
                `No narration, no plan, no reasoning — ONLY the tool call. If you genuinely have no code ready, reply with exactly: NOT READY: <the single next step>.`,
            });
            pushStatus({ phase: "thinking", detail: "last-chance write round — pushing the change with a compact context" });
            let text = "";
            try {
              const r = await streamRound();
              if (r.stopped) return false;
              text = r.text;
            } catch {
              // The compact prompt failed too — one retry after a short pause.
              await abortableSleep(1500, sessionId);
              const r = await streamRound();
              if (r.stopped) return false;
              text = r.text;
            }
            const parsed = extractToolCalls(text);
            let name = parsed.calls[0]?.name ?? "";
            let args: Record<string, unknown> | undefined = parsed.calls[0]?.args;
            if (!name && parsed.truncated) {
              const salv = salvageCutOffPush(text);
              if (salv) {
                name = salv.name;
                args = salv.args;
              }
            }
            llmMessages.push({ role: "assistant", content: text });
            const canon = name ? canonicalToolName(name) : "";
            if (!name || (!GH_WRITE_TOOLS.has(canon) && canon !== "github_create_branch")) return false;
            const safeArgs = args ?? {};
            push("tool", { id: `last${roundsUsed}`, name: `${name} (last-chance push)`, args: safeArgs });
            noteToolStart(`last${roundsUsed}`, `${name} (last-chance push)`, safeArgs);
            let outcome: ToolOutcome;
            try {
              outcome = await runToolCall({ name, args: safeArgs, raw: "" });
            } catch (err) {
              outcome = { ok: false, summary: "last-chance call crashed", payload: `Tool failed: ${err instanceof Error ? err.message : String(err)}` };
            }
            noteGithubCall(name, safeArgs, outcome);
            roundsUsed++;
            usedTools = roundsUsed;
            consecutiveFailures = outcome.ok ? 0 : consecutiveFailures + 1;
            try {
              logStep(`${name} (last-chance push)`, outcome.ok, outcome.summary);
            } catch {
              /* log is decoration */
            }
            noteToolEnd(`last${roundsUsed}`, outcome.ok, outcome.summary);
            push("tool_result", { id: `last${roundsUsed}`, ok: outcome.ok, summary: outcome.summary, source: name });
            llmMessages.push({
              role: "user",
              content:
                `TOOL RESULT for ${name} (ok=${outcome.ok}):\n${outcome.payload.slice(0, 7000)}\n\n` +
                `Continue the task: if this landed, verify it (github_verify_pr / github_list_prs) and finish; if it failed, read the error and fix its cause once.`,
            });
            return Boolean(outcome.ok);
          } catch {
            return false;
          }
        };

        let finalAnswer = "";
        // FAIL-SAFE state: answer parts preserved across token-limit
        // continuations, recovery counters for cut-off tool calls.
        let answerPrefix = "";
        let truncRetries = 0;
        let lengthContinues = 0;
        const pacingMs = await getApiPacingMs().catch(() => 0);
        // Output-token floor for agent rounds (AI settings; reasoning models
        // need headroom for thinking + the tool call in one reply).
        const tokensFloor = plan.tokensFloor;

        for (;;) {
          if (isChatStopRequested(sessionId)) {
            stoppedByUser = true;
            break;
          }
          // FAIL-SAFE — zombie-run guard: the SSE client is gone (tab closed,
          // connection dropped) for longer than the grace period → abort the
          // run cleanly. The transcript is saved (status "stopped"), so
          // "Continue task" resumes it with full knowledge. Without this, a
          // run nobody watches keeps looping (provider calls + browsers) until
          // the 500-round cap — the reported container freeze.
          // RE-ATTACH: a client that polls /api/chat/active (page reload →
          // live view of the run) counts as watching — a workplace task
          // survives the reload instead of dying with the SSE connection.
          if (clientGoneAt && Date.now() - clientGoneAt > CLIENT_GONE_GRACE_MS) {
            if (Date.now() - runSnap.lastWatchedAt < RUN_WATCH_KEEPALIVE_MS) {
              clientGoneAt = 0; // still watched (polling) — keep going
              runSnap.clientGoneAt = 0;
            } else {
              stopController.abort();
              stoppedByUser = true;
              clientAbandoned = true;
              break;
            }
          }
          // FAIL-SAFE — wall-clock ceiling: even "infinite" effort must not
          // run for hours inside a self-hosted container. At the ceiling the
          // model gets ONE wrap-up instruction; a tool call after it hits the
          // round-limit path below and forces the final answer.
          // GitHub write tasks get a longer ceiling (rate-limit backoffs alone
          // can eat an hour) and may still spend ONE tool call on the push.
          if (!ceilingAnnounced && Date.now() - runStartedAt > runCeilingMs) {
            ceilingAnnounced = true;
            const pushPending = (ghWriteTask || ghPrTask) && !ghWriteOk;
            llmMessages.push({
              role: "user",
              content:
                `[TIME BUDGET] This run has reached its maximum wall-clock time (${Math.round(runCeilingMs / 60_000)} min). ` +
                (pushPending
                  ? `The change is NOT on GitHub yet. Your NEXT reply must be the push itself — ONE \`\`\`tool block: ${ghWriteRecipe().json} — nothing else. After it lands, write the final report.`
                  : `Stop calling tools NOW and write your final answer: report exactly what was COMPLETED (with concrete links/IDs — PR #, commit SHA) and clearly list what remains unfinished. No tool block.`),
            });
            pushStatus({ phase: "thinking", detail: "run time budget reached — wrapping up" });
          }
          // Persist the transcript of everything done so far (crash-safety:
          // an interrupted run can be resumed with full knowledge).
          saveRunTail();
          // Registry heartbeat — re-attached clients see the current round.
          runSnap.rounds = roundsUsed;
          runSnap.updatedAt = Date.now();
          // FAIL-SAFE — proactive compaction: keep the prompt inside small
          // context windows before the provider rejects it with a 400.
          if (llmChars() > contextBudgetChars && contextCompactions < maxContextCompactions) {
            contextCompactions++;
            compactContext();
            pushStatus({ phase: "thinking", detail: `context window nearly full — compacting earlier steps (${Math.round(llmChars() / 1000)}k chars)` });
          }
          if (pacingMs > 0 && roundsUsed + truncRetries + lengthContinues > 0) {
            // The provider layer enforces the pause; this tells the user why
            // there is a gap between steps (it is not stuck).
            pushStatus({
              phase: "thinking",
              detail: `API pacing — pausing ${Math.round(pacingMs / 1000)}s between requests`,
            });
          } else {
            // FAIL-SAFE — provider-side cooldown visibility: with API pacing
            // off (0s), a LEARNED spacing wait or a long provider gap used to
            // show as a silent "thinking" — indistinguishable from a freeze.
            // Always say WHY the loop is about to pause.
            const spacingWait = await providerSpacingWaitMs().catch(() => 0);
            if (spacingWait > 2500) {
              pushStatus({
                phase: "thinking",
                detail: `provider cooldown — resuming in ${Math.ceil(spacingWait / 1000)}s`,
              });
            } else {
              pushStatus({
                phase: "thinking",
                detail: roundsUsed > 0 ? `step ${roundsUsed + 1}` : undefined,
              });
            }
          }
          let reply: string;
          let finishReason: string | undefined;
          let roundReasoning = "";
          let roundTextIsReasoning = false;
          // Live context bar: how much of the model's window this prompt uses.
          push("context", {
            usedTokens: Math.round(llmChars() / CHARS_PER_TOKEN),
            limitTokens: contextInfo?.tokens ?? 0,
            source: contextInfo?.source ?? "default",
            learned: Boolean(contextInfo?.learned),
          });
          const promptCharsThisRound = llmChars();
          try {
            const round = await streamRound();
            reply = round.text;
            finishReason = round.finishReason;
            roundReasoning = round.reasoning;
            roundTextIsReasoning = round.textIsReasoning;
            // Token accounting for the session panel + the context bar at rest.
            if (round.usage?.promptTokens || promptCharsThisRound) {
              void cachedPricing(providerCfg.baseUrl, providerCfg.model)
                .then((pricing) =>
                  recordUsage({
                    sessionId,
                    kind: "chat",
                    provider: providerCfg.mode,
                    model: providerCfg.mode === "local" ? providerCfg.localFile : providerCfg.model,
                    promptChars: promptCharsThisRound,
                    contextTokens: contextInfo?.tokens ?? 0,
                    usage: round.usage,
                    promptUsd: pricing?.promptUsd,
                    completionUsd: pricing?.completionUsd,
                    cachedUsd: pricing?.cachedUsd,
                  })
                )
                .catch(() => {});
            }
            if (round.stopped) {
              stoppedByUser = true;
              finalAnswer = round.text;
              break;
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            // FAIL-SAFE — the prompt outgrew the context window: compact the
            // oldest tool exchanges and retry (never kill the task for size).
            if (CONTEXT_LEN_RE.test(errMsg) && contextCompactions < maxContextCompactions) {
              contextCompactions++;
              // LEARN the provider's real context limit from its own error.
              contextBudgetChars = await learnContextFromError(errMsg, contextBudgetChars, providerCfg.mode === "local" ? providerCfg.localFile : providerCfg.model);
              if (contextInfo) {
                contextInfo.tokens = Math.round(contextBudgetChars / (CHARS_PER_TOKEN * 0.72));
                contextInfo.source = "learned";
                contextInfo.learned = true;
              }
              compactContext(true);
              pushStatus({ phase: "thinking", detail: `context limit hit — budget ${Math.round(contextBudgetChars / 1000)}k chars — compacting earlier steps` });
              continue;
            }
            providerFailures++;
            // FAIL-SAFE — rate limit / overload: auto-resume with a growing
            // backoff (30s → 60s → … → 10 min). The task stays alive — the
            // wait is invisible to the model (nothing is pushed), so it
            // continues exactly where it was when the limit struck. GitHub
            // write tasks endure far more waits (a PR must not die because a
            // free endpoint was busy for ten minutes).
            const maxRateWaits = plan.unlimited ? Number.POSITIVE_INFINITY : ghWriteTask || ghPrTask ? 10 : 4;
            if (RATE_LIMIT_RE.test(errMsg) && rateLimitWaits < maxRateWaits) {
              rateLimitWaits++;
              // Honor a provider-stated cooldown ("enforces ~2s between
              // requests") — never wait a minute when the limit says seconds.
              const stated = errMsg.match(/enforces ~(\d+)s/)?.[1];
              const baseWait = Math.min(600_000, Math.max(5_000, stated ? Number(stated) * 1000 : ghWriteTask || ghPrTask ? 30_000 : 30_000));
              const waitMs = Math.min(600_000, baseWait * 2 ** (rateLimitWaits - 1));
              // Token-per-minute limits: a smaller prompt fits the limit —
              // compact once when the prompt is large and the limit persists.
              if (rateLimitWaits >= 2 && llmChars() > contextBudgetChars * 0.5 && contextCompactions < maxContextCompactions) {
                contextCompactions++;
                compactContext();
              }
              pushStatus({
                phase: "thinking",
                detail: `rate-limited — auto-resuming in ${Math.round(waitMs / 1000)}s (attempt ${rateLimitWaits}/${maxRateWaits})`,
              });
              await abortableSleep(waitMs, sessionId);
              if (isChatStopRequested(sessionId)) {
                stoppedByUser = true;
                break;
              }
              continue;
            }
            // LAST CHANCE — the task is about to die with nothing on GitHub:
            // one compact-context round that only asks for the push.
            if (
              (ghWriteTask || ghPrTask) &&
              !ghPrProof &&
              toolsEnabled &&
              lastChanceRounds < (plan.unlimited ? 4 : 2) &&
              !isChatStopRequested(sessionId) &&
              providerFailures >= 3
            ) {
              const landed = await lastChanceWriteRound();
              if (landed) {
                providerFailures = 0;
                continue;
              }
            }
            if (providerFailures <= (plan.unlimited ? 12 : 4)) {
              // Keep the task alive — the note tells the model to CONTINUE,
              // never to wrap up early (a wrap-up hint made weak models
              // abandon half-done GitHub work in the past).
              llmMessages.push({
                role: "user",
                content:
                  `[RECOVERED] A provider call just failed (${errMsg.slice(0, 180)}) — a temporary infrastructure problem, not your fault. ` +
                  `Your work so far is intact. CONTINUE the task: re-emit the last tool call if its result never arrived, or proceed with the next step. ` +
                  `Do NOT wrap up early, do NOT apologize, do NOT ask the user to retry — finish the job with your tools.`,
              });
              pushStatus({ phase: "thinking", detail: "provider hiccup — retrying" });
              continue;
            }
            throw err;
          }

          const { calls, clean, truncated } = extractToolCalls(reply);

          // FAIL-SAFE — round-limit extension for unfinished GitHub work: a
          // light repo finishes well inside the effort setting; a heavy repo
          // spends it exploring. Instead of wrapping up with a "what remains"
          // list (the "it kept saying it would do it next" failure), grant
          // extra rounds ONCE the work is verified absent from GitHub — and
          // tell the model to spend them finishing, not reading.
          if (
            calls.length &&
            toolsEnabled &&
            !ceilingAnnounced &&
            roundsUsed >= roundLimit &&
            roundExtensions < maxRoundExtensions &&
            (ghWriteTask || ghPrTask) &&
            (ghPrTask ? !ghPrProof : !ghWriteOk)
          ) {
            roundExtensions++;
            const ghGrant = ghHeavy ? GH_ROUND_GRANT_HEAVY : GH_ROUND_GRANT;
            roundLimit = plan.unlimited ? roundLimit : Math.min(roundLimit + ghGrant, HARD_ROUND_CAP);
            llmMessages.push({ role: "assistant", content: reply });
            llmMessages.push({
              role: "user",
              content:
                `[BUDGET EXTENSION — ${ghGrant} EXTRA ROUNDS GRANTED] The tool-round limit was reached, but the GitHub work is NOT finished ` +
                `(${ghPrTask && !ghPrProof ? "the pull request does not exist on GitHub yet" : "no commit has landed on GitHub yet"}). ` +
                `You have more rounds — spend them FINISHING, not exploring:
` +
                `- Read at most the 1-3 files still strictly needed (github_read_files; github_search_code finds a symbol; github_read_file with "start"/"end" walks a big file).
` +
                `- Then PUSH — existing/big files → small edits: \`\`\`tool\n${ghWriteRecipe().json}\n\`\`\`\n` +
                `  (${ghWriteRecipe().why}). New files → github_commit_files with "content".` +
                `  ONE call = feature branch + commits + the pull request (existing PR on the branch is updated, never duplicated).
` +
                `- Wrap up ONLY once the tool prints the VERIFIED lines — the work must be real on GitHub, not promised.`,
            });
            pushStatus({
              phase: "thinking",
              detail: `GitHub work unfinished — ${ghGrant} extra rounds granted${ghHeavy ? " (heavy repository)" : ""}`,
            });
            continue;
          }

          // Round budget exhausted but the model still wants tools → force a
          // wrap-up answer instead of silently dropping the tool call.
          // (Also fires when the wall-clock ceiling was announced.)
          // At the time ceiling a GitHub write task that has not landed its
          // change may still spend ONE tool call — the push itself.
          const ceilingWriteCall =
            ceilingAnnounced && !ceilingWriteUsed && (ghWriteTask || ghPrTask) && !ghWriteOk && GH_WRITE_TOOLS.has(canonicalToolName(calls[0].name));
          if (ceilingWriteCall) ceilingWriteUsed = true;
          if (calls.length && toolsEnabled && !ceilingWriteCall && (roundsUsed >= roundLimit || ceilingAnnounced)) {
            llmMessages.push({ role: "assistant", content: reply });
            llmMessages.push({
              role: "user",
              content:
                ceilingAnnounced && roundsUsed < roundLimit
                  ? `The run's TIME BUDGET is exhausted. Stop calling tools and write your final answer now: ` +
                    `report what was completed, and clearly list anything that remains unfinished. No tool blocks.`
                  : `You have reached the tool-round limit (${roundLimit}) for this task. Stop calling tools and write your final answer now: ` +
                    `report what was completed, and clearly list anything that remains unfinished. No tool blocks.`,
            });
            pushStatus({ phase: "thinking", detail: "wrapping up" });
            const wrap = await streamRound();
            if (wrap.stopped) {
              stoppedByUser = true;
              finalAnswer = wrap.text;
            } else {
              finalAnswer = answerPrefix + (extractToolCalls(wrap.text).clean || wrap.text);
            }
            budgetExhausted = true;
            break;
          }

          if (!calls.length || !toolsEnabled) {
            // FAIL-SAFE — the model attempted a tool call that was cut off
            // mid-JSON or malformed (stream died / token ceiling). Ask for a
            // clean re-emit instead of ending the task with a garbled half-call
            // (this is the classic "stuck at github_list_files" freeze).
            // FAIL-SAFE — a github PUSH cut off by the output limit still
            // carries COMPLETE file/edit entries before the cut. Land them
            // instead of asking for a full re-emit that gets cut at the same
            // place again (the heavy-repo "nothing at all": the model tried
            // to write a big file, the call was truncated every time, so no
            // branch, commit or PR ever happened).
            if (truncated && toolsEnabled && roundsUsed < roundLimit && !stoppedByUser) {
              const salv = salvageCutOffPush(reply);
              if (salv && salv.complete.length) {
                const n = salv.complete.length;
                push("tool", { id: `salvage${roundsUsed}`, name: `${salv.name} (salvaged cut-off call)`, args: salv.args });
                noteToolStart(`salvage${roundsUsed}`, `${salv.name} (salvaged cut-off call)`, salv.args);
                let salvOutcome: ToolOutcome;
                try {
                  salvOutcome = await runToolCall({ name: salv.name, args: salv.args, raw: "" });
                } catch (err) {
                  salvOutcome = { ok: false, summary: "salvaged call crashed", payload: `Tool failed: ${err instanceof Error ? err.message : String(err)}` };
                }
                noteGithubCall(salv.name, salv.args, salvOutcome);
                roundsUsed++;
                usedTools = roundsUsed;
                consecutiveFailures = salvOutcome.ok ? 0 : consecutiveFailures + 1;
                try {
                  logStep(`${salv.name} (salvaged cut-off call)`, salvOutcome.ok, salvOutcome.summary);
                } catch {
                  /* log is decoration */
                }
                noteToolEnd(`salvage${roundsUsed}`, salvOutcome.ok, salvOutcome.summary);
                push("tool_result", { id: `salvage${roundsUsed}`, ok: salvOutcome.ok, summary: salvOutcome.summary, source: salv.name });
                llmMessages.push({ role: "assistant", content: reply });
                llmMessages.push({
                  role: "user",
                  content:
                    `CUT-OFF CALL SALVAGED — your last tool call was truncated by the output limit mid-JSON, so Miraje executed the ${n} COMPLETE ` +
                    `entr${n === 1 ? "y" : "ies"} it carried (ok=${salvOutcome.ok}).${salv.dropped ? ` The rest was lost (${salv.dropped}).` : ""}\n` +
                    `TOOL RESULT for ${salv.name} (ok=${salvOutcome.ok}):\n${salvOutcome.payload.slice(0, 6000)}\n\n` +
                    `Finish the REMAINING changes with a SEPARATE small call on the SAME branch — for existing files github_edit_file with a few {"old","new"} lines; ` +
                    `never re-emit a whole big file (it gets cut again). Then verify (github_verify_pr) and write the final answer with the real PR number and link.`,
                });
                pushStatus({ phase: "thinking", detail: `cut-off call salvaged — ${n} complete change${n === 1 ? "" : "s"} pushed` });
                continue;
              }
            }
            if (truncated && toolsEnabled && roundsUsed < roundLimit && truncRetries < 3) {
              truncRetries++;
              llmMessages.push({ role: "assistant", content: reply });
              llmMessages.push({
                role: "user",
                content:
                  `Your last tool call was CUT OFF or malformed (no closing fence / broken JSON) and could NOT be executed. ` +
                  `Re-emit the complete tool call now: one \`\`\`tool block, valid JSON, compact args (repo = "owner/name"). No apology, no repetition of other content — just (optionally one short line of narration and) the tool call.`,
              });
              pushStatus({ phase: "thinking", detail: "re-emitting the cut-off tool call" });
              continue;
            }

            // FAIL-SAFE — the reply hit the provider's token ceiling mid-answer:
            // continue seamlessly from where it stopped (never leave a task
            // truncated when rounds remain). FAIL-SAFE #2 — for reasoning
            // models the cut usually happens INSIDE the thinking (no visible
            // output at all): hand the model its own reasoning tail so it can
            // truly resume, and after the second cut stop asking it to
            // "continue" (it just re-plans forever) — force it to ACT.
            if (
              finishReason === "length" &&
              !truncated &&
              lengthContinues < 3 &&
              roundsUsed < roundLimit
            ) {
              lengthContinues++;
              // Surfaced reasoning is NOT user-facing narration — never pour
              // the raw thinking into the final answer prefix.
              answerPrefix += roundTextIsReasoning ? "" : clean || reply;
              llmMessages.push({ role: "assistant", content: reply });
              const thinkTail = roundReasoning.slice(-2400).trim();
              const forceAct = lengthContinues >= 2;
              llmMessages.push({
                role: "user",
                content: forceAct
                  ? `Your reply hit the provider's token limit ${lengthContinues} times in a row — you are reasoning endlessly and NEVER acting. ` +
                    `STOP planning. Your ONLY acceptable output now: at most ONE short sentence, then the complete \`\`\`tool block for the very next action. ` +
                    (thinkTail
                      ? `Your last reasoning ended at:\n«…${thinkTail}\nExecute THAT next step — do not re-analyze it.`
                      : `Pick the single most obvious next action and execute it.`) +
                    ` If genuinely NO tool is needed to finish, write the final Markdown answer now — but never another plan.`
                  : `Your reply hit the provider's token limit and was cut off mid-way. Continue EXACTLY from where you stopped — ` +
                    `same language and format, no repetition of anything already written, no preamble, do NOT restart your analysis. ` +
                    (roundTextIsReasoning
                      ? `You had produced NO visible output yet — your internal reasoning was cut at:\n«…${thinkTail || "(beginning)"}\nContinue from exactly that point and EMIT the tool call.`
                      : `If a tool call was the thing cut off, re-emit the complete tool block instead.`),
              });
              pushStatus({
                phase: "thinking",
                detail: forceAct ? "token limit again — forcing action" : "continuing — token limit reached",
              });
              continue;
            }

            // Give-up guard: the model refuses while the user asked for an
            // action and rounds remain → correct it and continue the loop.
            if (
              roundsUsed < roundLimit &&
              !stoppedByUser &&
              giveUpRetries < 3 &&
              looksLikeGiveUp(clean || reply, finalUserContent)
            ) {
              giveUpRetries++;
              llmMessages.push({ role: "assistant", content: reply });

              // Deterministic rescue (once per task): when the user's message
              // contains a URL, Miraje runs the right tool ITSELF and hands
              // the model the result — a weak/refusing model can no longer
              // lose the golden "download this" path.
              if (!rescueAttempted) {
                rescueAttempted = true;
                const urls = (finalUserContent.match(/https?:\/\/[^\s<>"')\]]+/g) ?? []).filter(
                  (u) => !/\.(png|jpe?g|gif|svg|ico|css|js|mjs|map)(\?|$)/i.test(u)
                );
                if (urls.length) {
                  const url = urls[0];
                  const toolName = KNOWN_FILE_EXT_RE.test(url.split("?")[0]) ? "download_file" : "webfetch";
                  push("tool", { id: "auto", name: `${toolName} (auto-rescue)`, args: { url } });
                  noteToolStart("auto", `${toolName} (auto-rescue)`, { url });
                  let outcome: ToolOutcome;
                  try {
                    outcome = await runToolCall({ name: toolName, args: { url }, raw: "" });
                  } catch (err) {
                    outcome = { ok: false, summary: "rescue crashed", payload: `Auto-rescue failed: ${err instanceof Error ? err.message : err}` };
                  }
                  roundsUsed++;
                  usedTools = roundsUsed;
                  consecutiveFailures = outcome.ok ? 0 : consecutiveFailures + 1;
                  try {
                    logStep(`${toolName} (auto-rescue)`, outcome.ok, outcome.summary);
                  } catch {
                    /* log is decoration */
                  }
                  noteToolEnd("auto", outcome.ok, outcome.summary);
                  push("tool_result", { id: "auto", ok: outcome.ok, summary: outcome.summary, source: toolName });
                  llmMessages.push({
                    role: "user",
                    content:
                      `AUTO-RESCUE: Miraje executed ${toolName} on ${url} for you (ok=${outcome.ok}). Result:\n${outcome.payload.slice(0, 6000)}\n\n` +
                      `Answer the user in Markdown based on this result — no tool block unless another call is truly necessary.`,
                  });
                  pushReplace(""); // the refusal text is noise — clear the bubble
                  pushStatus({ phase: "thinking", detail: "rescue done — retrying" });
                  continue;
                }
              }

              llmMessages.push({
                role: "user",
                content:
                  `Do not give up and do not ask the user to do it manually — you have the tools to do this yourself. ` +
                  `To save a file: download_file {"url": "...", "referer": "..."} writes into the workspace Downloads folder. ` +
                  `To analyze a page for the real file link: webfetch {"url": "..."}. To run code: create_skill + run_skill or run a workspace skill. ` +
                  `Use the right tool NOW and complete the user's request.`,
              });
              pushReplace(""); // the refusal text is noise — clear the bubble
              pushStatus({ phase: "thinking", detail: "correcting course" });
              continue;
            }

            // FAIL-SAFE — "planning without acting": the model wrote WHAT it
            // would do (sometimes even drafting the tool JSON as prose) but
            // emitted no tool block and the task clearly needs one. A plan is
            // NOT an answer — make it act instead of ending the task with a
            // to-do list (the #1 "it says what to do but does none of it"
            // failure, especially with reasoning models that think too long).
            if (
              toolsEnabled &&
              roundsUsed < roundLimit &&
              !stoppedByUser &&
              actNudges < 3 &&
              looksLikePlanOnly(clean || reply, finalUserContent)
            ) {
              actNudges++;
              // DETERMINISTIC RESCUE first: the plan usually contains the exact
              // tool JSON the model meant to run. Execute the FIRST drafted
              // call ourselves instead of asking it to re-emit — weak models
              // re-plan forever, but a executed call always advances the task.
              const drafted = extractDraftedCalls(reply);
              if (drafted.length) {
                const draft = drafted[0];
                push("tool", { id: `draft${actNudges}`, name: `${draft.name} (from plan)`, args: draft.args });
                noteToolStart(`draft${actNudges}`, `${draft.name} (from plan)`, draft.args);
                let draftOutcome: ToolOutcome;
                try {
                  draftOutcome = await runToolCall(draft);
                } catch (err) {
                  draftOutcome = {
                    ok: false,
                    summary: "drafted call crashed",
                    payload: `Tool failed: ${err instanceof Error ? err.message : String(err)}`,
                  };
                }
                // Same GitHub side effects as the main path (work log, pending
                // files, branch tracking, gates) — a drafted github_* call
                // that gets executed is REAL work and must be counted.
                noteGithubCall(draft.name, draft.args ?? {}, draftOutcome);
                roundsUsed++;
                usedTools = roundsUsed;
                consecutiveFailures = draftOutcome.ok ? 0 : consecutiveFailures + 1;
                try {
                  logStep(`${draft.name} (from plan)`, draftOutcome.ok, draftOutcome.summary);
                  if (draft.plan?.length) setPlan(draft.plan);
                } catch {
                  /* log is decoration */
                }
                noteToolEnd(`draft${actNudges}`, draftOutcome.ok, draftOutcome.summary);
                push("tool_result", { id: `draft${actNudges}`, ok: draftOutcome.ok, summary: draftOutcome.summary, source: draft.name });
                llmMessages.push({ role: "assistant", content: reply });
                llmMessages.push({
                  role: "user",
                  content:
                    `You wrote a PLAN with drafted tool JSON instead of emitting a real \`\`\`tool block — so Miraje executed the first drafted call FOR you.\n` +
                    `TOOL RESULT for ${draft.name} (ok=${draftOutcome.ok}):\n${draftOutcome.payload.slice(0, 9000)}\n\n` +
                    `Continue the SAME way: execute the remaining steps ONE at a time, each as a real \`\`\`tool block ({"name":"…","args":{…}}). ` +
                    `Never draft tool JSON in prose again — a draft executes nothing; only a \`\`\`tool block does.`,
                });
                pushReplace(""); // the plan/tutorial text is noise — clear the bubble
                pushStatus({
                  phase: "thinking",
                  detail: `executed the drafted step (${draft.name}) — continuing`,
                });
                continue;
              }
              llmMessages.push({ role: "assistant", content: reply });
              llmMessages.push({
                role: "user",
                content:
                  `You just described what you WOULD do — but nothing was actually done: no tool was called. A plan is not an answer. ` +
                  `ACT NOW: reply with at most ONE short sentence followed by exactly ONE \`\`\`tool block — the first concrete action ` +
                  `(github_read_file / github_search_code / github_commit_files / webfetch — whatever the task needs). ` +
                  `Do not restate the plan, do not write tool JSON in prose, do not apologize. ` +
                  `Only if the task is genuinely FINISHED (verify first if unsure — github_verify_pr / re-read the file), write the final Markdown answer listing what was COMPLETED with concrete links/IDs (PR #, commit SHA) — not what you "will" do.`,
              });
              pushReplace(""); // the plan text is noise — clear the bubble
              pushStatus({ phase: "thinking", detail: "planned but did not act — making it act" });
              continue;
            }

            /* ---------- GitHub verification gates ----------
             * "Did it actually happen?" — before the task may end, check the
             * run really changed GitHub state (when the user asked for GitHub
             * work). GATE 1: no successful write at all → force execution.
             * GATE 2: a PR was requested but never created/verified → check
             * the repo's open PRs ourselves and hand the list to the model. */
            if (
              toolsEnabled &&
              roundsUsed < roundLimit &&
              !stoppedByUser &&
              verifyGates < MAX_VERIFY_GATES &&
              ghWriteTask &&
              !ghWriteOk
            ) {
              verifyGates++;
              llmMessages.push({ role: "assistant", content: reply });
              llmMessages.push({
                role: "user",
                content:
                  `VERIFICATION FAILED — you were asked to do real work on GitHub, but NOTHING was actually executed this run ` +
                  `(no commit, no branch, no PR: every github_* write failed or was never attempted). Writing instructions or a tutorial for the user is NOT completing the task.\n` +
                  (ghFailures > 0
                    ? `Your earlier github_* calls FAILED — read each error above and fix its cause before retrying (wrong repo name? missing branch? path not found?). ` +
                      `The ONE-CALL way that handles branch + commits + PR for you:\n` +
                      `\`\`\`tool\n{"name":"github_commit_files","args":{"repo":"owner/name","files":[{"path":"src/file.ts","content":"…full new content…"}],"message":"fix: …","pr_title":"…","pr_body":"…"}}\n\`\`\`\n`
                    : `Start NOW with the first real step: \`\`\`tool\n{"name":"github_read_file","args":{"repo":"owner/name","path":"…","start":1,"end":150}}\n\`\`\`\n` +
                      `then push with ${ghWriteRecipe().tool} (ONE call = branch + commits + verified PR; ${ghWriteRecipe().why}).\n`) +
                  `If a tool keeps failing after honestly fixing the cause, use github_guide {} for the exact recipe. Do NOT end this task with a plan — execute it.`,
              });
              pushReplace(""); // the tutorial text is noise — clear the bubble
              pushStatus({ phase: "thinking", detail: "nothing done on GitHub yet — forcing real execution" });
              continue;
            }
            if (
              toolsEnabled &&
              roundsUsed < roundLimit &&
              !stoppedByUser &&
              verifyGates < MAX_VERIFY_GATES &&
              ghPrTask &&
              !ghPrProof &&
              (ghToolTouched || ghWriteTask)
            ) {
              verifyGates++;
              llmMessages.push({ role: "assistant", content: reply });
              // Deterministic check: list the repo's open PRs ourselves so the
              // claim "PR created" is checked against reality, not narration.
              let prList = "";
              let matchingPrs = "";
              const repoArg = ghLastRepo || (finalUserContent.match(/\b([\w.-]+\/[\w.-]+)\b/)?.[1] ?? "");
              // Proof this run produced a PR: a pull-request activity row
              // written DURING this run (the tools record one whenever a PR is
              // created — github_commit_files included).
              if (!ghPrProof) {
                try {
                  const prRow = await db.githubActivity.findFirst({
                    where: { sessionId, kind: "pull_request", createdAt: { gt: ghRunStartedAt } },
                    orderBy: { createdAt: "desc" },
                  });
                  if (prRow) ghPrProof = true;
                } catch {
                  /* proof check is best-effort */
                }
              }
              if (repoArg) {
                push("tool", { id: `verify${verifyGates}`, name: "github_list_prs (auto-verify)", args: { repo: repoArg, state: "open" } });
                noteToolStart(`verify${verifyGates}`, "github_list_prs (auto-verify)", { repo: repoArg, state: "open" });
                let listOutcome: ToolOutcome;
                try {
                  listOutcome = await runToolCall({ name: "github_list_prs", args: { repo: repoArg, state: "open" }, raw: "" });
                } catch (err) {
                  listOutcome = { ok: false, summary: "auto-verify failed", payload: `Verification call failed: ${err instanceof Error ? err.message : String(err)}` };
                }
                noteToolEnd(`verify${verifyGates}`, listOutcome.ok, listOutcome.summary);
                push("tool_result", { id: `verify${verifyGates}`, ok: listOutcome.ok, summary: listOutcome.summary, source: "github_list_prs" });
                prList = listOutcome.payload.slice(0, 5000);
                // ONLY an open PR whose head branch THIS run committed to
                // counts as the task's PR — "some open PR exists in the repo"
                // was the false positive that let tasks end without their own PR.
                if (listOutcome.ok && ghBranchesWritten.size) {
                  const lines = prList.split("\n").filter((l) => {
                    const heads = [l.match(/head:\s*([\w./-]+)/)?.[1] ?? "", l.match(/([\w./-]+)\s*→/)?.[1] ?? ""];
                    return heads.some((h) => h && ghBranchesWritten.has(h));
                  });
                  if (lines.length) {
                    matchingPrs = lines.join("\n");
                    ghPrProof = true; // an open PR really carries this run's work
                  }
                }
              }
              if (ghPrProof) {
                // Verified: let the model finalize with the real PR data.
                llmMessages.push({
                  role: "user",
                  content:
                    `AUTO-VERIFY — GitHub's open pull requests on ${repoArg}:\n${matchingPrs || prList}\n\n` +
                    `The PR the user asked for EXISTS (it carries this task's commits). Write your final Markdown answer now: what was changed, the PR number and link, how to review/merge it. No tool block.`,
                });
                pushStatus({ phase: "thinking", detail: "PR verified on GitHub — finalizing" });
                continue;
              }
              llmMessages.push({
                role: "user",
                content:
                  `VERIFICATION FAILED — a pull request was requested, but none of the repo's open pull requests carries this run's commits${repoArg ? ` on ${repoArg}` : ""}.\n` +
                  (prList
                    ? `The pull requests currently open belong to OTHER work, not this task:\n${prList}\n`
                    : `GitHub currently shows no open pull requests at all.\n`) +
                  `The task's PR was NOT created. Create it NOW — with the work already on a branch, ONE call opens it:\n` +
                  `\`\`\`tool\n{"name":"github_create_pr","args":{"repo":"${repoArg || "owner/name"}","title":"…","head":"<the branch you committed to>"}}\n\`\`\`\n` +
                  `(If nothing was committed yet, push first — ${ghWriteRecipe().tool} (${ghWriteRecipe().why}); the PR opens automatically.)\n` +
                  `Then read the VERIFIED lines it prints and write the final answer with the real PR number and link. Do NOT claim a PR exists that GitHub does not show.`,
              });
              pushStatus({ phase: "thinking", detail: "no PR of this task on GitHub — forcing creation" });
              continue;
            }
            finalAnswer = answerPrefix + (clean || reply);
            break;
          }

          const call: ToolCall = calls[0];

          // The model's declared plan ("plan": [...]) refreshes the live
          // to-do list panel — what it'll do next, updated every round.
          try {
            if (call.plan?.length) setPlan(call.plan);
          } catch {
            /* plan merge is decoration — never fail the round */
          }

          // ALT-FORMAT bubble cleanup: a ```json tool draft (gpt-oss style) was
          // streamed to the user's screen before it was recognized as a tool
          // call — strip the raw JSON now so only the narration stays visible.
          if (clean && reply && clientBubble.endsWith(reply)) {
            const prefix = clientBubble.slice(0, clientBubble.length - reply.length);
            pushReplace((prefix + clean).trim());
          }

          push("tool", { id: `${roundsUsed}`, name: call.name, args: call.args });
          noteToolStart(`${roundsUsed}`, call.name, call.args);
          llmMessages.push({ role: "assistant", content: reply });

          // Web-page tools: start the browser screenshot BEFORE the fetch —
          // it renders in parallel with the tool, so a slow page, not the
          // screenshot, sets the pace (a capture never blocks a task).
          const normCallName = call.name.toLowerCase().replace(/[\s-]+/g, "_");
          const webUrl =
            WEB_PAGE_TOOLS.has(normCallName) && typeof call.args?.url === "string" && /^https?:\/\//i.test(call.args.url)
              ? (call.args.url as string)
              : "";
          const shotPromise = webUrl ? captureScreenshot(webUrl).catch(() => null) : null;

          let outcome: ToolOutcome;
          try {
            outcome = await runToolCall(call);
          } catch (err) {
            outcome = {
              ok: false,
              summary: "tool crashed",
              payload: `Tool failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          // ---- GitHub side effects: work log, pending-file recovery, branch
          // tracking and gate bookkeeping (shared with the drafted-step path).
          noteGithubCall(call.name, call.args ?? {}, outcome);
          // Repo map on the FIRST github call of a run whose repo was unknown
          // when the run started ("fix my repo" without a name): the map +
          // heavy-repo budgets join the context now, for THIS run.
          if (!ghMapContext && (ghWriteTask || ghPrTask || ghPrProof) && /^github_/i.test(call.name) && ghLastRepo) {
            try {
              const prep = await prepareRepoContext(sessionId, finalUserContent || "");
              if (prep.mapContext) {
                ghMapContext = prep.mapContext;
                ghHeavy = prep.heft?.heavy ?? false;
                ghMapFiles = prep.heft?.files ?? 0;
                llmMessages.splice(baseLen, 0, { role: "system", content: prep.mapContext });
                baseLen++;
                pushStatus({ phase: "thinking", detail: `repo map ready — ${ghMapFiles} files${ghHeavy ? " (heavy-repo mode)" : ""}` });
              }
            } catch {
              /* the map is an accelerator, never a blocker */
            }
          }
          // ---- live activity cards: pages read (with a screenshot), code
          // written, GitHub operations — the visible "what it's doing" trail.
          try {
            for (const card of buildActivityCards(call, outcome, roundsUsed)) {
              if (card.kind !== "web") {
                emitActivity(card);
                continue;
              }
              if (shotPromise) {
                // Give the parallel screenshot a short grace window, then let
                // the card through — if the capture lands later (the run is
                // still streaming), the card is re-emitted with the shot.
                const shot = await Promise.race([shotPromise, sleepMs(2600)]);
                if (typeof shot === "string") card.screenshotUrl = shot;
                card.shotDone = true;
                emitActivity(card);
                if (typeof shot !== "string") {
                  void shotPromise.then((late) => {
                    if (typeof late === "string") {
                      card.screenshotUrl = late;
                      card.shotDone = true;
                      emitActivity({ ...card, at: Date.now() });
                    }
                  });
                }
              } else {
                card.shotDone = true;
                emitActivity(card);
              }
            }
          } catch {
            /* activity cards are decoration — never fail the round */
          }
          roundsUsed++;
          usedTools = roundsUsed;
          consecutiveFailures = outcome.ok ? 0 : consecutiveFailures + 1;
          // The executed action lands in the task log (what it DID).
          try {
            logStep(call.name, outcome.ok, outcome.summary);
          } catch {
            /* log is decoration */
          }
          if (outcome.ok) {
            // A successful tool round re-arms the recovery budgets: cuts in
            // EARLIER rounds must not exhaust the shared continues of a long
            // multi-step task (that was the "stops for no reason" bug — the
            // loop silently gave up after 2 lifetime token-limit cuts).
            lengthContinues = 0;
            truncRetries = 0;
          }
          noteToolEnd(`${roundsUsed - 1}`, outcome.ok, outcome.summary);
          runSnap.lastToolName = call.name;
          runSnap.lastToolOk = outcome.ok;
          runSnap.updatedAt = Date.now();
          if (outcome.sources?.length) {
            collectedSources.push(
              ...outcome.sources
                .filter((s) => s.url && !collectedSources.some((c) => c.url === s.url))
                .slice(0, 6)
                .map((s) => ({ ...s, kind: "web" as const }))
            );
            push("sources", { results: outcome.sources });
          }
          push("tool_result", {
            id: `${roundsUsed - 1}`,
            ok: outcome.ok,
            summary: outcome.summary,
            source: call.name,
          });

          // Code-reading tools carry a larger payload back to the model (see
          // GH_BIG_PAYLOAD_TOOLS): being unable to see a full big file is what
          // made heavy-repo commits impossible. Everything else stays 9k so
          // noisy results don't bloat the context.
          const ghCanon = canonicalToolName(call.name);
          const caps = readCapsForBudget(contextBudgetChars, plan.readScale);
          const payloadCap = GH_BIG_PAYLOAD_TOOLS.has(ghCanon) ? caps.big : caps.std;
          const capNotice = outcome.payload.length > payloadCap ? `\n[RESULT TRUNCATED to ${Math.round(payloadCap / 1000)}k chars — ask for a narrower range (github_read_file start/end) or fewer files]` : "";
          llmMessages.push({
            role: "user",
            content:
              `TOOL RESULT for ${call.name} (ok=${outcome.ok}):\n${outcome.payload.slice(0, payloadCap)}${capNotice}\n\n` +
              `Continue. If you now have everything needed, write your final answer in Markdown — no tool block unless another call is truly necessary. ` +
              `If the result is an error, fix the cause and retry rather than giving up (rounds used: ${roundsUsed}/${plan.unlimited ? "∞" : roundLimit}).` +
              (consecutiveFailures >= 2 ? `\n\n${ghFailures >= 2 ? GH_STUCK_NUDGE : STUCK_NUDGE}` : "") +
              // READING BUDGET — the "reads forever, never commits" course
              // correction: a GitHub WRITE task that spent its read budget with
              // zero writes is steered to github_commit_files NOW.
              (() => {
                if (
                  !toolsEnabled ||
                  !ghWriteTask ||
                  ghWriteOk ||
                  (ghReadCalls < ghReadBudget && ghReadChars < ghReadCharsBudget) ||
                  ghReadNudges >= 2 ||
                  ceilingAnnounced
                ) {
                  return "";
                }
                ghReadNudges++;
                pushStatus({ phase: "thinking", detail: "reading budget spent — forcing the write phase" });
                return (
                  `\n\nCOURSE CORRECTION: you have made ${ghReadCalls} GitHub READ calls (${Math.round(ghReadChars / 1000)}k chars) and ZERO writes — this task requires REAL changes (commit / PR), and reading more will not make them. ` +
                  `STOP reading NOW. Your next call MUST be ${ghWriteRecipe().tool} (${ghWriteRecipe().why}):\n` +
                  "```tool\n" + ghWriteRecipe().json + "\n```\n" +
                  `ONE call = branch + commits + verified PR. You already have enough context from the reads above — send the change now (${ghBigReads ? "a few exact lines per edit, copied from the ranges you read" : "the complete new file"}).`
                );
              })(),
          });
          pushStatus({ phase: "thinking", detail: `step ${roundsUsed + 1}` });
        }

        if (isChatStopRequested(sessionId)) stoppedByUser = true;

        // FAIL-SAFE — the client vanished mid-run (tab closed / connection
        // dropped): the task is NOT lost — the AgentRun row keeps the full
        // transcript + to-do list (status "stopped") and "Continue task"
        // resumes it. Do NOT persist a placeholder answer nobody will read
        // (and skip the learning pass — the exchange never completed).
        if (clientAbandoned) {
          finishRun("stopped", "client disconnected");
          if ((ghWriteTask || ghPrTask) && ghWriteOk && !ghPrProof) {
            let repoHint = "";
            try {
              repoHint = ghLastRepo ? normalizeRepoRef(ghLastRepo) : "";
            } catch {
              repoHint = "";
            }
            void autoOpenPrsForBranches(sessionId, [...ghBranchesWritten], repoHint, "the browser tab was closed before the pull request existed").catch(() => {});
          }
          clearChatStop(sessionId);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
          return;
        }
        if (stoppedByUser && !finalAnswer.trim()) {
          finalAnswer = clientBubble.trim() || "*(Stopped by user before completion.)*";
        } else if (stoppedByUser && finalAnswer.trim() && !clientBubble.trim()) {
          // Stopped before anything streamed — show it immediately.
          pushReplace(finalAnswer);
        } else if (stoppedByUser && finalAnswer !== clientBubble) {
          pushDelta(finalAnswer.slice(clientBubble.length));
        }

        if (!finalAnswer) finalAnswer = "I could not produce a final answer — please try again.";

        // Task-state bookkeeping: a completed run closes its AgentRun row;
        // interrupted ones keep status error/stopped WITH the transcript so
        // "Continue task" can resume with full knowledge of what was done.
        finishRun(stoppedByUser ? "stopped" : "done");

        // A finished run has no "active" step anymore — downgrade leftovers to
        // pending so the panel honestly shows what remains undone (the spinner
        // would suggest work that is no longer running).
        let stepsTouched = false;
        for (const s of taskSteps) {
          if (s.kind === "todo" && s.status === "active") {
            s.status = "pending";
            stepsTouched = true;
          }
        }
        if (stepsTouched) emitSteps();

        // The full process trace rides WITH the persisted answer, so the
        // thinking box / tool steps / search phases survive chat switches,
        // reloads and come back with the message forever.
        // Activity cards: unresolved "live" drafts (a streamed file write whose
        // call never executed) are dropped — only what actually happened stays.
        const persistedActivities = traceActivities.filter((c) => c.status !== "live");
        const trace: AgentTrace = {
          startedAt: runStartedAt,
          durationMs: Date.now() - runStartedAt,
          rounds: roundsUsed,
          stopped: stoppedByUser,
          phases: tracePhases,
          tools: traceTools,
          reasoning: reasoningAccum.slice(0, TRACE_REASONING_CAP),
          skills: skillMatches.length ? skillMatches : undefined,
          activities: persistedActivities.length ? persistedActivities : undefined,
          steps: taskSteps.length ? taskSteps.slice(0, 120) : undefined,
        };
        const traceJson = JSON.stringify(trace);

        const saved = await db.message.create({
          data: {
            sessionId,
            role: "assistant",
            content: finalAnswer,
            model: profile,
            sources: JSON.stringify(collectedSources.slice(0, 40)),
            trace: traceJson,
          },
        });

        // Exact reconciliation: whatever the live bubble accumulated during
        // the round (narration segments), the persisted answer replaces it.
        if (clientBubble !== finalAnswer) pushReplace(finalAnswer);

        await db.chatSession.update({ where: { id: sessionId }, data: { updatedAt: new Date() } });
        push("done", {
          messageId: saved.id,
          userMessageId: userMessage?.id ?? null,
          content: finalAnswer,
          model: profile,
          toolsUsed: usedTools,
          sources: collectedSources.slice(0, 40),
          trace: traceJson,
        });

        // Passive learning (fire-and-forget, never blocks the response).
        // Failed/stuck tasks are exactly when Miraje should learn a new skill,
        // so the verdict prompt gets an explicit failure hint.
        if (!regenerate && finalUserContent) {
          const taskFailed = stoppedByUser || budgetExhausted;
          void learnFromExchange(finalUserContent, finalAnswer, { failed: taskFailed }).catch(() => {});
        }
        // "Assign to Miraje" bookkeeping: the issue's task row gets its final
        // status + the pull request the run opened (GitHub → Issues tab).
        void finishIssueTasksForSession(sessionId, stoppedByUser ? "stopped" : "done").catch(() => {});
        // Recovery: a GitHub write task that ended with NOTHING on GitHub
        // usually left its code in the chat ("here is the fixed file: …").
        // Park those code blocks as drafts so the manual-PR card can land
        // them instead of saying "no GitHub work".
        if ((ghWriteTask || ghPrTask) && !ghWriteOk) {
          let repoHint = "";
          try {
            repoHint = ghLastRepo ? normalizeRepoRef(ghLastRepo) : "";
          } catch {
            repoHint = "";
          }
          void parkChatDraftedFiles(sessionId, repoHint).catch(() => {});
        }
        // Commits landed but the run ended before a pull request existed
        // (write_file / create_branch flows, a wrap-up, a ceiling) — the PR
        // must not be missing: open it now, deterministically.
        if ((ghWriteTask || ghPrTask) && ghWriteOk && !ghPrProof && ghBranchesWritten.size) {
          let repoHint = "";
          try {
            repoHint = ghLastRepo ? normalizeRepoRef(ghLastRepo) : "";
          } catch {
            repoHint = "";
          }
          void autoOpenPrsForBranches(sessionId, [...ghBranchesWritten], repoHint, "the task ended before it opened the pull request").catch(() => {});
        }
      } catch (err) {
        // FAIL-SAFE — the run died (persistent provider failure, bug…):
        // persist its transcript as an interrupted task so the "Continue
        // task" button can resume it WITH the model knowing what it did.
        const errMsg = err instanceof Error ? err.message : "Generation failed";
        try {
          finishRunStatus?.("error", errMsg);
        } catch {
          /* best-effort */
        }
        // GitHub work must not vanish with the run: open the missing PR for
        // committed branches and leave a [RUN INTERRUPTED] log (what was
        // done + the next steps) — deterministic, no LLM needed.
        try {
          const lastUser = await db.message.findFirst({ where: { sessionId, role: "user" }, orderBy: { createdAt: "desc" } });
          const taskText = lastUser?.content ?? "";
          if (isGithubWriteTask(taskText) || isGithubPrTask(taskText)) {
            const recovered = await recoverInterruptedGithubWork(sessionId, errMsg);
            void recovered;
          }
        } catch {
          /* recovery is best-effort */
        }
        void finishIssueTasksForSession(sessionId, "failed", errMsg).catch(() => {});
        push("error", { message: errMsg });
      } finally {
        clearChatStop(sessionId);
        clearUsageContext();
        // Release the server-side run slot — a leaked slot would 409 every
        // future send on this session until a container restart (the "chat
        // won't send anymore" failure mode).
        unregisterRun(sessionId);
        try {
          flushPending(); // never lose the last coalesced tokens
        } catch {
          /* client gone — nothing to flush to */
        }
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
    })();
  } catch (err) {
    // The pre-stream section threw (message persistence, provider settings,
    // retrieval…): the run slot must not leak — a leaked slot would make
    // every future send on this session 409 until a container restart.
    unregisterRun(sessionId);
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : "Generation failed" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}
