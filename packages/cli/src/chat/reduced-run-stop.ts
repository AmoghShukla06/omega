/**
 * reduced-run-stop — a run in a REDUCED directory that nobody can answer stops at the first command, network tool or
 * forge tool (lead ruling on L02-F01b open question 1: fail fast).
 *
 * In a directory the operator ran reduced, every command, every tool that reaches the network and, with a forge, every
 * forge tool goes to the surface's approval gate (unattended-trust-gate.ts). A run with nobody to answer used to have
 * that call refused and carry on: the model read the refusal, answered, and the run ended as a success (exit 0 and a
 * `run.finished` trace). A chat whose output is a terminal but whose input is a script read the next scripted line as
 * the answer, or waited for one that never came. Such a run now stops at that call, before it runs: the approval
 * handler throws {@link ReducedDirectoryRunStopped}, core ends the run (`tool.approval.requested`, then `run.failed`
 * with this error's class and code), and the surface reports the stop and exits 1. Its message names
 * `omega permissions trust-directory trusted`. Full access, a trusted directory and a run someone can answer keep
 * their approval paths; an undecided directory is reduced, so a run nobody can answer stops there too.
 */
import type { RuntimeContext, ToolApprovalDecision, ToolApprovalHandler, ToolApprovalRequest } from "@omega/core"; import { AsyncLocalStorage } from "node:async_hooks";
import { FORGE_TOOL_NAME, IMPROVE_TOOL_NAME } from "@omega/core";
import { SHELL_LIKE_TOOL_NAMES } from "./approval-gate.js";
import { resolveDirectoryKey } from "./directory-trust.js";
import type { ChatCommandIo, ChatTurnRecord } from "./types.js";
import { TRUST_DIRECTORY_COMMAND, toolReachesNetwork, type ForgeToolMembership } from "./unattended-trust-gate.js";
import { writeOut } from "./utils.js";

/** The `code` of {@link ReducedDirectoryRunStopped}, which core records on the run's `run.failed` trace event. */
export const REDUCED_DIRECTORY_STOPPED_CODE = "OMEGA_REDUCED_DIRECTORY_STOPPED";

/** Why a reduced directory sends a call to the gate: it runs a command, it reaches the network, or it is the forge's. */
export type ReducedRoutedCallKind = "command" | "network" | "forge";

/** The command tools: chat's shell-like tools and `omega code-worker`'s `terminal.exec`. */
const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set([...SHELL_LIKE_TOOL_NAMES, "terminal.exec"]);

const KIND_PHRASE: Readonly<Record<ReducedRoutedCallKind, string>> = {
  command: "runs a command",
  network: "reaches the network",
  forge: "is a forge tool, whose code can read files and reach the network"
};

/** Thrown by an approval handler to end a run that nobody can answer at a call a REDUCED directory sends to the gate. */
export class ReducedDirectoryRunStopped extends Error {
  override readonly name = "ReducedDirectoryRunStopped";
  readonly code = REDUCED_DIRECTORY_STOPPED_CODE;
  /** Never retried or replayed: the same turn would stop at the same call. */
  readonly retryable = false;
  readonly replaySafe = false;
  readonly toolName: string;
  readonly kind: ReducedRoutedCallKind;
  readonly directory: string;

  constructor(input: { readonly toolName: string; readonly kind: ReducedRoutedCallKind; readonly directory: string; readonly why: string }) {
    super(
      `Stopped: ${input.toolName} ${KIND_PHRASE[input.kind]}, and this directory is running REDUCED (directory trust), ` +
        `so it asks before it runs, but nobody can answer this run (${input.why}). ${input.toolName} did not run. ` +
        `To allow it, run \`${TRUST_DIRECTORY_COMMAND}\` in ${input.directory}, at a terminal, ` +
        "or run the task from `omega chat` at a terminal, which can ask you first."
    );
    this.toolName = input.toolName;
    this.kind = input.kind;
    this.directory = input.directory;
  }
}

/** Whether `error`, or an error in its `cause` chain, is a {@link ReducedDirectoryRunStopped}. */
export function reducedDirectoryRunStop(error: unknown): ReducedDirectoryRunStopped | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof ReducedDirectoryRunStopped) return current;
    current = typeof current === "object" ? (current as { readonly cause?: unknown }).cause : undefined;
  }
  return undefined;
}

