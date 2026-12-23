import type {
  AgentSpec,
  ContentPart,
  JsonObject,
  Message,
  RunInput,
  RunOutput,
  ToolCall,
  ToolDefinition,
  ToolResult,
  RuntimeToolCallBudget,
  SocietyExecutorAskContext,
} from "@omega/core";
import { createSocietyExecutorAskTools, runWithScopedTools, societyCannotAskNote, societyExecutorAskNote } from "@omega/core";
import type { ElasticMemberRunner, ElasticMemberRunnerInput } from "./elastic-turn.js";
import type { TuiSocietyTakeoverController } from "../chat/tui/society-takeover.js";
import { MEMBER_SEARCH_QUERY_GUIDANCE } from "./society-turn.js"; import { countsAsReadOnlyTool, toolScopeHintsCount } from "../chat/approval-tool-source.js";
import { createMemberToolIdentityTracker, type MemberToolIdentity, type MemberToolPlanContext, type MemberToolResultContext } from "./member-tool-identity.js";
import { ownField } from "../own-fields.js";

export interface ToolCapableMemberRuntime {
  /**
   * The registry this runtime's runs look their tools up in (an `OmegaRuntime`'s `tools`). With it, the society
   * member runner mounts the member's `ask_member` tool on that registry for the member's run only
   * (`runWithScopedTools`); without it a member cannot ask, and its instructions say so.
   */
  readonly tools?: object;
  run(
    agent: AgentSpec,
    input: RunInput,
    options?: {
      readonly signal?: AbortSignal;
      readonly onToolPlan?: (
        calls: readonly ToolCall[],
        context: MemberToolPlanContext,
      ) => Promise<void> | void;
      readonly onToolResult?: (result: ToolResult, context?: MemberToolResultContext) => Promise<readonly Message[] | void> | readonly Message[] | void;
      readonly toolCallBudget?: RuntimeToolCallBudget;
      readonly strictToolAllowlist?: boolean;
      readonly suppressEmbodimentEpisodeWrites?: boolean;
      readonly suppressAdaptiveToolObservations?: boolean;
      /** Called after each of the run's model responses (the society usage ledger counts the member's calls). */
      readonly onModelResponse?: (response: { readonly usage?: RunOutput["usage"] }) => Promise<void> | void;
    }
  ): Promise<RunOutput>;
}

export interface ElasticMemberToolEvent {
  readonly unitId: string;
  readonly subtask: string;
  readonly result: ToolResult;
  readonly identity?: MemberToolIdentity;
}

export interface ElasticMemberToolCallEvent {
  readonly unitId: string;
  readonly subtask: string;
  readonly call: ToolCall;
  readonly identity?: MemberToolIdentity;
}

export interface SocietyMemberToolEvent {
  readonly memberId: string;
  readonly subtaskId: string;
  readonly objective: string;
  readonly result: ToolResult;
  readonly identity?: MemberToolIdentity;
}

export interface SocietyMemberToolCallEvent {
  readonly memberId: string;
  readonly subtaskId: string;
  readonly objective: string;
  readonly call: ToolCall;
  readonly identity?: MemberToolIdentity;
}

export interface CreateToolCapableElasticMemberRunnerOptions {
  readonly runtime: ToolCapableMemberRuntime;
  readonly baseAgent: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly sessionId: string;
  readonly workspaceId: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
  /** The captured outer TUI turn ledger shared by every member plan. */
  readonly toolCallBudget?: RuntimeToolCallBudget;
  /** Optional per-lane view of the same outer ledger (for primary/corroborator admission ownership). */
  readonly toolCallBudgetForLane?: (input: ElasticMemberRunnerInput) => RuntimeToolCallBudget | undefined;
  /** Observe declared calls, including arguments, before member execution. */
  readonly onToolCall?: (event: ElasticMemberToolCallEvent) => Promise<void> | void;
  readonly onToolResult?: (event: ElasticMemberToolEvent) => Promise<void> | void;
}

