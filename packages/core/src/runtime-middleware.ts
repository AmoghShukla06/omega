import { AsyncLocalStorage } from "node:async_hooks";
import { RUN_LIMIT_ERRORS } from "./run-limit-error-identity.js";
import type { JsonObject, ModelRequest, ModelResponse, RunInput, RunOutput, RuntimeContext, ToolCall, ToolDefinition, ToolName, ToolResult } from "./types.js";
import type { ToolRegistry } from "./tools.js";
import { NO_SERVER_TOOLS, NO_WEB_SEARCH_SERVER_TOOL, deniedToolNameSet, offersNoServerTools } from "./agent-tool-allowlist.js";
import { builtInToolCallName } from "./built-in-tool-identity.js";

/**
 * What every middleware hook receives: the run's context, the turn, and a per-run `state` map that
 * all middleware of the run share.
 */
export interface RuntimeMiddlewareContext extends RuntimeContext {
  /** The turn of the run, counted from 0. */
  readonly turn: number;
  /**
   * A map that lives for one run and is shared by every middleware hook of that run. Use it to keep
   * per-run counts or caches; key entries by your middleware's `name` so two middleware do not clash.
   * It starts empty for each run and is never persisted.
   */
  readonly state: Map<string, unknown>;
}

/** What `afterTool` receives: the middleware context and the call that ran. */
export interface RuntimeMiddlewareToolResultContext extends RuntimeMiddlewareContext {
  /** The call that ran: the arguments every `beforeTool` left it, or an approver's edit of them. */
  readonly call: ToolCall;
  /** Cancellation for the active run, including retry backoff. */
  readonly signal?: AbortSignal;
  /**
   * Repeat the call; present only for read-only or idempotent tools. The repeat goes through every `wrapToolCall` and
   * `wrapToolExecution` hook again, as the first execution did (`beforeTool` and `afterTool` hooks do not run again), so a
   * hook that refused the call refuses its repeat.
   */
  readonly retry?: () => Promise<ToolResult>;
}

/** What `wrapToolExecution` receives: the middleware context and the tool that is about to run, as core holds it. */
export interface RuntimeMiddlewareToolExecutionContext extends RuntimeMiddlewareContext {
  /**
   * The tool this execution runs, as core looked it up for the call; it may be one outside the agent's own tool list (a
   * composite's step from its own registry). Absent when core holds no tool of that name, in which case the registry
   * refuses the call as an unknown tool.
   */
  readonly tool?: ToolDefinition;
}

/** What `beforeModel` returns to end the run without sending this request: the run stops with `stopReason: "model_call_limit"` and keeps its last answer. */
export interface RuntimeMiddlewareModelLimit {
  readonly limit: "finish";
}

/** What `beforeTool` returns to refuse a call: the model receives a failed tool result and the run continues. */
export interface RuntimeMiddlewareToolLimit {
  readonly limit: "refuse";
  /**
   * The error text of the failed tool result, which the model reads. Without it, or when it is not a
   * non-empty string of at most 200 characters, the result reads "Tool call limit reached; this call
   * was not run.". Do not put argument names or values in it.
   */
  readonly message?: string;
}

/** The longest `message` a `beforeTool` refusal may give; a longer one is ignored. */
export const RUNTIME_MIDDLEWARE_REFUSAL_MESSAGE_MAX_CHARS = 200;

/** What `beforeTool` returns to change a call: the arguments the tool runs with instead. */
export interface RuntimeMiddlewareToolCallEdit {
  /**
   * The arguments the tool runs with instead of the model's. They are checked against the tool's
   * input schema, as the model's would be, before approval and authorization.
   */
  readonly arguments: JsonObject;
}

/** What `beforeTool` returns to answer a tool call without executing the tool body. */
export interface RuntimeMiddlewareToolCallResult {
  /**
   * The result returned to the model in place of executing the tool. The runtime marks it
   * `toolExecuted: false` and `suppliedByMiddleware: true` and records it in the durable journal
   * when active, so resumed runs replay the same answer.
   */
  readonly result: ToolResult;
}

/** What `wrapToolCall` receives: the middleware context plus an optional host-only execution declaration callback. */
export interface RuntimeMiddlewareToolWrapContext extends RuntimeMiddlewareContext {
  /**
   * Explicitly declare that this host `wrapToolCall` physically executed the tool elsewhere
   * (for example on a remote worker or sandbox). Present ONLY when the host explicitly opted
   * this middleware entry in with `externalToolExecution: true`; never settable from result metadata.
   */
  readonly declareToolExecuted?: () => void;
}

/** A value, or a promise of it, that a hook may return; `undefined` leaves the subject unchanged. */
export type RuntimeMiddlewareResult<T> = T | void | undefined | Promise<T | void | undefined>;

/** The transient user message that ends the next request after a model jump from a response with no tool call. It is not part of the transcript. */
export const MIDDLEWARE_MODEL_NUDGE = "Reply again: give your answer or call a tool.";

/**
 * What `beforeModel` or `afterModel` returns to redirect the run. `{ jumpTo: "end" }` stops
 * without sending the request, or without running the response's tool calls. `output` becomes the
 * answer content; when absent the answer keeps the last response content. The answer goes through
 * the same checks as a final answer: output guardrails, the completion contract and the verifier.
 * The run returns `stopReason: "middleware_end"`.
 *
 * `afterModel` may also return `{ jumpTo: "model" }` with no other field: the run calls the model
 * again. No tool of that response runs, no handoff is routed, and its calls are recorded as not run
 * without counting against tool-call limits. Each request counts toward `maxModelCalls` and each
 * turn toward `maxTurns`. The later `afterModel` hooks still run and may replace the response;
 * `"end"` from any hook wins over `"model"`, and `"model"` wins over `"tools"`.
 *
 * `afterModel` may also return `{ jumpTo: "tools" }` with no other field: the run acts as if the
 * hook returned nothing and sends the response's tool calls, as the last hook left them, through
 * the normal tool path with every check. The later hooks still run and may replace the response.
 * `beforeModel` accepts only `"end"`. The run records `run.middleware_jump` when a jump applies.
 */
export interface RuntimeMiddlewareJump {
  readonly jumpTo: "end" | "model" | "tools";
  /** Only with `jumpTo: "end"`; a `"model"` or `"tools"` jump takes no other field. */
  readonly output?: string;
}

