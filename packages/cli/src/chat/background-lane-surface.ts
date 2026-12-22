import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import {
  BACKGROUND_LANE_PROTOCOL,
  findBackgroundTask,
  formatBackgroundArtifact,
  formatBackgroundMergeUnavailable,
  formatBackgroundTasks,
  type BackgroundTaskFilter,
  type ChatBackgroundTask
} from "./background-tasks.js";
import type { ChatBackgroundContinueRequest, ChatBackgroundContinueResult } from "./background-runtime.js";
import { backgroundMergeWorkspaceNote, formatBackgroundMergeOutsideLines } from "./background-worktree-base.js";
import { CHAT_SUBAGENTS, CHAT_TEAM_COMMAND_REFERENCE, type ChatSubAgentDescriptor } from "./subagents.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { listChatTaskSources, type ChatTaskSource } from "./task-source.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

export interface BackgroundLaneSlashContext {
  pendingTurnInput: string | undefined;
}

export interface BackgroundMergeRoute {
  readonly taskId: string;
  readonly artifactId: string;
  readonly prompt: string;
  readonly merges?: readonly {
    readonly taskId: string;
    readonly artifactId: string;
  }[];
  readonly preview?: readonly {
    readonly taskId: string;
    readonly artifactId: string;
    readonly status: "clean" | "conflict" | "unavailable";
    readonly paths: readonly string[];
    readonly conflicts?: readonly string[];
    readonly reason?: string;
  }[];
}

export interface BackgroundMergeUnavailable {
  readonly id: string;
  readonly task?: ChatBackgroundTask;
}

export interface BackgroundLaneSlashCommandsInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getBackgroundTasks: () => readonly ChatBackgroundTask[];
  readonly waitForRunningBackgroundTasks: (maxMs: number) => Promise<void>;
  readonly startBackgroundTask: (args: string, json: boolean) => Promise<void>;
  // GATE-CT-003 — both RETURN their receipt; this surface writes it to the io the command was
  // dispatched with, which is the only io that reaches the operator on every surface.
  readonly resumeBackgroundTask: (id: string, json: boolean) => Promise<string>;
  readonly cancelBackgroundTask: (id: string, json: boolean) => Promise<string>;
  readonly routeMergeTask: (id: string) => BackgroundMergeRoute | BackgroundMergeUnavailable;
  /** `/merge-task all` previews and routes every completed coder lane in one governed turn. */
  readonly routeMergeTaskBatch?: () => Promise<BackgroundMergeRoute | BackgroundMergeUnavailable>;
  /**
   * The chat's workspace. From a subfolder of the repository, `/merge-task` tells the merge turn how the lane's
   * paths read here and names the changes outside the subfolder, with the redo from the repository root.
   */
  readonly workspaceRoot?: string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** External issue trackers shown beside native lanes in `/tasks`; each provider failure is isolated. */
  readonly taskSources?: readonly ChatTaskSource[];
  /** The delegable roster (built-ins plus admitted workspace specs); default: the built-ins. */
  readonly subagents?: readonly ChatSubAgentDescriptor[];
  /**
   * send a follow-up to an existing lane (`/continue-task`): steered in while it runs, or run as
   * its next attempt once it settled. Without it (a runtime double that predates it) the command still
   * answers: `not_found` for an unknown id, otherwise `background_runtime_not_ready`.
   */
  readonly continueBackgroundTask?: (request: ChatBackgroundContinueRequest) => Promise<ChatBackgroundContinueResult>;
  /** Streams live lane activity into the command's own output surface. */
  readonly followBackgroundTask?: (id: string, json: boolean, io: ChatCommandIo) => Promise<void>;
}

