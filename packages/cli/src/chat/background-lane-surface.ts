import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import {
  BACKGROUND_LANE_PROTOCOL,
  findBackgroundTask,
  formatBackgroundArtifact,
  formatBackgroundMergeUnavailable,
  formatBackgroundTasks,
  type ChatBackgroundTask,
} from "./background-tasks.js";
import type {
  ChatBackgroundContinueRequest,
  ChatBackgroundContinueResult,
  ChatBackgroundFollowResult,
} from "./background-runtime.js";
import {
  formatBackgroundWorktreeAction,
  type BackgroundWorktreeAction,
  type BackgroundWorktreeActionResult,
} from "./background-worktree-actions.js";
import {
  backgroundMergeWorkspaceNote,
  formatBackgroundMergeOutsideLines,
} from "./background-worktree-base.js";
import {
  CHAT_SUBAGENTS,
  CHAT_TEAM_COMMAND_REFERENCE,
  type ChatSubAgentDescriptor,
} from "./subagents.js";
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
  /** Open a live lane worktree in a shell or the configured editor. */
  readonly openWorktree?: (
    task: ChatBackgroundTask,
    action: BackgroundWorktreeAction,
  ) => Promise<BackgroundWorktreeActionResult>;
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
  readonly continueBackgroundTask?: (
    request: ChatBackgroundContinueRequest,
  ) => Promise<ChatBackgroundContinueResult>;
  readonly followBackgroundTask?: (
    id: string,
    onOutput: (text: string) => void,
    signal?: AbortSignal,
  ) => Promise<ChatBackgroundFollowResult>;
  readonly getSignal?: () => AbortSignal | undefined;
  readonly onFollowOutput?: (text: string) => void;
}

