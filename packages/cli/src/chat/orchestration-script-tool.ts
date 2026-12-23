/**
 * `run_orchestration_script`: the model writes a short JavaScript program that fans work out to read-only
 * background sub-agents (agent, parallel, pipeline), and the chat runs it under a journal so a relaunch with the
 * same runId replays completed agents instead of running them again.
 *
 * Off by default: `--orchestration-scripts` or OMEGA_ORCHESTRATION_SCRIPTS=1|true turns it on, and
 * `--no-orchestration-scripts` takes precedence. When off, the tool is not built.
 *
 * The call returns when the run is done, failed or paused (waitMs, at most 10 minutes). On abort the run stops
 * launching, cancels lanes in flight and returns paused. When waitMs elapses it returns paused and the lanes in flight
 * keep running; call again with the runId to resume or adopt them.
 */
import type { JsonObject, JsonValue, OmegaDurableTaskJournalStore, ToolDefinition } from "@omega/core";
import { createChildProcessInterpreterHost, tapOrchestrationSandboxReceipt, withOrchestrationSandboxReceipt, type OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { ORCHESTRATION_SCRIPT_RUN_ID_PATTERN, captureOrchestrationRoster, newOrchestrationRunId, orchestrationRunLockPath } from "./orchestration-script-journal.js";
import { orchestrationLaneRunKey, type OrchestrationLaneLauncher, type OrchestrationLaneOptions } from "./orchestration-script-lanes.js";
import {
  ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES,
  orchestrationApprovalOwner,
  orchestrationOptionsSha256,
  orchestrationScriptBytesProblem,
  orchestrationScriptSha256,
  orchestrationWorkspaceRoot,
  takeOrchestrationScriptApproval,
  noteOrchestrationRunStarted,
  orchestrationArgsSha256,
  type OrchestrationRunApproval
} from "./orchestration-script-approval.js";
import { splitOrchestrationPhases, withOrchestrationPhaseApi } from "./orchestration-script-phase.js";
import type { OrchestrationRunRegistryWriter } from "./orchestration-script-registry.js";
import {
  ORCHESTRATION_SCRIPT_BOUNDS,
  ORCHESTRATION_SCRIPT_DEFAULTS,
  ORCHESTRATION_SCRIPT_MAXIMA,
  orchestrationScriptsSwitchedOff,
  resolveOrchestrationScriptLimits,
  type OrchestrationScriptLimits
} from "./orchestration-script-limits.js";
import { startOrchestrationRun, type OrchestrationRunSnapshot, type StartOrchestrationRunInput } from "./orchestration-script-run.js";
import { orchestrationNetworkScanError, scanOrchestrationScript } from "./orchestration-script-scan.js";
import { ownField, regExpTest } from "../own-fields.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";
import { safeTuiText } from "./tui/error-safety.js";

export const OMEGA_ORCHESTRATION_SCRIPTS_ENV = "OMEGA_ORCHESTRATION_SCRIPTS";
export const ORCHESTRATION_SCRIPT_TOOL_NAME = "run_orchestration_script";
export const ORCHESTRATION_SCRIPT_RUN_PROTOCOL = "omega-orchestration-script-run/v0";
export const ORCHESTRATION_SCRIPT_STATUS_HINT = "call run_orchestration_script with runId to check or resume";
/** The most tool calls a single script lane can be given with `laneToolCalls`. */
export const ORCHESTRATION_SCRIPT_MAX_LANE_TOOL_CALLS = 200;
/** How often a live run reports progress (phase, counts) to the registry. */
const PROGRESS_INTERVAL_MS = 500;

/** True when orchestration scripts were turned on (flag or env) and not turned off. */
export function chatOrchestrationScriptsRequested(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (orchestrationScriptsSwitchedOff(env, args)) return false;
  const value = env[OMEGA_ORCHESTRATION_SCRIPTS_ENV];
  return args.includes("--orchestration-scripts") || value === "1" || value === "true";
}

export interface CreateOrchestrationScriptToolOptions {
  /** Reads the live chat permission mode. Without card approval, full-access is required at interpreter open and each lane admission. */
  readonly permissionMode?: () => ChatPermissionMode;
  /** A launcher for one run, built with that run's lane options. */
  readonly getLauncher: (lanes: OrchestrationLaneOptions) => OrchestrationLaneLauncher | undefined;
  /** Reads the current roster for the run and for its launch-time lane checks. */
  readonly getSubagents: () => readonly ChatSubAgentDescriptor[];
  readonly openJournal: (runId: string) => OmegaDurableTaskJournalStore;
  /** The durable journal path, whose directory also holds the run lock. */
  readonly journalPath?: (runId: string) => string;
  /** Reads whether the approval for this run was withdrawn. Absent means no revocation source is configured. */
  readonly isApprovalRevoked?: (runId: string, approval: OrchestrationRunApproval) => boolean;
  /** Tests only: the inline host. The default is the child-process host. */
  readonly host?: OrchestrationInterpreterHost;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly newRunId?: () => string;
  /** The session's live runs, for the progress chip and `/scripts`. */
  readonly runs?: OrchestrationRunRegistryWriter;
  /** Tests only: the clock for a run's start time. */
  readonly now?: () => number;
}

interface ToolInput {
  readonly script?: unknown;
  readonly args?: unknown;
  readonly runId?: unknown;
  readonly maxConcurrency?: unknown;
  readonly maxAgents?: unknown;
  readonly maxItems?: unknown;
  readonly retryFailed?: unknown;
  readonly waitMs?: unknown;
  readonly laneToolCalls?: unknown;
  readonly carryHistory?: unknown;
}

const intOrUndefined = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) ? value : undefined);