export function createBackgroundLaneSlashCommands<Ctx extends BackgroundLaneSlashContext>(
  input: BackgroundLaneSlashCommandsInput
): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/background",
      aliases: ["/bg"],
      summary: "start a background subagent lane \u2014 /background [researcher|coder] <task>",
      acceptsArgs: true,
      source: "builtin",
      // OMEGA-QA-015 — starting a lane writes nothing to the command io on the success path (the lane
      // reports asynchronously through the task surface). Without this declaration the TUI rendered
      // `produced no output` as an error beside a lane that had already started and finished.
      resultChannel: { surface: "the background task list", inspect: "/tasks" },
      run: async (line) => {
        const parsed = parseBackgroundStartArgs(input, line, slashToken(line) || "/background");
        if (!parsed.ok) {
          const roster = (input.subagents ?? CHAT_SUBAGENTS).map((agent) => agent.id);
          writeOut(input.io, formatBackgroundLaneCommandError(line, parsed, { ...commandUsage("/background"), validAgentIds: roster }));
          return;
        }
        await input.startBackgroundTask(parsed.rest, parsed.json);
      }
    },
    {
      name: "/tasks",
      aliases: ["/bashes"],
      summary: "list background lanes and their latest results",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseJsonOnlyBackgroundArgs(input, line, slashToken(line) || "/tasks");
        if (!parsed.ok) {
          writeOut(input.io, formatBackgroundLaneCommandError(line, parsed, commandUsage("/tasks")));
          return;
        }
        await input.waitForRunningBackgroundTasks(100);
        // A status filter is about background lanes, so it asks no tracker.
        const sourced = input.taskSources === undefined || input.taskSources.length === 0 || parsed.filter !== undefined
          ? { tasks: [], errors: [] }
          : await listChatTaskSources(input.taskSources);
        writeOut(input.io, formatBackgroundTasks(input.getBackgroundTasks(), parsed.json, {
          ...(input.getLastWorkflowReceipt !== undefined ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) } : {}),
          ...(parsed.filter !== undefined ? { filter: parsed.filter } : {}),
          ...(sourced.tasks.length > 0 ? { externalTasks: sourced.tasks } : {}),
          ...(sourced.errors.length > 0 ? { taskSourceErrors: sourced.errors } : {})
        }));
      }
    },
    {
      name: "/resume-task",
      summary: "resume a stale/failed background lane \u2014 /resume-task <id>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseOneIdBackgroundArgs(input, line, "/resume-task");
        if (!parsed.ok) {
          writeOut(input.io, formatBackgroundLaneCommandError(line, parsed, commandUsage("/resume-task")));
          return;
        }
        writeOut(input.io, await input.resumeBackgroundTask(parsed.id, parsed.json));
      }
    },
    {
      name: "/cancel-task",
      aliases: ["/stop-task"],
      summary: "cancel a running or stale background lane \u2014 /cancel-task <id|all>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const token = slashToken(line) || "/cancel-task";
        const parsed = parseOneIdBackgroundArgs(input, line, token);
        if (!parsed.ok) {
          writeOut(input.io, formatBackgroundLaneCommandError(line, parsed, commandUsage("/cancel-task")));
          return;
        }
        writeOut(input.io, await input.cancelBackgroundTask(parsed.id, parsed.json));
      }
    },
    {
      name: "/task",
      summary: "show one background artifact \u2014 /task <id>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseTaskBackgroundArgs(input, line, "/task");
        if (!parsed.ok) {
          writeOut(input.io, formatBackgroundLaneCommandError(line, parsed, commandUsage("/task")));
          return;
        }
        if (parsed.follow && input.followBackgroundTask !== undefined) {
          await input.followBackgroundTask(parsed.id, parsed.json, input.io);
          return;
        }
        await input.waitForRunningBackgroundTasks(1000);
        writeOut(input.io, formatBackgroundArtifact(findBackgroundTask(input.getBackgroundTasks(), parsed.id), parsed.json));
      }
    },
    {
      name: "/merge-task",
      summary: "route a background artifact through the main governed turn \u2014 /merge-task <id>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line, ctx) => {
        const parsed = parseOneIdBackgroundArgs(input, line, "/merge-task");
        if (!parsed.ok) {
          writeOut(input.io, formatBackgroundLaneCommandError(line, parsed, commandUsage("/merge-task")));
          return;
        }
        await input.waitForRunningBackgroundTasks(1000);
        const routed = parsed.id === "all" && input.routeMergeTaskBatch !== undefined
          ? await input.routeMergeTaskBatch()
          : input.routeMergeTask(parsed.id);
        if ("prompt" in routed) {
          const task = findBackgroundTask(input.getBackgroundTasks(), routed.taskId);
          const note = input.workspaceRoot !== undefined && task !== undefined
            ? await backgroundMergeWorkspaceNote(input.workspaceRoot, task).catch(() => undefined)
            : undefined;
          ctx.pendingTurnInput = note !== undefined ? `${routed.prompt}\n\n${note.prompt}` : routed.prompt;
          const outside = note?.continueCommand !== undefined
            ? { outsideWorkspace: { repositoryRoot: note.repositoryRoot, paths: note.outside, continueCommand: note.continueCommand } }
            : {};
          writeOut(input.io, parsed.json
            ? `${JSON.stringify({ mergeTask: { protocol: BACKGROUND_LANE_PROTOCOL, ok: true, artifactId: routed.artifactId, taskId: routed.taskId, mode: "main_governed_turn", ...(routed.preview !== undefined ? { preview: routed.preview } : {}), ...outside } })}\n`
            : routed.preview !== undefined
              ? formatBackgroundMergeBatchPreview(routed, note)
              : `\n  Routing ${routed.artifactId} from ${routed.taskId} through the main governed turn. Existing approval/diff gates still apply.\n${note !== undefined ? formatBackgroundMergeOutsideLines(routed.taskId, note) : ""}`);
          return;
        }
        writeOut(input.io, formatBackgroundMergeUnavailable(routed.id, routed.task, parsed.json));
      }
    },
    continueTaskSlashCommand<Ctx>(input)
  ];
}

