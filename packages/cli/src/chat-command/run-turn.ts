import { AsyncLocalStorage } from "node:async_hooks";
import {
  isModelStreamInterruptedError,
  isModelTransportRetriesExhausted,
  modelStreamEventToJson,
  type InMemoryTraceSink,
  type JsonObject,
  type ModelStreamEvent,
  type RunOutput,
  type ToolResult,
  type TraceEvent,
} from "@omega/core";
import type { ChatActiveTurnActivity } from "../chat/active-turn-activity.js";
import { isTransientChatError, retryDelayMs } from "../chat/retry-policy.js";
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
  readonly onModelStreamEvent: (event: ModelStreamEvent, context?: { readonly runId: string; readonly streaming?: boolean; readonly provisional?: boolean }) => void;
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
  readonly sleep: (ms: number) => Promise<void>;
  /** Invoked at the start of each attempt (1-based), including auto-retries. */
  readonly onAttemptStart?: (attempt: number) => void;
}

export interface ChatCommandTurnRuntimeResult {
  readonly attempt: number;
  readonly events: readonly JsonObject[];
  readonly toolCalls: readonly ChatToolCallRecord[];
  /** Raw results observed at the tool boundary, retained for failed-turn recovery. */
  readonly toolResults: readonly ToolResult[];
  readonly streamed: string;
  readonly completedContent: string;
  readonly output?: RunOutput;
  readonly runError?: unknown;
}

export type IncompleteTurnRetryReason = "empty_output" | "truncated_stream";

const ABNORMAL_STREAM_FINISH_REASONS = new Set([
  "error",
  "abort",
  "aborted",
  "cancelled",
  "canceled",
  "interrupted",
]);

function extractFinishReasons(raw: unknown): { readonly present: boolean; readonly reasons: readonly string[]; readonly streamProvider?: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { present: false, reasons: [] };
  }
  const obj = raw as Record<string, unknown>;
  const streamProvider = typeof obj.provider === "string" ? obj.provider : undefined;
  if (Array.isArray(obj.finishReasons)) {
    const reasons = obj.finishReasons.filter((r): r is string => typeof r === "string" && r.trim().length > 0);
    return { present: true, reasons, ...(streamProvider !== undefined ? { streamProvider } : {}) };
  }
  if (typeof obj.stop_reason === "string" && obj.stop_reason.trim().length > 0) {
    return { present: true, reasons: [obj.stop_reason], ...(streamProvider !== undefined ? { streamProvider } : {}) };
  }
  if (obj.stop_reason === null) {
    return { present: true, reasons: [], ...(streamProvider !== undefined ? { streamProvider } : {}) };
  }
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const reasons: string[] = [];
    let sawField = false;
    for (const choice of obj.choices) {
      if (choice !== null && typeof choice === "object" && !Array.isArray(choice) && "finish_reason" in choice) {
        sawField = true;
        const fr = (choice as Record<string, unknown>).finish_reason;
        if (typeof fr === "string" && fr.trim().length > 0) reasons.push(fr);
      }
    }
    if (sawField) {
      return { present: true, reasons, ...(streamProvider !== undefined ? { streamProvider } : {}) };
    }
  }
  return { present: false, reasons: [], ...(streamProvider !== undefined ? { streamProvider } : {}) };
}

/**
 * Detect a model turn that completed with empty output (e.g. `outputTokens === 0`, zero text,
 * zero tool calls) OR a truncated/prematurely-terminated SSE stream (missing/`null`/error/aborted
 * `finish_reason` with zero tool calls) so `runChatCommandTurnRuntime` can automatically retry it
 * instead of exiting `status="completed"`.
 */
export function detectIncompleteTurnRetryReason(input: {
  readonly output: RunOutput | undefined;
  readonly completedContent: string;
  readonly streamed: string;
  readonly toolCalls: readonly ChatToolCallRecord[];
  readonly lastCompletedRaw?: unknown;
}): IncompleteTurnRetryReason | undefined {
  const { output } = input;
  if (output === undefined) return undefined;
  if (input.toolCalls.length > 0 || (output.toolResults?.length ?? 0) > 0) return undefined;
  if (output.decline !== undefined || output.handoff !== undefined) return undefined;

  const text = contentToText(output.content).trim();
  const completed = input.completedContent.trim();
  const streamed = input.streamed.trim();
  if (text.length === 0 && completed.length === 0 && streamed.length === 0) {
    return "empty_output";
  }

  const rawInfo = extractFinishReasons(input.lastCompletedRaw);
  if (rawInfo.present) {
    if (rawInfo.reasons.some((r) => ABNORMAL_STREAM_FINISH_REASONS.has(r.trim().toLowerCase()))) {
      return "truncated_stream";
    }
    if (
      rawInfo.reasons.length === 0 &&
      (rawInfo.streamProvider === "chat-completions" || rawInfo.streamProvider === "anthropic")
    ) {
      return "truncated_stream";
    }
  }
  return undefined;
}

