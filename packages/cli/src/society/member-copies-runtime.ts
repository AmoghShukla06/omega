/**
 * The tool-capable members of `omega society run`, on an Omega runtime built from the chat's own file and shell tools
 * (`chatTools`, with the chat's approval policies), the chat's sandbox policy (`chatSandboxPolicy`) and the chat's
 * approval gate (`makeChatApproveTool`), as line-mode chat's single agent has them.
 *
 * - `--member-copies` (fixed and tree): each member's tools are rooted in its own copy (`tool-member-runner.ts`,
 *   `memberCopies`); every write and command still raises the approval card, which `confirm` (or a terminal) answers,
 *   and with neither it is refused. The cards of every member and the end-of-run card share one queue on the terminal,
 *   so one is open at a time, and a member's card names the member. Input sent before a card could be read answers
 *   nothing, nor does a block of lines. A card is judged against that member's own copy, and a write the user declined
 *   stays declined for that copy: the member's shell cannot write the same file instead (`declined-write-gate.ts`).
 * - `--route elastic`: the runner omega chat's elastic route uses (`createToolCapableElasticMemberRunner`), so each
 *   member can read and search the workspace. It gets only the read-only tools (`memberSafeTools`): no write, no shell.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelProvider,
  type ToolApprovalHandler,
  type ToolDefinition,
} from "@omega/core";
import { chatTools } from "../chat/agent-runtime.js";
import { makeChatApproveTool, requestChatConfirmation } from "../chat/approval-gate.js";
import { enforceDeclinedWrites } from "../chat/declined-write-gate.js";
import { directoryTrustAutoApprovalGate } from "../chat/directory-trust.js";
import { askingAsLane } from "../chat/lane-approval-origin.js";
import { chatSandboxPolicy } from "../chat/sandbox-policy.js";
import { createControlPromptSerializer, createWithControlPrompt, withConfirmSignal } from "../chat/terminal-io.js";
import type { ChatCommandIo, ChatConfirmRequest } from "../chat/types.js";
import { codeWorkerAnswerReader, retainCodeWorkerAnswerReader, type AnswerEnding } from "../code-worker-answer-reader.js";
import type { CodeWorkerApprovalTerminal } from "../code-worker-forged-tool-approval.js";
import { createPrefixedIdentifier } from "../identifiers.js";
import { holdPasteMarks } from "../terminal-paste-marks.js";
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
  /** How many of the members' writes and commands were refused so far, by the user or by policy. */
  readonly refused: () => number;
  /** How many of the members' file writes failed after they were allowed: the tool threw, or answered `ok: false`. */
  readonly failedWrites: () => number;
  /** Gives the terminal back. Call it once the run has ended. */
  readonly close: () => void;
}

const SOCIETY_RUN_MEMBER_INSTRUCTIONS =
  "You are a member of an Omega society working on one part of the goal. Use your tools in your own copy of the workspace, " +
  "and return a short report of what you changed and how you checked it.";

const SOCIETY_RUN_ELASTIC_INSTRUCTIONS =
  "You are one member of a team working in parallel on the user's workspace. Read and search the files your part " +
  "needs with your tools, and base your result on what you read.";

/** The chat tools an elastic member of `omega society run` reads and searches the workspace with. */
export const SOCIETY_RUN_ELASTIC_TOOL_NAMES: readonly string[] = Object.freeze(["file_list", "file_read", "file_search", "grep", "find_files"]);

/** The member tools whose only purpose is to change files; a command's own failure is not a failed write. */
const FILE_WRITE_TOOL_NAMES: readonly string[] = ["file_write", "edit_file", "file_delete", "file_move"];

/** The longest timer Node takes. The run's own signal ends a card earlier; this only keeps the process up for the answer. */
const CARD_OPEN_MS = 2_147_483_647;