export interface FixedSocietyMemberRunnerInput {
  readonly subtaskId: string;
  readonly objective: string;
  readonly assignee: string;
  readonly societyId: string;
  readonly meshInbox: string;
  /** With the society's `askMember`, the ask (`askMember`, `askMemberPeers`) or why the member cannot ask. */
  readonly context: SocietyExecutorAskContext & {
    /** Bounded host rendering of this tree execution's returned child observations. */
    readonly childHandoffContext?: string;
    readonly subtask: {
      readonly id: string;
      readonly role: string;
      readonly successCriterion: string;
      readonly dependsOn: readonly string[];
    };
    readonly dependencyContext: string;
    readonly recalledMemory: string;
    readonly adoptedCapabilities: string; /** Core's work directory for this member: its own copy while its wave isolates (`workDirectoryIsCopy`), else the work directory. */ readonly workDirectory?: string; readonly workDirectoryIsCopy?: true; /** The steers queued for this member, each a wrapped user message for the model call numbered `step` (core's `SocietyWorkerExecutorContext.takeSteers`). */ readonly takeSteers?: (step: number) => readonly string[];
  };
  /**
   * DEFECT B — the engine supplies a per-member AbortSignal (society-runtime.ts, `signal: memberSignal`)
   * and then WAITS on the member after aborting it. This runner used to drop the signal, so the abort was
   * a no-op, the wait never ended, and the whole society run hung. The elastic runner in this same file
   * always forwarded it; the fixed one is what made the per-subtask deadline decorative.
   */
  /** Invocation-scoped observation for the owning society tree, separate from the host receipt sink. */
  readonly onToolResult?: (result: ToolResult) => Promise<void> | void;
  readonly signal?: AbortSignal;
  /** Told the usage of each of the member's model responses (the society usage ledger, SOC-S2). */
  readonly onUsage?: (usage: RunOutput["usage"]) => void;
}

export type FixedSocietyMemberRunner = (input: FixedSocietyMemberRunnerInput) => Promise<string>;

export interface CreateToolCapableSocietyMemberRunnerOptions {
  readonly runtime: ToolCapableMemberRuntime;
  readonly baseAgent: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly sessionId: string;
  readonly workspaceId: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
  /** The captured outer TUI turn ledger shared by every member plan. */
  readonly toolCallBudget?: RuntimeToolCallBudget;
  /** Observe declared calls, including arguments, before member execution. */
  readonly onToolCall?: (event: SocietyMemberToolCallEvent) => Promise<void> | void;
  readonly onToolResult?: (event: SocietyMemberToolEvent) => Promise<void> | void;
  /** Optional operator handoff. Held roles return operator text instead of invoking the model. */
  readonly roleTakeover?: TuiSocietyTakeoverController;
}

const ELASTIC_MEMBER_AGENT_ID = "chat-elastic-member";
const SOCIETY_MEMBER_AGENT_ID = "chat-society-member";

function isRuntimeEvidenceArtifactTool(tool: ToolDefinition): boolean {
  const annotations = ownField(tool, "annotations"); // the tool's own annotations, their own flags and each permission's own fields, never Object.prototype's (PPOLL-GRANTS-c final check HIGH-A)
  if (
    annotations === undefined || annotations === null || ownField(annotations, "readOnly") === true
    || ownField(annotations, "destructive") !== false
    || ownField(annotations, "idempotent") !== true
    || ownField(annotations, "openWorld") !== true
    || ownField(annotations, "risk") !== "low"
    || ownField(annotations, "permissions") === undefined // the annotations' own permissions, never Object.prototype's (PPOLL-GRANTS-c re-check HIGH-1)
  ) {
    return false;
  }
  let networkRead = false;
  let sandboxArtifactWrite = false;
  for (const permission of ownField(annotations, "permissions") ?? []) {
    if (ownField(permission, "risk") !== "low" || ownField(permission, "duration") !== "per-call" || ownField(permission, "grants")!.length === 0) { // a permission with no grants of its own throws, as on a clean prototype
      return false;
    }
    if (
      ownField(permission, "surface") === "network"
      && ownField(permission, "scope") === "network"
      && ownField(permission, "grants")!.every((grant) => grant === "network")
    ) {
      networkRead = true;
      continue;
    }
    if (
      ownField(permission, "surface") === "filesystem"
      && ownField(permission, "scope") === "sandbox"
      && ownField(permission, "grants")!.every((grant) => grant === "write")
    ) {
      sandboxArtifactWrite = true;
      continue;
    }
    return false;
  }
  return networkRead && sandboxArtifactWrite;
}

