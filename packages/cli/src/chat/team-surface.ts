import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  omegaDurableTaskSchedulePlanToJson,
  planOmegaDurableTaskSchedule,
  createCapabilityScorerProvider,
  formSociety,
  optimizeSociety,
  type AgentSpec,
  type AgentTaskFitness,
  type SocietyAllocation,
  type SocietyCandidate,
  type SocietyRole,
  type Message,
  type OmegaDurableTaskSchedule,
  type OmegaDurableTaskScheduleCadence,
  type RunOutput,
  type ToolDefinition
} from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { discoverAgentFileInventory, type ChatAgentFileInventory } from "./file-backed-inventory.js";
import {
  formatAgentsStatus,
  formatSocietyStatus,
  type ChatStatusBackgroundTask
} from "./status-formatters.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  buildChatSubAgent,
  CHAT_SUBAGENTS,
  CHAT_TEAM_COMMAND_REFERENCE,
  chatTeamCommandReferenceFor,
  formatDelegationCard,
  remoteA2aReceiptFromRun,
  type ChatSubAgentDescriptor,
  type ChatTeamCommandReference
} from "./subagents.js";
import type { ChatCommandIo } from "./types.js";
import { contentToText, writeOut } from "./utils.js";

export const DELEGATE_PROTOCOL = "omega-chat-delegate/v0";
const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
const SOCIETY_INSPECTION_PROTOCOL = "omega-chat-society-inspection/v0";
const SOCIETY_PARALLEL_WORK_PLAN_PROTOCOL = "omega-chat-society-parallel-work-plan/v0";
const SOCIETY_SCHEDULE_PLAN_PROTOCOL = "omega-chat-society-schedule-plan/v0";
const SOCIETY_PREVIEW_BRIDGE_PROTOCOL = "omega-chat-society-preview-bridge/v0";
const SOCIETY_MAX_JSON_BYTES = 256 * 1024;

const SOCIETY_INSPECTION_COMMANDS = [
  "/society --json",
  "/society plan --json",
  "/society form --json",
  "/society form --goal <goal> --json",
  "/society form --goal <goal> --roster <roster.json> [--roles <roles.json>] --json",
  "/society optimize --json",
  "/society optimize --fitness <fitness.json> [--current <allocation.json>] --json",
  "/society schedule-plan --json",
  "/tasks --json"
] as const;

const CHAT_READ_ONLY_SIDE_EFFECTS = {
  readsFiles: false,
  writesFiles: false,
  launchesAgents: false,
  schedulesDurableTasks: false,
  modelTurns: false,
  network: false
} as const;

const CHAT_FILE_READ_SIDE_EFFECTS = {
  readsFiles: true,
  writesFiles: false,
  launchesAgents: false,
  schedulesDurableTasks: false,
  modelTurns: false,
  network: false
} as const;

const EMPTY_ALLOCATION: SocietyAllocation = { assignments: [] };

export interface TeamSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly mainAgentId: string;
  readonly tools: readonly ToolDefinition[];
  readonly mcpToolNames: ReadonlySet<string>;
  readonly getModel: () => string;
  readonly getBackgroundTasks: () => readonly ChatStatusBackgroundTask[];
  readonly getAgentSpec: () => AgentSpec;
  readonly getHistory: () => Message[];
  readonly appendHistory?: (...messages: Message[]) => void;
  readonly runSubAgent: (spec: AgentSpec, task: string, history: Message[]) => Promise<RunOutput>;
  /** The model an agent runs on here, or why policy refuses it; checked before it runs. */
  readonly admitAgentModel?: (descriptor: ChatSubAgentDescriptor) => { readonly ok: true; readonly model?: string } | { readonly ok: false; readonly reason: string };
  readonly persistTranscript: (history: Message[]) => Promise<void>;
  readonly buildAgentInventory?: () => ChatAgentFileInventory;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** Delegable subagents: the built-ins plus admitted workspace specs (default: the built-ins). */
  readonly subagents?: readonly ChatSubAgentDescriptor[]; /** The chat's `--user`: recorded as the author of the turn `/delegate` adds. */ readonly userId?: string;
}

interface ParsedDelegateArgs {
  readonly json: boolean;
  readonly targetId: string;
  readonly task: string;
  readonly args: string;
}

type SocietyInspectionTopic = "form" | "optimize";

type ParsedSocietyArgs =
  | { readonly ok: true; readonly json: boolean; readonly mode: "status" }
  | {
      readonly ok: true;
      readonly json: boolean;
      readonly mode: SocietyInspectionTopic | "plan" | "schedule-plan";
      readonly args: readonly string[];
    }
  | {
      readonly ok: false;
      readonly json: boolean;
      readonly reason: "unexpected-arguments";
      readonly args: string;
      readonly detail: string;
    };

type DurableSchedulePlanParseResult =
  | { readonly ok: true; readonly plan: ReturnType<typeof planOmegaDurableTaskSchedule> }
  | { readonly ok: false; readonly detail: string; readonly args: string; readonly reason: "missing-arguments" | "unexpected-arguments" };

export interface TeamSlashCommands<Ctx> {
  readonly roster: readonly [ChatSlashCommand<Ctx>, ChatSlashCommand<Ctx>];
  readonly delegate: ChatSlashCommand<Ctx>;
}

export function createTeamSlashCommands<Ctx>(
  input: TeamSlashCommandInput
): TeamSlashCommands<Ctx> {
  const roster = input.subagents ?? CHAT_SUBAGENTS;
  const commandReference = chatTeamCommandReferenceFor(roster);
  const agents: ChatSlashCommand<Ctx> = {
    name: "/agents",
    summary: "agent/subagent roster, scopes, and delegation routes",
    source: "builtin",
    match: (line) => slashToken(line) === "/agents",
    run: (line) => {
      const parsed = parseJsonOnlyTeamStatusArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatTeamStatusArgumentError(line, "/agents", parsed.args, parsed.json));
        return;
      }
      // Name the model each agent actually runs on here (its own, or the chat model when unregistered).
      const runsOn = roster.map((agent) => {
        const admission = agent.model === undefined ? undefined : input.admitAgentModel?.(agent);
        return admission?.ok === true && admission.model !== undefined ? { ...agent, model: admission.model } : agent;
      });
      writeOut(input.io, formatAgentsStatus({
        json: parsed.json,
        mainAgentId: input.mainAgentId,
        model: input.getModel(),
        delegateToolEnabled: input.tools.some((tool) => tool.name === "delegate_to_society"),
        manualSubagents: runsOn,
        backgroundTasks: input.getBackgroundTasks(),
        fileInventory: input.buildAgentInventory?.() ?? discoverAgentFileInventory(input.workspaceRoot, { env: input.io.env ?? process.env }),
        commandReference,
        ...(input.getLastWorkflowReceipt !== undefined ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) } : {})
      }));
    }
  };
  const society: ChatSlashCommand<Ctx> = {
    name: "/society",
    summary: "society/subagent capability surface and read-only team plans",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/society",
    run: async (line) => {
      const parsed = parseSocietyArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatSocietyCommandError(line, parsed));
        return;
      }
      if (parsed.mode === "form" || parsed.mode === "optimize") {
        writeOut(input.io, await formatSocietyInspectionReceipt(input, line, parsed.mode, parsed.args, parsed.json));
        return;
      }
      if (parsed.mode === "plan") {
        writeOut(input.io, formatSocietyParallelWorkPlanReceipt(parsed.args, parsed.json, roster));
        return;
      }
      if (parsed.mode === "schedule-plan") {
        writeOut(input.io, formatSocietySchedulePlanReceipt(line, parsed.args, parsed.json));
        return;
      }
      writeOut(input.io, formatSocietyStatus({
        json: parsed.json,
        model: input.getModel(),
        delegateToolEnabled: input.tools.some((tool) => tool.name === "delegate_to_society"),
        manualSubagents: roster,
        mcpToolCount: input.mcpToolNames.size,
        commandReference,
        ...(input.getLastWorkflowReceipt !== undefined ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) } : {})
      }));
    }
  };
  const delegate: ChatSlashCommand<Ctx> = {
    name: "/delegate",
    summary: "hand a task to a focused sub-agent \u2014 /delegate <researcher|coder> <task>",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      await runDelegateCommand(input, line);
    }
  };
  return { roster: [agents, society], delegate };
}