export async function runChatCommandTurnRuntime(
  input: ChatCommandTurnRuntimeInput,
): Promise<ChatCommandTurnRuntimeResult> {
  const events: JsonObject[] = [];
  const toolCalls: ChatToolCallRecord[] = [];
  const toolResults: ToolResult[] = [];
  let streamed = "";
  let completedContent = "";
  let output: RunOutput | undefined;
  let runError: unknown;
  let attempt = 0;

  while (true) {
    attempt += 1;
    events.length = 0;
    toolCalls.length = 0;
    // Keep every result observed before the terminal failure, including results from retry attempts.
    // The final successful RunOutput remains the authoritative success receipt.
    if (attempt === 1) toolResults.length = 0;
    streamed = "";
    completedContent = "";
    runError = undefined;
    output = undefined;
    let lastCompletedRaw: unknown;

    // The caller painted waiting first. A held stream supplies no started event until release,
    // so start the live clock at the run boundary instead. Later live/held started is a no-op.
    let modelActivityActive = !input.json;
    let presentedTextInModelCall = false;
    let repairTurn: number | undefined;
    let foregroundRunId: string | undefined;
    if (!input.json) input.activity.set({ phase: "thinking", attempt });

    let activeAttempt = true;
    input.onAttemptStart?.(attempt);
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
            if (event.kind === "model.stream.retracted") {
              streamed = "";
              completedContent = "";
            }
          }
          if (event.kind === "model.stream.completed") {
            if (event.response?.raw !== undefined) {
              lastCompletedRaw = event.response.raw;
            }
            const completedText = contentToText(event.response?.content);
            if (completedText.length > 0) {
              completedContent = completedText;
              presentedTextInModelCall = true;
            }
          }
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
          if (event.kind === "model.stream.delta" && contentToText(event.content).length > 0) {
            presentedTextInModelCall = true;
          }
          const streamToolCalls = toolCallRecordsFromModelStreamEvent(event, { recordArguments: input.recordToolArguments !== false });
          const completedWithOnlyToolCalls = event.kind === "model.stream.completed" &&
            streamToolCalls.length > 0 &&
            contentToText(event.response?.content).length === 0;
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
            if (event.kind === "model.stream.delta" && event.content !== undefined) {
              streamed += contentToText(event.content);
            }
            return;
          }
          handleStreamRender(event, input.io, (text) => {
            streamed += text;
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
    const retryableStreamInterruption =
      runError !== undefined &&
      isModelStreamInterruptedError(runError) &&
      !isModelTransportRetriesExhausted(runError) &&
      toolCalls.length === 0 &&
      toolResults.length === 0;
    if (runError !== undefined && attempt <= input.maxRetries && (isTransientChatError(runError) || retryableStreamInterruption)) {
      input.activity.stop();
      const detail = cutForDisplay(maskCaughtErrorText(runError, runError instanceof Error ? runError.message : String(runError)), 60);
      if (!input.json) {
        writeOut(input.io, `\n  ↻ transient error (${detail}); retrying ${attempt}/${input.maxRetries}…\n  `);
      }
      input.activity.set({
        phase: "retrying",
        attempt: attempt + 1,
        detail,
      });
      await input.sleep(retryDelayMs(attempt));
      // Legacy turn records clear failed-attempt data at the next loop boundary.
      if (input.eventStream !== undefined && input.controller.signal.aborted) break;
      input.activity.set({
        phase: "waiting",
        attempt: attempt + 1,
      });
      continue;
    }
    const incompleteReason = runError === undefined
      ? detectIncompleteTurnRetryReason({ output, completedContent, streamed, toolCalls, lastCompletedRaw })
      : undefined;
    if (incompleteReason !== undefined && attempt <= input.maxRetries) {
      input.activity.stop();
      const detail = incompleteReason === "empty_output" ? "empty model output" : "truncated model stream";
      if (!input.json) {
        writeOut(input.io, `\n  ↻ ${detail}; retrying ${attempt}/${input.maxRetries}…\n  `);
      }
      input.activity.set({
        phase: "retrying",
        attempt: attempt + 1,
        detail,
      });
      await input.sleep(retryDelayMs(attempt));
      if (input.eventStream !== undefined && input.controller.signal.aborted) break;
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
    streamed,
    completedContent,
    ...(output !== undefined ? { output } : {}),
    ...(runError !== undefined ? { runError } : {}),
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "../display-cut.js";