/** Asks each card at the terminal, one at a time. Only a typed deny is reported as the user's deny. */
function terminalCards(terminal: CodeWorkerApprovalTerminal, env: NodeJS.ProcessEnv | undefined): {
  readonly ask: (request: ChatConfirmRequest, workspace: string) => Promise<boolean>;
  readonly close: () => void;
} {
  // Attached before any member runs, so a key typed early cannot answer the first card.
  const releaseReader = retainCodeWorkerAnswerReader(terminal.stdin);
  codeWorkerAnswerReader(terminal.stdin);
  // For the whole run, not card by card: a paste that begins between two cards is marked too.
  const releaseMarks = holdPasteMarks(terminal.stdout);
  const close = (): void => {
    releaseMarks();
    releaseReader();
  };
  const queue = createControlPromptSerializer();
  const ask = async (request: ChatConfirmRequest, workspace: string): Promise<boolean> => {
    // A card canceled while it waits its turn was never answered.
    const got: { line: string; ending: AnswerEnding } = { line: "", ending: "interrupt" };
    const approved = await requestChatConfirmation({
      stdout: terminal.stdout, isTty: true, workspace, ...(env !== undefined ? { env } : {}),
      withControlPrompt: createWithControlPrompt(queue, async (render, signal) => {
        const read = await codeWorkerAnswerReader(terminal.stdin).read(terminal.stdout, render, CARD_OPEN_MS, signal, "card");
        Object.assign(got, read);
        // The reader takes Ctrl-C as a key while a card is open; it still means "stop the run".
        if (read.ending === "interrupt" && !signal.aborted) await stopRun(signal);
        return read.ending === "answer" ? read.line : undefined;
      }),
    }, true, request);
    if (!approved && got.ending !== "answer") request.reportDecline?.("interrupted");
    else if (!approved && /^(?:d|deny)$/iu.test(got.line.trim())) request.reportDecline?.("denied");
    return approved;
  };
  return { ask, close };
}

/** Sends the run its Ctrl-C and waits for it to arrive, so the card is not taken as a refusal before the run knows. */
async function stopRun(signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1_000);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    process.kill(process.pid, "SIGINT");
  });
}
/** The card's answer, or false as soon as `signal` ends it, also when a host's `confirm` does not watch the signal. */
async function unlessEnded(ask: () => Promise<boolean>, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal === undefined) return ask();
  if (signal.aborted) return false;
  let end = (): void => undefined;
  const ended = new Promise<boolean>((resolve) => { end = () => resolve(false); });
  signal.addEventListener("abort", end, { once: true });
  try {
    return await Promise.race([ask(), ended]);
  } finally {
    signal.removeEventListener("abort", end);
  }
}

interface SocietyRunToolRuntimeInput {
  /** With member copies: the folder the run's copies are made under, where members' tools are rooted. */
  readonly copiesDirectory?: string;
  readonly provider: ModelProvider;
  readonly workspaceRoot: string;
  readonly io: ChatCommandIo;
  readonly isTty: boolean;
  readonly sessionId?: string;
}

/** The chat's approval gate as line-mode chat has it: it inspects a command in a session sandbox rooted at `root`. */
function chatGate(input: SocietyRunToolRuntimeInput, root: string, io: ChatCommandIo): ToolApprovalHandler {
  return makeChatApproveTool(
    io,
    input.isTty,
    new LocalSandbox(chatSandboxPolicy(root)),
    false,
    () => [],
    undefined,
    undefined,
    undefined,
    undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot: input.workspaceRoot, env: input.io.env ?? process.env }),
  );
}

/** The runtime a run's members share: the named chat tools, the chat's sandbox policy and its approval gate (`gate` replaces it). */
function societyRunToolRuntime(input: SocietyRunToolRuntimeInput, toolNames: readonly string[], instructions: string, gate?: ToolApprovalHandler) {
  const { provider, workspaceRoot, io } = input;
  const tools = chatTools(provider).filter((tool) => toolNames.includes(tool.name));
  const approveTool = gate ?? chatGate(input, workspaceRoot, io);
  const runtimeFor = (model: ModelProvider) => new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
    // A run's own sandbox, as chat's; a copy member's tools swap in a sandbox rooted at its copy.
    sandboxFactory: () => new LocalSandbox(chatSandboxPolicy(workspaceRoot)),
    approveTool,
  });
  const baseAgent: AgentSpec = { id: "omega-society-run", name: "Omega Society", instructions, model: provider.id, tools: tools.map((tool) => tool.name) };
  return { runtime: runtimeFor(provider), runtimeFor, tools, baseAgent };
}

/**
 * Builds the members of a `--member-copies` run. `io.confirm` answers every card (tests and hosts); without it a
 * terminal (`isTty`) is asked, and with neither every write, command and the end-of-run card is refused.
 */
