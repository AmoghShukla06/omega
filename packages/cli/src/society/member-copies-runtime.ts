/**
 * The tool-capable members of `omega society run`, on an Omega runtime built from the chat's own file and shell tools
 * (`chatTools`, with the chat's approval policies), the chat's sandbox policy (`chatSandboxPolicy`) and the chat's
 * approval gate (`makeChatApproveTool`), as line-mode chat's single agent has them.
 *
 * - `--member-copies` (fixed and tree): each member's tools are rooted in its own copy (`tool-member-runner.ts`,
 *   `memberCopies`); every write and command still raises the approval card, which `confirm` (or a terminal) answers,
 *   and with neither it is refused.
 * - `--route elastic`: the runner omega chat's elastic route uses (`createToolCapableElasticMemberRunner`), so each
 *   member can read and search the workspace. It gets only the read-only tools (`memberSafeTools`): no write, no shell.
 */
import {
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelProvider,
} from "@omega/core";
import { chatTools } from "../chat/agent-runtime.js";
import { makeChatApproveTool, requestChatConfirmation } from "../chat/approval-gate.js";
import { directoryTrustAutoApprovalGate } from "../chat/directory-trust.js";
import { chatSandboxPolicy } from "../chat/sandbox-policy.js";
import { createLaneEnvironment } from "../chat/lane-environment.js";
import type { ChatCommandIo, ChatConfirmRequest } from "../chat/types.js";
import { createPrefixedIdentifier } from "../identifiers.js";
import type { ElasticMemberRunner } from "./elastic-turn.js";
import {
  createToolCapableElasticMemberRunner,
  createToolCapableSocietyMemberRunner,
  SOCIETY_MEMBER_COPY_TOOL_NAMES,
  type FixedSocietyMemberRunner,
} from "./tool-member-runner.js";

export interface SocietyRunMemberCopies {
  /** The members' runner, for `runSociety`'s `workerExecutor`. */
  readonly workerExecutor: FixedSocietyMemberRunner;
  /** The end-of-run card, through the same confirmation path the members' tool cards use. */
  readonly confirm: (request: ChatConfirmRequest) => Promise<boolean>;
}

const SOCIETY_RUN_MEMBER_INSTRUCTIONS =
  "You are a member of an Omega society working on one part of the goal. Use your tools in your own copy of the workspace, " +
  "and return a short report of what you changed and how you checked it.";

const SOCIETY_RUN_ELASTIC_INSTRUCTIONS =
  "You are one member of a team working in parallel on the user's workspace. Read and search the files your part " +
  "needs with your tools, and base your result on what you read.";

/** The chat tools an elastic member of `omega society run` reads and searches the workspace with. */
export const SOCIETY_RUN_ELASTIC_TOOL_NAMES: readonly string[] = Object.freeze(["file_list", "file_read", "file_search", "grep", "find_files"]);

interface SocietyRunToolRuntimeInput {
  /** With member copies: the folder the run's copies are made under, where members' tools are rooted. */
  readonly copiesDirectory?: string;
  readonly provider: ModelProvider;
  readonly workspaceRoot: string;
  readonly io: ChatCommandIo;
  readonly isTty: boolean;
  readonly sessionId?: string;
}

/** The runtime a run's members share: the named chat tools, the chat's sandbox policy and its approval gate. */
function societyRunToolRuntime(input: SocietyRunToolRuntimeInput, toolNames: readonly string[], instructions: string, sessionId: string) {
  const { provider, workspaceRoot, io, isTty } = input;
  const laneEnvironmentFor = (root: string): Readonly<Record<string, string>> =>
    createLaneEnvironment({ laneId: `${sessionId}/${root}` }).variables;
  const tools = chatTools(provider).filter((tool) => toolNames.includes(tool.name));
  // The session sandbox the gate inspects a command in, as line-mode chat's gate has it (rooted at the workspace).
  const gateSandbox = new LocalSandbox(chatSandboxPolicy(workspaceRoot, { laneEnvironment: laneEnvironmentFor(workspaceRoot) }));
  const approveTool = makeChatApproveTool(
    io,
    isTty,
    gateSandbox,
    false,
    () => [],
    undefined,
    undefined,
    undefined,
    undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot, env: io.env ?? process.env }),
  );
  const runtimeFor = (model: ModelProvider) => new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
    // A run's own sandbox, as chat's; a copy member's tools swap in a sandbox rooted at its copy.
    sandboxFactory: () => new LocalSandbox(chatSandboxPolicy(workspaceRoot, { laneEnvironment: laneEnvironmentFor(workspaceRoot) })),
    approveTool,
  });
  const baseAgent: AgentSpec = { id: "omega-society-run", name: "Omega Society", instructions, model: provider.id, tools: tools.map((tool) => tool.name) };
  return { runtime: runtimeFor(provider), runtimeFor, tools, baseAgent, laneEnvironmentFor };
}

/**
 * Builds the members of a `--member-copies` run. `io.confirm` answers every card (tests and hosts); without it a
 * terminal (`isTty`) is asked, and with neither every write, command and the end-of-run card is refused.
 */
export function createSocietyRunMemberCopies(input: SocietyRunToolRuntimeInput): SocietyRunMemberCopies {
  const sessionId = input.sessionId ?? createPrefixedIdentifier("society-run");
  const { runtime, tools, baseAgent, laneEnvironmentFor } = societyRunToolRuntime(input, SOCIETY_MEMBER_COPY_TOOL_NAMES, SOCIETY_RUN_MEMBER_INSTRUCTIONS, sessionId);
  const workerExecutor = createToolCapableSocietyMemberRunner({
    runtime,
    baseAgent,
    tools,
    sessionId,
    workspaceId: input.workspaceRoot,
    memberCopies: {
      workspaceRoot: input.workspaceRoot, ...(input.copiesDirectory !== undefined ? { copiesDirectory: input.copiesDirectory } : {}),
      tools,
      sandboxFor: (root) => new LocalSandbox(chatSandboxPolicy(root, { laneEnvironment: laneEnvironmentFor(root) })),
    },
  });
  return { workerExecutor, confirm: (request) => requestChatConfirmation(input.io, input.isTty, request) };
}

/** Builds the members of an elastic run: omega chat's elastic member runner, reading and searching the workspace. */
export function createSocietyRunElasticMembers(input: SocietyRunToolRuntimeInput): ElasticMemberRunner {
  const sessionId = createPrefixedIdentifier("society-run");
  const { runtimeFor, tools, baseAgent } = societyRunToolRuntime(input, SOCIETY_RUN_ELASTIC_TOOL_NAMES, SOCIETY_RUN_ELASTIC_INSTRUCTIONS, sessionId);
  const runnerFor = (model: ModelProvider) => createToolCapableElasticMemberRunner({ runtime: runtimeFor(model), baseAgent, tools, sessionId, workspaceId: input.workspaceRoot });
  const fallback = runnerFor(input.provider);
  // A member given its own provider calls the model through it, and the turn's ledger counts every call there, the
  // one a stop abandons included; so the run reports no usage of its own (no onUsage), which would count it twice.
  return async ({ onUsage, ...member }) => member.provider !== undefined ? await runnerFor(member.provider)(member) : await fallback({ ...member, ...(onUsage !== undefined ? { onUsage } : {}) });
}