async function runDelegateCommand(input: TeamSlashCommandInput, line: string): Promise<void> {
  const parsed = parseDelegateArgs(input, line);
  const subagents = input.subagents ?? CHAT_SUBAGENTS;
  const reference = chatTeamCommandReferenceFor(subagents);
  if (parsed.targetId.length === 0) {
    writeOut(input.io, formatDelegateMissingArgumentError(line, parsed, {
      detail: "missing agent",
      valid: ["/delegate <agent> <task>", "/delegate <agent> <task> --json"],
      examples: ["/delegate researcher inspect retry flow", "/delegate coder implement fix --json"]
    }, reference));
    return;
  }

  const descriptor = subagents.find((subagent) => subagent.id === parsed.targetId);
  if (descriptor === undefined) {
    writeOut(input.io, parsed.json
      ? formatDelegateReceipt(delegateUnknownReceipt(parsed.targetId, input.getAgentSpec().id, reference))
      : [
          "",
          `  \u26a0 No sub-agent '${parsed.targetId}'. Available: ${subagents.map((subagent) => subagent.id).join(", ")}. Staying with ${input.getAgentSpec().id}.`,
          `  Safe next: ${CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands.join(" | ")}`,
          ""
        ].join("\n"));
    return;
  }

  if (parsed.task.length === 0) {
    writeOut(input.io, formatDelegateMissingArgumentError(line, parsed, {
      detail: "missing task",
      valid: [`/delegate ${descriptor.id} <task>`, `/delegate ${descriptor.id} <task> --json`],
      examples: [`/delegate ${descriptor.id} inspect retry flow`, `/delegate ${descriptor.id} implement fix --json`]
    }, reference));
    return;
  }

  const admission = input.admitAgentModel?.(descriptor);
  if (admission !== undefined && !admission.ok) {
    writeOut(input.io, parsed.json
      ? formatDelegateReceipt({ protocol: DELEGATE_PROTOCOL, ok: false, status: "model-not-admitted", targetId: descriptor.id, reason: admission.reason, mainModelTurn: false })
      : `\n  \u26a0 Not delegated to ${descriptor.id}: ${admission.reason}. Staying with ${input.getAgentSpec().id}.\n`);
    return;
  }
  const { model: _unadmittedModel, ...onChatModel } = descriptor;
  const admitted = admission?.ok === true && admission.model !== undefined ? { ...descriptor, model: admission.model } : onChatModel;
  const sub = buildChatSubAgent(admitted, input.getAgentSpec(), input.tools);
  const carried = [...input.getHistory()];
  if (!parsed.json) {
    writeOut(input.io, `\n  \u2192 delegating to ${descriptor.name}; carrying ${carried.length} turn(s) of context\u2026\n`);
  }
  let delegated: RunOutput;
  try {
    delegated = await input.runSubAgent(sub.spec, parsed.task, carried);
  } catch (error) {
    if (!(error instanceof RemoteAgentRefusedError)) throw error;
    writeOut(input.io, parsed.json
      ? formatDelegateReceipt({ protocol: DELEGATE_PROTOCOL, ok: false, status: "remote-agent-refused", targetId: descriptor.id, reason: error.message, mainModelTurn: false })
      : `\n  \u26a0 Not delegated to ${descriptor.id}: ${error.message}\n`);
    return;
  }
  const resultText = contentToText(delegated.content);
  const history = input.getHistory();
  (input.appendHistory ?? ((...messages: Message[]) => history.push(...messages)))(
    withChatTurnAuthor({ role: "user", content: `[delegated to ${descriptor.id}] ${parsed.task}` }, input.userId),
    { role: "assistant", content: resultText }
  );
  await input.persistTranscript(history);
  const remoteA2a = remoteA2aReceiptFromRun(delegated);
  writeOut(input.io, parsed.json
    ? formatDelegateReceipt(delegateSuccessReceipt(descriptor, parsed.task, carried.length, input.getModel(), resultText, remoteA2a))
    : formatDelegationCard(descriptor, parsed.task, carried.length, input.getModel(), resultText, undefined, remoteA2a));
}

function parseDelegateArgs(input: TeamSlashCommandInput, line: string): ParsedDelegateArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(args);
  const values = control.bodyArgs;
  const targetId = values[0] ?? "";
  return {
    json: input.json || control.json,
    targetId,
    task: values.slice(1).join(" ").trim(),
    args: args.join(" ")
  };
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

function parseJsonOnlyTeamStatusArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function parseSocietyArgs(line: string, globalJson: boolean): ParsedSocietyArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(args);
  const json = globalJson || control.json;
  const [mode, ...rest] = control.bodyArgs;
  if (mode === undefined) {
    return { ok: true, json, mode: "status" };
  }
  if (mode === "form" || mode === "optimize" || mode === "plan" || mode === "schedule-plan" || mode === "schedule" || mode === "durable-task") {
    return {
      ok: true,
      json,
      mode: mode === "schedule" || mode === "durable-task" ? "schedule-plan" : mode,
      args: rest
    };
  }
  return {
    ok: false,
    json,
    reason: "unexpected-arguments",
    args: args.join(" "),
    detail: "unknown /society inspection subcommand"
  };
}