export function createBackgroundLaneSlashCommands<Ctx extends BackgroundLaneSlashContext>(
  input: BackgroundLaneSlashCommandsInput,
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
          writeOut(
            input.io,
            formatBackgroundLaneCommandError(line, parsed, {
              ...commandUsage("/background"),
              validAgentIds: roster,
            }),
          );
          return;
        }
        await input.startBackgroundTask(parsed.rest, parsed.json);
      },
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
          writeOut(
            input.io,
            formatBackgroundLaneCommandError(line, parsed, commandUsage("/tasks")),
          );
          return;
        }
        await input.waitForRunningBackgroundTasks(100);
        const sourced =
          input.taskSources === undefined || input.taskSources.length === 0
            ? { tasks: [], errors: [] }
            : await listChatTaskSources(input.taskSources);
        writeOut(
          input.io,
          formatBackgroundTasks(input.getBackgroundTasks(), parsed.json, {
            ...(input.getLastWorkflowReceipt !== undefined
              ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) }
              : {}),
            ...(sourced.tasks.length > 0 ? { externalTasks: sourced.tasks } : {}),
            ...(sourced.errors.length > 0 ? { taskSourceErrors: sourced.errors } : {}),
          }),
        );
      },
    },
    {
      name: "/resume-task",
      summary: "resume a stale/failed background lane \u2014 /resume-task <id>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseOneIdBackgroundArgs(input, line, "/resume-task");
        if (!parsed.ok) {
          writeOut(
            input.io,
            formatBackgroundLaneCommandError(line, parsed, commandUsage("/resume-task")),
          );
          return;
        }
        writeOut(input.io, await input.resumeBackgroundTask(parsed.id, parsed.json));
      },
    },
    {
      name: "/cancel-task",
      aliases: ["/stop-task"],
      summary: "cancel a running or stale background lane \u2014 /cancel-task <id>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const token = slashToken(line) || "/cancel-task";
        const parsed = parseOneIdBackgroundArgs(input, line, token);
        if (!parsed.ok) {
          writeOut(
            input.io,
            formatBackgroundLaneCommandError(line, parsed, commandUsage("/cancel-task")),
          );
          return;
        }
        writeOut(input.io, await input.cancelBackgroundTask(parsed.id, parsed.json));
      },
    },
    {
      name: "/task",
      summary:
        "show or follow one background lane, or open its worktree — /task <id> [--follow|shell|open]",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseTaskArgs(input, line, "/task");
        if (!parsed.ok) {
          writeOut(input.io, formatBackgroundLaneCommandError(line, parsed, commandUsage("/task")));
          return;
        }
        if (parsed.follow) {
          const emit = (text: string): void => {
            if (input.onFollowOutput !== undefined) input.onFollowOutput(text);
            else writeOut(input.io, text);
          };
          if (input.followBackgroundTask === undefined) {
            emit(
              parsed.json
                ? `${JSON.stringify({ followTask: { protocol: BACKGROUND_LANE_PROTOCOL, ok: false, id: parsed.id, reason: "background_runtime_not_ready" } })}\n`
                : `\n  Live follow is unavailable for ${parsed.id}.\n`,
            );
            return;
          }
          // A sink that shows each call as its own row (the TUI) gets whole lines, not one row per token.
          const lines =
            input.onFollowOutput === undefined
              ? undefined
              : createFollowLineBuffer(input.onFollowOutput);
          let result: ChatBackgroundFollowResult;
          try {
            result = await input.followBackgroundTask(
              parsed.id,
              lines?.push ?? emit,
              input.getSignal?.(),
            );
          } finally {
            lines?.end();
          }
          emit(formatBackgroundFollowResult(result, parsed.json));
          return;
        }
        await input.waitForRunningBackgroundTasks(1000);
        const task = findBackgroundTask(input.getBackgroundTasks(), parsed.id);
        if (parsed.action === undefined) {
          writeOut(input.io, formatBackgroundArtifact(task, parsed.json));
          return;
        }
        if (task === undefined) {
          writeOut(
            input.io,
            formatBackgroundWorktreeAction(
              parsed.id,
              {
                ok: false,
                action: parsed.action,
                reason: "not_found",
              },
              parsed.json,
            ),
          );
          return;
        }
        if (task.worktree === undefined) {
          writeOut(
            input.io,
            formatBackgroundWorktreeAction(
              task.id,
              {
                ok: false,
                action: parsed.action,
                reason: "worktree_released",
              },
              parsed.json,
            ),
          );
          return;
        }
        const result =
          input.openWorktree === undefined
            ? {
                ok: false as const,
                action: parsed.action,
                path: task.worktree.path,
                reason: "background worktree actions are unavailable on this chat surface",
              }
            : await input.openWorktree(task, parsed.action);
        writeOut(input.io, formatBackgroundWorktreeAction(task.id, result, parsed.json));
      },
    },
    {
      name: "/merge-task",
      summary: "route a background artifact through the main governed turn \u2014 /merge-task <id>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line, ctx) => {
        const parsed = parseOneIdBackgroundArgs(input, line, "/merge-task");
        if (!parsed.ok) {
          writeOut(
            input.io,
            formatBackgroundLaneCommandError(line, parsed, commandUsage("/merge-task")),
          );
          return;
        }
        await input.waitForRunningBackgroundTasks(1000);
        const routed = input.routeMergeTask(parsed.id);
        if ("prompt" in routed) {
          const task = findBackgroundTask(input.getBackgroundTasks(), routed.taskId);
          const note =
            input.workspaceRoot !== undefined && task !== undefined
              ? await backgroundMergeWorkspaceNote(input.workspaceRoot, task).catch(() => undefined)
              : undefined;
          ctx.pendingTurnInput =
            note !== undefined ? `${routed.prompt}\n\n${note.prompt}` : routed.prompt;
          const outside =
            note?.continueCommand !== undefined
              ? {
                  outsideWorkspace: {
                    repositoryRoot: note.repositoryRoot,
                    paths: note.outside,
                    continueCommand: note.continueCommand,
                  },
                }
              : {};
          writeOut(
            input.io,
            parsed.json
              ? `${JSON.stringify({ mergeTask: { protocol: BACKGROUND_LANE_PROTOCOL, ok: true, artifactId: routed.artifactId, taskId: routed.taskId, mode: "main_governed_turn", ...outside } })}\n`
              : `\n  Routing ${routed.artifactId} from ${routed.taskId} through the main governed turn. Existing approval/diff gates still apply.\n${note !== undefined ? formatBackgroundMergeOutsideLines(routed.taskId, note) : ""}`,
          );
          return;
        }
        writeOut(input.io, formatBackgroundMergeUnavailable(routed.id, routed.task, parsed.json));
      },
    },
    continueTaskSlashCommand<Ctx>(input),
  ];
}

