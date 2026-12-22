import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { formatControlReceipt, type ChatOperatorState } from "./operator-state.js";
import { AGENT_CONTROL_PROTOCOL, formatAgentControlStatus } from "./status-formatters.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";
import { draftWorkspaceSubagent, writeWorkspaceSubagent, type WorkspaceSubagentDraft } from "./workspace-subagents.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface AgentControlSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly mainAgentId: string;
  readonly currentAgentId: string;
  readonly model: string;
  readonly state: ChatOperatorState;
  readonly subagents: readonly ChatSubAgentDescriptor[];
  readonly workspaceRoot?: string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

interface ParsedAgentArgs {
  readonly token: string;
  readonly args: readonly string[];
  readonly values: readonly string[];
  readonly target: string;
  readonly json: boolean;
}

export function createAgentControlSlashCommand<Ctx>(
  input: AgentControlSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/agent",
    summary: "show or choose a lane, or create one \u2014 /agent [main|researcher|coder|new <description>]",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => runAgentCommand(input, line)
  };
}

async function runAgentCommand(input: AgentControlSlashCommandInput, line: string): Promise<void> {
  const parsed = parseAgentArgs(input, line);
  if (parsed.target === "new") {
    await runNewAgentCommand(input, line, parsed);
    return;
  }
  if (parsed.values.length === 0) {
    writeOut(input.io, formatAgentControlStatus({
      json: parsed.json,
      mainAgentId: input.mainAgentId,
      model: input.model,
      activeAgent: input.state.activeAgent,
      subagents: input.subagents,
      ...agentWorkflowCockpit(input)
    }));
    return;
  }

  if (parsed.values.length > 1) {
    writeOut(input.io, formatAgentArgumentError(input, line, parsed, "expected one lane or id"));
    return;
  }

  if (parsed.target === "main" || parsed.target === input.mainAgentId || parsed.target === input.currentAgentId) {
    input.state.activeAgent = undefined;
    writeOut(input.io, formatAgentControlReceipt({ activeAgent: "main" }, parsed.json, agentWorkflowCockpit(input).workflow));
    return;
  }

  const descriptor = input.subagents.find((subagent) => subagent.id === parsed.target);
  if (descriptor === undefined) {
    writeOut(input.io, formatAgentArgumentError(input, line, parsed, `unknown lane/id '${parsed.target}'`));
    return;
  }

  input.state.activeAgent = descriptor.id;
  writeOut(
    input.io,
    formatAgentControlReceipt({ activeAgent: descriptor.id, scope: descriptor.scope }, parsed.json, agentWorkflowCockpit(input).workflow)
  );
}

async function runNewAgentCommand(
  input: AgentControlSlashCommandInput,
  line: string,
  parsed: ParsedAgentArgs
): Promise<void> {
  const description = parsed.values.slice(1).join(" ").trim();
  if (description.length === 0) {
    writeOut(input.io, formatAgentArgumentError(input, line, parsed, "expected /agent new <one-line description>"));
    return;
  }

  let draft: WorkspaceSubagentDraft;
  try {
    draft = draftWorkspaceSubagent(input.workspaceRoot ?? input.io.workspace ?? process.cwd(), description, input.model);
  } catch (error) {
    writeOut(input.io, formatAgentCreationReceipt({
      created: false,
      reason: error instanceof Error ? error.message : String(error)
    }, parsed.json));
    return;
  }

  if (!parsed.json) {
    writeOut(input.io, `\n  Proposed agent ${draft.descriptor.name} (${draft.descriptor.id})\n  Save ${draft.path} with this spec:\n${indentBlock(JSON.stringify(draft.spec, null, 2))}\n`);
  }
  const approved = input.io.confirm === undefined
    ? false
    : await input.io.confirm({
        command: `Create agent role '${draft.descriptor.id}' in ${draft.path}`,
        risk: "moderate",
        kind: "file_edit",
        tool: "agent_create",
        grants: [],
        workspaceContained: true,
        detail: draft.content
      }).catch(() => false);
  if (!approved) {
    writeOut(input.io, formatAgentCreationReceipt({
      created: false,
      reason: input.io.confirm === undefined ? "confirmation-required" : "confirmation-declined",
      path: draft.path,
      spec: draft.spec
    }, parsed.json));
    return;
  }

  try {
    const descriptor = writeWorkspaceSubagent(draft);
    const roster = input.subagents as ChatSubAgentDescriptor[];
    if (!roster.some((agent) => agent.id === descriptor.id)) roster.push(descriptor);
    input.state.activeAgent = descriptor.id;
    writeOut(input.io, formatAgentCreationReceipt({
      created: true,
      activeAgent: descriptor.id,
      path: draft.path,
      spec: draft.spec,
      next: `/delegate ${descriptor.id} <task>`
    }, parsed.json));
  } catch (error) {
    writeOut(input.io, formatAgentCreationReceipt({
      created: false,
      reason: error instanceof Error ? error.message : String(error),
      path: draft.path,
      spec: draft.spec
    }, parsed.json));
  }
}