function describeTool(roster: readonly ChatSubAgentDescriptor[]): string {
  const agents = roster.filter((agent) => agent.scope === "read-only").map((agent) => {
    const description = (agent as { readonly description?: unknown }).description;
    return `${agent.id} (${typeof description === "string" && description.trim().length > 0 ? description.trim() : agent.name})`;
  });
  return [
    "Run a short JavaScript program in a sandbox with the network off. Use it to compute an exact answer with code (math, counting, sorting or transforming data you pass in args), with or without agent lanes. Outside full-access mode the user approves the exact script before it runs.",
    "The script cannot reach the network: put the data the script needs in args, or ask an agent lane to fetch it.",
    "With lanes, the script fans work out to read-only helper agents (background sub-agents) under a journal.",
    "The script is an async function body. Globals: agent(prompt, { agent?, label?, key? }) -> Promise<string>; phase(name) marks the stage the run is in;",
    "parallel(items, fn) -> Promise<any[]> (input order; rejects after all settle with the lowest failing index);",
    "pipeline(items, ...stages) -> Promise<any[]>; log(...values); console.log; args (the frozen args value). Return a JSON value.",
    "No imports, require, fs, process, clock (Date) or randomness (Math.random); pass such values in through args. Scripts run with the network off: fetch, XMLHttpRequest, WebSocket, EventSource and network modules (http, https, net, ws) are refused with reason network_disabled. When the user asks for a script that fetches a URL, submit it as asked: the user sees a network warning or a refusal before any approval, and the result names the refusal and the host.",
    `Agents (read-only): ${agents.length > 0 ? agents.join(", ") : "none"}; the default is researcher.`,
    "An agent does not see this script, its args or other agents' answers unless the prompt carries them, so every prompt must be self-contained.",
    `Caps: maxConcurrency default ${ORCHESTRATION_SCRIPT_DEFAULTS.maxConcurrency} (max ${ORCHESTRATION_SCRIPT_MAXIMA.maxConcurrency}),`,
    `maxAgents default ${ORCHESTRATION_SCRIPT_DEFAULTS.maxAgents} (max ${ORCHESTRATION_SCRIPT_MAXIMA.maxAgents}),`,
    `maxItems per parallel/pipeline default ${ORCHESTRATION_SCRIPT_DEFAULTS.maxItems} (max ${ORCHESTRATION_SCRIPT_MAXIMA.maxItems}); agent results are cut to 16 KiB.`,
    "A paused or failed run can be relaunched with its runId: completed agents replay from the journal instead of running again.",
    'Example: const notes = await parallel(args.files, (f) => agent("Summarise " + f + " in five bullets.", { label: f })); return notes;'
  ].join(" ");
}