/** A `/continue-task` outcome: the runtime's result, or the surface's own not-ready refusal. */
export type BackgroundContinueReceiptResult =
  | ChatBackgroundContinueResult
  | {
      readonly ok: false;
      readonly id: string;
      readonly reason: "background_runtime_not_ready";
      readonly status?: ChatBackgroundTask["status"];
    };

/**
 * Joins a lane's streamed deltas into whole lines: complete lines go out as soon as their newline
 * arrives, a partial line after `flushMs` without one, and whatever is left on `end`. Whitespace is
 * kept, so the spaces and newlines between deltas survive.
 */
export function createFollowLineBuffer(
  sink: (text: string) => void,
  flushMs = 250,
): { readonly push: (text: string) => void; readonly end: () => void } {
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = (text: string): void => {
    if (text.trim().length > 0) sink(text);
  };
  const end = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const rest = pending;
    pending = "";
    send(rest);
  };
  return {
    push: (text) => {
      pending += text;
      const cut = pending.lastIndexOf("\n");
      if (cut >= 0) {
        send(pending.slice(0, cut));
        pending = pending.slice(cut + 1);
      }
      if (pending.length === 0) {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      } else if (timer === undefined) {
        timer = setTimeout(end, flushMs);
        timer.unref?.();
      }
    },
    end,
  };
}

function continueTaskSlashCommand<Ctx extends BackgroundLaneSlashContext>(
  input: Pick<
    BackgroundLaneSlashCommandsInput,
    "io" | "json" | "getBackgroundTasks" | "continueBackgroundTask"
  >,
): ChatSlashCommand<Ctx> {
  return {
    name: "/continue-task",
    summary: "send a follow-up to a background lane \u2014 /continue-task <id> <message>",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseContinueTaskArgs(input, line, slashToken(line) || "/continue-task");
      if (!parsed.ok) {
        writeOut(
          input.io,
          formatBackgroundLaneCommandError(line, parsed, commandUsage("/continue-task")),
        );
        return;
      }
      const request: ChatBackgroundContinueRequest = {
        id: parsed.id,
        message: parsed.message,
        source: "operator",
      };
      const result: BackgroundContinueReceiptResult =
        input.continueBackgroundTask !== undefined
          ? await input.continueBackgroundTask(request)
          : continueUnavailable(input.getBackgroundTasks(), parsed.id);
      writeOut(input.io, formatBackgroundContinueReceipt(result, parsed.json));
    },
  };
}

function continueUnavailable(
  tasks: readonly ChatBackgroundTask[],
  id: string,
): BackgroundContinueReceiptResult {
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
  command: string,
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
      detail:
        id.length === 0
          ? "missing background task id and follow-up message"
          : "missing follow-up message",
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
};