/**
 * Middleware for agent invocations, model calls and tool calls of every run of a runtime: pass a
 * list as the runtime option `middleware`. Every hook is optional, may be async, and returns
 * nothing to leave its subject unchanged. A hook that throws rejects the run.
 *
 * The `before*` hooks run in list order (the first `beforeAgent` output stops that phase). The
 * `after*` hooks run in reverse list order, so the first middleware sees the final result.
 * Agent callbacks also follow nested core runs in the current async scope, before child-local
 * callbacks (deduplicated by object identity). Model/tool hooks stay local to their runtime.
 * A returned agent callback result must declare `output` on itself or a class/base object, not solely
 * on `Object.prototype`; invalid results reject with "Agent lifecycle callback failed.".
 */
export interface RuntimeMiddleware {
  /** Names model/tool middleware in errors and trace edits. Agent callback errors omit it. Must not be empty. */
  readonly name: string;
  /**
   * Called once per admitted agent invocation, after input guardrails and contract checks, before
   * sandbox creation, recall or any model/tool hook. `input` is the checked user turn. Return
   * `{ output }` (answer content, including an empty string) to skip the agent body and remaining
   * beforeAgent hooks. The answer still undergoes injected verification, with no model repair turns;
   * a failing policy skips afterAgent. A short-circuit with a completion contract or active executed_spec
   * verification throws a TypeError because it has no sandbox. Callback errors use a fixed message.
   * Lifecycle `context.agent` is a new allowlisted snapshot: id, name, description, instructions,
   * model id, tool names and optional parentAgentId/childAgentIds only; no metadata or sandbox.
   * `context.metadata` is a detached, deeply frozen JSON projection (depth limit 8, cycles omitted),
   * excluding credential-named keys at every depth and OpenAPI credential maps. Direct, inherited
   * and short-circuit callbacks share this contract; tools/model hooks keep their original contexts.
   */
  readonly beforeAgent?: (invocation: {
    readonly agentId: string;
    readonly input: RunInput["input"];
    readonly context: RuntimeMiddlewareContext;
  }) => RuntimeMiddlewareResult<{ readonly output: RunOutput["content"] }>;
  /**
   * Called once after the agent body (or a beforeAgent short-circuit), before output guardrails,
   * answer qualification and publication. Return `{ output }` to replace the answer content, not
   * the run's identity, usage or handoff. The transcript keeps the replacement too. Skipped when
   * input is blocked or the body fails. Cannot retract already delivered live stream events.
   * Callback errors reject with "Agent lifecycle callback failed.", without the original error.
   * `context` uses the same allowlisted agent and bounded, frozen metadata projection as beforeAgent,
   * including after a short-circuit; the per-run `state` map remains shared with other middleware.
   */
  readonly afterAgent?: (invocation: {
    readonly agentId: string;
    readonly input: RunInput["input"];
    readonly output: RunOutput["content"];
    readonly context: RuntimeMiddlewareContext;
  }) => RuntimeMiddlewareResult<{ readonly output: RunOutput["content"] }>;
  /**
   * Called before each model request of the run, after the runtime has assembled it. Return a
   * replacement request to send instead, such as one with a different system message or fewer
   * tools. The run's transcript keeps its own messages; only this request changes. Not called for a
   * resumed `pendingToolTurn`, which makes no request.
   */
  readonly beforeModel?: (request: ModelRequest, context: RuntimeMiddlewareContext) => RuntimeMiddlewareResult<ModelRequest | RuntimeMiddlewareModelLimit | RuntimeMiddlewareJump>;
  /**
   * Called with each model response, after `onModelResponse` and before the runtime acts on it. Return a replacement response, such as one without a tool call you
   * do not want run. On the live path without a verifier/output-check hold, a streamed answer has already reached `onModelStreamEvent`; the replacement changes what
   * the run keeps, not those delivered events. Under a hold, the replacement participates in checks and the eventual terminal projection. `onModelResponse` still
   * sees the provider response first. Not called for a resumed `pendingToolTurn`.
   */
  readonly afterModel?: (response: ModelResponse, context: RuntimeMiddlewareContext) => RuntimeMiddlewareResult<ModelResponse | RuntimeMiddlewareJump>;
  /**
   * Wraps each provider call of the run. `next` sends the request, or the replacement passed to it,
   * and resolves with the response; return that response, a changed one, or one built without calling
   * `next`. A second `next` call sends another request and counts toward `maxModelCalls`. The first
   * middleware in the list is the outermost wrap. The wrap sees the request after every `beforeModel`
   * hook, and `afterModel` hooks see what the wraps return. Call limits still apply. A `dualProcess`
   * runtime refuses it. Not called for a resumed `pendingToolTurn`.
   */
  readonly wrapModelCall?: (
    request: ModelRequest,
    next: (request?: ModelRequest) => Promise<ModelResponse>,
    context: RuntimeMiddlewareContext
  ) => Promise<ModelResponse>;
  /**
   * Host-level explicit opt-in permitting this middleware's `wrapToolCall` to call
   * `context.declareToolExecuted()` when it physically runs the tool outside the local registry.
   * Never settable via `result.metadata.toolExecuted`.
   */
  readonly externalToolExecution?: boolean;
  /**
   * Wraps the body of each tool call that runs. `next` runs the tool, with the edit's `arguments` when
   * given, and resolves with its result; call it again to retry, or return a result without calling it.
   * The wrap sits inside argument checks, `toolCallLimits`, the agent's tool list, authorization and
   * approval, so it cannot run a refused call or skip approval. Arguments passed to `next` that differ
   * from the approved ones are checked against the tool's input schema, approved again, and passed
   * through the `tool_call` guardrails and the pre-action authorizer; a refusal is a failed tool
   * result and the tool does not run. The first middleware in the list is
   * the outermost wrap, and `afterTool` hooks see what the wraps return. An `afterTool` retry goes through the wraps again.
   */
  readonly wrapToolCall?: (
    call: ToolCall,
    next: (call?: RuntimeMiddlewareToolCallEdit) => Promise<ToolResult>,
    context: RuntimeMiddlewareToolWrapContext
  ) => Promise<ToolResult>;
  /**
   * Wraps each execution of the tool body, innermost: inside every `wrapToolCall` hook, whatever the middleware order, and
   * after core's checks of arguments a `wrapToolCall` changed, so `call.arguments` are the arguments the tool runs with
   * (without `callId`). `next` runs the tool and resolves with its result; it takes no edit. Return that result, a changed
   * one, or one built without calling `next` (the tool does not run). It runs for every execution: each `next` of a
   * `wrapToolCall`, each attempt of the run's `toolRetry`, an `afterTool` retry, a call another tool makes in the run (a
   * composite's step), and a workflow tool node. Each execution runs with its own copy of the arguments, so a change one makes to its input does not
   * reach the next, and a run aborted while a hook holds `next` does not run the tool. The first middleware is outermost.
   */
  readonly wrapToolExecution?: (
    call: ToolCall,
    next: () => Promise<ToolResult>,
    context: RuntimeMiddlewareToolExecutionContext
  ) => Promise<ToolResult>;
  /**
   * Called with each tool call the model asks for, before its arguments are validated and before
   * approval and authorization. Return `{ arguments }` to run the call with those arguments instead;
   * they are validated against the tool's input schema, and approval sees them. Calls refused first
   * (by `maxToolCalls`, `toolCallBudget`, the agent's tool list or the provider's tool-result media)
   * and the runtime's own tools (the handoff tool, `omega_subgoal`, `omega_expand`) skip it.
   */
  readonly beforeTool?: (call: ToolCall, context: RuntimeMiddlewareContext) => RuntimeMiddlewareResult<RuntimeMiddlewareToolCallEdit | RuntimeMiddlewareToolLimit | RuntimeMiddlewareToolCallResult>;
  /**
   * Called with the result of each tool call whose tool ran, before the result is journaled, screened and
   * shown to the model. Return a replacement `ToolResult`; its `id` and `name` are kept from the original,
   * and its `media` takes the call's place in the run's `toolMediaBudget`. A call whose tool did not run
   * skips it: one refused, failing validation, answered by its repeat policy or replayed from a journal.
   */
  readonly afterTool?: (result: ToolResult, context: RuntimeMiddlewareToolResultContext) => RuntimeMiddlewareResult<ToolResult>;
  /**
   * Whether `beforeTool` or `wrapToolCall` may edit this call's arguments, refuse it, supply its result, or needs calls one at
   * a time. Read only when the runtime sets `approvalRequired`: a call then runs beside other read-only calls only when every
   * middleware with one of these hooks answers `false`. Left out, `true`, or a predicate that throws keeps the call alone, in
   * order. A call that ran beside others is refused if a hook edits it after answering `false`; the tool does not run.
   */
  readonly editsArguments?: boolean | ((call: ToolCall, context: RuntimeMiddlewareContext) => boolean);
}