/**
 * Which of the three a call is, or `undefined` when a reduced directory does not send it to the gate: a command tool by
 * name, a forge tool by membership, else a tool that declares it reaches the network ({@link toolReachesNetwork}).
 */
export function reducedRoutedCallKind(
  request: Pick<ToolApprovalRequest, "toolName" | "annotations">,
  isForgeCall?: (toolName: string) => boolean
): ReducedRoutedCallKind | undefined {
  const name = String(request.toolName);
  if (COMMAND_TOOL_NAMES.has(name)) return "command";
  if (isForgeCall?.(name) === true) return "forge";
  return toolReachesNetwork(request.annotations) ? "network" : undefined;
}

/**
 * A forge's calls by name: `forge_tool`, `improve_tool` and every tool it adopted or restored. Name-keyed, unlike the
 * routing (`forgeToolCalls`): here a match only turns a call nobody can answer from a refusal into a stop.
 */
export function forgeCallsByName(forge: ForgeToolMembership | undefined): ((toolName: string) => boolean) | undefined {
  if (forge === undefined) return undefined;
  return (toolName) => toolName === FORGE_TOOL_NAME || toolName === IMPROVE_TOOL_NAME || forge.registeredTools().some((tool) => tool.name === toolName);
}

/** Holds the first stop a handler threw, so a surface sees it even when a nested run (a sub-agent) caught it. */
export interface ReducedRunStopLatch { // and every refusal the run went on past, with how many the surface has printed
  stopped?: ReducedDirectoryRunStopped; refusals?: ReducedRunRefusal[]; refusalsReported?: number;
}

export interface ReducedRunStopInput {
  readonly trustAllowsAutoApprovals: () => boolean;
  /** The directory trust is keyed to, named in the message. */
  readonly directory: string;
  /** Why nobody can answer, in a few words: "this session has no terminal". */
  readonly why: string;
  /** Full access approves every call, so it never stops. */
  readonly fullAccess?: () => boolean;
  readonly isForgeCall?: (toolName: string) => boolean;
  readonly latch?: ReducedRunStopLatch; /** Where a refused call is listed, in a REDUCED directory ({@link recordReducedRunRefusal}). */ readonly refusals?: ReducedRunRefusal[];
}

/** The stop for `request`, or `undefined` when the call is not one a reduced directory sends to the gate. */
export function reducedRunStopFor(request: Pick<ToolApprovalRequest, "toolName" | "annotations">, input: ReducedRunStopInput): ReducedDirectoryRunStopped | undefined {
  if (input.fullAccess?.() === true || input.trustAllowsAutoApprovals()) return undefined;
  const kind = reducedRoutedCallKind(request, input.isForgeCall);
  if (kind === undefined) return undefined;
  const stop = new ReducedDirectoryRunStopped({ toolName: String(request.toolName), kind, directory: resolveDirectoryKey(input.directory), why: input.why });
  if (input.latch !== undefined) input.latch.stopped ??= stop;
  return stop;
}

/**
 * Wrap the approval handler of a run nobody can answer: in a REDUCED directory a command, a network tool or a forge
 * tool throws {@link ReducedDirectoryRunStopped} before the gate sees it, so the gate never asks or reads an answer.
 * Every other call, and every call in full access or a trusted directory, goes to `approveTool`; in a REDUCED (or undecided)
 * directory a call it refuses is listed in `input.refusals`, since the run goes on past it (lead ruling 120, Q2). */
export function stopReducedCallsNobodyCanAnswer(approveTool: ToolApprovalHandler, input: ReducedRunStopInput): ToolApprovalHandler {
  return async (request: ToolApprovalRequest, context: RuntimeContext): Promise<ToolApprovalDecision> => {
    const stop = reducedRunStopFor(request, input);
    if (stop !== undefined) throw stop;
    return recordReducedRunRefusal(request, await approveTool(request, context), input);
  };
}

/**
 * Why nobody can answer the line-mode chat gate, or `undefined` when someone can: a confirm handler (the full-screen
 * interface, a lane routed to it) or a terminal on both ends. A one-shot prompt reads no answer, and a script on stdin
 * under a terminal on stdout used to have its next line read as the answer. `io.stdinIsTty` overrides the check of
 * `process.stdin`; an injected `io.stdin` without it counts as typed when `isTty` holds.
 */