export function createSocietyRunMemberCopies(input: SocietyRunToolRuntimeInput & {
  /** Where the cards are shown and answered: standard input and standard error unless given. */
  readonly terminal?: CodeWorkerApprovalTerminal;
  /** Ends with the run (Ctrl-C or its time limit): an open end-of-run card closes with it, unanswered. */
  readonly signal?: AbortSignal;
}): SocietyRunMemberCopies {
  const { workspaceRoot, isTty } = input;
  const cards = input.io.confirm === undefined && isTty
    ? terminalCards(input.terminal ?? { stdin: process.stdin, stdout: process.stderr }, input.io.env) : undefined;
  const ioFor = (root: string): ChatCommandIo => cards === undefined ? input.io : { ...input.io, confirm: (request) => cards.ask(request, root) };
  const declinedWrites = new Map<string, string[]>();
  let refused = 0;
  /** The chat's gate over one member's copy: it inspects and previews there, and carries that copy's declined writes. */
  const gateFor = (root: string, signal?: AbortSignal): ToolApprovalHandler => {
    const declinedWritePaths = declinedWrites.get(root) ?? [];
    declinedWrites.set(root, declinedWritePaths);
    const approveTool = chatGate(input, root, { ...ioFor(root), getControlPromptSignal: () => signal });
    const gate = enforceDeclinedWrites({
      approveTool,
      declinedWritePaths,
      workspaceRoot: root,
    });
    return async (request, context) => {
      const decision = await gate(request, context);
      if (!decision.approved) refused += 1;
      return decision;
    };
  };
  const memberGate = new AsyncLocalStorage<ToolApprovalHandler>();
  const workspaceGate = gateFor(workspaceRoot);
  const { runtime, tools, baseAgent } = societyRunToolRuntime(input, SOCIETY_MEMBER_COPY_TOOL_NAMES, SOCIETY_RUN_MEMBER_INSTRUCTIONS,
    (request, context) => (memberGate.getStore() ?? workspaceGate)(request, context));
  let failedWrites = 0;
  const copyTools = tools.map((tool): ToolDefinition => !FILE_WRITE_TOOL_NAMES.includes(tool.name) ? tool : {
    ...tool,
    execute: async (args, context) => {
      let written = false;
      try {
        const result = await tool.execute(args, context);
        written = !(typeof result === "object" && result !== null && "ok" in result && result.ok === false);
        return result;
      } finally {
        if (!written) failedWrites += 1;
      }
    },
  });
  const sessionId = input.sessionId ?? createPrefixedIdentifier("society-run");
  const runMember = createToolCapableSocietyMemberRunner({
    runtime,
    baseAgent,
    tools,
    sessionId,
    workspaceId: workspaceRoot,
    memberCopies: {
      workspaceRoot, ...(input.copiesDirectory !== undefined ? { copiesDirectory: input.copiesDirectory } : {}),
      tools: copyTools,
      sandboxFor: (root) => new LocalSandbox(chatSandboxPolicy(root)),
    },
  });
  const workerExecutor: FixedSocietyMemberRunner = (member) => memberGate.run(
    gateFor(member.context.workDirectory ?? workspaceRoot, member.signal),
    () => askingAsLane((confirm) => (request) => confirm({ ...request, origin: `society member ${member.assignee}` }), () => runMember(member)));
  return {
    workerExecutor,
    confirm: (request) => unlessEnded(() => requestChatConfirmation(ioFor(workspaceRoot), isTty, withConfirmSignal(request, input.signal)), input.signal),
    refused: () => refused,
    failedWrites: () => failedWrites,
    close: () => cards?.close(),
  };
}

/** Builds the members of an elastic run: omega chat's elastic member runner, reading and searching the workspace. */
export function createSocietyRunElasticMembers(input: SocietyRunToolRuntimeInput): ElasticMemberRunner {
  const { runtimeFor, tools, baseAgent } = societyRunToolRuntime(input, SOCIETY_RUN_ELASTIC_TOOL_NAMES, SOCIETY_RUN_ELASTIC_INSTRUCTIONS);
  const sessionId = createPrefixedIdentifier("society-run");
  const runnerFor = (model: ModelProvider) => createToolCapableElasticMemberRunner({ runtime: runtimeFor(model), baseAgent, tools, sessionId, workspaceId: input.workspaceRoot });
  const fallback = runnerFor(input.provider);
  // A member given its own provider calls the model through it, and the turn's ledger counts every call there, the
  // one a stop abandons included; so the run reports no usage of its own (no onUsage), which would count it twice.
  return async ({ onUsage, ...member }) => member.provider !== undefined ? await runnerFor(member.provider)(member) : await fallback({ ...member, ...(onUsage !== undefined ? { onUsage } : {}) });
}