/**
 * The runtime options for run middleware and call limits. `OmegaRuntimeOptions` includes them, so
 * `new OmegaRuntime`, `createOmega` and `runAgent` all take them.
 */
export interface RuntimeMiddlewareOptions {
  /**
   * The most model requests one run may make, the final tool-free request and verifier repair turns
   * included. The request past it is not sent: by default the run throws `OmegaRunLimitExceededError`
   * with code `OMEGA_MODEL_CALL_LIMIT`; see `onModelCallLimit` for a graceful exit. With `dualProcess`, an escalation from the fast to the slow executor
   * counts as a second request. Each `run` counts on its own, so a routed handoff hop or a workflow
   * step starts again from 0. Calls a helper makes for the run (a verifier, a summarizer) are not
   * counted. No limit when absent.
   */
  readonly maxModelCalls?: number;
  /**
   * What happens at `maxModelCalls`. The default, "throw", refuses the next request with
   * `OMEGA_MODEL_CALL_LIMIT`. "finish" ends at the last allowed response, keeps its assistant
   * content, and returns `stopReason: "model_call_limit"` without executing that response's tools
   * or requesting a final answer. "finish_after_tools" executes the tool calls emitted on the last
   * allowed response so mutations commit, then ends with `stopReason: "model_call_limit"` without
   * issuing another model call. A refused recovery request keeps the last completed response.
   */
  readonly onModelCallLimit?: "throw" | "finish" | "finish_after_tools";
  /**
   * The most calls of each named tool one run may ask for, as `{ toolName: limit }`; the key `"*"`
   * limits all tools together. Every call the model asks for counts, even one another guard refuses or
   * a turn cut at its output limit does not run; a declined turn ends the run uncounted. When a turn's
   * calls would pass a limit, none runs and the run throws `OmegaRunLimitExceededError` with code
   * `OMEGA_TOOL_CALL_LIMIT`. A limit of 0 forbids the tool. Tools not named have no limit of their own.
   */
  readonly toolCallLimits?: Readonly<Record<ToolName, number>>;
  /**
   * Middleware applied to every agent invocation, model call and tool call of this runtime, routed
   * handoff hops and workflow steps included. `beforeAgent` may supply an answer without running
   * the agent body; `afterAgent` may replace its answer. These wrap `beforeModel`, `afterModel`,
   * `beforeTool` and `afterTool` without changing how those hooks work. `before*` hooks run in
   * list order and `after*` in reverse. A throw rejects the run; agent callback errors use only the
   * fixed message "Agent lifecycle callback failed.". `wrapModelCall` and `wrapToolCall` wrap one
   * provider call or one tool body, and `beforeModel` and `afterModel` may return `{ jumpTo: "end" }`
   * to end the run. A `beforeModel` or `wrapModelCall` hook cannot be combined with `dualProcess`,
   * which builds its own requests. No host middleware when absent.
   */
  readonly middleware?: readonly RuntimeMiddleware[];
}

/** The checked `RuntimeMiddlewareOptions` a runtime keeps. */
export interface RuntimeCallControls {
  readonly middleware: readonly RuntimeMiddleware[];
  readonly maxModelCalls: number | undefined;
  readonly onModelCallLimit: "throw" | "finish" | "finish_after_tools";
  readonly toolCallLimits: ReadonlyMap<ToolName, number> | undefined;
}

/** The `toolCallLimits` key that limits the calls of all tools together. */
const ALL_TOOLS = "*";

/** The `code` of an {@link OmegaRunLimitExceededError}: which limit the run reached. */
export type OmegaRunLimitCode = "OMEGA_MODEL_CALL_LIMIT" | "OMEGA_TOOL_CALL_LIMIT" | "OMEGA_TURN_LIMIT";

/**
 * Thrown when a run reaches `maxModelCalls`, `toolCallLimits`, or `maxTurns` with `onTurnLimit: "error"`.
 * No model call past the limit is sent; no call of an over-limit tool plan runs. At a turn boundary,
 * the last allowed turn's tools have already settled, but no forced final-response call is sent.
 */
export class OmegaRunLimitExceededError extends Error {
  /** Identifies maxModelCalls, toolCallLimits, or maxTurns (only with onTurnLimit: "error"). */
  readonly code: OmegaRunLimitCode;
  /** The limit that was reached. */
  readonly limit: number;
  /** The count the refused call, plan or next turn would have brought the run to. */
  readonly attempted: number;
  /**
   * The tool whose limit was reached, or `"*"` for the limit on all tools together; absent for
   * `OMEGA_MODEL_CALL_LIMIT` and `OMEGA_TURN_LIMIT`.
   */
  readonly toolName?: ToolName;
  /** The turn at which the limit was reached. */
  readonly turn: number;