function formatAgentCreationReceipt(payload: Record<string, unknown>, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ agent: { protocol: AGENT_CONTROL_PROTOCOL, ...payload } })}\n`;
  }
  if (payload.created === true) {
    return [
      "",
      `  agent: created ${String(payload.activeAgent)}`,
      `  saved: ${String(payload.path)}`,
      `  next : ${String(payload.next)}`,
      ""
    ].join("\n");
  }
  return `  Agent role not created: ${String(payload.reason)}.\n`;
}

function indentBlock(value: string): string {
  return value.split("\n").map((line) => `  ${line}`).join("\n");
}

function agentWorkflowCockpit(input: Pick<AgentControlSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function formatAgentControlReceipt(
  payload: Record<string, unknown>,
  json: boolean,
  workflow: ChatWorkflowCockpitSummary | undefined
): string {
  if (json) {
    return `${JSON.stringify({ agent: { protocol: AGENT_CONTROL_PROTOCOL, ...payload, ...(workflow !== undefined ? { workflow } : {}) } })}\n`;
  }
  if (workflow === undefined) {
    return formatControlReceipt("agent", payload, json);
  }
  const receipt = { ...payload, workflow };
  const detail = Object.entries(payload)
    .map(([key, value]) => `${key}=${formatAgentControlValue(value)}`)
    .join(" · ");
  return `\n  agent: ${detail}\n  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
}

function formatAgentControlValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return "none";
  }
  return JSON.stringify(value);
}

function parseAgentArgs(input: AgentControlSlashCommandInput, line: string): ParsedAgentArgs {
  const token = slashToken(line);
  const args = token.length > 0 ? line.trim().slice(token.length).trim().split(/\s+/).filter(Boolean) : [];
  const values = args.filter((arg) => arg !== "--json");
  const json = input.json || args.includes("--json");
  return {
    token,
    args,
    values,
    json,
    target: values[0] ?? ""
  };
}

function formatAgentArgumentError(
  input: AgentControlSlashCommandInput,
  line: string,
  parsed: ParsedAgentArgs,
  detail: string
): string {
  const token = parsed.token || slashToken(line);
  const commandInput = line.trim();
  const args = parsed.args.join(" ");
  const helpToken = token.slice(1);
  const valid = validAgentArguments(input);
  const examples = agentArgumentExamples(input);
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: commandInput,
        token,
        reason: "invalid-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail,
        valid,
        examples,
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} ${detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${valid.join(" | ")}`,
    `  Try: ${examples.join(" | ")}`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

function validAgentArguments(input: AgentControlSlashCommandInput): readonly string[] {
  return dedupe([
    "main",
    input.mainAgentId,
    input.currentAgentId,
    ...input.subagents.map((subagent) => subagent.id),
    "new <description>",
    "--json"
  ]);
}

function agentArgumentExamples(input: AgentControlSlashCommandInput): readonly string[] {
  const examples = ["/agent", "/agent --json", "/agent main", "/agent new tutor for algebra"];
  const firstSubagent = input.subagents[0];
  if (firstSubagent !== undefined) {
    examples.push(`/agent ${firstSubagent.id} --json`);
  }
  return examples;
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}