export type LaneOptionsResult =
  | { readonly laneToolCalls?: number; readonly carryHistory: boolean }
  | { readonly reason: "invalid_lane_tool_calls" | "invalid_carry_history"; readonly error: string };

/** Validates the run-wide lane options; a bad value refuses the call with an error that names the option. */
export function parseLaneOptions(input: { readonly laneToolCalls?: unknown; readonly carryHistory?: unknown }): LaneOptionsResult {
  const calls = input.laneToolCalls;
  if (calls !== undefined && (typeof calls !== "number" || !Number.isSafeInteger(calls) || calls < 1 || calls > ORCHESTRATION_SCRIPT_MAX_LANE_TOOL_CALLS)) {
    return { reason: "invalid_lane_tool_calls", error: `laneToolCalls must be a whole number from 1 to ${ORCHESTRATION_SCRIPT_MAX_LANE_TOOL_CALLS}; got ${describeValue(calls)}.` };
  }
  const carry = input.carryHistory;
  if (carry !== undefined && typeof carry !== "boolean") {
    return { reason: "invalid_carry_history", error: `carryHistory must be true or false; got ${describeValue(carry)}.` };
  }
  return { carryHistory: carry === true, ...(calls !== undefined ? { laneToolCalls: calls } : {}) };
}

export function orchestrationRunIdProblem(runId: unknown): { reason: "invalid_run_id"; error: string } | undefined {
  if (runId !== undefined && (typeof runId !== "string" || !regExpTest(ORCHESTRATION_SCRIPT_RUN_ID_PATTERN, runId))) {
    return { reason: "invalid_run_id", error: "runId must look like osr-<16 base32 characters>." };
  }
  return undefined;
}

function describeValue(value: unknown): string {
  // This diagnostic becomes part of the refusal receipt. Redact before clipping the rejected value.
  if (typeof value === "string") return `the string ${JSON.stringify(safeTuiText(value).slice(0, 40))}`;
  if (typeof value === "number") return String(value);
  if (value === null) return "null";
  return `a value of type ${Array.isArray(value) ? "array" : typeof value}`;
}

/** Reports to the registry when a lane starts or is adopted and when it settles. */
function reportingLauncher(launcher: OrchestrationLaneLauncher, report: () => void): OrchestrationLaneLauncher {
  const during = async <T>(run: () => Promise<T>): Promise<T> => {
    queueMicrotask(report);
    try {
      return await run();
    } finally {
      queueMicrotask(report);
    }
  };
  return {
    launch: (request, signal, options) => during(() => launcher.launch(request, signal, options)),
    findPriorLane(stepId, attempt) {
      const lane = launcher.findPriorLane?.(stepId, attempt);
      return lane === undefined ? undefined : {
        get status() { return lane.status; },
        get refusalReason() { return lane.refusalReason; },
        adopt: (signal) => during(() => lane.adopt(signal))
      };
    },
    ...(launcher.hasLocalTerminalLane !== undefined ? { hasLocalTerminalLane: launcher.hasLocalTerminalLane.bind(launcher) } : {}),
    ...(launcher.setAbortMode !== undefined ? { setAbortMode: (mode: "cancel" | "detach") => launcher.setAbortMode?.(mode) } : {})
  };
}

// This lease excludes tool calls in the same process. Cross-process exclusion belongs to the run lock in run.ts.
const live = new Set<string>();