  /** Builds the error for one limit; the message names the limit and the count. */
  constructor(options: {
    readonly code: OmegaRunLimitCode;
    readonly limit: number;
    readonly attempted: number;
    readonly turn: number;
    readonly toolName?: ToolName;
  }) {
    super(
      options.code === "OMEGA_TURN_LIMIT"
        ? `Run reached its limit of ${options.limit} turns (maxTurns); turn ${options.attempted} was not started and no forced final response was requested. Set maxTurns (CLI: --max-turns) to raise it.`
        : options.code === "OMEGA_MODEL_CALL_LIMIT"
          ? `Run reached its limit of ${options.limit} model calls (maxModelCalls); model call ${options.attempted} was not sent.`
          : `Run reached its limit of ${options.limit} ${
              options.toolName === ALL_TOOLS ? "tool calls in all (toolCallLimits['*'])" : `calls of tool '${options.toolName}' (toolCallLimits)`
            }; the model asked for call ${options.attempted}, and no call of that turn ran.`
    );
    this.name = "OmegaRunLimitExceededError";
    this.code = options.code;
    this.limit = options.limit;
    this.attempted = options.attempted;
    this.turn = options.turn;
    if (options.toolName !== undefined) this.toolName = options.toolName;
    RUN_LIMIT_ERRORS.add(this);
  }
}

const HOOKS = ["beforeAgent", "afterAgent", "beforeModel", "afterModel", "beforeTool", "afterTool", "wrapModelCall", "wrapToolCall", "wrapToolExecution"] as const;
const applyMiddlewareHook = Reflect.apply;

/** Checks the runtime option `middleware` and returns a frozen copy of the list. */
export function normalizeRuntimeMiddleware(middleware: readonly RuntimeMiddleware[] | undefined): readonly RuntimeMiddleware[] {
  if (middleware === undefined) return [];
  if (!Array.isArray(middleware)) {
    throw new TypeError("OmegaRuntimeOptions.middleware must be an array of middleware objects.");
  }
  for (const [index, entry] of middleware.entries()) {
    if (typeof entry !== "object" || entry === null) {
      throw new TypeError(`OmegaRuntimeOptions.middleware[${index}] must be an object.`);
    }
    if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
      throw new TypeError(`OmegaRuntimeOptions.middleware[${index}] needs a non-empty name.`);
    }
    for (const hook of HOOKS) {
      const callback = declaredField(entry, hook);
      if (callback !== undefined && typeof callback !== "function") {
        throw new TypeError(`Middleware '${entry.name}': ${hook} must be a function.`);
      }
    }
  }
  return Object.freeze([...middleware]);
}

/** Checks the runtime option `maxModelCalls`: a positive safe integer, or absent. */
export function normalizeMaxModelCalls(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError("OmegaRuntimeOptions.maxModelCalls must be a positive safe integer when provided.");
  }
  return value;
}

/** Checks the runtime option `toolCallLimits`: tool names, or `"*"`, mapped to non-negative safe integers. */
export function normalizeToolCallLimits(
  value: Readonly<Record<ToolName, number>> | undefined
): ReadonlyMap<ToolName, number> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("OmegaRuntimeOptions.toolCallLimits must map tool names to numbers.");
  }
  const limits = new Map<ToolName, number>();
  for (const [name, limit] of Object.entries(value)) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError(`OmegaRuntimeOptions.toolCallLimits['${name}'] must be a non-negative safe integer.`);
    }
    limits.set(name, limit);
  }
  return limits.size > 0 ? limits : undefined;
}

/** Checks call controls when a runtime is built; `dualProcess` refuses a `beforeModel` hook. */
export function resolveRuntimeCallControls(options: RuntimeMiddlewareOptions, dualProcess: boolean): RuntimeCallControls {
  const onModelCallLimit = Object.hasOwn(options, "onModelCallLimit") ? options.onModelCallLimit : undefined;
  if (onModelCallLimit !== undefined && onModelCallLimit !== "throw" && onModelCallLimit !== "finish" && onModelCallLimit !== "finish_after_tools") {
    throw new TypeError('OmegaRuntimeOptions.onModelCallLimit must be "throw", "finish", or "finish_after_tools" when provided.');
  }
  const middleware = normalizeRuntimeMiddleware(options.middleware);
  if (dualProcess && hasRuntimeMiddlewareHook(middleware, "wrapModelCall")) {
    throw new TypeError(
      "OmegaRuntimeOptions.middleware: a wrapModelCall hook cannot be combined with dualProcess, whose executors build their own requests."
    );
  }
  if (dualProcess && hasRuntimeMiddlewareHook(middleware, "beforeModel")) {
    throw new TypeError(
      "OmegaRuntimeOptions.middleware: a beforeModel hook cannot be combined with dualProcess, whose executors build their own requests."
    );
  }
  return {
    middleware,
    maxModelCalls: normalizeMaxModelCalls(options.maxModelCalls),
    onModelCallLimit: onModelCallLimit ?? "throw",
    toolCallLimits: normalizeToolCallLimits(options.toolCallLimits)
  };
}

/**
 * Counts one run's tool calls per tool and in all, and refuses a plan that would pass a tool's limit
 * or the `"*"` limit. Every call the model asks for counts, including calls another guard later
 * refuses. Calls are checked in plan order, and a call's own tool limit before the total.
 */
export class RuntimeToolCallLimiter {
  private get counts(): Map<ToolName, number> { return this.shared.tools; } // kept in `shared`, so a runJson call's repair runs add to the first run's counts

  constructor(private readonly limits: ReadonlyMap<ToolName, number>, private readonly shared: RuntimeCallCounts = createRuntimeCallCounts()) {}

  /** Counts a plan's calls, or throws {@link OmegaRunLimitExceededError} before any of them runs. */
  admit(calls: readonly ToolCall[], turn: number): void {
    const next = new Map(this.counts);
    const totalLimit = this.limits.get(ALL_TOOLS);
    let total = this.shared.toolTotal;
    for (const call of calls) {
      const limit = this.limits.get(call.name);
      const count = (next.get(call.name) ?? 0) + 1;
      total += 1;
      const passed: readonly [ToolName, number, number] | undefined =
        limit !== undefined && count > limit ? [call.name, limit, count]
          : totalLimit !== undefined && total > totalLimit ? [ALL_TOOLS, totalLimit, total]
            : undefined;
      if (passed !== undefined) {
        const [toolName, reached, attempted] = passed;
        throw new OmegaRunLimitExceededError({ code: "OMEGA_TOOL_CALL_LIMIT", limit: reached, attempted, turn, toolName });
      }
      next.set(call.name, count);
    }
    for (const [name, count] of next) this.counts.set(name, count);
    this.shared.toolTotal = total;
  }
}