/**
 * Society members may inspect read-only surfaces and may use a low-risk idempotent network reader whose only write is a
 * sandbox-confined evidence artifact; either claim counts only from a source whose hints a read-only set takes (lead ruling
 * 183, `approval-tool-source.ts`), never a forged, team-written, composite or no-provenance tool's. Mutation tools stay out.
 */
export function memberSafeTools(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.filter((tool) => (isOwnReadOnly(ownField(tool, "annotations")) && countsAsReadOnlyTool(tool)) || (isRuntimeEvidenceArtifactTool(tool) && toolScopeHintsCount(tool)));
}

/**
 * A member's system prompt is its OWN role framing layered ON TOP OF the base agent's full context,
 * never a replacement for it. The base agent's instructions carry everything a member also needs to
 * do real work — the task/fixture guidance (e.g. "the project lives on the local GitLab at <url>"),
 * environment posture, and the organ-aware operating notes. Replacing them left members context-blind
 * (they would, e.g., browse the public internet instead of the task's isolated fixture). So the member
 * role is APPENDED after the inherited context: full context first, then "here is your slice of it".
 */
function composeMemberInstructions(baseInstructions: string, roleFraming: string): string {
  const base = baseInstructions.trim();
  const role = `${roleFraming} ${MEMBER_INSPECTION_PLAN_GUIDANCE} ${MEMBER_SEARCH_QUERY_GUIDANCE}`;
  return base.length > 0
    ? `${base}\n\n--- Your role on this task ---\n${role}`
    : role;
}

const MEMBER_INSPECTION_PLAN_GUIDANCE =
  "When independent read-only tool calls (such as inspections, status checks, or file reads) have known arguments, request them together in one tool-call plan and inspect every result. " +
  "Keep dependent steps, stateful interactions, and approval-requiring actions sequential; do not guess inputs that require an earlier result. " +
  "Do not add reads just to fill a batch.";

/**
 * A member may recall through the base agent's existing memory policy, but its assigned prompt and
 * provisional draft are orchestration state rather than conversation authority. Copy the policy so
 * every member entry path gets the same write boundary without mutating the root agent definition.
 */
function memberBaseAgent(baseAgent: AgentSpec): AgentSpec {
  if (baseAgent.memory === undefined) return baseAgent;
  return {
    ...baseAgent,
    memory: {
      ...baseAgent.memory,
      writeUserMessages: false,
      writeAssistantMessages: false,
    },
  };
}

const ELASTIC_MEMBER_ROLE =
  "You are one tool-capable member of an elastic society working in parallel. " +
  "Complete ONLY your assigned sub-task, using the available inspection and evidence-fetch tools when they help. " +
  "Do not edit user files, delete files, run mutating commands, or make irreversible changes. An evidence fetch may save only its runtime-owned sandbox artifact. " +
  "Return a concise, self-contained result with concrete evidence from any tools you used.";

const SOCIETY_MEMBER_ROLE =
  "You are one tool-capable member of a fixed Omega society. " +
  "Complete ONLY your assigned society subtask, using the available inspection and evidence-fetch tools when they help. " +
  "Do not edit user files, delete files, run mutating commands, or make irreversible changes. An evidence fetch may save only its runtime-owned sandbox artifact. " +
  "Return a concise, self-contained artifact with concrete evidence from any tools you used.";

const MEMBER_TERMINAL_CANDIDATE_GUIDANCE =
  "If this assigned subtask yields a concrete terminal candidate for the overall request, end with exactly one " +
  "single-line marker in this form: FINAL ANSWER: <candidate>. Emit that marker exactly once. If this subtask " +
  "yields only supporting evidence, analysis, artifact paths, or an unresolved result, do not emit any " +
  "FINAL ANSWER: line.";