export function chatNobodyCanAnswer(io: Pick<ChatCommandIo, "confirm" | "oneShot" | "stdin" | "stdinIsTty">, isTty: boolean): string | undefined {
  if (io.confirm !== undefined) return undefined;
  if (!isTty) return "this session has no terminal";
  if (io.oneShot === true) return "a prompt given as an argument reads no answer";
  const stdinIsTty = io.stdinIsTty ?? (io.stdin !== undefined || process.stdin.isTTY === true);
  return stdinIsTty ? undefined : "its input is a script, not a terminal";
}

/** The chat runtime's stop option for a session nobody can answer; `{}` when someone can. */
export function chatReducedRunStopOption(
  io: Pick<ChatCommandIo, "confirm" | "oneShot" | "stdin" | "stdinIsTty">,
  isTty: boolean,
  directory: string
): { readonly reducedRunStop?: { readonly directory: string; readonly why: string } } {
  const why = chatNobodyCanAnswer(io, isTty);
  return why === undefined ? {} : { reducedRunStop: { directory, why } };
}

/** Set while a background lane runs: an artifact-only lane runs on the chat's own runtime, and its stop is its own. */
const backgroundLaneRun = new AsyncLocalStorage<true>();

/**
 * Runs `launch`, and every run it starts, as a background lane's. A stop the chat runtime's handler throws inside it
 * says "a background lane: ..." and is not held in the session's latch: the lane settles failed, and the session's
 * next turn or command goes on (background-runtime.ts).
 */
export function runAsBackgroundLane<T>(launch: () => T): T {
  return backgroundLaneRun.run(true, launch);
}

/**
 * Runs `run` outside any background lane: a lane's settle hook starts the operator's own work (a scheduled
 * `on-event` prompt, a notification), which is not the lane's, even though the lane's run is what settled.
 */
export function outsideBackgroundLane<T>(run: () => T): T {
  return backgroundLaneRun.exit(run);
}

/** True while the caller runs inside a background lane ({@link runAsBackgroundLane}), whichever runtime the lane uses. */
export function insideBackgroundLane(): boolean {
  return backgroundLaneRun.getStore() === true;
}

/**
 * The chat runtime's approval handler: `approveTool`, wrapped with {@link stopReducedCallsNobodyCanAnswer} when the
 * assembly says nobody can answer (`reducedRunStop`, from {@link chatReducedRunStopOption}) and hands in its trust.
 * The full-screen interface passes no `reducedRunStop`: a person answers its cards. The session's stops land in
 * `latch`; a background lane's ({@link runAsBackgroundLane}) do not, and name the lane.
 */
export function chatRuntimeApproveTool(
  options: {
    readonly approveTool: ToolApprovalHandler;
    readonly trustAllowsAutoApprovals?: () => boolean;
    readonly permissionMode?: () => string;
    readonly reducedRunStop?: { readonly directory: string; readonly why: string };
  },
  forge: ForgeToolMembership | undefined,
  latch: ReducedRunStopLatch
): ToolApprovalHandler {
  if (options.reducedRunStop === undefined || options.trustAllowsAutoApprovals === undefined) return options.approveTool;
  const permissionMode = options.permissionMode;
  const isForgeCall = forgeCallsByName(forge);
  const shared = {
    trustAllowsAutoApprovals: options.trustAllowsAutoApprovals,
    directory: options.reducedRunStop.directory,
    ...(permissionMode !== undefined ? { fullAccess: () => permissionMode() === "full-access" } : {}),
    ...(isForgeCall !== undefined ? { isForgeCall } : {})
  };
  const session = stopReducedCallsNobodyCanAnswer(options.approveTool, { ...shared, why: options.reducedRunStop.why, latch, refusals: (latch.refusals ??= []) });
  const lane = stopReducedCallsNobodyCanAnswer(options.approveTool, { ...shared, why: `a background lane: ${options.reducedRunStop.why}` });
  return (request, context) => (backgroundLaneRun.getStore() === true ? lane : session)(request, context);
}