/** A `/continue-task` outcome: the runtime's result, or the surface's own not-ready refusal. */
export type BackgroundContinueReceiptResult =
  | ChatBackgroundContinueResult
  | { readonly ok: false; readonly id: string; readonly reason: "background_runtime_not_ready"; readonly status?: ChatBackgroundTask["status"] };

function continueTaskSlashCommand<Ctx extends BackgroundLaneSlashContext>(
  input: Pick<BackgroundLaneSlashCommandsInput, "io" | "json" | "getBackgroundTasks" | "continueBackgroundTask">
): ChatSlashCommand<Ctx> {
  return {
    name: "/continue-task",
    summary: "send a follow-up to a background lane \u2014 /continue-task <id> <message>",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseContinueTaskArgs(input, line, slashToken(line) || "/continue-task");
      if (!parsed.ok) {
        writeOut(input.io, formatBackgroundLaneCommandError(line, parsed, commandUsage("/continue-task")));
        return;
      }
      const request: ChatBackgroundContinueRequest = { id: parsed.id, message: parsed.message, source: "operator" };
      const result: BackgroundContinueReceiptResult = input.continueBackgroundTask !== undefined
        ? await input.continueBackgroundTask(request)
        : continueUnavailable(input.getBackgroundTasks(), parsed.id);
      writeOut(input.io, formatBackgroundContinueReceipt(result, parsed.json));
    }
  };
}

function continueUnavailable(tasks: readonly ChatBackgroundTask[], id: string): BackgroundContinueReceiptResult {
  const task = findBackgroundTask(tasks, id);
  return task === undefined
    ? { ok: false, id, reason: "not_found" }
    : { ok: false, id: task.id, reason: "background_runtime_not_ready", status: task.status };
}

type ParsedContinueTaskArgs =
  | { readonly ok: true; readonly json: boolean; readonly id: string; readonly message: string }
  | Extract<ParsedBackgroundCommandArgs, { readonly ok: false }>;

/** `/continue-task <id> <message> [--json]`: the message keeps its own spacing and line breaks. */
function parseContinueTaskArgs(
  input: Pick<BackgroundLaneSlashCommandsInput, "json">,
  line: string,
  command: string
): ParsedContinueTaskArgs {
  let rest = line.trim().slice(command.length).trim();
  let json = input.json;
  for (;;) {
    const leading = /^--json(?:\s+|$)/.exec(rest);
    if (leading !== null) {
      json = true;
      rest = rest.slice(leading[0].length).trim();
      continue;
    }
    const trailing = /(?:^|\s+)--json$/.exec(rest);
    if (trailing !== null) {
      json = true;
      rest = rest.slice(0, rest.length - trailing[0].length).trim();
      continue;
    }
    break;
  }
  const args = commandArgs(line.trim(), command).join(" ");
  const idMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
  const id = idMatch?.[1] ?? "";
  const message = (idMatch?.[2] ?? "").trim();
  if (id.length === 0 || message.length === 0) {
    return {
      ok: false,
      json,
      token: command,
      reason: "missing-arguments",
      args,
      detail: id.length === 0 ? "missing background task id and follow-up message" : "missing follow-up message"
    };
  }
  return { ok: true, json, id, message };
}