export function buildToolCapableElasticMemberAgent(input: {
  readonly baseAgent: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly statefulToolOwner?: boolean;
}): AgentSpec {
  const baseAgent = memberBaseAgent(input.baseAgent);
  return {
    ...baseAgent,
    id: ELASTIC_MEMBER_AGENT_ID,
    name: "Elastic Society Member",
    instructions: composeMemberInstructions(baseAgent.instructions, ELASTIC_MEMBER_ROLE),
    tools: input.tools.map((tool) => tool.name),
    // One owner keeps dependent browser open/click/hover steps ordered. Stateless corroborators may
    // still issue independent reads concurrently.
    toolConcurrency: input.statefulToolOwner === true ? 1 : 4,
  };
}

export function buildToolCapableSocietyMemberAgent(input: {
  readonly baseAgent: AgentSpec;
  readonly tools: readonly ToolDefinition[];
}): AgentSpec {
  const baseAgent = memberBaseAgent(input.baseAgent);
  return {
    ...baseAgent,
    id: SOCIETY_MEMBER_AGENT_ID,
    name: "Society Member",
    instructions: composeMemberInstructions(baseAgent.instructions, SOCIETY_MEMBER_ROLE),
    tools: input.tools.map((tool) => tool.name),
    toolConcurrency: 4,
  };
}