function continueRefusalNext(
  result: Extract<BackgroundContinueReceiptResult, { readonly ok: false }>,
): string {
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
export function formatBackgroundContinueReceipt(
  result: BackgroundContinueReceiptResult,
  json: boolean,
): string {
  const status = ownField(result, "status");
  const worktree =
    result.ok && result.mode === "continued" ? ownField(result, "worktree") : undefined;
  if (json) {
    const receipt = {
      protocol: BACKGROUND_LANE_PROTOCOL,
      ok: result.ok,
      id: result.id,
      ...(result.ok ? { mode: result.mode } : { reason: result.reason }),
      ...(status !== undefined ? { status } : {}),
      ...(result.ok && result.mode === "continued" ? { attempt: result.attempt } : {}),
      ...(worktree !== undefined ? { worktree } : {}),
    };
    return `${JSON.stringify({ continueTask: receipt })}\n`;
  }
  if (!result.ok) {
    const why = CONTINUE_REFUSAL_COPY[result.reason] ?? result.reason;
    return [
      "",
      `  Not continued: ${result.id} \u2014 ${why} (${result.reason}${status !== undefined ? `, status ${status}` : ""}).`,
      `  Next: ${continueRefusalNext(result)}`,
      "",
    ].join("\n");
  }
  if (result.mode === "steered") {
    return ["", `  ${result.receipt}`, `  Inspect: /task ${result.id}`, ""].join("\n");
  }
  const where =
    worktree !== undefined
      ? `in worktree ${worktree.path} (${worktree.branch})`
      : ownField(result, "artifactOnly") === true
        ? "artifact-only (no worktree; it can only propose changes)"
        : "in the same scope";
  return [
    "",
    `  Continuing ${result.id} (attempt ${result.attempt}) ${where} with ${result.carriedMessages} transcript message${result.carriedMessages === 1 ? "" : "s"} carried.`,
    `  Inspect: /task ${result.id} | Cancel: /cancel-task ${result.id}`,
    "",
  ].join("\n");
}

type ParsedBackgroundCommandArgs =
  | { readonly ok: true; readonly json: boolean }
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

type ParsedTaskArgs =
  | {
      readonly ok: true;
      readonly json: boolean;
      readonly id: string;
      readonly follow: boolean;
      readonly action?: BackgroundWorktreeAction;
    }
  | Extract<ParsedBackgroundCommandArgs, { readonly ok: false }>;

function parseBackgroundStartArgs(
  input: Pick<BackgroundLaneSlashCommandsInput, "json" | "subagents">,
  line: string,
  command: string,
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
      detail: "missing background task",
    };
  }
  return { ok: true, json, rest: control.bodyArgs.join(" ").trim() };
}

function parseJsonOnlyBackgroundArgs(
  input: Pick<BackgroundLaneSlashCommandsInput, "json">,
  line: string,
  command: string,
): ParsedBackgroundCommandArgs {
  const args = commandArgs(line, command);
  const control = parseJsonControlArgs(args);
  const json = input.json || control.json;
  if (control.bodyArgs.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    token: command,
    reason: "unexpected-arguments",
    args: args.join(" "),
    detail: `${command} only accepts --json`,
  };
}

function parseTaskArgs(
  input: Pick<BackgroundLaneSlashCommandsInput, "json">,
  line: string,
  command: string,
): ParsedTaskArgs {
  const args = commandArgs(line, command);
  const json = input.json || args.includes("--json");
  const follow = args.includes("--follow");
  const bodyArgs = args.filter((arg) => arg !== "--json" && arg !== "--follow");
  if (bodyArgs.length === 1) return { ok: true, json, id: bodyArgs[0]!, follow };
  const action = bodyArgs[1];
  if (bodyArgs.length === 2 && !follow && (action === "shell" || action === "open"))
    return { ok: true, json, id: bodyArgs[0]!, follow, action };
  return {
    ok: false,
    json,
    token: command,
    reason: bodyArgs.length === 0 ? "missing-arguments" : "unexpected-arguments",
    args: args.join(" "),
    detail:
      bodyArgs.length === 0
        ? "missing background task id"
        : "expected one background task id, with optional --follow, shell or open",
  };
}

function parseOneIdBackgroundArgs(
  input: Pick<BackgroundLaneSlashCommandsInput, "json">,
  line: string,
  command: string,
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
      detail: "missing background task id",
    };
  }
  return {
    ok: false,
    json,
    token: command,
    reason: "unexpected-arguments",
    args: args.join(" "),
    detail: `expected exactly one background task id`,
  };
}

