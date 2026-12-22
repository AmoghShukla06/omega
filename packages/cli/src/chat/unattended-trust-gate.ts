/**
 * unattended-trust-gate — ONE rule, shared by every local surface that has no way to ask.
 *
 * GATE-CMP-019. The trust ceremony's "run this directory REDUCED" answer withholds the REMEMBERED
 * auto-approvals, and on the terminal every command asks, so nothing is lost, only re-asked.
 * An UNATTENDED surface has no such fallback — there is no operator on the other end of the call — so
 * "ask" has exactly one honest meaning there: refuse.
 *
 * WHAT IS REFUSED, and what is not. Only a read that stays local is approved: the tool declares
 * `readOnly: true`, from a source whose hints count (lead ruling 152, `approval-tool-source.ts`: never an MCP or
 * no-provenance tool's own claim), and does not reach the network ({@link toolReachesNetwork}). Local reads keep
 * working — the same half of the posture reduced trust leaves alone on the terminal. A read that
 * reaches the network asks first (audit F-L02-01, build fix 3): a model that has read a workspace file
 * can put it in a URL or a search query, so a public `fetch_url` is a way out of the directory the
 * operator ran reduced. Asking on a surface with nobody to ask is a refusal. Everything else is refused
 * too, with a reason that names the decision and where the action can still run.
 * Only `trusted` returns `undefined` here, so the caller's own policy applies. A directory with no decision
 * is reduced (`directoryTrustAllowsRelaxations`), so it is refused here like one the operator ran reduced.
 *
 * KEYED TO THE DECLARATION, NOT TO A NAME LIST. Round 3's repair and round 4's `omega web` measurement
 * both failed the same way — a backstop that enumerates one spelling of the thing it means. A tool
 * added later, or spelled differently, is refused here by default and must DECLARE itself read-only to
 * be let through, so the safe direction is the one that requires no one to remember anything. The
 * network half is keyed the same way: `openWorld: true` or a `network` permission, never a tool name.
 *
 * WHAT THIS RULE CANNOT SEE ON ITS OWN: the runtime only consults an approval handler for a call that
 * is approval-GATED (`runtime.ts` `toolApprovalReason` — an `approval` policy, a `destructive`
 * annotation, or a risk at/above `approvalRiskThreshold`). Censused on `omega web`'s toolkit: `web_search`
 * (`risk: "low"`), `web_fetch` and `web_fetch_many` (`readOnly: false, risk: "low"`) reach no handler by
 * their own policy. {@link reducedNetworkApprovalRequirement} closes that for network tools: a surface
 * passes it as the runtime's `approvalRequired` (`omega web`, `omega code-worker`, and the chat, which
 * asks), and in a reduced directory every call to a tool that reaches the network is sent to its gate.
 * The forge's tools declare nothing: {@link reducedForgeApprovalRequirement} routes them by forge membership.
 */
import { FORGE_TOOL_NAME, IMPROVE_TOOL_NAME, RuntimeToolForge, type ToolAnnotations, type ToolApprovalDecision, type ToolApprovalRequest, type ToolCall, type ToolDefinition } from "@omega/core";
import { approvalToolSource, approvalToolSourceLabel, vouchedReadOnly } from "./approval-tool-source.js";
import { directoryTrustAllowsRelaxations, directoryTrustWithheldFiles, directoryTrustWithheldLine, resolveDirectoryKey } from "./directory-trust.js";

/** The refusal text: what was withheld, why, and where the action can still run. */
export function unattendedReducedTrustRefusal(toolName: string, hint: string): string {
  return `Denied: this directory is running REDUCED (directory trust), and ${toolName} is not a read-only action. ` +
    `This surface is non-interactive, so there is nobody to approve it here — ${hint}`;
}

/** The refusal text for a read that reaches the network: it asks first, and nobody is here to answer. */
export function unattendedReducedNetworkRefusal(toolName: string, hint: string): string {
  return `Denied: this directory is running REDUCED (directory trust), and ${toolName} reaches the network, ` +
    "so it asks first: it could send what this session read to another host. " +
    `This surface is non-interactive, so there is nobody to approve it here — ${hint}`;
}

/**
 * Whether a tool reaches the network by its own declaration: `openWorld: true`, or a permission whose
 * surface, scope or grants name `network`. `fetch_url`, `web_search`, `web_fetch`, the browser tools and
 * `shell` declare both; an untrusted MCP server's tools are imported `openWorld`.
 */
export function toolReachesNetwork(annotations: ToolAnnotations | undefined): boolean {
  if (annotations?.openWorld === true) {
    return true;
  }
  return (annotations?.permissions ?? []).some(
    (permission) => permission.surface === "network" || permission.scope === "network" || permission.grants.includes("network")
  );
}

/**
 * The decision a reduced directory forces on an unattended surface, or `undefined` when trust
 * withholds nothing (trusted, or no decision recorded yet) and the caller's own policy should run.
 */