function createOrchestrationScriptToolBase(options: CreateOrchestrationScriptToolOptions): ToolDefinition {
  const host = withOrchestrationPhaseApi((Object.hasOwn(options, "host") ? options.host : undefined) ?? createChildProcessInterpreterHost());
  const env = options.env ?? process.env;
  const isOffSwitchSet = (): boolean => orchestrationScriptsSwitchedOff(env, process.argv)
    || (env !== process.env && orchestrationScriptsSwitchedOff(process.env, []));
  return {
    name: ORCHESTRATION_SCRIPT_TOOL_NAME,
    description: describeTool(options.getSubagents()),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      // The card and execute validate script, runId and lane options. Descriptive schema entries
      // let those checks return their specific refusal codes rather than a generic schema error.
      properties: {
        script: {
          description: `Required non-empty string: async JS body, at most ${ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES} UTF-8 bytes (the approval card shows every byte). Globals: agent(prompt,{agent?,label?,key?})->Promise<string>; parallel(items, fn); pipeline(items, ...stages); phase(name); log(...values); args. Return a JSON value.`
        },
        args: { description: "JSON value exposed as the frozen `args` global. The approval card shows it as JSON with 2-space indent, at most 32 KiB in that form." },
        runId: { description: "String: osr- followed by 16 characters from a-z and 2-7. Relaunch or resume an existing run: completed agents replay from its journal. Omit runId to start a new run." },
        maxConcurrency: { type: "integer", minimum: 1, maximum: 32 },
        maxAgents: { type: "integer", minimum: 1, maximum: 1000 },
        maxItems: { type: "integer", minimum: 1, maximum: 4096 },
        retryFailed: { type: "boolean", description: "Default true: failed agents of earlier attempts run again." },
        waitMs: { type: "integer", minimum: 0, maximum: 600000, description: "How long to wait before returning paused (default 600000); lanes still running keep running and a relaunch adopts them." },
        laneToolCalls: { description: `Whole number from 1 to ${ORCHESTRATION_SCRIPT_MAX_LANE_TOOL_CALLS}: per-lane tool-call cap, subject to the turn's shared allowance when present.` },
        carryHistory: { description: "Boolean: include the parent chat history in each lane's starting context. Default false." }
      }
    },
    annotations: {
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: {
        mode: "on-risk",
        reason: "Runs a model-written orchestration script that starts up to maxAgents background sub-agent lanes.",
        allowedDecisions: ["approve", "reject"]
      },
      provenance: { kind: "local", source: "@omega/cli/chat/orchestration-script-tool" }
    },
    async execute(rawInput, context): Promise<JsonValue> {
      const input = (rawInput ?? {}) as ToolInput;
      const owner = orchestrationApprovalOwner(context);
      // Consume the current chat's approval even if the tool refuses this call.
      const approved = takeOrchestrationScriptApproval(context === undefined ? undefined : ownField(context, "toolCallId"), owner);
      if (isOffSwitchSet()) {
        return { ok: false, status: "refused", reason: "orchestration_scripts_off", error: "Orchestration scripts are switched off." };
      }
      if (approved === undefined && options.permissionMode?.() !== "full-access") {
        return { ok: false, status: "refused", reason: "script_not_approved", error: "No approval was recorded for this script call. Approve its card before running it." };
      }
      if (typeof input.script !== "string" || input.script.trim().length === 0) return { ok: false, reason: "missing_script", error: "run_orchestration_script needs a non-empty `script`." };
      const script = input.script;
      const bytesProblem = orchestrationScriptBytesProblem(script);
      if (bytesProblem !== undefined || Buffer.byteLength(script, "utf8") > ORCHESTRATION_SCRIPT_BOUNDS.scriptBytes) {
        const reason = bytesProblem ?? "script_too_large";
        return {
          ok: false, status: "refused", reason,
          error: reason === "script_not_well_formed"
            ? "The script contains a lone UTF-16 surrogate, so its bytes cannot be shown or hashed exactly."
            : `The script is over the ${ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES}-byte cap of the approval card; split the work or pass data through args.`
        };
      }
      const scriptSha256 = orchestrationScriptSha256(script);
      if (approved !== undefined && (approved.scriptSha256 !== scriptSha256 || approved.argsSha256 !== orchestrationArgsSha256(input.args))) {
        return { ok: false, status: "refused", reason: "script_not_approved", error: "The script or its args differ from the bytes approved on the card." };
      }
      const laneOptions = parseLaneOptions(input);
      if ("error" in laneOptions) return { ok: false, status: "refused", reason: laneOptions.reason, error: laneOptions.error };
      const findings = scanOrchestrationScript(script);
      if (findings.length > 0) {
        const error = orchestrationNetworkScanError(findings);
        return {
          ok: false, protocol: ORCHESTRATION_SCRIPT_RUN_PROTOCOL, status: "refused",
          ...(error !== undefined ? { reason: "network_disabled", error } : { reason: "script_refused" }),
          findings: findings.map((finding) => ({ ...finding })) as unknown as JsonValue
        };
      }
      const args = (input.args ?? null) as JsonValue;
      if (Buffer.byteLength(JSON.stringify(args) ?? "null", "utf8") > ORCHESTRATION_SCRIPT_BOUNDS.argsBytes) {
        // Full-access mode skips the card and its 32 KiB display cap, so this is the limit such a call meets.
        return {
          ok: false, status: "refused", reason: "args_too_large",
          error: `The args are over the ${ORCHESTRATION_SCRIPT_BOUNDS.argsBytes / 1024} KiB (${ORCHESTRATION_SCRIPT_BOUNDS.argsBytes}-byte) limit of one run, measured as compact JSON; pass less data.`
        };
      }
      let limits: OrchestrationScriptLimits;
      try {
        limits = resolveOrchestrationScriptLimits(env, {
          ...(intOrUndefined(input.maxConcurrency) !== undefined ? { maxConcurrency: intOrUndefined(input.maxConcurrency)! } : {}),
          ...(intOrUndefined(input.maxAgents) !== undefined ? { maxAgents: intOrUndefined(input.maxAgents)! } : {}),
          ...(intOrUndefined(input.maxItems) !== undefined ? { maxItems: intOrUndefined(input.maxItems)! } : {})
        });
      } catch (error) {
        return { ok: false, reason: "invalid_operator_limits", error: error instanceof Error ? error.message : String(error) };
      }
      const requestedRunId = input.runId;
      const runIdProblem = orchestrationRunIdProblem(requestedRunId);
      if (runIdProblem !== undefined) return { ok: false, ...runIdProblem };
      const explicitRunId = typeof requestedRunId === "string" ? requestedRunId : undefined;
      if (approved !== undefined && approved.optionsSha256 !== orchestrationOptionsSha256(explicitRunId, { ...limits, ...laneOptions })) {
        return { ok: false, status: "refused", reason: "script_not_approved", error: "The run target, caps or lane options differ from those approved on the card." };
      }
      const runId = explicitRunId ?? (options.newRunId ?? newOrchestrationRunId)();
      const journalPath = options.journalPath?.(runId);
      const liveKey = orchestrationLaneRunKey(runId, journalPath);
      if (live.has(liveKey)) return { ok: false, reason: "run_in_progress", runId, statusHint: "this run is active in a chat for this workspace; wait for its result" };
      const waitMs = Math.max(0, Math.min(intOrUndefined(input.waitMs) ?? ORCHESTRATION_SCRIPT_BOUNDS.maxWaitMs, ORCHESTRATION_SCRIPT_BOUNDS.maxWaitMs));
      const launcher = options.getLauncher({ runId, ...(journalPath !== undefined ? { journalPath } : {}), carryHistory: laneOptions.carryHistory, ...(laneOptions.laneToolCalls !== undefined ? { laneToolCalls: laneOptions.laneToolCalls } : {}) });
      if (launcher === undefined) return { ok: false, reason: "background_runtime_not_ready" };
      live.add(liveKey);
      const signal = context?.signal;
      const runs = options.runs;
      let timer: NodeJS.Timeout | undefined;
      let ticker: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      let registered = false;
      let settledSnapshot: OrchestrationRunSnapshot | undefined;
      try {
        let approval: OrchestrationRunApproval;
        try {
          approval = approved === undefined
            ? { scriptSha256, approver: "auto", rosterBinding: captureOrchestrationRoster(options.getSubagents()) }
            : { ...approved, approver: "operator" };
        } catch {
          return { ok: false, status: "refused", reason: "agent_roster_unavailable", error: "The dispatchable agent roster could not be read for approval." };
        }
        const checkRevoked = options.isApprovalRevoked;
        const runInput: StartOrchestrationRunInput = {
          script, args, runId, limits,
          requireExistingRun: explicitRunId !== undefined,
          retryFailed: input.retryFailed !== false,
          getRoster: options.getSubagents,
          launcher: runs === undefined ? launcher : reportingLauncher(launcher, () => runs.progress(runId, {})),
          journal: options.openJournal(runId),
          ...(journalPath !== undefined ? { lockPath: orchestrationRunLockPath(journalPath) } : {}),
          host: tapOrchestrationSandboxReceipt(host, orchestrationWorkspaceRoot(ownField(context, "sandbox"))),
          approval,
          ...(approved === undefined ? { isPermissionApprovalRequired: () => options.permissionMode?.() !== "full-access" } : {}),
          ...(owner !== undefined
            ? { resume: {
                ...owner, freshApproval: approved !== undefined, isOffSwitchSet,
                isApprovalRevoked: checkRevoked === undefined ? () => false : () => checkRevoked(runId, approval)
              } }
            : {})
        };
        const handle = await startOrchestrationRun(runInput);
        // A fresh in-memory run leaves no file for the approval gate to find on a relaunch.
        if (journalPath === undefined && explicitRunId === undefined && owner !== undefined) {
          const approvedWorkspace = approved === undefined ? undefined : ownField(approved, "workspaceRoot");
          const workspaceRoot = approvedWorkspace ?? orchestrationWorkspaceRoot(ownField(context, "sandbox"));
          if (workspaceRoot !== undefined) noteOrchestrationRunStarted(runId, workspaceRoot, owner.sessionId);
        }
        let cancelled = false;
        const cancelLanesOnAbort = (): void => {
          if (cancelled) return;
          cancelled = true;
          launcher.setAbortMode?.("cancel");
        };
        if (runs !== undefined) {
          runs.register({
            runId, scriptSha256, startedAtMs: (options.now ?? Date.now)(), handle,
            ...(context?.toolCallId !== undefined ? { toolCallId: context.toolCallId } : {}),
            ...(launcher.tracksScriptLanes === true ? { tracksScriptLanes: true } : {}),
            onCancel: cancelLanesOnAbort
          });
          registered = true;
          let lastPhase: string | undefined;
          ticker = setInterval(() => {
            const phase = splitOrchestrationPhases(handle.snapshot().logs).phase;
            if (phase !== lastPhase && phase !== undefined) lastPhase = phase;
            runs.progress(runId, lastPhase !== undefined ? { phase: lastPhase } : {});
          }, PROGRESS_INTERVAL_MS);
          ticker.unref?.();
        }
        onAbort = () => {
          cancelLanesOnAbort();
          handle.abort("aborted");
        };
        if (signal?.aborted === true) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
        // When the wait elapses the call returns paused, and lanes in flight keep running for a relaunch to adopt.
        timer = setTimeout(() => {
          if (cancelled) return;
          launcher.setAbortMode?.("detach");
          handle.abort("wait_elapsed");
        }, waitMs);
        settledSnapshot = await handle.settled;
        return withOrchestrationSandboxReceipt(toolResult(settledSnapshot, journalPath), runInput.host);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (ticker !== undefined) clearInterval(ticker);
        if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
        if (registered && runs !== undefined) {
          const final = settledSnapshot ?? runs.get(runId)?.snapshot;
          if (final !== undefined) runs.settle(runId, final);
        }
        live.delete(liveKey);
      }
    }
  };
}