const CONTINUE_REFUSAL_COPY: Readonly<Record<string, string>> = {
  background_runtime_shutdown: "the background runtime is shutting down",
  background_runtime_not_ready: "the background runtime is not ready yet",
  not_found: "no background task has that id",
  missing_message: "the follow-up message is empty",
  unknown_agent: "the lane's agent is no longer on the roster",
  worktree_released: "the lane's worktree was released, so it cannot continue in the same checkout",
  task_tree_lane: "task-tree lanes keep their governed retry rules",
  workflow_lane: "workflow lanes are driven by /workflow-approve",
  script_lane: "script lanes answer a journaled step and cannot accept follow-ups",
  tool_budget_exhausted: "this turn has no tool-call budget left for another lane",
  model_not_admitted: "the agent's model is not registered here or is blocked by policy"
};

function continueRefusalNext(result: Extract<BackgroundContinueReceiptResult, { readonly ok: false }>): string {
  switch (result.reason) {
    case "worktree_released":
      return "/background coder <task>";
    case "task_tree_lane":
      return "/task-tree";
    case "workflow_lane":
      return `/workflow-approve ${result.id}`;
    case "not_found":
      return "/tasks";
    default:
      return `/task ${result.id}`;
  }
}

/** the `/continue-task` receipt: `{"continueTask":{protocol, ok, id, mode?, reason?, status?, attempt?, worktree?}}`. */
export function formatBackgroundContinueReceipt(result: BackgroundContinueReceiptResult, json: boolean): string {
  const status = ownField(result, "status");
  const worktree = result.ok && result.mode === "continued" ? ownField(result, "worktree") : undefined;
  if (json) {
    const receipt = {
      protocol: BACKGROUND_LANE_PROTOCOL,
      ok: result.ok,
      id: result.id,
      ...(result.ok ? { mode: result.mode } : { reason: result.reason }),
      ...(status !== undefined ? { status } : {}),
      ...(result.ok && result.mode === "continued" ? { attempt: result.attempt } : {}),
      ...(worktree !== undefined ? { worktree } : {})
    };
    return `${JSON.stringify({ continueTask: receipt })}\n`;
  }
  if (!result.ok) {
    const why = CONTINUE_REFUSAL_COPY[result.reason] ?? result.reason;
    return [
      "",
      `  Not continued: ${result.id} \u2014 ${why} (${result.reason}${status !== undefined ? `, status ${status}` : ""}).`,
      `  Next: ${continueRefusalNext(result)}`,
      ""
    ].join("\n");
  }
  if (result.mode === "steered") {
    return ["", `  ${result.receipt}`, `  Inspect: /task ${result.id}`, ""].join("\n");
  }
  const where = worktree !== undefined
    ? `in worktree ${worktree.path} (${worktree.branch})`
    : ownField(result, "artifactOnly") === true ? "artifact-only (no worktree; it can only propose changes)" : "in the same scope";
  return [
    "",
    `  Continuing ${result.id} (attempt ${result.attempt}) ${where} with ${result.carriedMessages} transcript message${result.carriedMessages === 1 ? "" : "s"} carried.`,
    `  Inspect: /task ${result.id} | Cancel: /cancel-task ${result.id}`,
    ""
  ].join("\n");
}

function formatBackgroundMergeBatchPreview(
  routed: BackgroundMergeRoute,
  note: Awaited<ReturnType<typeof backgroundMergeWorkspaceNote>>
): string {
  const rows = routed.preview ?? [];
  const clean = rows.filter((row) => row.status === "clean");
  const conflicts = rows.filter((row) => row.status === "conflict");
  const unavailable = rows.filter((row) => row.status === "unavailable");
  return [
    "",
    `  Previewing ${rows.length} coder lane${rows.length === 1 ? "" : "s"} through one governed turn.`,
    ...(clean.length > 0 ? [`  clean      ${clean.map((row) => row.taskId).join(", ")}`] : []),
    ...(conflicts.length > 0 ? [`  conflicts  ${conflicts.map((row) => `${row.taskId}${row.conflicts?.length ? ` (${row.conflicts.join(", ")})` : ""}`).join(", ")}`] : []),
    ...(unavailable.length > 0 ? [`  unavailable ${unavailable.map((row) => `${row.taskId} (${row.reason ?? "unknown"})`).join(", ")}`] : []),
    "  Clean lanes will be applied in listed order; conflicts and unavailable lanes remain for a later /merge-task <id> review.",
    ...(note !== undefined ? [formatBackgroundMergeOutsideLines(routed.taskId, note).trimEnd()] : []),
    ""
  ].join("\n");
}

