import { AsyncLocalStorage } from "node:async_hooks";
import {
  modelStreamEventToJson,
  type InMemoryTraceSink,
  type JsonObject,
  type ModelStreamEvent,
  type RunOutput,
  type ToolResult,
  type TraceEvent,
} from "@omega/core";
import type { ChatActiveTurnActivity } from "../chat/active-turn-activity.js";
import { isTransientChatError, isTransientChatErrorForRetryWindow, retryDelayMs } from "../chat/retry-policy.js";
import { TurnRetryWindowExpiredError } from "../chat/tui/turn-retry.js";
import {
  handleStreamRender,
  renderToolResultCard,
  toolCallRecordsFromModelStreamEvent,
} from "../chat/stream-records.js";
import type { ChatCommandIo, ChatToolCallRecord } from "../chat/types.js";
import { contentToText, writeOut } from "../chat/utils.js";

export interface ChatCommandTurnRuntimeHooks {
  readonly signal: AbortSignal;
  readonly onTraceEvent: (event: TraceEvent) => void;
  readonly onModelStreamEvent: (event: ModelStreamEvent, context?: { readonly runId: string; readonly turn?: number; readonly ns?: readonly string[]; readonly streaming?: boolean; readonly provisional?: boolean }) => void;
  readonly onToolResult: (result: ToolResult) => void;
}

/** Observe existing trace boundaries without publishing any draft/diagnostic content. The async
 * scope isolates concurrent runs; the first run.started pins the foreground run, not its members.
 * The original sink still owns storage and reads, and observer failures never fail execution.
 */
export function createChatCommandTurnTrace(sink: Pick<InMemoryTraceSink, "record" | "list">, summariesOnly = false) {
  const scope = new AsyncLocalStorage<{
    observe: (event: TraceEvent) => void;
    runId?: string;
    active: boolean;
  }>();
  return {
    async record(event: TraceEvent): Promise<void> {
      // Private trace detail is keyed by the original object. Do not retain it in chat history.
      await sink.record(summariesOnly ? { ...event } : event);
      const current = scope.getStore();
      if (current === undefined || !current.active) return;
      if (current.runId === undefined && event.kind === "run.started") current.runId = event.runId;
      if (event.runId !== current.runId) return;
      try { current.observe(event); } catch { /* Presentation is not an execution boundary. */ }
    },
    list: (traceId?: string) => sink.list(traceId),
    async run<T>(observe: (event: TraceEvent) => void, operation: () => Promise<T>): Promise<T> {
      const current = { observe, active: true };
      return scope.run(current, async () => {
        try { return await operation(); }
        finally { current.active = false; }
      });
    },
  };
}

