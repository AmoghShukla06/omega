/**
 * The members of `omega society run --member-copies`: tool-capable members on an Omega runtime built from the chat's
 * own file and shell tools (`chatTools`, with the chat's approval policies), the chat's sandbox policy
 * (`chatSandboxPolicy`) and the chat's approval gate (`makeChatApproveTool`), as line-mode chat's single agent has
 * them. Each member's tools are rooted in its own copy (`tool-member-runner.ts`, `memberCopies`); every write and
 * command still raises the approval card, which `confirm` (or a terminal) answers, and with neither it is refused.
 * Only built with `--member-copies`; without it `omega society run` has no tool-capable members.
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
import {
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

/**
 * Builds the members of a `--member-copies` run. `io.confirm` answers every card (tests and hosts); without it a
 * terminal (`isTty`) is asked, and with neither every write, command and the end-of-run card is refused.
 */
export function createSocietyRunMemberCopies(input: {
  readonly provider: ModelProvider;
  readonly workspaceRoot: string;
  readonly io: ChatCommandIo;
  readonly isTty: boolean;
  readonly sessionId?: string;
}): SocietyRunMemberCopies {
  const { provider, workspaceRoot, io, isTty } = input;
  const sessionId = input.sessionId ?? createPrefixedIdentifier("society-run");
  const laneEnvironmentFor = (root: string): Readonly<Record<string, string>> =>
    createLaneEnvironment({ laneId: `${sessionId}/${root}` }).variables;
  const tools = chatTools(provider).filter((tool) => SOCIETY_MEMBER_COPY_TOOL_NAMES.includes(tool.name));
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
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
    // A run's own sandbox, as chat's; a copy member's tools swap in a sandbox rooted at its copy.
    sandboxFactory: () => new LocalSandbox(chatSandboxPolicy(workspaceRoot, { laneEnvironment: laneEnvironmentFor(workspaceRoot) })),
    approveTool,
  });
  const baseAgent: AgentSpec = {
    id: "omega-society-run",
    name: "Omega Society",
    instructions: SOCIETY_RUN_MEMBER_INSTRUCTIONS,
    model: provider.id,
    tools: tools.map((tool) => tool.name),
  };
  const workerExecutor = createToolCapableSocietyMemberRunner({
    runtime,
    baseAgent,
    tools,
    sessionId,
    workspaceId: workspaceRoot,
    memberCopies: {
      workspaceRoot,
      tools,
      sandboxFor: (root) => new LocalSandbox(chatSandboxPolicy(root, { laneEnvironment: laneEnvironmentFor(root) })),
    },
  });
  return { workerExecutor, confirm: (request) => requestChatConfirmation(io, isTty, request) };
}