function contentToText(content: RunOutput["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .map((part: ContentPart) => (part.type === "text" ? part.text : JSON.stringify(part)))
    .join("");
}

function memberRuntimePrompt(input: ElasticMemberRunnerInput): string {
  const laneRole = input.laneRole ?? "primary";
  const statefulToolOwner = input.statefulToolOwner ?? true;
  const blocks = [
    `Overall request:\n${input.question}`,
    input.priorKnowledge !== undefined ? `Shared brain context:\n${input.priorKnowledge}` : undefined,
    `Assigned independent sub-task:\n${input.unit.subtask}`,
    input.ownsPart === true ? "You own this part of the request: do all of it yourself, completely, and return your result for it. Other members own the other parts." : laneRole === "primary"
      ? "You are the primary end-to-end executor. Own acquisition through deterministic computation and return one evidence-linked candidate. For a finite collection, use a bounded batch-fetch tool when available instead of one model/tool round trip per item."
      : "You are a bounded corroborator. Verify one distinct ambiguity or source; do not repeat the primary executor's full collection or stateful browser sequence.",
    statefulToolOwner
      ? "You are the sole owner of shared stateful interactive tools for this society turn. Keep navigation and every dependent interaction in this lane and in causal order."
      : "Shared stateful interactive tools are intentionally not mounted in this lane; use stateless evidence tools only.",
    "Use member-safe inspection and evidence-fetch tools when useful. Runtime-owned sandbox artifacts saved by an evidence fetch are allowed: cite their exact paths so the finalizer can inspect them. If deterministic computation needs an unavailable executor or any user/workspace mutation, return the validated artifact paths and schema, mark the candidate unresolved, and report the required next step instead of guessing or performing that mutation.",
    MEMBER_TERMINAL_CANDIDATE_GUIDANCE,
    ELASTIC_MEMBER_ASK_NOTE,
  ].filter((block): block is string => block !== undefined && block.trim().length > 0);
  return blocks.join("\n\n");
}

/** An elastic team's members work their own units and have no ask: they are told so, in one line. */
export const ELASTIC_MEMBER_ASK_NOTE = societyCannotAskNote("an elastic team's members work on their own sub-tasks and do not ask each other");

function subtaskContractPrompt(input: FixedSocietyMemberRunnerInput): string {
  const subtask = input.context.subtask;
  return [
    `id: ${subtask.id}`,
    `role: ${subtask.role}`,
    `successCriterion: ${subtask.successCriterion}`,
    `dependsOn: ${subtask.dependsOn.length > 0 ? subtask.dependsOn.join(", ") : "(none)"}`,
  ].join("\n");
}

function fixedSocietyMemberRuntimePrompt(input: FixedSocietyMemberRunnerInput, previousOperatorOutput?: string): string {
  const blocks = [
    `Society id: ${input.societyId}`,
    `Member id: ${input.assignee}`,
    `Assigned society subtask:\n${input.objective}`,
    `Subtask contract:\n${subtaskContractPrompt(input)}`,
    previousOperatorOutput !== undefined
      ? `The operator previously held this role. Continue from their latest output:\n${previousOperatorOutput}`
      : undefined,
    input.context.childHandoffContext,
    input.meshInbox.trim().length > 0 ? input.meshInbox : undefined,
    input.context.dependencyContext.trim().length > 0
      ? `Dependency evidence:\n${input.context.dependencyContext}`
      : undefined,
    input.context.recalledMemory.trim().length > 0
      ? `Runtime memory recall:\n${input.context.recalledMemory}`
      : undefined,
    input.context.adoptedCapabilities.trim().length > 0
      ? `Adopted capabilities:\n${input.context.adoptedCapabilities}`
      : undefined,
    "Use member-safe inspection and evidence-fetch tools when useful. Runtime-owned sandbox artifacts saved by an evidence fetch are allowed: cite their exact paths so the finalizer can inspect them. If deterministic computation needs an unavailable executor or any user/workspace mutation, return the validated artifact paths and schema, mark the candidate unresolved, and report the required next step instead of guessing or performing that mutation.",
    MEMBER_TERMINAL_CANDIDATE_GUIDANCE,
  ].filter((block): block is string => block !== undefined && block.trim().length > 0);
  return blocks.join("\n\n");
}

export function createToolCapableElasticMemberRunner(
  options: CreateToolCapableElasticMemberRunnerOptions
): ElasticMemberRunner {
  const scopedTools = [...memberSafeTools(options.tools), ...memberNestingTools(options.nesting)];

  return async (input) => {
    const statefulToolOwner = input.statefulToolOwner ?? true;
    const laneTools = statefulToolOwner
      ? scopedTools
      : scopedTools.filter((tool) => !tool.name.startsWith("browser_"));
    const memberAgent = buildToolCapableElasticMemberAgent({
      baseAgent: options.baseAgent,
      tools: laneTools,
      statefulToolOwner,
    });
    const laneToolCallBudget = options.toolCallBudgetForLane?.(input) ?? options.toolCallBudget;
    const identities = createMemberToolIdentityTracker();
    const toolResults: ToolResult[] = [];
    const runInput: RunInput = {
      input: memberRuntimePrompt(input),
      sessionId: `${options.sessionId}:elastic:${input.unit.id}`,
      workspaceId: options.workspaceId,
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      ...(input.history !== undefined ? { history: [...input.history] as Message[] } : {}),
      metadata: {
        society: "elastic",
        memberAgentId: memberAgent.id,
        toolScope: "member-safe-evidence",
        unitId: input.unit.id,
        subtask: input.unit.subtask,
      } satisfies JsonObject,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
    const run = await inMemberCopy(undefined, () => options.runtime.run(memberAgent, runInput, {
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(laneToolCallBudget !== undefined ? { toolCallBudget: laneToolCallBudget } : {}),
      // A nested member may execute only the read-only schemas explicitly mounted on its agent.
      strictToolAllowlist: true,
      // Member drafts are provisional orchestration state. They may recall established lessons,
      // but only the owning root turn may promote an accepted presentation into episode memory.
      suppressEmbodimentEpisodeWrites: true,
      // Raw member arguments are subtask-local orchestration data, not reusable global recipes.
      suppressAdaptiveToolObservations: true,
      onModelResponse: (response) => input.onUsage?.(response.usage),
      onToolPlan: async (calls, context) => {
        identities.plan(calls, context);
        for (const call of calls) {
          const identity = identities.call(call);
          await options.onToolCall?.({
            unitId: input.unit.id,
            subtask: input.unit.subtask,
            call,
            ...(identity !== undefined ? { identity } : {}),
          });
        }
      },
      onToolResult: async (result, context) => {
        toolResults.push(result);
        const identity = identities.result(result, context);
        await options.onToolResult?.({ unitId: input.unit.id, subtask: input.unit.subtask, result, ...(identity !== undefined ? { identity } : {}) });
      },
    }));
    return {
      text: contentToText(run.content),
      toolResults: run.toolResults.length > 0 ? run.toolResults : toolResults,
    };
  };
}

export function createToolCapableSocietyMemberRunner(
  options: CreateToolCapableSocietyMemberRunnerOptions
): FixedSocietyMemberRunner {
  const scopedTools = [...memberSafeTools(options.tools), ...memberNestingTools(options.nesting)];
  const memberAgent = buildToolCapableSocietyMemberAgent({
    baseAgent: options.baseAgent,
    tools: scopedTools,
  });

  return async (input) => {
    const role = input.context.subtask.role.trim().toLowerCase();
    if (options.roleTakeover !== undefined) {
      const operatorOutput = await options.roleTakeover.waitForSocietyRole(role, input.signal);
      if (operatorOutput !== undefined) return operatorOutput;
    }
    const previousOperatorOutput = options.roleTakeover?.lastSocietyRoleOutput(role);
    const identities = createMemberToolIdentityTracker();
    const plannedAt = new WeakMap<ToolCall, number>();
    // ask_member: the society's ask, mounted on the runtime's registry for this member's run only. A member that
    // cannot ask is told why in one line, so no ask tool is ever offered that does nothing.
    const registry = options.runtime.tools, copy = registry !== undefined ? memberCopyScope(options.memberCopies, input.context) : undefined;
    const askTools = registry !== undefined ? createSocietyExecutorAskTools(input.context) : [];
    const askNote = societyExecutorAskNote(input.context, askTools.length > 0, "this member's runtime has no tool registry to mount the ask_member tool on");
    const agent: AgentSpec = {
      ...memberAgent,
      instructions: `${memberAgent.instructions} ${askNote}${copy !== undefined ? ` ${copy.note}` : ""}`,
      ...(askTools.length > 0 || copy !== undefined ? { tools: [...new Set([...(memberAgent.tools ?? []), ...askTools.map((tool) => tool.name), ...(copy?.tools ?? []).map((tool) => tool.name)])] } : {}),
    };
    const runInput: RunInput = {
      input: fixedSocietyMemberRuntimePrompt(input, previousOperatorOutput),
      sessionId: `${options.sessionId}:society:${input.societyId}:${input.subtaskId}:${input.assignee}`,
      workspaceId: options.workspaceId,
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      metadata: {
        society: "fixed",
        memberAgentId: memberAgent.id,
        toolScope: copy !== undefined ? "member-copy" : "member-safe-evidence",
        societyId: input.societyId,
        memberId: input.assignee,
        subtaskId: input.subtaskId,
        objective: input.objective,
      } satisfies JsonObject,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
    const run = await runWithScopedTools(registry ?? {}, copy !== undefined ? [...askTools, ...copy.tools] : askTools, () => inMemberCopy(copy?.root, () => options.runtime.run(agent, runInput, {
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(options.toolCallBudget !== undefined ? { toolCallBudget: options.toolCallBudget } : {}),
      // A nested member may execute only the read-only schemas explicitly mounted on its agent.
      strictToolAllowlist: true,
      // Preserve embodiment recall/progress while preventing this provisional member artifact from
      // becoming a durable conversation episode before root synthesis accepts it.
      suppressEmbodimentEpisodeWrites: true,
      // Preserve existing adaptive recall without teaching global organs provisional member args.
      suppressAdaptiveToolObservations: true,
      onModelResponse: (response) => input.onUsage?.(response.usage),
      onToolPlan: async (calls, context) => {
        identities.plan(calls, context);
        const plannedAtMs = Date.now();
        for (const call of calls) plannedAt.set(call, plannedAtMs);
        for (const call of calls) {
          const identity = identities.call(call);
          await options.onToolCall?.({
            memberId: input.assignee,
            subtaskId: input.subtaskId,
            objective: input.objective,
            call,
            ...(identity !== undefined ? { identity } : {}),
          });
        }
      },
      onToolResult: async (result, context) => {
        const plannedAtMs = context?.call !== undefined ? plannedAt.get(context.call) : undefined;
        const observedResult: ToolResult = { ...result, metadata: { ...result.metadata,
          societyMemberObservation: {
            ...(plannedAtMs !== undefined ? { plannedAtMs } : {}),
            settledAtMs: Date.now(),
          },
        } };
        // Tree observation is not an execution or receipt-persistence boundary.
        try { await input.onToolResult?.(observedResult); } catch { /* keep the host receipt and member result */ }
        const identity = identities.result(result, context);
        await options.onToolResult?.({
          memberId: input.assignee,
          subtaskId: input.subtaskId,
          objective: input.objective,
          result: observedResult,
          ...(identity !== undefined ? { identity } : {}),
        });
        // A steer queued for this member reaches its next model call, after this turn's tool results.
        return input.context.takeSteers?.((context?.turn ?? 0) + 2).map((content): Message => ({ role: "user", content }));
      },
    })));
    const operatorOutput = options.roleTakeover?.consumeSocietyRoleOutput(role);
    return operatorOutput ?? contentToText(run.content);
  };
}

// PPOLL-GRANTS-c (final check HIGH-A): whether a tool's own annotations declare it read-only, never Object.prototype's.
// Kept at the end of the file so the lines above do not move.
function isOwnReadOnly(annotations: ToolDefinition["annotations"]): boolean {
  return annotations !== undefined && annotations !== null && ownField(annotations, "readOnly") === true;
}

/** The opt-in member copies, merged into the `CreateToolCapableSocietyMemberRunnerOptions` declared above (declared here so the lines above do not move). */
export interface CreateToolCapableSocietyMemberRunnerOptions {
  /**
   * Opt-in (a society run with `memberCopies` on): a member that core gives a work directory under the workspace's
   * `.omega/society-copies` gets the chat's own file and shell tools, rooted in that directory and nowhere else. Absent,
   * or for a member with no such directory, the member keeps exactly `memberSafeTools`.
   */
  readonly memberCopies?: SocietyMemberCopyTools;
}

/** What a runner needs to root a member's file and shell tools in its own copy. */
export interface SocietyMemberCopyTools {
  /** The user's workspace root. A member's directory must be inside its `.omega/society-copies` to get any tool. */
  readonly workspaceRoot: string;
  /**
   * The session's own file and shell tool definitions (the chat's tool factories, with their approval policies). Only the
   * ones named in {@link SOCIETY_MEMBER_COPY_TOOL_NAMES} are used.
   */
  readonly tools: readonly ToolDefinition[];
  /**
   * A sandbox rooted at `root` with the session's own sandbox policy (`chatSandboxPolicy`: its command rules, shell
   * confinement and anti-leak paths). Its root check refuses a path with a `..` that leaves the root, an absolute path
   * outside it, and a path through a symbolic link (or a linked parent) that resolves outside it, for the file tools'
   * paths and the shell's working directory alike (`LocalSandbox`). What a shell command itself touches is governed as
   * the session's own shell is: by the policy's confinement where the host has it, and by the approval card for each
   * command. One is made per tool call and disposed after it.
   */
  readonly sandboxFor: (root: string) => Sandbox | Promise<Sandbox>;
}

/** The chat's file and shell tools a copy member gets, each rooted in its copy. */
export const SOCIETY_MEMBER_COPY_TOOL_NAMES: readonly string[] = Object.freeze([
  "file_list", "file_read", "file_search", "grep", "find_files",
  "file_write", "edit_file", "file_delete", "file_move", "shell", "terminal_exec",
]);

/** The member's directory when it is inside the workspace's `.omega/society-copies`, else undefined. */
function memberCopyDirectory(workspaceRoot: string, workDirectory: unknown, copiesDirectory?: string): string | undefined {
  if (typeof workDirectory !== "string" || workDirectory.length === 0) return undefined;
  const copies = path.resolve(copiesDirectory ?? path.join(workspaceRoot, SOCIETY_COPIES_DIRECTORY));
  const directory = path.resolve(workDirectory);
  const relative = path.relative(copies, directory);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative) ? directory : undefined;
}

/**
 * A copy member's tools: each of the session's file and shell tools, unchanged (its name, schema, annotations and
 * approval policy, so the session's approval card still fires), run against a sandbox rooted in the member's copy.
 * Undefined, so the member keeps `memberSafeTools`, without `memberCopies` or without a copy directory.
 */
function memberCopyScope(
  memberCopies: SocietyMemberCopyTools | undefined,
  context: FixedSocietyMemberRunnerInput["context"],
): { readonly root: string; readonly tools: readonly ToolDefinition[]; readonly note: string } | undefined {
  if (memberCopies === undefined) return undefined;
  const root = memberCopyDirectory(memberCopies.workspaceRoot, context.workDirectory, memberCopies.copiesDirectory);
  if (root === undefined) return undefined;
  const tools = memberCopies.tools
    .filter((tool) => SOCIETY_MEMBER_COPY_TOOL_NAMES.includes(tool.name))
    .map((tool): ToolDefinition => ({
      ...tool,
      execute: async (args, toolContext) => {
        const sandbox = await memberCopies.sandboxFor(root);
        try {
          return await tool.execute(args, { ...toolContext, sandbox });
        } finally {
          await sandbox.dispose?.().catch(() => undefined);
        }
      },
    }));
  if (tools.length === 0) return undefined;
  return {
    root,
    tools,
    note: `You work in your own copy of the workspace (${root}). Your file tools act only inside it: a path that leaves it is refused. ` +
      "Shell commands start in it and run under the session's sandbox and approval rules; keep them inside your copy. " +
      "Editing files and running commands there is your part of the task; each call still asks for approval as in the session. " +
      "The user's files change only when the user approves the team's changes at the end.",
  };
}

// Imports for the opt-in member copies, at the end so the lines above do not move.
import path from "node:path";
import type { Sandbox } from "@omega/core"; import { inMemberCopy } from "../chat/member-copy-root.js";
import { SOCIETY_COPIES_DIRECTORY } from "./member-copies.js";

/**
 * Nesting: a member that may start a society of its own. Members are sent `memberSafeTools` only, which never includes
 * a tool that starts a society; a host that lets the run nest passes those tools here, as it built them (never picked
 * from `tools` by name, so no other tool can pass as one). A member gets them only while the run has a level left
 * below it (`depth` above 1). The society such a tool starts takes its turns from the run's member limit (core
 * society-run-limiter.ts): the member gives its turn back while it runs, and the run's budgets stop its admission.
 */
export interface MemberNestingOptions {
  /** The tools that start a society, such as `delegate_to_society`, built by the host for this run's members. */
  readonly tools: readonly ToolDefinition[];
  /** The run's depth at this member: any whole number, or Infinity. Above 1, the member gets `tools`. */
  readonly depth: number;
}

/** Nesting, merged into the `CreateToolCapableElasticMemberRunnerOptions` declared above (declared here so the lines above do not move). */
export interface CreateToolCapableElasticMemberRunnerOptions {
  readonly nesting?: MemberNestingOptions;
}

/** Nesting, merged into the `CreateToolCapableSocietyMemberRunnerOptions` declared above (declared here so the lines above do not move). */
export interface CreateToolCapableSocietyMemberRunnerOptions {
  readonly nesting?: MemberNestingOptions;
}

/** The tools that let a member start a society: the host's, while the run's depth leaves a level below the member. */
export function memberNestingTools(nesting: MemberNestingOptions | undefined): readonly ToolDefinition[] {
  return nesting !== undefined && nesting.depth > 1 ? nesting.tools : [];
}

/** Where the copies are, merged into the `SocietyMemberCopyTools` declared above (declared here so the lines above do not move). */
export interface SocietyMemberCopyTools {
  /** The folder the run's copies are made under (`--copies-dir`). Default `.omega/society-copies` in the workspace. */
  readonly copiesDirectory?: string;
}