function formatBackgroundFollowResult(result: ChatBackgroundFollowResult, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ followTask: result })}\n`;
  }
  if (result.ok)
    return `\n  ✓ background task ${result.id} stopped following (${result.status}).\n`;
  if (result.reason === "stopped")
    return `\n  stopped following ${result.id}; the lane is still running.\n`;
  return `\n  Cannot follow ${result.id}: ${result.reason}.\n`;
}

function commandArgs(line: string, command: string): readonly string[] {
  return line.slice(command.length).trim().split(/\s+/).filter(Boolean);
}

function parseJsonControlArgs(args: readonly string[]): {
  readonly json: boolean;
  readonly bodyArgs: readonly string[];
} {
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
  token:
    | "/background"
    | "/tasks"
    | "/task"
    | "/resume-task"
    | "/cancel-task"
    | "/merge-task"
    | "/continue-task",
): BackgroundCommandUsage {
  switch (token) {
    case "/continue-task":
      return {
        token,
        usage: "/continue-task <id> <message> [--json]",
        valid: ["/continue-task <id> <message>", "/continue-task <id> <message> --json"],
        examples: ["/continue-task bg-1 also cover the error path --json"],
        safeNextCommands: ["/tasks --json"],
      };
    case "/background":
      return {
        token,
        usage: "/background [agent] [--from <ref>] <task> [--json]",
        valid: [
          "/background <task>",
          "/background <agent> <task>",
          "/background coder --from origin/main <task>",
          "--json",
        ],
        examples: ["/background coder --from origin/main inspect docs --json"],
        validAgentIds: CHAT_TEAM_COMMAND_REFERENCE.validAgentIds,
        safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
      };
    case "/tasks":
      return {
        token,
        usage: "/tasks [--json]",
        valid: ["--json"],
        examples: ["/tasks --json"],
        safeNextCommands: ["/tasks --json"],
      };
    case "/task":
      return {
        token,
        usage: "/task <id> [--follow|shell|open] [--json]",
        valid: [
          "/task <id>",
          "/task <id> --json",
          "/task <id> --follow",
          "/task <id> shell",
          "/task <id> open",
        ],
        examples: ["/task bg-1 --follow", "/task bg-1 shell", "/task bg-1 open --json"],
        safeNextCommands: ["/tasks --json"],
      };
    case "/resume-task":
      return {
        token,
        usage: "/resume-task <id> [--json]",
        valid: ["/resume-task <id>", "/resume-task <id> --json"],
        examples: ["/resume-task bg-1 --json"],
        safeNextCommands: ["/tasks --json"],
      };
    case "/cancel-task":
      return {
        token,
        usage: "/cancel-task <id> [--json]",
        valid: ["/cancel-task <id>", "/cancel-task <id> --json"],
        examples: ["/cancel-task bg-1 --json"],
        safeNextCommands: ["/tasks --json"],
      };
    case "/merge-task":
      return {
        token,
        usage: "/merge-task <id> [--json]",
        valid: ["/merge-task <id>", "/merge-task <id> --json"],
        examples: ["/merge-task bg-1 --json"],
        safeNextCommands: ["/tasks --json"],
      };
  }
}

function formatBackgroundLaneCommandError(
  line: string,
  parsed: Extract<ParsedBackgroundCommandArgs, { readonly ok: false }>,
  usage: BackgroundCommandUsage,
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
      safeCommands: usage.safeNextCommands,
    },
  };
  if (parsed.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  const reason =
    parsed.reason === "missing-arguments"
      ? "missing required arguments"
      : "received unexpected arguments";
  return [
    "",
    `  Command not run: ${usage.token} ${reason}.`,
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    `  Valid: ${usage.valid.join(" | ")}`,
    ...(usage.validAgentIds !== undefined
      ? [`  Valid agents: ${usage.validAgentIds.join(" | ")}`]
      : []),
    `  Try: ${usage.examples[0]}`,
    `  Safe next: ${usage.safeNextCommands.join(" | ")}`,
    `  Search: /help ${usage.token.slice(1)}`,
    "",
  ].join("\n");
}