type ParsedBackgroundCommandArgs =
  | { readonly ok: true; readonly json: boolean; readonly filter?: BackgroundTaskFilter }
  | {
      readonly ok: false;
      readonly json: boolean;
      readonly token: string;
      readonly reason: "missing-arguments" | "unexpected-arguments";
      readonly args: string;
      readonly detail: string;
    };

type ParsedBackgroundStartArgs =
  | { readonly ok: true; readonly json: boolean; readonly rest: string }
  | Extract<ParsedBackgroundCommandArgs, { readonly ok: false }>;

type ParsedBackgroundIdArgs =
  | { readonly ok: true; readonly json: boolean; readonly id: string }
  | Extract<ParsedBackgroundCommandArgs, { readonly ok: false }>;

function parseBackgroundStartArgs(
  input: Pick<BackgroundLaneSlashCommandsInput, "json" | "subagents">,
  line: string,
  command: string
): ParsedBackgroundStartArgs {
  const args = commandArgs(line, command);
  const control = parseJsonControlArgs(args);
  const json = input.json || control.json;
  const first = control.bodyArgs[0] ?? "";
  const firstIsAgent = (input.subagents ?? CHAT_SUBAGENTS).some((agent) => agent.id === first);
  if (control.bodyArgs.length === 0 || (firstIsAgent && control.bodyArgs.length === 1)) {
    return {
      ok: false,
      json,
      token: command,
      reason: "missing-arguments",
      args: args.join(" "),
      detail: "missing background task"
    };
  }
  return { ok: true, json, rest: control.bodyArgs.join(" ").trim() };
}

function parseJsonOnlyBackgroundArgs(
  input: Pick<BackgroundLaneSlashCommandsInput, "json">,
  line: string,
  command: string
): ParsedBackgroundCommandArgs {
  const args = commandArgs(line, command);
  const control = parseJsonControlArgs(args);
  const json = input.json || control.json;
  const body = control.bodyArgs;
  const statuses = new Set<BackgroundTaskFilter>(["running", "waiting", "failed", "done"]);
  if (body.length === 0) {
    return { ok: true, json };
  }
  const filter = body.length === 1 && statuses.has(body[0] as BackgroundTaskFilter)
    ? body[0] as BackgroundTaskFilter
    : body.length === 2 && body[0] === "--status" && statuses.has(body[1] as BackgroundTaskFilter)
      ? body[1] as BackgroundTaskFilter
      : undefined;
  if (filter !== undefined) {
    return { ok: true, json, filter };
  }
  return {
    ok: false,
    json,
    token: command,
    reason: "unexpected-arguments",
    args: args.join(" "),
    detail: `${command} only accepts --json and an optional status: running, waiting, failed or done`
  };
}

function parseOneIdBackgroundArgs(
  input: Pick<BackgroundLaneSlashCommandsInput, "json">,
  line: string,
  command: string
): ParsedBackgroundIdArgs {
  const args = commandArgs(line, command);
  const control = parseJsonControlArgs(args);
  const json = input.json || control.json;
  if (control.bodyArgs.length === 1) {
    return { ok: true, json, id: control.bodyArgs[0] ?? "" };
  }
  if (control.bodyArgs.length === 0) {
    return {
      ok: false,
      json,
      token: command,
      reason: "missing-arguments",
      args: args.join(" "),
      detail: "missing background task id"
    };
  }
  return {
    ok: false,
    json,
    token: command,
    reason: "unexpected-arguments",
    args: args.join(" "),
    detail: `expected exactly one background task id`
  };
}

type ParsedTaskBackgroundArgs =
  | (Extract<ParsedBackgroundIdArgs, { readonly ok: true }> & { readonly follow: boolean })
  | Extract<ParsedBackgroundIdArgs, { readonly ok: false }>;

function parseTaskBackgroundArgs(
  input: Pick<BackgroundLaneSlashCommandsInput, "json">,
  line: string,
  command: string
): ParsedTaskBackgroundArgs {
  const args = commandArgs(line, command);
  let follow = false;
  const withoutFollow = args.filter((arg) => {
    if (arg === "--follow") {
      follow = true;
      return false;
    }
    return true;
  });
  const control = parseJsonControlArgs(withoutFollow);
  const json = input.json || control.json;
  if (control.bodyArgs.length === 1) {
    return { ok: true, json, id: control.bodyArgs[0] ?? "", follow };
  }
  if (control.bodyArgs.length === 0) {
    return { ok: false, json, token: command, reason: "missing-arguments", args: args.join(" "), detail: "missing background task id" };
  }
  return { ok: false, json, token: command, reason: "unexpected-arguments", args: args.join(" "), detail: "expected exactly one background task id" };
}