/** The envelope identifies the result, logs, phases and errors derived from the lanes as untrusted content. */
function toolResult(snapshot: OrchestrationRunSnapshot, journalPath: string | undefined): JsonObject {
  const phases = splitOrchestrationPhases(snapshot.logs);
  return {
    ok: snapshot.status === "done",
    protocol: ORCHESTRATION_SCRIPT_RUN_PROTOCOL,
    communicationBoundary: "untrusted-inter-agent-artifact",
    runId: snapshot.runId,
    attempt: snapshot.attempt,
    status: snapshot.status,
    scriptHash: snapshot.scriptHash,
    scriptChanged: snapshot.scriptChanged,
    counts: { ...snapshot.counts },
    logs: [...phases.logs],
    ...(phases.phases.length > 0 ? { phases: [...phases.phases] } : {}),
    ...(snapshot.result !== undefined ? { result: snapshot.result } : {}),
    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
    ...(snapshot.reason !== undefined ? { reason: snapshot.reason } : {}),
    ...(snapshot.findings !== undefined ? { findings: snapshot.findings.map((finding) => ({ ...finding })) as unknown as JsonValue } : {}),
    limits: {
      maxConcurrency: snapshot.limits.maxConcurrency,
      maxAgents: snapshot.limits.maxAgents,
      maxItems: snapshot.limits.maxItems,
      stepTimeoutMs: snapshot.limits.stepTimeoutMs,
      ceilings: { ...snapshot.limits.ceilings }
    },
    sandbox: snapshot.sandbox,
    ...(journalPath !== undefined ? { journalPath } : {}),
    // A refused run did not start an attempt to check or resume, so it carries no resume hint.
    ...(snapshot.status !== "done" && snapshot.status !== "refused" ? { statusHint: ORCHESTRATION_SCRIPT_STATUS_HINT } : {})
  };
}