/** Line mode's record of a stopped turn: `--json` gets one record with `stopped`, text mode the message. */
export function renderReducedRunStop(input: {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly turn: number;
  readonly line: string; readonly sessionId: string;
  readonly stop: ReducedDirectoryRunStopped;
}): void {
  if (input.json) {
    const record: Pick<ChatTurnRecord, "turn" | "input" | "sessionId" | "stopReason"> & { readonly error: string; readonly stopped: Record<string, string> } = {
      turn: input.turn,
      input: input.line, sessionId: input.sessionId,
      error: input.stop.message, stopReason: "failed",
      stopped: { code: input.stop.code, tool: input.stop.toolName, kind: input.stop.kind, directory: input.stop.directory }
    };
    writeOut(input.io, `${JSON.stringify(record)}\n`);
    return;
  }
  writeOut(input.io, `\n  stopped: ${input.stop.message}\n`);
}

/**
 * Runs one line-mode slash command. Some commands, such as `/delegate` and `/plan`, start a nested run on the chat's
 * runtime, so a stop can end that run too. `/delegate` let the stop out of `chatCommand`, past the cleanup that stops
 * the stdio MCP children, so the process never exited. `/plan` caught it and printed its own error, so chat read on
 * and exited 0. Here a stop the command throws is held in `latch`, as one it caught already is. The caller then ends
 * the session on the latch, as it does after a model turn. Any other error is rethrown.
 */
export async function dispatchHoldingReducedRunStop(dispatch: () => Promise<boolean>, latch: ReducedRunStopLatch): Promise<boolean> {
  try {
    return await dispatch();
  } catch (error) {
    const stop = reducedDirectoryRunStop(error);
    if (stop === undefined) throw error;
    latch.stopped ??= stop;
    return true;
  }
}

/**
 * One call a REDUCED run nobody can answer refused and went on past (lead ruling 120, Q2): a `file_write` with no
 * handler, a `file_delete`, an orchestration card. `reason` is the refusal the model read as the tool's result.
 */
export interface ReducedRunRefusal {
  readonly tool: string;
  readonly callId: string;
  readonly reason: string;
}

/**
 * Lists `decision` in `input.refusals` when it refused the call in a REDUCED directory outside full access, then returns
 * it unchanged. Such a run goes on past the refusal, so its record must name it: it used to end as a plain success.
 */
export function recordReducedRunRefusal(
  request: Pick<ToolApprovalRequest, "toolName" | "callId">,
  decision: ToolApprovalDecision,
  input: Pick<ReducedRunStopInput, "refusals" | "trustAllowsAutoApprovals" | "fullAccess">
): ToolApprovalDecision {
  if (!decision.approved && input.refusals !== undefined && input.fullAccess?.() !== true && !input.trustAllowsAutoApprovals()) {
    input.refusals.push({ tool: String(request.toolName), callId: request.callId, reason: decision.reason ?? "refused" });
  }
  return decision;
}

/** The refusals in `latch` the surface has not printed yet, marked printed; `{}` when there are none. */
export function takeReducedRunRefusals(latch: ReducedRunStopLatch): { readonly refused?: readonly ReducedRunRefusal[] } {
  const all = latch.refusals ?? [];
  const from = latch.refusalsReported ?? 0;
  latch.refusalsReported = all.length;
  return all.length > from ? { refused: all.slice(from) } : {};
}

/** The refused tools by name, in first-refused order, with a count when one was refused more than once. */
export function refusedToolNames(refusals: readonly ReducedRunRefusal[]): string {
  const counts = new Map<string, number>();
  for (const refusal of refusals) counts.set(refusal.tool, (counts.get(refusal.tool) ?? 0) + 1);
  return [...counts].map(([tool, count]) => (count === 1 ? tool : `${tool} (${count} calls)`)).join(", ");
}

/** Line mode's text for refused calls: they did not run, and the run went on without them. */
export function reducedRunRefusalLine(refusals: readonly ReducedRunRefusal[]): string {
  return `\n  refused, and did not run: ${refusedToolNames(refusals)}. The run went on without them; each refusal's reason is in its tool result.\n`;
}

/**
 * Prints the refusals in `latch` not printed yet, outside a model turn's own record (after a slash command, after an
 * interrupted turn's notice in text mode, or after a turn that failed or stopped): `--json` gets one record with `refused`, text mode {@link reducedRunRefusalLine}.
 */
export function reportReducedRunRefusals(input: {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly turn: number;
  readonly line: string;
  readonly latch: ReducedRunStopLatch;
}): void {
  const { refused } = takeReducedRunRefusals(input.latch);
  if (refused === undefined) return;
  writeOut(input.io, input.json ? `${JSON.stringify({ turn: input.turn, input: input.line, refused })}\n` : reducedRunRefusalLine(refused));
}