function commandArgs(line: string, command: string): readonly string[] {
  return line.slice(command.length).trim().split(/\s+/).filter(Boolean);
}

function parseJsonControlArgs(args: readonly string[]): { readonly json: boolean; readonly bodyArgs: readonly string[] } {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}

interface BackgroundCommandUsage {
  readonly token: string;
  readonly usage: string;
  readonly valid: readonly string[];
  readonly examples: readonly string[];
  readonly validAgentIds?: readonly string[];
  readonly safeNextCommands: readonly string[];
}

function commandUsage(
  token: "/background" | "/tasks" | "/task" | "/resume-task" | "/cancel-task" | "/merge-task" | "/continue-task"
): BackgroundCommandUsage {
  switch (token) {
    case "/continue-task":
      return {
        token,
        usage: "/continue-task <id> <message> [--json]",
        valid: ["/continue-task <id> <message>", "/continue-task <id> <message> --json"],
        examples: ["/continue-task bg-1 also cover the error path --json"],
        safeNextCommands: ["/tasks --json"]
      };
    case "/background":
      return {
        token,
        usage: "/background [agent] <task> [--json]",
        valid: ["/background <task>", "/background <agent> <task>", "--json"],
        examples: ["/background researcher inspect docs --json"],
        validAgentIds: CHAT_TEAM_COMMAND_REFERENCE.validAgentIds,
        safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands
      };
    case "/tasks":
      return {
        token,
        usage: "/tasks [running|waiting|failed|done] [--json]",
        valid: ["--json", "running", "waiting", "failed", "done", "--status <status>"],
        examples: ["/tasks running", "/tasks --status waiting --json"],
        safeNextCommands: ["/tasks --json"]
      };
    case "/task":
      return {
        token,
        usage: "/task <id> [--follow] [--json]",
        valid: ["/task <id>", "/task <id> --json"],
        examples: ["/task bg-1 --follow", "/task bg-1 --follow --json"],
        safeNextCommands: ["/tasks --json"]
      };
    case "/resume-task":
      return {
        token,
        usage: "/resume-task <id> [--json]",
        valid: ["/resume-task <id>", "/resume-task <id> --json"],
        examples: ["/resume-task bg-1 --json"],
        safeNextCommands: ["/tasks --json"]
      };
    case "/cancel-task":
      return {
        token,
        usage: "/cancel-task <id|all> [--json]",
        valid: ["/cancel-task <id>", "/cancel-task all", "/cancel-task <id> --json", "/cancel-task all --json"],
        examples: ["/cancel-task all --json"],
        safeNextCommands: ["/tasks --json"]
      };
    case "/merge-task":
      return {
        token,
        usage: "/merge-task <id> [--json]",
        valid: ["/merge-task <id>", "/merge-task <id> --json"],
        examples: ["/merge-task bg-1 --json"],
        safeNextCommands: ["/tasks --json"]
      };
  }
}

function formatBackgroundLaneCommandError(
  line: string,
  parsed: Extract<ParsedBackgroundCommandArgs, { readonly ok: false }>,
  usage: BackgroundCommandUsage
): string {
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token: parsed.token,
    reason: parsed.reason,
    ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
    detail: parsed.detail,
    valid: usage.valid,
    ...(usage.validAgentIds !== undefined ? { validAgentIds: usage.validAgentIds } : {}),
    examples: usage.examples,
    safeNextCommands: usage.safeNextCommands,
    next: {
      help: `/help ${usage.token.slice(1)}`,
      commandsJson: `/commands ${usage.token.slice(1)} --json`,
      safeCommands: usage.safeNextCommands
    }
  };
  if (parsed.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  const reason = parsed.reason === "missing-arguments" ? "missing required arguments" : "received unexpected arguments";
  return [
    "",
    `  Command not run: ${usage.token} ${reason}.`,
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    `  Valid: ${usage.valid.join(" | ")}`,
    ...(usage.validAgentIds !== undefined ? [`  Valid agents: ${usage.validAgentIds.join(" | ")}`] : []),
    `  Try: ${usage.examples[0]}`,
    `  Safe next: ${usage.safeNextCommands.join(" | ")}`,
    `  Search: /help ${usage.token.slice(1)}`,
    ""
  ].join("\n");
}