export function unattendedReducedTrustDecision(input: {
  readonly request: ToolApprovalRequest;
  readonly trustAllowsAutoApprovals: boolean;
  /** Where THIS surface sends the operator instead; {@link REDUCED_TRUST_WAY_OUT} when omitted. */
  readonly hint?: string;
}): ToolApprovalDecision | undefined {
  if (input.trustAllowsAutoApprovals) {
    return undefined;
  }
  const toolName = String(input.request.toolName);
  if (vouchedReadOnly(input.request)) {
    if (toolReachesNetwork(input.request.annotations)) {
      return { approved: false, reason: unattendedReducedNetworkRefusal(toolName, input.hint ?? REDUCED_TRUST_WAY_OUT) };
    }
    return {
      approved: true,
      reason: `Read-only ${toolName}; a reduced directory withholds auto-approvals, not reads.`
    };
  }
  if (input.request.annotations?.readOnly === true) {
    // Lead ruling 152: it says it only reads, but its source is one whose own hints do not count.
    const label = approvalToolSourceLabel(approvalToolSource(input.request));
    return { approved: false, reason: `Denied: this directory is running REDUCED (directory trust), and ${toolName} is ${label}, whose own read-only claim does not count. This surface is non-interactive, so there is nobody to approve it here — ${input.hint ?? REDUCED_TRUST_WAY_OUT}` };
  }
  return { approved: false, reason: unattendedReducedTrustRefusal(toolName, input.hint ?? REDUCED_TRUST_WAY_OUT) };
}

/**
 * The runtime's `approvalRequired` posture for a REDUCED directory, on every surface that serves one: every
 * call to a tool that reaches the network ({@link toolReachesNetwork}) is sent to the approval handler,
 * whatever the tool's own policy says (`approval: never`, or a risk under the threshold). `omega web` and
 * `omega code-worker` refuse it there ({@link unattendedReducedTrustDecision}); the chat gate asks. A trusted
 * directory, and every local tool, keep the tools' own policies; an undecided directory is reduced. Trust is read on every call.
 */
export function reducedNetworkApprovalRequirement(
  trustAllowsAutoApprovals: () => boolean
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (tool, call) =>
    !trustAllowsAutoApprovals() && toolReachesNetwork(tool?.annotations)
      ? `This directory is running REDUCED (directory trust), and ${String(call.name)} reaches the network.`
      : undefined;
}

/**
 * The command that trusts a directory, including one already recorded REDUCED (directory-trust-command.ts). Not
 * `--trust-directory`: that flag only answers a directory with no decision yet (`directory-trust-argv.ts`).
 */
export const TRUST_DIRECTORY_COMMAND = "omega permissions trust-directory trusted";

/** Where an unattended surface sends the operator: the command that trusts the directory, or `omega chat`, which asks. */
export const REDUCED_TRUST_WAY_OUT =
  `to allow it, trust this directory: run \`${TRUST_DIRECTORY_COMMAND}\` in it, at a terminal. ` +
  "Or run it from `omega chat`, which can ask you first.";

/**
 * The second way-out code a surface may pass as `hint`: re-decide the directory from `omega chat`, or
 * run the action there. {@link unattendedReducedTrustDecision} names whichever code its caller passes, and
 * {@link REDUCED_TRUST_WAY_OUT} when it passes none.
 */
export const RE_DECIDE_WITH_OMEGA_CHAT =
  "re-decide with `omega chat --trust-directory trusted` in this directory, or run the action from `omega chat`.";

/** What a surface knows about its runtime tool forge: the tools it has adopted or restored (`RuntimeToolForge`). */
export interface ForgeToolMembership extends Partial<Pick<RuntimeToolForge, "getRegisteredTool">> {
  registeredTools(): readonly ToolDefinition[];
}

/**
 * Which calls are the forge's: `forge_tool`, `improve_tool`, or a tool the forge adopted or restored, as the same
 * definition the runtime registered from it. Keyed to the forge that built the runtime, never to a name pattern, so a
 * different tool that shares a forged tool's name is not the forge's. Every definition the forge has held is kept: a
 * self-heal pass replaces or retires a forged tool inside the forge while a caller can keep the definition it took.
 * The runtime's live-version handles are distinct objects: core's provenance query recognizes their issuing forge,
 * including across repair and retirement. Neither path treats a same-name impostor as the forge's.
 */
export function forgeToolCalls(forge: ForgeToolMembership): (tool: ToolDefinition | undefined, call: ToolCall) => boolean {
  const held = new WeakSet<ToolDefinition>();
  return (tool, call) => {
    for (const forged of forge.registeredTools()) held.add(forged);
    const name = String(call.name);
    return name === FORGE_TOOL_NAME || name === IMPROVE_TOOL_NAME || (tool !== undefined && (held.has(tool) || (forge.getRegisteredTool !== undefined && RuntimeToolForge.isRegisteredTool(forge as Pick<RuntimeToolForge, "getRegisteredTool">, tool))));
  };
}

/**
 * The runtime's `approvalRequired` posture for the forge in a REDUCED directory: `forge_tool`, `improve_tool` and every
 * tool the forge attached or adopted go to the surface's gate. A forged tool runs model-written code that can read
 * files and reach the network, and declares nothing, so {@link reducedNetworkApprovalRequirement} cannot see it. The
 * chat gate asks (it rates them high), and an unattended surface refuses. Trust is read on every call, so a reduced
 * decision recorded mid-run applies from the next call. No forge, or a trusted directory: `undefined`.
 */