export interface ChatCommandTurnRuntimeInput {
  readonly run: (hooks: ChatCommandTurnRuntimeHooks) => Promise<RunOutput>;
  readonly controller: AbortController;
  readonly activity: ChatActiveTurnActivity;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly eventStream?: Pick<ReturnType<typeof import("../event-stream.js").createEventStream>, "beginAttempt" | "trace" | "model" | "close">;
  /** Keep masked tool-call arguments on the turn record (default true). */
  readonly recordToolArguments?: boolean;
  readonly turnRich: boolean;
  readonly turnLiveStream: boolean;
  readonly verboseTools: boolean;
  readonly maxRetries: number;
  /** Opt-in post-budget window for trace-free transient provider failures. */
  readonly retryWindowMs?: number;
  /** Injectable clock for deterministic retry-window fixtures. */
  now?(): number;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface ChatCommandTurnRuntimeResult {
  readonly attempt: number;
  readonly events: readonly JsonObject[];
  readonly toolCalls: readonly ChatToolCallRecord[];
  /** Raw results observed at the tool boundary, retained for failed-turn recovery. */
  readonly toolResults: readonly ToolResult[];
  /** Streamed text the run did not withdraw: what a record or a saved turn may repeat. */
  readonly streamed: string;
  /** Every streamed delta, withdrawn text included: what line mode has already printed. */
  readonly shown: string;
  /**
   * The last completed reply with text that the run did not withdraw. When the run finished, only one
   * that no withdrawal followed: an earlier reply must not take the place of `output`.
   */
  readonly completedContent: string;
  readonly output?: RunOutput;
  readonly runError?: unknown;
}

export async function runChatCommandTurnRuntime(
  input: ChatCommandTurnRuntimeInput,
): Promise<ChatCommandTurnRuntimeResult> {
  const events: JsonObject[] = [];
  const toolCalls: ChatToolCallRecord[] = [];
  const toolResults: ToolResult[] = [];
  const turnText = new ChatTurnText();
  let shown = "";
  let output: RunOutput | undefined;
  let runError: unknown;
  let attempt = 0;
  let retryWindowStartedAt: number | undefined;
  const now = input.now ?? Date.now;
  const retryWindowMs = Math.max(0, input.retryWindowMs ?? 0);

  // Tool results are not attempt data: they record tools that really ran, so they outlive a retry.
  const clearAttemptRecord = (): void => {
    events.length = 0;
    toolCalls.length = 0;
    turnText.clear();
    shown = "";
    output = undefined;
  };

  while (true) {
    attempt += 1;
    clearAttemptRecord();
    // Keep every result observed before the terminal failure, including results from retry attempts.
    // The final successful RunOutput remains the authoritative success receipt.
    if (attempt === 1) toolResults.length = 0;
    runError = undefined;

    // The caller painted waiting first. A held stream supplies no started event until release,
    // so start the live clock at the run boundary instead. Later live/held started is a no-op.
    let modelActivityActive = !input.json;
    let presentedTextInModelCall = false;
    let repairTurn: number | undefined;
    let foregroundRunId: string | undefined;
    if (!input.json) input.activity.set({ phase: "thinking", attempt });

    let activeAttempt = true;
    input.eventStream?.beginAttempt(attempt);
    try {
      output = await input.run({
        signal: input.controller.signal,
        onTraceEvent: (event) => {
          if (!activeAttempt) return;
          if (input.eventStream !== undefined) {
            if (event.kind === "run.started") foregroundRunId ??= event.runId;
            input.eventStream.trace(event);
          }
          if (input.json || input.controller.signal.aborted) return;
          if (event.kind === "model.adversarial_verify.refuted") {
            // A missing judgement is not an objection, and exhaustion starts no repair.
            repairTurn = event.data.exhausted === false && event.data.unavailableCapability === undefined &&
              typeof event.data.turn === "number" ? event.data.turn : undefined;
          } else if (event.kind === "model.requested") {
            if (repairTurn !== undefined && typeof event.data.turn === "number" && event.data.turn > repairTurn) {
              input.activity.stop();
              writeOut(input.io, "  Check objected; starting a repair round.\n");
              repairTurn = undefined;
            }
            presentedTextInModelCall = false;
            modelActivityActive = true;
            input.activity.set({ phase: "thinking", attempt, detail: "generating" });
          } else if (event.kind === "model.responded" && event.data.hasToolCalls === false && !presentedTextInModelCall) {
            // There is no verifier-start trace event. This includes checking and other post-model
            // work; do not infer "verifying" from model.responded or from a held stream's silence.
            modelActivityActive = true;
            input.activity.set({ phase: "thinking", attempt, detail: "working" });
          }
        },
        onModelStreamEvent: (event, context) => {
          if (!activeAttempt || input.controller.signal.aborted) {
            return;
          }
          if (input.eventStream !== undefined) {
            // Core also delivers generate() as synthetic started/delta/completed callbacks.
            // Forward released completion boundaries, but not synthetic deltas as live text.
            if (!context || context.runId !== foregroundRunId || context.provisional === true) return;
            if ((event.kind === "model.stream.delta" && context.streaming === true) ||
                event.kind === "model.stream.completed" || event.kind === "model.stream.retracted") {
              input.eventStream.model(event);
            }
          }
          const eventText = event.kind === "model.stream.completed"
            ? contentToText(event.response?.content)
            : event.kind === "model.stream.delta" && event.content !== undefined ? contentToText(event.content) : "";
          turnText.observe(event, eventText, context);
          // An event stream tells its reader what was withdrawn, so that text is no longer shown.
          if (event.kind === "model.stream.retracted" && input.eventStream !== undefined) shown = turnText.streamed;
          if (event.kind === "model.stream.completed" && eventText.length > 0) presentedTextInModelCall = true;
          if (event.kind === "model.stream.started") {
            if (input.json) {
              if (input.eventStream === undefined) events.push(modelStreamEventToJson(event));
              return;
            }
            if (!modelActivityActive) {
              modelActivityActive = true;
              input.activity.set({ phase: "thinking", attempt });
            }
            return;
          }
          if (event.kind === "model.stream.delta" && eventText.length > 0) {
            presentedTextInModelCall = true;
          }
          const streamToolCalls = toolCallRecordsFromModelStreamEvent(event, { recordArguments: input.recordToolArguments !== false });
          const completedWithOnlyToolCalls = event.kind === "model.stream.completed" &&
            streamToolCalls.length > 0 &&
            eventText.length === 0;
          if (!input.json && !completedWithOnlyToolCalls) {
            modelActivityActive = false;
            input.activity.stop();
          }
          const newStreamToolCalls = streamToolCalls.filter((record) =>
            !toolCalls.some((existing) => existing.id === record.id)
          );
          for (const record of newStreamToolCalls) {
            if (!toolCalls.some((existing) => existing.id === record.id)) {
              toolCalls.push(record);
            }
          }
          if (input.json) {
            if (input.eventStream === undefined) events.push(modelStreamEventToJson(event));
            if (event.kind === "model.stream.delta") shown += eventText;
            return;
          }
          handleStreamRender(event, input.io, (text) => {
            shown += text;
          }, input.turnRich, input.turnLiveStream);
          if (event.kind === "model.stream.retracted") {
            // A held rejection retracts before the repair request is assembled. Keep a neutral
            // clock running during that gap, without treating the withdrawn draft as live text.
            modelActivityActive = true;
            input.activity.set({ phase: "thinking", attempt, detail: "working" });
          }
          if (event.kind === "model.stream.tool_call" || (completedWithOnlyToolCalls && newStreamToolCalls.length > 0)) {
            modelActivityActive = false;
            const latestTool = newStreamToolCalls.at(-1) ?? streamToolCalls.at(-1);
            input.activity.set({
              phase: "tool",
              toolName: latestTool?.name ?? "tool",
              toolIndex: toolCalls.length,
              toolCount: toolCalls.length,
            });
          }
        },
        onToolResult: (result) => {
          if (!activeAttempt) {
            return;
          }
          toolResults.push(result);
          if (input.controller.signal.aborted) {
            return;
          }
          if (!input.json) {
            modelActivityActive = false;
            input.activity.stop();
            writeOut(input.io, renderToolResultCard(result, { verbose: input.verboseTools }));
            input.activity.set({
              phase: "composing",
              toolCount: toolCalls.length,
            });
          }
        },
      });
    } catch (error) {
      runError = error;
    } finally {
      // Each retry is a fresh runtime run; keep the logical stream, not the old detail subscription.
      activeAttempt = false;
      input.eventStream?.close();
    }

    if (input.controller.signal.aborted) {
      break;
    }
    const transientFailure = runError !== undefined && isTransientChatError(runError);
    const retryWindowFailure = runError !== undefined && isTransientChatErrorForRetryWindow(runError);
    const traceFreeFailure = shown.length === 0 && turnText.completed.length === 0 && toolCalls.length === 0;
    const withinNormalBudget = transientFailure && attempt <= input.maxRetries;
    const withinRetryWindow = retryWindowFailure
      && traceFreeFailure
      && retryWindowMs > 0
      && input.maxRetries > 0
      && (attempt > input.maxRetries || !transientFailure);
    if (withinNormalBudget || withinRetryWindow) {
      input.activity.stop();
      const detail = cutForDisplay(maskCaughtErrorText(runError, runError instanceof Error ? runError.message : String(runError)), 60);
      let delayMs = retryDelayMs(attempt);
      let windowRemainingMs: number | undefined;
      if (withinRetryWindow) {
        const failedAt = now();
        retryWindowStartedAt ??= failedAt;
        const elapsedMs = Math.max(0, failedAt - retryWindowStartedAt);
        windowRemainingMs = retryWindowMs - elapsedMs;
        if (windowRemainingMs <= 0) {
          runError = new TurnRetryWindowExpiredError(elapsedMs, runError);
          break;
        }
        delayMs = Math.min(delayMs, windowRemainingMs);
      }
      if (!input.json) {
        const progress = windowRemainingMs === undefined ? `${attempt}/${input.maxRetries}` : `${attempt}`;
        const countdown = windowRemainingMs === undefined ? "" : ` (${(windowRemainingMs / 1000).toFixed(1)}s left)`;
        writeOut(input.io, `\n  ↻ transient error (${detail}); retrying ${progress}${countdown}…\n  `);
      }
      input.activity.set({
        phase: "retrying",
        attempt: attempt + 1,
        detail,
      });
      await input.sleep(delayMs);
      if (input.controller.signal.aborted) {
        // Stop without another attempt. A legacy turn record still drops the failed attempt's data.
        if (input.eventStream === undefined) clearAttemptRecord();
        break;
      }
      if (withinRetryWindow && retryWindowStartedAt !== undefined) {
        const elapsedMs = Math.max(0, now() - retryWindowStartedAt);
        if (elapsedMs >= retryWindowMs) {
          runError = new TurnRetryWindowExpiredError(elapsedMs, runError);
          break;
        }
      }
      input.activity.set({
        phase: "waiting",
        attempt: attempt + 1,
      });
      continue;
    }
    break;
  }

  return {
    attempt,
    events,
    toolCalls,
    toolResults,
    streamed: turnText.streamed,
    shown,
    completedContent: output === undefined ? turnText.completed : turnText.answer,
    ...(output !== undefined ? { output } : {}),
    ...(runError !== undefined ? { runError } : {}),
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "../display-cut.js";
import { ChatTurnText } from "./turn-text.js";