/** The outcome of one middleware phase: the value after every hook, and who replaced it. */
export interface RuntimeMiddlewareApplied<T> {
  readonly value: T;
  /** Set when a hook returned a limit signal: `finish` ends the run before the request is sent; `refuse` fails the tool call without running it. */
  readonly limit?: "finish" | "refuse";
  /** The `message` a `beforeTool` refusal gave, when it is a non-empty string within the limit. */
  readonly limitMessage?: string;
  /** The names of the middleware whose hook returned a replacement, in the order they ran. */
  readonly editedBy: readonly string[];
  /**
   * Set when a hook returned a jump. After `"end"` the later hooks did not run. After `"model"` or `"tools"` the
   * later `afterModel` hooks ran and `value` is the response as the last one left it; the jump adds no name to `editedBy`.
   */
  readonly jump?: { readonly jumpTo: "end" | "model" | "tools"; readonly output?: string };
  readonly suppliedResult?: ToolResult;
  readonly suppliedBy?: string;
}

/** Reads a jump hook result, or undefined for any other value. `beforeModel` accepts `"end"`; `afterModel` accepts `"end"`, `"model"` and `"tools"`. */
function readJump(entryName: string, hook: "beforeModel" | "afterModel", result: unknown): { readonly jumpTo: "end" | "model" | "tools"; readonly output?: string } | undefined {
  if (!isObject(result) || !Object.hasOwn(result, "jumpTo")) return undefined;
  const target = result.jumpTo;
  if (hook === "afterModel" && (target === "model" || target === "tools")) {
    if (Object.keys(result).length > 1) throw invalid(entryName, hook, 'a jumpTo "model" or "tools" with no other field');
    return { jumpTo: target };
  }
  if (target !== "end") throw invalid(entryName, hook, hook === "afterModel" ? 'jumpTo "end", "model" or "tools"' : 'jumpTo "end"');
  const output = Object.hasOwn(result, "output") ? result.output : undefined;
  if (output !== undefined && typeof output !== "string") throw invalid(entryName, hook, "a string output");
  return output === undefined ? { jumpTo: "end" } : { jumpTo: "end", output };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recover only built-in edit containers; leave text, paths and validation to their existing owners. */
export function createEditFileContainerMiddleware(tools: ToolRegistry): RuntimeMiddleware {
  return { name: "edit-file-container", beforeTool(call) {
    const args = call.arguments;
    if (call.argumentsError !== undefined || builtInToolCallName({ toolName: call.name, annotations: ((tool) => tool === undefined ? undefined : declaredField(tool, "annotations"))(tools.get(call.name)) }) !== "edit_file") return;
    if (!isObject(args) || (Object.getPrototypeOf(args) !== Object.prototype && Object.getPrototypeOf(args) !== null)) return;
    if (!Object.hasOwn(args, "edits") || ["oldString", "newString", "replaceAll"].some((key) => Object.hasOwn(args, key))) return;
    const raw = args["edits"];
    if (Array.isArray(raw)) return;
    let edits: unknown = raw;
    if (typeof raw === "string") {
      if (raw.length > 1_000_000) return;
      try { edits = JSON.parse(raw); } catch { return; }
      if (!Array.isArray(edits)) return;
    } else if (isObject(raw)) {
      edits = [raw];
    } else return;
    if (!Array.isArray(edits) || edits.length === 0) return;
    if (!edits.every((edit: unknown) => isObject(edit)
      && (Object.getPrototypeOf(edit) === Object.prototype || Object.getPrototypeOf(edit) === null)
      && Object.hasOwn(edit, "oldString") && typeof edit["oldString"] === "string" && edit["oldString"].length > 0
      && Object.hasOwn(edit, "newString") && typeof edit["newString"] === "string"
      && Object.keys(edit).every((key) => ["oldString", "newString", "replaceAll"].includes(key))
      && (!Object.hasOwn(edit, "replaceAll") || typeof edit["replaceAll"] === "boolean"))) return;
    return { arguments: { ...args, edits: edits as JsonObject[] } };
  } };
}

function invalid(name: string, hook: string, expected: string): TypeError {
  return new TypeError(`Middleware '${name}': ${hook} must return ${expected}, or nothing to leave it unchanged.`);
}

const activeAgentMiddleware = new AsyncLocalStorage<readonly RuntimeMiddleware[]>();

/** Carries only agent callbacks into nested core runs; model/tool middleware is never inherited. */
export function withRuntimeAgentMiddleware<T>(
  middleware: readonly RuntimeMiddleware[],
  run: (agentMiddleware: readonly RuntimeMiddleware[]) => T
): T {
  const inherited = activeAgentMiddleware.getStore() ?? [];
  const own = middleware.filter((entry) => declaredField(entry, "beforeAgent") !== undefined || declaredField(entry, "afterAgent") !== undefined);
  const effective = [...inherited, ...own.filter((entry) => !inherited.includes(entry))];
  return effective.length === 0 ? run(effective) : activeAgentMiddleware.run(effective, () => run(effective));
}

type AgentInvocation = Parameters<NonNullable<RuntimeMiddleware["beforeAgent"]>>[0];
type AgentOutput = { readonly output: RunOutput["content"] };

function agentCallbackOutput(result: unknown): RunOutput["content"] {
  if (!isObject(result)) throw new Error("Agent lifecycle callback failed.");
  const output = declaredField(result, "output");
  if (typeof output !== "string" && !Array.isArray(output)) throw new Error("Agent lifecycle callback failed.");
  return output;
}

/** Runs beforeAgent once in list order, stopping at the first supplied answer. Never exposes callback errors. */
export async function applyBeforeAgentMiddleware(
  middleware: readonly RuntimeMiddleware[],
  invocation: AgentInvocation
): Promise<AgentOutput | undefined> {
  try {
    for (const entry of middleware) {
      const callback = declaredField(entry, "beforeAgent");
      if (callback === undefined) continue;
      const next = await applyMiddlewareHook(callback, entry, [invocation]);
      if (next !== undefined) return { output: agentCallbackOutput(next) };
    }
    return undefined;
  } catch {
    throw new Error("Agent lifecycle callback failed.");
  }
}

/** Runs afterAgent once in reverse list order, passing each replacement to the next callback. */
export async function applyAfterAgentMiddleware(
  middleware: readonly RuntimeMiddleware[],
  invocation: AgentInvocation & AgentOutput
): Promise<RunOutput["content"]> {
  let output = invocation.output;
  try {
    for (const entry of [...middleware].reverse()) {
      const callback = declaredField(entry, "afterAgent");
      if (callback === undefined) continue;
      const next = await applyMiddlewareHook(callback, entry, [{ ...invocation, output }]);
      if (next !== undefined) output = agentCallbackOutput(next);
    }
    return output;
  } catch {
    throw new Error("Agent lifecycle callback failed.");
  }
}

/** Runs every `beforeModel` hook in list order. The run's abort signal stays on the request. */
export async function applyBeforeModelMiddleware(
  middleware: readonly RuntimeMiddleware[],
  request: ModelRequest,
  context: RuntimeMiddlewareContext,
  projectHookResult?: (request: ModelRequest) => ModelRequest
): Promise<RuntimeMiddlewareApplied<ModelRequest>> {
  let value = request;
  const editedBy: string[] = [];
  // Read before any hook runs: a hook may edit the request's agent in place.
  const denied = new Set(deniedToolNameSet(request.agent));
  const noServerTools = offersNoServerTools(request.agent);
  const noWebSearch = request.agent !== undefined && Object.hasOwn(request.agent, NO_WEB_SEARCH_SERVER_TOOL);
  const keepDeny = (next: ModelRequest): ModelRequest => {
    if (denied.size === 0 && !noServerTools) return next;
    const held = next.agent !== undefined && (!noServerTools || offersNoServerTools(next.agent)) &&
      [...denied].every((name) => deniedToolNameSet(next.agent).has(name)) && !next.tools.some((tool) => denied.has(tool.name));
    if (held) return next;
    const agent: Record<string | symbol, unknown> = { ...(next.agent ?? request.agent) };
    agent.deniedTools = [...new Set([...deniedToolNameSet(agent), ...denied])];
    if (noServerTools) agent[NO_SERVER_TOOLS] = true;
    if (noWebSearch) agent[NO_WEB_SEARCH_SERVER_TOOL] = true;
    return { ...next, agent: agent as unknown as ModelRequest["agent"], tools: next.tools.filter((tool) => !denied.has(tool.name)) };
  };
  for (const entry of middleware) {
    const callback = declaredField(entry, "beforeModel");
    if (callback === undefined) continue;
    const result = await applyMiddlewareHook(callback, entry, [value, context]);
    const jump = readJump(entry.name, "beforeModel", result);
    if (jump !== undefined) return { value, editedBy, jump };
    if (isObject(result) && Object.hasOwn(result, "limit") && !Object.hasOwn(result, "messages")) {
      if (result.limit !== "finish") throw invalid(entry.name, "beforeModel", "a model request with messages and tools, or { limit: \"finish\" }");
      return { value, editedBy, limit: "finish" };
    }
    if (result === undefined) {
      if (projectHookResult !== undefined) value = projectHookResult(value); // hooks may edit in place
      continue;
    }
    // The selector admits data fields only; project before reading or spreading the hook result.
    const next = (projectHookResult !== undefined && isObject(result) ? projectHookResult(result as unknown as ModelRequest) : result) as ModelRequest;
    if (!isObject(next) || !Array.isArray(next.messages) || !Array.isArray(next.tools)) {
      throw invalid(entry.name, "beforeModel", "a model request with messages and tools");
    }
    value = request.signal !== undefined ? { ...next, signal: request.signal } : next;
    editedBy.push(entry.name);
  }
  // A hook edits the request, not the agent's deny set: the original agent's denied tools and its no-server-tools decision hold.
  return { value: keepDeny(value), editedBy };
}

/** Runs every `afterModel` hook in reverse list order; reports content replacements before later hooks. */
export async function applyAfterModelMiddleware(
  middleware: readonly RuntimeMiddleware[],
  response: ModelResponse,
  context: RuntimeMiddlewareContext,
  onContentReplaced?: () => void
): Promise<RuntimeMiddlewareApplied<ModelResponse>> {
  let value = response;
  const editedBy: string[] = [];
  let pendingJump: { readonly jumpTo: "model" | "tools" } | undefined;
  for (const entry of [...middleware].reverse()) {
    const callback = declaredField(entry, "afterModel");
    if (callback === undefined) continue;
    const previousContent = onContentReplaced === undefined ? undefined : value.content;
    const next = await applyMiddlewareHook(callback, entry, [value, context]);
    if (next === undefined) continue;
    const jump = readJump(entry.name, "afterModel", next);
    if (jump?.jumpTo === "end") return { value, editedBy, jump };
    if (jump !== undefined) { if (pendingJump?.jumpTo !== "model") pendingJump = { jumpTo: jump.jumpTo as "model" | "tools" }; continue; }
    if (!isObject(next) || (typeof next.content !== "string" && !Array.isArray(next.content))) {
      throw invalid(entry.name, "afterModel", "a model response with content");
    }
    if (next.toolCalls !== undefined && !Array.isArray(next.toolCalls)) {
      throw invalid(entry.name, "afterModel", "a model response whose toolCalls is an array");
    }
    if (onContentReplaced !== undefined && next.content !== previousContent) onContentReplaced();
    value = next as ModelResponse;
    editedBy.push(entry.name);
  }
  return pendingJump === undefined ? { value, editedBy } : { value, editedBy, jump: pendingJump };
}

/**
 * Runs `terminal` inside every `wrapModelCall` hook; the first middleware is the outermost wrap.
 * With no wrap in the list it calls `terminal` directly.
 */
export async function applyWrapModelMiddleware(
  middleware: readonly RuntimeMiddleware[],
  request: ModelRequest,
  context: RuntimeMiddlewareContext,
  terminal: (request: ModelRequest) => Promise<ModelResponse>
): Promise<ModelResponse> {
  let next = terminal;
  for (const entry of [...middleware].reverse()) {
    const callback = declaredField(entry, "wrapModelCall");
    if (callback === undefined) continue;
    const inner = next;
    next = async (input) => {
      const proceed = (replacement?: ModelRequest): Promise<ModelResponse> => {
        if (replacement === undefined) return inner(input);
        if (!isObject(replacement) || !Array.isArray(replacement.messages) || !Array.isArray(replacement.tools)) {
          throw invalid(entry.name, "wrapModelCall", "a model request with messages and tools");
        }
        return inner(input.signal !== undefined ? { ...replacement, signal: input.signal } : replacement);
      };
      const response = await applyMiddlewareHook(callback, entry, [input, proceed, context]);
      if (!isObject(response) || (typeof response.content !== "string" && !Array.isArray(response.content))) {
        throw invalid(entry.name, "wrapModelCall", "a model response with content");
      }
      if (response.toolCalls !== undefined && !Array.isArray(response.toolCalls)) {
        throw invalid(entry.name, "wrapModelCall", "a model response whose toolCalls is an array");
      }
      return response as ModelResponse;
    };
  }
  return next(request);
}

/**
 * Runs `terminal` inside every `wrapToolCall` hook; the first middleware is the outermost wrap.
 * The result keeps the call's `id` and `name`.
 */
export interface ApplyWrapToolMiddlewareOptions {
  /**
   * Re-validate and re-check edited arguments before entering the next inner wrap layer so an
   * inner wrap that answers without calling `next` never acts on unvalidated or unapproved edits.
   */
  readonly onArgumentsEdit?: (call: ToolCall) => Promise<ToolResult | undefined>;
  /** Host middleware entries permitted to opt into `declareToolExecuted()`. */
  readonly externalExecutionAllowed?: ReadonlySet<RuntimeMiddleware>;
  /** Invoked when an explicitly opted-in host wrap declares that it executed the tool elsewhere. */
  readonly onExternalToolExecuted?: () => void;
}

export async function applyWrapToolMiddleware(
  middleware: readonly RuntimeMiddleware[],
  call: ToolCall,
  context: RuntimeMiddlewareContext,
  terminal: (call: ToolCall) => Promise<ToolResult>,
  options?: ApplyWrapToolMiddlewareOptions
): Promise<ToolResult> {
  let next = terminal;
  for (const entry of [...middleware].reverse()) {
    const callback = declaredField(entry, "wrapToolCall");
    if (callback === undefined) continue;
    const inner = next;
    const canDeclareExecuted =
      options?.externalExecutionAllowed?.has(entry) === true &&
      declaredField(entry, "externalToolExecution") === true &&
      options.onExternalToolExecuted !== undefined;
    next = async (input) => {
      const proceed = async (edit?: RuntimeMiddlewareToolCallEdit): Promise<ToolResult> => {
        if (edit === undefined) return inner(input);
        if (!isObject(edit) || !isObject(edit.arguments)) {
          throw invalid(entry.name, "wrapToolCall", "{ arguments } with an arguments object");
        }
        let copiedArgs: JsonObject;
        try {
          copiedArgs = structuredClone(edit.arguments as JsonObject);
        } catch {
          const error = "The arguments a wrapToolCall hook passed could not be copied, so the tool was not run.";
          return {
            id: input.id,
            name: input.name,
            ok: false,
            content: { error },
            error,
            metadata: { wrapToolCallRefused: "arguments_not_copyable", toolExecuted: false }
          };
        }
        const editedCall: ToolCall = { ...input, arguments: copiedArgs };
        if (options?.onArgumentsEdit !== undefined) {
          const refused = await options.onArgumentsEdit(editedCall);
          if (refused !== undefined) return refused;
        }
        return inner(editedCall);
      };
      const wrapContext: RuntimeMiddlewareToolWrapContext = canDeclareExecuted
        ? { ...context, declareToolExecuted: () => { options!.onExternalToolExecuted!(); } }
        : context;
      const result = await applyMiddlewareHook(callback, entry, [input, proceed, wrapContext]);
      if (!isObject(result) || typeof result.ok !== "boolean" || !("content" in result)) {
        throw invalid(entry.name, "wrapToolCall", "a tool result with ok and content");
      }
      return { ...(result as unknown as ToolResult), id: input.id, name: input.name };
    };
  }
  return next(call);
}

/**
 * Runs `terminal` inside every `wrapToolExecution` hook; the first middleware is the outermost wrap. With no such hook
 * it calls `terminal` directly. The result keeps the call's `id` and `name`; each hook sees a copy of the call.
 */
export async function applyWrapToolExecutionMiddleware(
  middleware: readonly RuntimeMiddleware[],
  call: ToolCall,
  context: RuntimeMiddlewareToolExecutionContext,
  terminal: () => Promise<ToolResult>
): Promise<ToolResult> {
  let next = terminal;
  for (const entry of [...middleware].reverse()) {
    const callback = declaredField(entry, "wrapToolExecution");
    if (callback === undefined) continue;
    const inner = next;
    next = async () => {
      // A copy per hook: a hook that changes the object it got changes neither what the tool runs with nor what the
      // other hooks see.
      const seen: ToolCall = { id: call.id, name: call.name, arguments: structuredClone(call.arguments) };
      const result = await applyMiddlewareHook(callback, entry, [seen, () => inner(), context]);
      if (!isObject(result) || typeof result.ok !== "boolean" || !("content" in result)) {
        throw invalid(entry.name, "wrapToolExecution", "a tool result with ok and content");
      }
      return { ...(result as unknown as ToolResult), id: call.id, name: call.name };
    };
  }
  return next();
}

/** Runs every `beforeTool` hook in list order. The call's `id` and `name` never change. */
export async function applyBeforeToolMiddleware(
  middleware: readonly RuntimeMiddleware[],
  call: ToolCall,
  context: RuntimeMiddlewareContext
): Promise<RuntimeMiddlewareApplied<ToolCall>> {
  let value = call;
  const editedBy: string[] = [];
  for (const entry of middleware) {
    const callback = declaredField(entry, "beforeTool");
    if (callback === undefined) continue;
    const next = await applyMiddlewareHook(callback, entry, [value, context]);
    if (next === undefined) continue;
    if (isObject(next) && Object.hasOwn(next, "result") && !Object.hasOwn(next, "arguments") && !Object.hasOwn(next, "limit")) {
      const supplied = declaredField(next, "result");
      if (!isObject(supplied) || typeof supplied.ok !== "boolean" || !("content" in supplied)) {
        throw invalid(entry.name, "beforeTool", "{ result } with a tool result carrying boolean ok and content");
      }
      const normalized: ToolResult = {
        ...(supplied as unknown as ToolResult),
        id: value.id,
        name: value.name
      };
      return { value, editedBy, suppliedResult: normalized, suppliedBy: entry.name };
    }
    if (isObject(next) && Object.hasOwn(next, "limit") && !Object.hasOwn(next, "arguments")) {
      if (next.limit !== "refuse") throw invalid(entry.name, "beforeTool", "{ arguments } with an arguments object");
      const message = declaredField(next, "message");
      const limitMessage = typeof message === "string" && message.length > 0 && message.length <= RUNTIME_MIDDLEWARE_REFUSAL_MESSAGE_MAX_CHARS
        ? message
        : undefined;
      return { value, editedBy, limit: "refuse", ...(limitMessage !== undefined ? { limitMessage } : {}) };
    }
    const edited = isObject(next) ? declaredField(next, "arguments") : undefined;
    if (!isObject(edited)) {
      throw invalid(entry.name, "beforeTool", "{ arguments } with an arguments object");
    }
    value = { ...value, arguments: edited as JsonObject };
    editedBy.push(entry.name);
  }
  return { value, editedBy };
}

/** Runs every `afterTool` hook in reverse list order. The result's `id` and `name` never change. */
export async function applyAfterToolMiddleware(
  middleware: readonly RuntimeMiddleware[],
  result: ToolResult,
  context: RuntimeMiddlewareToolResultContext
): Promise<RuntimeMiddlewareApplied<ToolResult>> {
  let value = result;
  const editedBy: string[] = [];
  for (const entry of [...middleware].reverse()) {
    const callback = declaredField(entry, "afterTool");
    if (callback === undefined) continue;
    const next = await applyMiddlewareHook(callback, entry, [value, context]);
    if (next === undefined) continue;
    if (!isObject(next) || typeof next.ok !== "boolean" || !("content" in next)) {
      throw invalid(entry.name, "afterTool", "a tool result with ok and content");
    }
    value = { ...next, id: result.id, name: result.name };
    editedBy.push(entry.name);
  }
  return { value, editedBy };
}

/**
 * The `argumentsEditedBy` and `resultEditedBy` lists a journal record kept, so a replayed result
 * reports the middleware edits of the run that first produced it. Anything else is dropped.
 */
export function journaledMiddlewareEdits(metadata: JsonObject | undefined): JsonObject {
  const edits: JsonObject = {};
  for (const key of ["argumentsEditedBy", "resultEditedBy"] as const) {
    const names = metadata?.[key];
    if (Array.isArray(names) && names.length > 0 && names.every((name) => typeof name === "string")) {
      edits[key] = [...names];
    }
  }
  return edits;
}

/** True when any middleware in the list defines `hook`. */
export function hasRuntimeMiddlewareHook(
  middleware: readonly RuntimeMiddleware[],
  hook: (typeof HOOKS)[number]
): boolean {
  return middleware.some((entry) => declaredField(entry, hook) !== undefined);
}

// The read that never takes a field from Object.prototype. At the end so that no line above it moves.
import { declaredField } from "./declared-field.js";

/**
 * The model-call and tool-call counts one run keeps. A `runJson` call hands one set to its first run and every
 * repair run, so `maxModelCalls` and `toolCallLimits` bound the whole call. A run given none counts from 0.
 */
export interface RuntimeCallCounts {
  modelCalls: number;
  maxModelCalls: number | undefined;
  readonly tools: Map<ToolName, number>;
  toolTotal: number;
}

/** A fresh set of counts, all 0. */
export function createRuntimeCallCounts(): RuntimeCallCounts {
  return { modelCalls: 0, maxModelCalls: undefined, tools: new Map(), toolTotal: 0 };
}

const RUN_CALL_COUNTS: unique symbol = Symbol("omega.runCallCounts");

/** A copy of `options` that carries `counts`, as an own enumerable property so it survives a spread. */
export function withRunCallCounts<T extends object>(options: T, counts: RuntimeCallCounts): T {
  return Object.assign({ ...options }, { [RUN_CALL_COUNTS]: counts });
}

/** The counts `options` carries, if it carries its own. */
export function runCallCounts(options: object): RuntimeCallCounts | undefined {
  return Object.hasOwn(options, RUN_CALL_COUNTS) ? (options as { [RUN_CALL_COUNTS]?: RuntimeCallCounts })[RUN_CALL_COUNTS] : undefined;
}

/**
 * What `runJson` needs to bound a whole call: `options` carrying one set of counts for the first run and every
 * repair run, and `budgetSpent`, which says why no repair turn may start (undefined while `maxModelCalls` has room).
 */
export function runJsonCallBudget<T extends object>(options: T): { readonly options: T; readonly budgetSpent: () => string | undefined } {
  const counts = createRuntimeCallCounts();
  return {
    options: withRunCallCounts(options, counts),
    budgetSpent: () => counts.maxModelCalls !== undefined && counts.modelCalls >= counts.maxModelCalls ? `maxModelCalls (${counts.maxModelCalls}) spent` : undefined
  };
}

/** Per-run additions to the context middleware receives. */
export interface RuntimeMiddlewareContext {
  /** The `runContext` run option, by reference; absent when the run was not given one. */
  readonly runContext?: object;
}

/** The refusal of a call whose arguments a middleware changed after it declared, with `editsArguments`, that it would not. */
export const UNDECLARED_ARGUMENTS_EDIT = "A middleware changed this call's arguments after declaring that it does not, so the call was not run.";

/** Whether `middleware` may edit `call`. Anything but an own `false`, or a predicate that returns `false`, is a yes. */
export function runtimeMiddlewareMayEditArguments(middleware: RuntimeMiddleware, call: ToolCall, context: RuntimeMiddlewareContext): boolean {
  if (declaredField(middleware, "beforeTool") === undefined && declaredField(middleware, "wrapToolCall") === undefined) return false;
  const declaration = declaredField(middleware, "editsArguments");
  if (typeof declaration !== "function") return declaration !== false;
  try {
    return applyMiddlewareHook(declaration, middleware, [structuredClone(call), context]) !== false;
  } catch {
    return true;
  }
}

/** `applyBeforeToolMiddleware` for a call every host hook declared it leaves alone: an edit, returned or made in place, refuses the call. */
export async function applyUneditedBeforeToolMiddleware(
  middleware: readonly RuntimeMiddleware[],
  call: ToolCall,
  context: RuntimeMiddlewareContext
): Promise<RuntimeMiddlewareApplied<ToolCall>> {
  const declared = canonicalJson(call.arguments);
  const applied = await applyBeforeToolMiddleware(middleware, call, context);
  if (canonicalJson(applied.value.arguments) === declared) return applied;
  return { value: applied.value, editedBy: applied.editedBy, limit: "refuse", limitMessage: UNDECLARED_ARGUMENTS_EDIT };
}

import { canonicalJson } from "./canonical-json.js";