export function reducedForgeApprovalRequirement(
  trustAllowsAutoApprovals: () => boolean,
  forge: ForgeToolMembership | undefined
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  if (forge === undefined) return () => undefined;
  const isForgeCall = forgeToolCalls(forge);
  return (tool, call) =>
    isForgeCall(tool, call) && !trustAllowsAutoApprovals()
      ? `This directory is running REDUCED (directory trust), and ${String(call.name)} is a forge tool: forged code can read files and reach the network.`
      : undefined;
}

/** The first requirement that asks wins; `undefined` entries are skipped. */
export function firstApprovalRequirement(
  ...requirements: readonly (((tool: ToolDefinition | undefined, call: ToolCall) => string | undefined) | undefined)[]
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (tool, call) => {
    for (const requirement of requirements) {
      const reason = requirement?.(tool, call);
      if (reason !== undefined) return reason;
    }
    return undefined;
  };
}

/**
 * The one line a surface prints when a session starts in a REDUCED directory (ruling 92: reduced means no unattended
 * commands). `directory` is the one trust is keyed to. `outcome` is what happens to a command or network tool there:
 * `ask` a person; `refuse` it (nobody can answer, the session goes on: `omega web`); `stop` the run at the first one
 * (nobody can answer: a piped chat, `omega code-worker`); or `full-access`, which approves every call. `extra` is a
 * surface's own clause.
 */
export function reducedTrustSessionNotice(input: {
  readonly surface: string;
  readonly directory: string;
  readonly outcome: "ask" | "refuse" | "stop" | "full-access";
  readonly extra?: string;
}): string {
  const asks = REDUCED_SESSION_OUTCOME[input.outcome];
  const extra = input.extra !== undefined ? `; ${input.extra}` : "";
  return `${input.surface}: this directory is running REDUCED (directory trust), ${asks}${extra}. ` +
    `To trust it, run \`${TRUST_DIRECTORY_COMMAND}\` in ${resolveDirectoryKey(input.directory)}.\n`;
}

/**
 * `omega chat`'s session-start line in a REDUCED directory (line mode writes it to stderr, the TUI shows it); "" otherwise.
 * `fullAccess`: the session starts in full access. `nobodyCanAnswer`: why nobody can answer this session (a pipe, a
 * one-shot prompt), so the run stops at the first command or network tool (reduced-run-stop.ts).
 */
export function chatReducedTrustNotice(input: { readonly workspaceRoot: string; readonly env?: NodeJS.ProcessEnv; readonly fullAccess?: boolean; readonly nobodyCanAnswer?: string | undefined }): string {
  return directoryTrustAllowsRelaxations(input)
    ? ""
    : reducedTrustSessionNotice({ surface: "omega chat", directory: input.workspaceRoot, outcome: input.fullAccess === true ? "full-access" : input.nobodyCanAnswer !== undefined ? "stop" : "ask" });
}

/** The session line's clause for each outcome ({@link reducedTrustSessionNotice}). */
const REDUCED_SESSION_OUTCOME: Readonly<Record<"ask" | "refuse" | "stop" | "full-access", string>> = {
  ask: "so commands and network tools ask before they run, unless you chose full access",
  refuse: "so commands and network tools ask before they run, and nobody here can answer, so they are refused",
  stop: "so commands and network tools ask before they run, and nobody here can answer, so the run stops at the first one",
  "full-access": "but full access approves every call, commands and network tools included"
};

/** What {@link directoryTrustChangedNotice} reads from a project-instruction status. */
type TrustGatedInstructionStatus = Parameters<typeof directoryTrustWithheldFiles>[0];

/**
 * The line a running chat shows when it finds the directory's trust changed by something other than the chat itself:
 * another window, `omega permissions trust-directory`, or a trust log that stopped verifying. The chat follows the new
 * trust at once, so this line replaces what it said at launch and names the instruction files that came in or went out.
 * `before` and `now` are the statuses read under the old and the new trust; `fix` is as in directoryTrustWithheldLine.
 */
export function directoryTrustChangedNotice(input: { readonly trusted: boolean; readonly before: TrustGatedInstructionStatus; readonly now: TrustGatedInstructionStatus; readonly fix: string }): string {
  if (!input.trusted) {
    const withheld = directoryTrustWithheldLine(directoryTrustWithheldFiles(input.now), input.fix) ?? input.fix;
    return `This directory is no longer trusted (changed outside this chat), so this session now runs REDUCED (directory trust) · ${withheld}`;
  }
  const waiting = new Set(directoryTrustWithheldFiles(input.before));
  const loaded = input.now.sources.filter((source) => source.included && waiting.has(source.title)).map((source) => source.title);
  return `This directory was trusted outside this chat, so this session no longer runs REDUCED (directory trust)${loaded.length > 0 ? ` · ${loaded.join(", ")} loaded` : ""}`;
}