function formatTeamStatusArgumentError(line: string, token: "/agents" | "/society", args: string, json: boolean): string {
  const helpToken = token.slice(1);
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: [`${token} --json`],
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    next: {
      help: `/help ${helpToken}`,
      commandsJson: `/commands ${helpToken} --json`,
      safeCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json.`,
    `  Extra arguments: ${args}`,
    `  Try: ${token} --json`,
    `  Safe next: ${CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands.join(" | ")}`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

function formatSocietyCommandError(line: string, parsed: Extract<ParsedSocietyArgs, { readonly ok: false }>): string {
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token: "/society",
    reason: parsed.reason,
    ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
    detail: parsed.detail,
    valid: [
      "--json",
      "plan --json",
      "form --json",
      "form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
      "optimize --json",
      "optimize --fitness <fitness.json> [--current <allocation.json>] --json",
      "schedule-plan --json",
      "schedule-plan --schedule-id <id> --task-id <id> --json"
    ],
    examples: [
      "/society --json",
      "/society plan --json",
      "/society form --json",
      "/society form --goal verify release --roster .omega/society/roster.json --json",
      "/society optimize --json",
      "/society optimize --fitness .omega/society/fitness.json --json",
      "/society schedule-plan --schedule-id nightly --task-id release --json"
    ],
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    next: {
      help: "/help society",
      commandsJson: "/commands society --json",
      safeCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands
    }
  };
  if (parsed.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /society received unexpected arguments.",
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    `  Detail: ${parsed.detail}`,
    "  Try: /society plan --json | /society form --goal verify release --roster .omega/society/roster.json --json | /society optimize --fitness .omega/society/fitness.json --json | /society schedule-plan --json",
    `  Safe next: ${CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands.join(" | ")}`,
    "  Search: /help society",
    ""
  ].join("\n");
}

/** What a subagent's tools are, for the plan receipts: read-only, the named chat tools, or every chat tool. */
function subagentToolScopeDescription(agent: ChatSubAgentDescriptor): string {
  if (agent.scope === "read-only") {
    return agent.toolNames === undefined
      ? "read-only annotated chat tools only"
      : `the read-only chat tools among: ${agent.toolNames.join(", ")}`;
  }
  return agent.toolNames === undefined
    ? "all enabled chat tools, still governed by normal sandbox and approval gates"
    : `only the chat tools named by its spec (${agent.toolNames.join(", ")}), still governed by normal sandbox and approval gates`;
}

function formatSocietyParallelWorkPlanReceipt(args: readonly string[], json: boolean, roster: readonly ChatSubAgentDescriptor[]): string {
  const reference = chatTeamCommandReferenceFor(roster);
  const safeNextCommands = uniqueStrings([
    "/agents --json",
    "/society --json",
    "/society plan --json",
    "/tasks --json"
  ]);
  const toolScopes = roster.map((agent) => ({
    agentId: agent.id,
    runtimeAgentId: `chat-sub-${agent.id}`,
    scope: agent.scope,
    description: subagentToolScopeDescription(agent)
  }));
  const lanes = roster.map((agent, index) => ({
    laneId: `lane-${index + 1}-${agent.id}`,
    agentId: agent.id,
    runtimeAgentId: `chat-sub-${agent.id}`,
    name: agent.name,
    toolScope: agent.scope,
    defaultAction: "not-run",
    canRunInParallel: true,
    commandTemplates: [
      `/delegate ${agent.id} <task> --json`,
      `/background ${agent.id} <task> --json`
    ],
    safety: agent.scope === "read-only"
      ? "read-only lane; no file writes requested"
      : "implementation lane; launch only by explicit command and normal gates"
  }));
  const receipt = {
    protocol: SOCIETY_PARALLEL_WORK_PLAN_PROTOCOL,
    status: "planned",
    readOnly: true,
    executed: false,
    planBuilt: true,
    deterministic: true,
    chatCommand: "/society plan --json",
    providedArgs: args,
    validAgentIds: reference.validAgentIds,
    toolScopes,
    parallelWorkPlan: {
      strategy: "parallel-if-task-ownership-is-disjoint",
      defaultAction: "receipt-only",
      lanes,
      mergePolicy: "main chat lane reviews artifacts before applying or merging work"
    },
    safetyPosture: {
      defaultMode: "read-only-plan",
      readOnly: true,
      launchesAgents: false,
      schedulesDurableTasks: false,
      modelTurns: false,
      writesFiles: false,
      requiresExplicitLaunchCommand: true
    },
    sideEffects: CHAT_READ_ONLY_SIDE_EFFECTS,
    inspectionCommands: SOCIETY_INSPECTION_COMMANDS,
    safeNextCommands,
    commandReference: reference,
    limitations: [
      "/society plan only describes the chat's subagents (the built-ins and admitted .omega/agents specs)",
      "no /delegate or /background lane is started by this receipt",
      "durable-task scheduling remains under /society schedule-plan and is not invoked here"
    ]
  };
  if (json) {
    return `${JSON.stringify({ societyPlan: receipt })}\n`;
  }
  return [
    "",
    `  society plan: ${roster.some((agent) => agent.source !== undefined) ? `chat subagents (${["built-in", ...new Set(roster.flatMap((agent) => agent.source ?? []))].join(" and ")})` : "built-in chat subagents"}`,
    "    executed       : no",
    "    default        : read-only plan; no launch, schedule, or model turn",
    `    agents         : ${toolScopes.map((agent) => `${agent.agentId}(${agent.scope})`).join(" | ")}`,
    `    safe next      : ${safeNextCommands.join(" | ")}`,
    ""
  ].join("\n");
}

async function formatSocietyInspectionReceipt(
  input: TeamSlashCommandInput,
  line: string,
  topic: SocietyInspectionTopic,
  args: readonly string[],
  json: boolean
): Promise<string> {
  if (topic === "form") {
    const goal = textAfterFlag(args, "--goal");
    if (valueAfter(args, "--roster") !== undefined || valueAfter(args, "--roles") !== undefined) {
      return formatSocietyFormFileBackedReceipt(input, line, args, goal, json);
    }
    if (goal !== undefined) {
      return formatSocietyFormPlanReceipt(line, goal, args, json, input.subagents ?? CHAT_SUBAGENTS);
    }
  }
  if (topic === "optimize" && (valueAfter(args, "--fitness") !== undefined || valueAfter(args, "--current") !== undefined)) {
    return formatSocietyOptimizeFileBackedReceipt(input, line, args, json);
  }
  const spec = societyInspectionSpec(topic);
  const receipt = {
    protocol: SOCIETY_INSPECTION_PROTOCOL,
    topic,
    status: "guidance",
    readOnly: true,
    executed: false,
    sideEffects: CHAT_READ_ONLY_SIDE_EFFECTS,
    chatCommand: `/society ${topic} --json`,
    cliCommand: spec.cliCommand,
    requiredInputs: spec.requiredInputs,
    optionalInputs: spec.optionalInputs,
    outputContract: spec.outputContract,
    ...(args.length > 0 ? { providedArgs: args } : {}),
    bridge: societyPreviewBridge({
      command: `/society ${topic} --json`,
      sourceCommand: line.trim(),
      action: topic,
      status: "guidance",
      mode: topic === "form" ? "guidance-only-society-formation" : "guidance-only-society-optimization",
      topLevelCommand: spec.cliCommand,
      chatExecutes: "receipt-only-guidance",
      fileInputsRead: false,
      workspaceConfinedFileReads: false,
      planBuilt: false
    }),
    inspectionCommands: SOCIETY_INSPECTION_COMMANDS,
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    commandReference: chatTeamCommandReferenceFor(input.subagents ?? CHAT_SUBAGENTS),
    limitations: spec.limitations
  };
  if (json) {
    return `${JSON.stringify({ [spec.rootKey]: receipt })}\n`;
  }
  return [
    "",
    `  society ${topic}: guidance only`,
    "    executed        : no",
    `    cli command     : ${spec.cliCommand}`,
    `    required inputs : ${spec.requiredInputs.join(" | ")}`,
    `    optional inputs : ${spec.optionalInputs.join(" | ")}`,
    `    safe next       : ${CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands.join(" | ")}`,
    ""
  ].join("\n");
}

async function formatSocietyFormFileBackedReceipt(
  input: TeamSlashCommandInput,
  line: string,
  args: readonly string[],
  goal: string | undefined,
  json: boolean
): Promise<string> {
  const rosterPath = valueAfter(args, "--roster");
  if (goal === undefined || rosterPath === undefined) {
    return formatSocietyFileBackedCommandError(line, json, {
      detail: goal === undefined ? "society form needs --goal <text> when reading a roster file" : "society form needs --roster <path>",
      args: args.join(" "),
      valid: [
        "/society form --goal <text> --json",
        "/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json"
      ],
      examples: [
        "/society form --goal verify release --json",
        "/society form --goal verify release --roster .omega/society/roster.json --json"
      ]
    });
  }
  const rosterRead = await readWorkspaceJson(input.workspaceRoot, rosterPath, "roster");
  if (!rosterRead.ok) {
    return formatSocietyFileBackedCommandError(line, json, fileReadErrorToCommandError(rosterRead, args));
  }
  if (!isSocietyCandidateArray(rosterRead.value)) {
    return formatSocietyFileBackedCommandError(line, json, {
      detail: `${rosterRead.label} file must be a JSON array of SocietyCandidate objects with id, name, and capabilities`,
      args: args.join(" "),
      valid: ["/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json"],
      examples: ["/society form --goal verify release --roster .omega/society/roster.json --json"]
    });
  }
  if (rosterRead.value.length === 0) {
    return formatSocietyFileBackedCommandError(line, json, {
      detail: "society form roster is empty; at least one candidate is required",
      args: args.join(" "),
      valid: ["/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json"],
      examples: ["/society form --goal verify release --roster .omega/society/roster.json --json"]
    });
  }

  const rolesPath = valueAfter(args, "--roles");
  let roles: SocietyRole[] = [{ name: "member", description: "General member of the society", required: true }];
  let rolesRead: SocietyJsonReadSuccess | undefined;
  if (rolesPath !== undefined) {
    const loadedRoles = await readWorkspaceJson(input.workspaceRoot, rolesPath, "roles");
    if (!loadedRoles.ok) {
      return formatSocietyFileBackedCommandError(line, json, fileReadErrorToCommandError(loadedRoles, args));
    }
    if (!isSocietyRoleArray(loadedRoles.value)) {
      return formatSocietyFileBackedCommandError(line, json, {
        detail: `${loadedRoles.label} file must be a JSON array of SocietyRole objects with name and description`,
        args: args.join(" "),
        valid: ["/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json"],
        examples: ["/society form --goal verify release --roster .omega/society/roster.json --roles .omega/society/roles.json --json"]
      });
    }
    roles = loadedRoles.value;
    rolesRead = loadedRoles;
  }

  const plan = await formSociety({
    goal,
    candidates: rosterRead.value,
    roles,
    provider: createCapabilityScorerProvider()
  });
  const receipt = {
    protocol: SOCIETY_INSPECTION_PROTOCOL,
    topic: "form" as const,
    status: plan.status,
    readOnly: true,
    executed: false,
    planBuilt: true,
    deterministic: true,
    chatCommand: "/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
    cliCommand: societyInspectionSpec("form").cliCommand,
    coreProtocol: plan.protocol,
    goal,
    providedArgs: args,
    requiredInputs: ["--goal <text>", "--roster <roster.json>"],
    optionalInputs: ["--roles <roles.json>"],
    bridge: societyPreviewBridge({
      command: "/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
      sourceCommand: line.trim(),
      action: "form",
      status: plan.status,
      mode: "workspace-json-society-formation-proposal",
      topLevelCommand: societyInspectionSpec("form").cliCommand,
      chatExecutes: "workspace-json-read-plus-deterministic-society-form-preview",
      fileInputsRead: true,
      workspaceConfinedFileReads: true,
      planBuilt: true,
      coreProtocol: plan.protocol
    }),
    fileReads: {
      roster: fileReadReceipt(rosterRead),
      roles: rolesRead !== undefined ? fileReadReceipt(rolesRead) : { provided: false, defaulted: true }
    },
    roster: {
      source: "workspace-json",
      fileRead: true,
      candidates: rosterRead.value.map((candidate) => ({
        id: candidate.id,
        name: candidate.name,
        capabilitiesChars: candidate.capabilities.length,
        metadataKeys: candidate.metadata === undefined ? [] : Object.keys(candidate.metadata).sort()
      }))
    },
    roles: roles.map((role) => ({
      name: role.name,
      descriptionChars: role.description.length,
      required: role.required !== false
    })),
    plan,
    executionPlan: {
      defaultAction: "proposal-only",
      launchesAgents: false,
      launchSupportedNow: false,
      launchRequiresExplicitCommand: true,
      allowedLaunchCommands: []
    },
    sideEffects: CHAT_FILE_READ_SIDE_EFFECTS,
    safety: fileBackedSocietySafety(),
    inspectionCommands: SOCIETY_INSPECTION_COMMANDS,
    safeNextCommands: uniqueStrings([
      "/agents --json",
      "/society --json",
      "/society plan --json",
      "/tasks --json"
    ]),
    commandReference: chatTeamCommandReferenceFor(input.subagents ?? CHAT_SUBAGENTS),
    limitations: [
      "chat reads only workspace-confined JSON files",
      "chat uses the deterministic mock emergence provider for this receipt",
      "no agents are launched by this receipt"
    ]
  };
  if (json) {
    return `${JSON.stringify({ societyForm: receipt })}\n`;
  }
  return [
    "",
    "  society form: workspace roster proposal",
    `    goal        : ${goal}`,
    `    status      : ${plan.status}`,
    `    roster      : ${rosterRead.workspaceRelativePath}`,
    `    roles       : ${rolesRead?.workspaceRelativePath ?? "default member"}`,
    `    assignments : ${plan.assignments.length}`,
    "    executed    : no",
    ""
  ].join("\n");
}

async function formatSocietyOptimizeFileBackedReceipt(
  input: TeamSlashCommandInput,
  line: string,
  args: readonly string[],
  json: boolean
): Promise<string> {
  const fitnessPath = valueAfter(args, "--fitness");
  if (fitnessPath === undefined) {
    return formatSocietyFileBackedCommandError(line, json, {
      detail: "society optimize needs --fitness <path>",
      args: args.join(" "),
      valid: ["/society optimize --fitness <fitness.json> [--current <allocation.json>] --json"],
      examples: ["/society optimize --fitness .omega/society/fitness.json --json"]
    });
  }
  const fitnessRead = await readWorkspaceJson(input.workspaceRoot, fitnessPath, "fitness");
  if (!fitnessRead.ok) {
    return formatSocietyFileBackedCommandError(line, json, fileReadErrorToCommandError(fitnessRead, args));
  }
  if (!isAgentTaskFitnessArray(fitnessRead.value)) {
    return formatSocietyFileBackedCommandError(line, json, {
      detail: `${fitnessRead.label} file must be a JSON array of AgentTaskFitness objects with agentId, taskType, successRate, and sampleSize`,
      args: args.join(" "),
      valid: ["/society optimize --fitness <fitness.json> [--current <allocation.json>] --json"],
      examples: ["/society optimize --fitness .omega/society/fitness.json --json"]
    });
  }

  const currentPath = valueAfter(args, "--current");
  let current: SocietyAllocation = EMPTY_ALLOCATION;
  let currentRead: SocietyJsonReadSuccess | undefined;
  if (currentPath !== undefined) {
    const loadedCurrent = await readWorkspaceJson(input.workspaceRoot, currentPath, "current allocation");
    if (!loadedCurrent.ok) {
      return formatSocietyFileBackedCommandError(line, json, fileReadErrorToCommandError(loadedCurrent, args));
    }
    if (!isSocietyAllocation(loadedCurrent.value)) {
      return formatSocietyFileBackedCommandError(line, json, {
        detail: `${loadedCurrent.label} file must be a SocietyAllocation object with assignments[] taskType and agentId`,
        args: args.join(" "),
        valid: ["/society optimize --fitness <fitness.json> [--current <allocation.json>] --json"],
        examples: ["/society optimize --fitness .omega/society/fitness.json --current .omega/society/current.json --json"]
      });
    }
    current = loadedCurrent.value;
    currentRead = loadedCurrent;
  }

  const proposal = optimizeSociety(fitnessRead.value, current);
  const receipt = {
    protocol: SOCIETY_INSPECTION_PROTOCOL,
    topic: "optimize" as const,
    status: "proposed",
    readOnly: true,
    executed: false,
    proposalBuilt: true,
    deterministic: true,
    chatCommand: "/society optimize --fitness <fitness.json> [--current <allocation.json>] --json",
    cliCommand: societyInspectionSpec("optimize").cliCommand,
    coreProtocol: proposal.protocol,
    providedArgs: args,
    requiredInputs: ["--fitness <fitness.json>"],
    optionalInputs: ["--current <allocation.json>"],
    bridge: societyPreviewBridge({
      command: "/society optimize --fitness <fitness.json> [--current <allocation.json>] --json",
      sourceCommand: line.trim(),
      action: "optimize",
      status: "proposed",
      mode: "workspace-json-society-optimization-proposal",
      topLevelCommand: societyInspectionSpec("optimize").cliCommand,
      chatExecutes: "workspace-json-read-plus-deterministic-society-optimize-preview",
      fileInputsRead: true,
      workspaceConfinedFileReads: true,
      planBuilt: true,
      coreProtocol: proposal.protocol
    }),
    fileReads: {
      fitness: fileReadReceipt(fitnessRead),
      current: currentRead !== undefined ? fileReadReceipt(currentRead) : { provided: false, defaulted: true, assignments: 0 }
    },
    fitness: {
      source: "workspace-json",
      fileRead: true,
      signals: fitnessRead.value.length,
      taskTypes: uniqueStrings(fitnessRead.value.map((item) => item.taskType)).sort(),
      agentIds: uniqueStrings(fitnessRead.value.map((item) => item.agentId)).sort()
    },
    currentAllocation: {
      assignments: current.assignments.length
    },
    proposal,
    sideEffects: CHAT_FILE_READ_SIDE_EFFECTS,
    safety: fileBackedSocietySafety(),
    inspectionCommands: SOCIETY_INSPECTION_COMMANDS,
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    commandReference: chatTeamCommandReferenceFor(input.subagents ?? CHAT_SUBAGENTS),
    limitations: [
      "chat reads only workspace-confined JSON files",
      "optimizer proposals are never auto-applied",
      "no allocation files are written by this receipt"
    ]
  };
  if (json) {
    return `${JSON.stringify({ societyOptimize: receipt })}\n`;
  }
  return [
    "",
    "  society optimize: proposal",
    `    fitness       : ${fitnessRead.workspaceRelativePath}`,
    `    current       : ${currentRead?.workspaceRelativePath ?? "empty allocation"}`,
    `    reassignments : ${proposal.reassignments.length}`,
    `    rollback ref  : ${proposal.rollbackRef}`,
    "    applied       : false",
    ""
  ].join("\n");
}

interface SocietyJsonReadSuccess {
  readonly ok: true;
  readonly label: string;
  readonly inputPath: string;
  readonly workspaceRelativePath: string;
  readonly bytes: number;
  readonly value: unknown;
}

interface SocietyJsonReadFailure {
  readonly ok: false;
  readonly label: string;
  readonly inputPath: string;
  readonly reason: "missing-path" | "outside-workspace" | "forbidden-path" | "cannot-read" | "too-large" | "invalid-json";
  readonly detail: string;
}

type SocietyJsonReadResult = SocietyJsonReadSuccess | SocietyJsonReadFailure;

async function readWorkspaceJson(workspaceRoot: string, inputPath: string | undefined, label: string): Promise<SocietyJsonReadResult> {
  if (inputPath === undefined || inputPath.trim().length === 0 || inputPath.startsWith("--")) {
    return {
      ok: false,
      label,
      inputPath: inputPath ?? "",
      reason: "missing-path",
      detail: `${label} path is required`
    };
  }
  let workspaceReal: string;
  let fileReal: string;
  try {
    workspaceReal = await realpath(workspaceRoot);
  } catch {
    workspaceReal = path.resolve(workspaceRoot);
  }
  try {
    fileReal = await realpath(path.resolve(workspaceRoot, inputPath));
  } catch (error) {
    return {
      ok: false,
      label,
      inputPath,
      reason: "cannot-read",
      detail: error instanceof Error ? error.message : String(error)
    };
  }
  const relative = path.relative(workspaceReal, fileReal);
  if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) {
    return {
      ok: false,
      label,
      inputPath,
      reason: "outside-workspace",
      detail: `${label} path must stay inside the chat workspace`
    };
  }
  const segments = relative.split(path.sep);
  if (segments.includes(".git") || segments.includes(".ssh") || segments.some((segment) => segment === ".env" || segment.startsWith(".env."))) {
    return {
      ok: false,
      label,
      inputPath,
      reason: "forbidden-path",
      detail: `${label} path is blocked by chat safety policy`
    };
  }
  let raw: string;
  try {
    raw = await readFile(fileReal, "utf8");
  } catch (error) {
    return {
      ok: false,
      label,
      inputPath,
      reason: "cannot-read",
      detail: error instanceof Error ? error.message : String(error)
    };
  }
  if (Buffer.byteLength(raw, "utf8") > SOCIETY_MAX_JSON_BYTES) {
    return {
      ok: false,
      label,
      inputPath,
      reason: "too-large",
      detail: `${label} JSON exceeds ${SOCIETY_MAX_JSON_BYTES} bytes`
    };
  }
  try {
    return {
      ok: true,
      label,
      inputPath,
      workspaceRelativePath: relative.split(path.sep).join("/"),
      bytes: Buffer.byteLength(raw, "utf8"),
      value: JSON.parse(raw) as unknown
    };
  } catch {
    return {
      ok: false,
      label,
      inputPath,
      reason: "invalid-json",
      detail: `${label} file is not valid JSON`
    };
  }
}

function fileReadReceipt(read: SocietyJsonReadSuccess): object {
  return {
    provided: true,
    inputPath: read.inputPath,
    workspaceRelativePath: read.workspaceRelativePath,
    bytes: read.bytes,
    parsedJson: true
  };
}

function fileBackedSocietySafety(): object {
  return {
    receiptOnly: true,
    readsWorkspaceFiles: true,
    workspaceConfined: true,
    writesFiles: false,
    launchesAgents: false,
    schedulesDurableTasks: false,
    modelTurn: false,
    liveNetwork: false,
    readsSecrets: false
  };
}

function societyPreviewBridge(input: {
  readonly command: string;
  readonly sourceCommand: string;
  readonly action: SocietyInspectionTopic | "schedule-plan";
  readonly status: string;
  readonly mode:
    | "guidance-only-society-formation"
    | "guidance-only-society-optimization"
    | "built-in-society-formation-preview"
    | "workspace-json-society-formation-proposal"
    | "workspace-json-society-optimization-proposal"
    | "guidance-only-society-schedule-plan"
    | "durable-task-schedule-plan-preview";
  readonly topLevelCommand: string;
  readonly chatExecutes: string;
  readonly fileInputsRead: boolean;
  readonly workspaceConfinedFileReads: boolean;
  readonly planBuilt: boolean;
  readonly coreProtocol?: string;
}): object {
  return {
    protocol: SOCIETY_PREVIEW_BRIDGE_PROTOCOL,
    command: input.command,
    sourceCommand: input.sourceCommand,
    kind: "society-preview",
    action: input.action,
    status: input.status,
    mode: input.mode,
    chatExecutes: input.chatExecutes,
    topLevelCommand: input.topLevelCommand,
    topLevelCommandNotRun: true,
    topLevelCommandExecuted: false,
    fileInputsRead: input.fileInputsRead,
    workspaceConfinedFileReads: input.workspaceConfinedFileReads,
    planBuilt: input.planBuilt,
    ...(input.coreProtocol !== undefined ? { coreProtocol: input.coreProtocol } : {}),
    agentLaunch: false,
    backgroundTasksStarted: false,
    durableScheduleWritten: false,
    durableTaskQueued: false,
    writes: false,
    liveNetwork: false,
    modelTurn: false,
    commandExecution: false
  };
}

function fileReadErrorToCommandError(
  read: SocietyJsonReadFailure,
  args: readonly string[]
): { readonly detail: string; readonly args: string; readonly valid: readonly string[]; readonly examples: readonly string[] } {
  return {
    detail: `${read.label}: ${read.detail}`,
    args: args.join(" "),
    valid: [
      "/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
      "/society optimize --fitness <fitness.json> [--current <allocation.json>] --json"
    ],
    examples: [
      "/society form --goal verify release --roster .omega/society/roster.json --json",
      "/society optimize --fitness .omega/society/fitness.json --json"
    ]
  };
}

function formatSocietyFileBackedCommandError(
  line: string,
  json: boolean,
  spec: { readonly detail: string; readonly args: string; readonly valid: readonly string[]; readonly examples: readonly string[] }
): string {
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token: "/society",
    reason: "invalid-arguments",
    ...(spec.args.length > 0 ? { args: spec.args } : {}),
    detail: spec.detail,
    valid: spec.valid,
    examples: spec.examples,
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    next: {
      help: "/help society",
      commandsJson: "/commands society --json",
      safeCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /society file-backed receipt could not be built.",
    spec.args.length > 0 ? `  Arguments: ${spec.args}` : "  Arguments: none",
    `  Detail: ${spec.detail}`,
    `  Try: ${spec.examples[0] ?? "/society --json"}`,
    ""
  ].join("\n");
}

function isAgentTaskFitnessArray(value: unknown): value is AgentTaskFitness[] {
  return Array.isArray(value) && value.every((item) =>
    typeof item === "object" &&
    item !== null &&
    typeof (item as Record<string, unknown>).agentId === "string" &&
    typeof (item as Record<string, unknown>).taskType === "string" &&
    typeof (item as Record<string, unknown>).successRate === "number" &&
    typeof (item as Record<string, unknown>).sampleSize === "number"
  );
}

function isSocietyAllocation(value: unknown): value is SocietyAllocation {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const assignments = (value as Record<string, unknown>).assignments;
  return Array.isArray(assignments) && assignments.every((item) =>
    typeof item === "object" &&
    item !== null &&
    typeof (item as Record<string, unknown>).taskType === "string" &&
    typeof (item as Record<string, unknown>).agentId === "string"
  );
}

function isSocietyCandidateArray(value: unknown): value is SocietyCandidate[] {
  return Array.isArray(value) && value.every((item) =>
    typeof item === "object" &&
    item !== null &&
    typeof (item as Record<string, unknown>).id === "string" &&
    typeof (item as Record<string, unknown>).name === "string" &&
    typeof (item as Record<string, unknown>).capabilities === "string"
  );
}

function isSocietyRoleArray(value: unknown): value is SocietyRole[] {
  return Array.isArray(value) && value.every((item) =>
    typeof item === "object" &&
    item !== null &&
    typeof (item as Record<string, unknown>).name === "string" &&
    typeof (item as Record<string, unknown>).description === "string"
  );
}

function formatSocietyFormPlanReceipt(
  line: string,
  goal: string,
  args: readonly string[],
  json: boolean,
  roster: readonly ChatSubAgentDescriptor[]
): string {
  const spec = societyInspectionSpec("form");
  const withWorkspace = roster.some((agent) => agent.source !== undefined);
  const roles = roster.map((agent) => ({
    // The built-ins keep their role names; an added agent's role is its own id (ids are unique).
    roleId: agent.source !== undefined ? agent.id : agent.scope === "read-only" ? "research" : "implementation",
    agentId: agent.id,
    runtimeAgentId: `chat-sub-${agent.id}`,
    name: agent.name,
    scope: agent.scope,
    assignment: agent.scope === "read-only"
      ? "gather evidence, risks, and open questions before implementation"
      : "implement the smallest verified change after research/plan review",
    launchCommand: `/delegate ${agent.id} <task> --json`,
    backgroundCommand: `/background ${agent.id} <task> --json`,
    defaultAction: "not-run"
  }));
  const receipt = {
    protocol: SOCIETY_INSPECTION_PROTOCOL,
    topic: "form" as const,
    status: "planned",
    readOnly: true,
    executed: false,
    planBuilt: true,
    deterministic: true,
    chatCommand: "/society form --goal <text> --json",
    cliCommand: spec.cliCommand,
    goal,
    providedArgs: args,
    requiredInputs: ["--goal <text>"],
    optionalInputs: ["--roster <roster.json>", "--roles <roles.json>"],
    outputContract: spec.outputContract,
    bridge: societyPreviewBridge({
      command: "/society form --goal <text> --json",
      sourceCommand: line.trim(),
      action: "form",
      status: "planned",
      mode: "built-in-society-formation-preview",
      topLevelCommand: spec.cliCommand,
      chatExecutes: "built-in-chat-roster-preview",
      fileInputsRead: false,
      workspaceConfinedFileReads: false,
      planBuilt: true
    }),
    roster: {
      source: withWorkspace ? "chat-subagents" : "chat-built-in-subagents",
      fileRead: false,
      agents: roster.map((agent) => ({
        id: agent.id,
        name: agent.name,
        scope: agent.scope,
        runtimeAgentId: `chat-sub-${agent.id}`
      }))
    },
    formation: {
      strategy: "research-first-then-implementation",
      roles,
      mergePolicy: "main chat lane reviews artifacts before applying or merging work"
    },
    executionPlan: {
      defaultAction: "preview-only",
      launchesAgents: false,
      launchRequiresExplicitCommand: true,
      allowedLaunchCommands: roles.flatMap((role) => [role.launchCommand, role.backgroundCommand])
    },
    sideEffects: CHAT_READ_ONLY_SIDE_EFFECTS,
    inspectionCommands: SOCIETY_INSPECTION_COMMANDS,
    safeNextCommands: uniqueStrings([
      "/agents --json",
      "/society --json",
      "/society plan --json",
      "/tasks --json"
    ]),
    commandReference: chatTeamCommandReferenceFor(roster),
    limitations: [
      "chat society form preview uses the built-in chat subagent roster",
      "no roster or role files are read from /society form",
      "no agents are launched by this receipt"
    ]
  };
  if (json) {
    return `${JSON.stringify({ societyForm: receipt })}\n`;
  }
  return [
    "",
    "  society form: preview",
    `    goal     : ${goal}`,
    "    executed : no",
    `    roles    : ${roles.map((role) => `${role.agentId}(${role.roleId})`).join(" | ")}`,
    `    next     : ${receipt.safeNextCommands.join(" | ")}`,
    ""
  ].join("\n");
}

function societyInspectionSpec(topic: SocietyInspectionTopic): {
  readonly rootKey: "societyForm" | "societyOptimize";
  readonly cliCommand: string;
  readonly requiredInputs: readonly string[];
  readonly optionalInputs: readonly string[];
  readonly outputContract: readonly string[];
  readonly limitations: readonly string[];
} {
  if (topic === "form") {
    return {
      rootKey: "societyForm",
      cliCommand: "omega society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
      requiredInputs: ["--goal <text>", "--roster <roster.json>"],
      optionalInputs: ["--roles <roles.json>"],
      outputContract: ["formed society plan", "role-agent assignments", "candidate bids", "blocked reason when formation fails"],
      limitations: ["chat reads only workspace-confined roster/role JSON files for file-backed form receipts", "chat v1 does not launch formed agents"]
    };
  }
  return {
    rootKey: "societyOptimize",
    cliCommand: "omega society optimize --fitness <fitness.json> [--current <allocation.json>] --json",
    requiredInputs: ["--fitness <fitness.json>"],
    optionalInputs: ["--current <allocation.json>"],
    outputContract: ["optimization proposal", "reassignments", "underperformer flags", "rollbackRef", "applied=false"],
    limitations: ["chat reads only workspace-confined fitness/allocation JSON files for file-backed optimize receipts", "optimizer proposals are never auto-applied"]
  };
}

function formatSocietySchedulePlanReceipt(line: string, args: readonly string[], json: boolean): string {
  if (args.length === 0) {
    return formatSocietySchedulePlanGuidance(line, args, json);
  }
  const parsed = parseDurableSchedulePlanArgs(args);
  if (!parsed.ok) {
    return formatSocietySchedulePlanCommandError(line, parsed, json);
  }
  const planJson = omegaDurableTaskSchedulePlanToJson(parsed.plan);
  const receipt = {
    protocol: SOCIETY_SCHEDULE_PLAN_PROTOCOL,
    status: "planned",
    readOnly: true,
    executed: false,
    planBuilt: true,
    sideEffects: CHAT_READ_ONLY_SIDE_EFFECTS,
    chatCommand: "/society schedule-plan --schedule-id <id> --task-id <id> --json",
    cliCommand: "omega durable-task schedule-plan --schedule-id <id> --task-id <id> [--cadence manual|interval|hourly|daily|weekly|release] --json",
    bridge: societyPreviewBridge({
      command: "/society schedule-plan --schedule-id <id> --task-id <id> --json",
      sourceCommand: line.trim(),
      action: "schedule-plan",
      status: "planned",
      mode: "durable-task-schedule-plan-preview",
      topLevelCommand: "omega durable-task schedule-plan --schedule-id <id> --task-id <id> [--cadence manual|interval|hourly|daily|weekly|release] --json",
      chatExecutes: "deterministic-durable-task-schedule-plan-preview",
      fileInputsRead: false,
      workspaceConfinedFileReads: false,
      planBuilt: true,
      ...(typeof planJson.protocol === "string" ? { coreProtocol: planJson.protocol } : {})
    }),
    plan: planJson,
    dueRun: {
      executed: false,
      command: "omega durable-task due-run --spec omega.agent.json --schedule-id <id> --task-id <id> --json",
      chatV1: "not-run"
    },
    inspectionCommands: SOCIETY_INSPECTION_COMMANDS,
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    limitations: ["chat v1 builds the schedule plan only", "chat v1 never calls durable-task due-run from /society"]
  };
  if (json) {
    return `${JSON.stringify({ societySchedulePlan: receipt })}\n`;
  }
  return [
    "",
    `  durable-task schedule plan: ${parsed.plan.scheduleId}`,
    `    task       : ${parsed.plan.taskId}`,
    `    due        : ${parsed.plan.due ? "yes" : "no"} (${parsed.plan.dueReason})`,
    `    next epoch : ${parsed.plan.nextEpochId}`,
    `    plan id    : ${parsed.plan.planId}`,
    "    executed   : no",
    ""
  ].join("\n");
}

function formatSocietySchedulePlanGuidance(line: string, args: readonly string[], json: boolean): string {
  const receipt = {
    protocol: SOCIETY_SCHEDULE_PLAN_PROTOCOL,
    status: "guidance",
    readOnly: true,
    executed: false,
    planBuilt: false,
    sideEffects: CHAT_READ_ONLY_SIDE_EFFECTS,
    chatCommand: "/society schedule-plan --json",
    cliCommand: "omega durable-task schedule-plan --schedule-id <id> --task-id <id> [--cadence manual|interval|hourly|daily|weekly|release] --json",
    bridge: societyPreviewBridge({
      command: "/society schedule-plan --json",
      sourceCommand: line.trim(),
      action: "schedule-plan",
      status: "guidance",
      mode: "guidance-only-society-schedule-plan",
      topLevelCommand: "omega durable-task schedule-plan --schedule-id <id> --task-id <id> [--cadence manual|interval|hourly|daily|weekly|release] --json",
      chatExecutes: "receipt-only-guidance",
      fileInputsRead: false,
      workspaceConfinedFileReads: false,
      planBuilt: false
    }),
    requiredInputs: ["--schedule-id <id>", "--task-id <id>"],
    optionalInputs: ["--cadence manual|interval|hourly|daily|weekly|release", "--now <iso>", "--force", "--expected-step-id <id>"],
    ...(args.length > 0 ? { providedArgs: args } : {}),
    dueRun: {
      executed: false,
      command: "omega durable-task due-run --spec omega.agent.json --schedule-id <id> --task-id <id> --json",
      chatV1: "not-run"
    },
    inspectionCommands: SOCIETY_INSPECTION_COMMANDS,
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    limitations: ["add --schedule-id and --task-id for an in-chat plan preview", "chat v1 never queues durable tasks"]
  };
  if (json) {
    return `${JSON.stringify({ societySchedulePlan: receipt })}\n`;
  }
  return [
    "",
    "  durable-task schedule plan: guidance only",
    "    required : --schedule-id <id> | --task-id <id>",
    "    try      : /society schedule-plan --schedule-id nightly --task-id release --json",
    "    executed : no",
    ""
  ].join("\n");
}

function parseDurableSchedulePlanArgs(args: readonly string[]): DurableSchedulePlanParseResult {
  const invalid = firstInvalidSchedulePlanArg(args);
  if (invalid !== undefined) {
    return {
      ok: false,
      reason: "unexpected-arguments",
      detail: invalid,
      args: args.join(" ")
    };
  }
  const scheduleId = valueAfter(args, "--schedule-id") ?? valueAfter(args, "--id");
  const taskId = valueAfter(args, "--task-id");
  if (scheduleId === undefined || taskId === undefined) {
    return {
      ok: false,
      reason: "missing-arguments",
      detail: "schedule-plan needs --schedule-id <id> and --task-id <id> for a plan preview",
      args: args.join(" ")
    };
  }
  try {
    const cadence = durableTaskScheduleCadenceFromArg(valueAfter(args, "--cadence") ?? "manual");
    const intervalMs = positiveNumberValue(valueAfter(args, "--interval-ms"), "--interval-ms");
    const schedule: OmegaDurableTaskSchedule = {
      scheduleId,
      taskId,
      cadence,
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(valueAfter(args, "--last-run-at") !== undefined ? { lastRunAt: valueAfter(args, "--last-run-at")! } : {}),
      ...(valueAfter(args, "--last-epoch-id") !== undefined ? { lastEpochId: valueAfter(args, "--last-epoch-id")! } : {}),
      ...(valueAfter(args, "--epoch-prefix") !== undefined ? { epochPrefix: valueAfter(args, "--epoch-prefix")! } : {}),
      ...(expectedStepIdsFromArgs(args).length > 0 ? { expectedStepIds: expectedStepIdsFromArgs(args) } : {})
    };
    const plan = planOmegaDurableTaskSchedule({
      schedule,
      ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {}),
      ...(args.includes("--force") ? { force: true } : {})
    });
    return { ok: true, plan };
  } catch (error) {
    return {
      ok: false,
      reason: "unexpected-arguments",
      detail: error instanceof Error ? error.message : String(error),
      args: args.join(" ")
    };
  }
}

function formatSocietySchedulePlanCommandError(
  line: string,
  parsed: Extract<DurableSchedulePlanParseResult, { readonly ok: false }>,
  json: boolean
): string {
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token: "/society",
    reason: parsed.reason,
    ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
    detail: parsed.detail,
    valid: [
      "/society schedule-plan --json",
      "/society schedule-plan --schedule-id <id> --task-id <id> --json"
    ],
    examples: [
      "/society schedule-plan --json",
      "/society schedule-plan --schedule-id nightly --task-id release --json"
    ],
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    next: {
      help: "/help society",
      commandsJson: "/commands society --json",
      safeCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /society schedule-plan could not build a plan preview.",
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    `  Detail: ${parsed.detail}`,
    "  Try: /society schedule-plan --schedule-id nightly --task-id release --json",
    ""
  ].join("\n");
}

function firstInvalidSchedulePlanArg(args: readonly string[]): string | undefined {
  const valueFlags = new Set([
    "--schedule-id",
    "--id",
    "--task-id",
    "--cadence",
    "--interval-ms",
    "--last-run-at",
    "--last-epoch-id",
    "--epoch-prefix",
    "--expected-step-id",
    "--expected-step",
    "--now"
  ]);
  const booleanFlags = new Set(["--force"]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (booleanFlags.has(arg)) {
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return `${arg} requires a value`;
      }
      index += 1;
      continue;
    }
    if (arg === "--out") {
      return "--out is not accepted from chat because it writes a file";
    }
    return `unexpected schedule-plan argument: ${arg}`;
  }
  return undefined;
}

function expectedStepIdsFromArgs(args: readonly string[]): string[] {
  return uniqueStrings([...valuesAfter(args, "--expected-step-id"), ...valuesAfter(args, "--expected-step")]);
}

function durableTaskScheduleCadenceFromArg(value: string): OmegaDurableTaskScheduleCadence {
  if (
    value === "manual" ||
    value === "interval" ||
    value === "hourly" ||
    value === "daily" ||
    value === "weekly" ||
    value === "release"
  ) {
    return value;
  }
  throw new Error(`Unknown durable-task cadence: ${value}`);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function textAfterFlag(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  const values: string[] = [];
  for (let cursor = index + 1; cursor < args.length; cursor += 1) {
    const value = args[cursor]!;
    if (value.startsWith("--")) {
      break;
    }
    values.push(value);
  }
  const text = values.join(" ").trim();
  return text.length > 0 ? text : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function positiveNumberValue(value: string | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return parsed;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

function formatDelegateReceipt(receipt: object): string {
  return `${JSON.stringify({ delegate: receipt })}\n`;
}

function delegateUnknownReceipt(targetId: string, currentAgentId: string, reference: ChatTeamCommandReference): object {
  return {
    protocol: DELEGATE_PROTOCOL,
    ok: false,
    status: "unknown-agent",
    targetId,
    available: reference.validAgentIds,
    currentAgentId,
    commandReference: reference,
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    mainModelTurn: false
  };
}

function delegateSuccessReceipt(
  descriptor: ChatSubAgentDescriptor,
  task: string,
  carriedTurns: number,
  model: string,
  resultText: string,
  remoteA2a?: ReturnType<typeof remoteA2aReceiptFromRun>
): object {
  return {
    protocol: DELEGATE_PROTOCOL,
    ok: true,
    status: "success",
    target: { id: descriptor.id, name: descriptor.name, scope: descriptor.scope, agentId: descriptor.remoteA2a === undefined ? `chat-sub-${descriptor.id}` : descriptor.id },
    task,
    carriedTurns,
    model,
    result: resultText,
    ...(remoteA2a !== undefined ? { remoteA2a } : {}),
    transcriptPersisted: true,
    mainModelTurn: false,
    delegatedModelTurn: true
  };
}

function formatDelegateMissingArgumentError(
  line: string,
  parsed: ParsedDelegateArgs,
  spec: { readonly detail: string; readonly valid: readonly string[]; readonly examples: readonly string[] },
  reference: ChatTeamCommandReference
): string {
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token: "/delegate",
    reason: "missing-arguments",
    ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
    detail: spec.detail,
    valid: spec.valid,
    validAgentIds: reference.validAgentIds,
    examples: spec.examples,
    safeNextCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands,
    next: {
      help: "/help delegate",
      commandsJson: "/commands delegate --json",
      safeCommands: CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands
    }
  };
  if (parsed.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: /delegate ${spec.detail}.`,
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    `  Valid: ${spec.valid.join(" | ")}`,
    `  Valid agents: ${reference.validAgentIds.join(" | ")}`,
    `  Try: ${spec.examples.join(" | ")}`,
    `  Safe next: ${CHAT_TEAM_COMMAND_REFERENCE.safeNextCommands.join(" | ")}`,
    "  Search: /help delegate",
    ""
  ].join("\n");
}

// ---- (creation-time turn author): appended so no line above moves ----
import { RemoteAgentRefusedError } from "./remote-agent-files.js";
import { withChatTurnAuthor } from "./session-controls.js";