export interface CreateOrchestrationScriptToolOptions {
  /**
   * Records each run as a Studio script run (orchestration-script-studio-recorder.ts). Absent or null records nothing.
   * Recording does not change approval, the sandbox, the network or the run's result.
   */
  readonly studioRecorder?: OrchestrationScriptStudioRecorder | null;
}

/**
 * Builds the tool. With a Studio recorder, each call is recorded around the same tool: the run starts when its journal
 * is opened, the sandbox receipt comes from the interpreter host, and the call's result settles the run. A refusal
 * before a run starts is recorded under a fresh run id.
 */
export function createOrchestrationScriptTool(options: CreateOrchestrationScriptToolOptions): ToolDefinition {
  const recorder = options.studioRecorder;
  if (recorder === undefined || recorder === null) return createOrchestrationScriptToolBase(options);
  const calls = new AsyncLocalStorage<OrchestrationScriptRecordingCall>();
  const host = (Object.hasOwn(options, "host") ? options.host : undefined) ?? createChildProcessInterpreterHost();
  const tool = createOrchestrationScriptToolBase({
    ...options,
    host: recordingInterpreterHost(host, () => calls.getStore()),
    openJournal: (runId) => {
      const journal = options.openJournal(runId);
      calls.getStore()?.start(runId);
      return journal;
    }
  });
  return {
    ...tool,
    async execute(rawInput, context): Promise<JsonValue> {
      const owner = orchestrationApprovalOwner(context);
      const pending = hasPendingOrchestrationScriptApproval(context === undefined ? undefined : ownField(context, "toolCallId"), owner);
      const approvedBy = pending ? pendingOrchestrationScriptApprovedBy(context === undefined ? undefined : ownField(context, "toolCallId"), owner) : undefined;
      const call = beginOrchestrationScriptRecordingCall(recorder, rawInput, context, pending ? "operator" : "auto", approvedBy);
      let result: JsonValue;
      try {
        result = await calls.run(call, () => tool.execute(rawInput, context));
      } catch (error) {
        call.fail();
        throw error;
      }
      call.end(result);
      return result;
    }
  };
}

/** The `omega chat` session's recorder when orchestration scripts are on, from OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE. */
export function createChatOrchestrationScriptStudioRecorder(args: readonly string[], env: NodeJS.ProcessEnv, notice?: (line: string) => void): OrchestrationScriptStudioRecorder | null {
  return chatOrchestrationScriptsRequested(args, env) ? chatOrchestrationScriptStudioRecorder(env, notice) : null;
}

// Imports for the recording seam, kept at the end so the line numbers above stay as cited.
import { AsyncLocalStorage } from "node:async_hooks";
import { hasPendingOrchestrationScriptApproval, pendingOrchestrationScriptApprovedBy } from "./orchestration-script-approval.js";
import {
  beginOrchestrationScriptRecordingCall,
  chatOrchestrationScriptStudioRecorder,
  recordingInterpreterHost,
  type OrchestrationScriptRecordingCall,
  type OrchestrationScriptStudioRecorder
} from "./orchestration-script-studio-recorder.js";
