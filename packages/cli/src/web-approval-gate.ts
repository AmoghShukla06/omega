/**
 * web-approval-gate — the FOURTH assembly that decides "may this tool call run?" over the operator's
 * own workspace, and the one place that decision is written down for `omega web`.
 *
 * GATE-CMP-019. Round 3 wired `trustAllowsAutoApprovals` through the three assemblies that build the
 * gate with `makeChatApproveTool` (line mode, background lanes, the TUI) and added a structural test
 * that fails the build if a fourth `makeChatApproveTool` call site forgets it. `omega web` is a
 * fourth assembly that the structural test cannot see: it does not call `makeChatApproveTool` at all.
 * It hand-rolled its own handler inside `web-command.ts`, over `sandboxFactory(options.workspace ??
 * process.cwd())` — the SAME directory the trust ceremony decides about — and read no trust posture.
 *
 * Measured on the shipped pin (9d253fe4), in a directory recorded `reduced` through the ceremony's own
 * receipted API, one turn through `POST /api/chat`:
 *   - `shell {command:"chmod 777 probe.txt"}`  → ran. 0o600 → 0o777.
 *   - `file_delete {path:"doomed.txt"}`        → ran. The file is gone.
 *   - `terminal_exec {command:"chmod", args:["777","probe.txt"]}` → refused, but only because the
 *     classifier rates it high: the SAME command line spelled `shell` walked through beside it.
 * The terminal surface confirms a `file_delete` every time and fail-closes when there is nobody to
 * ask; this surface approved one unattended, in a directory the operator had explicitly run reduced.
 *
 * THE RULE HERE, and why it differs from the terminal's.
 * `omega web` has no approval UI: a withheld auto-approval cannot become a prompt, so it becomes a
 * refusal. In an EXPLICITLY reduced directory this gate approves only a read that stays local: the tool
 * declares `readOnly: true` and does not reach the network (`openWorld`, or a `network` permission).
 * A read that reaches the network asks, which here is a refusal, and so is everything else, with a
 * reason that names the decision and where it can still run. "Trusted" and "no decision yet" are unchanged.
 *
 * The refusal is keyed to the tool's own `readOnly` annotation rather than to a list of tool names, for the reason
 * round 3's own repair records: a name list is one spelling of the thing it stops; and that annotation counts only from
 * a source whose hints count (lead ruling 152, `approval-tool-source.ts`). The same discipline fixes the neighbouring
 * hole the measurement above exposed — the risk classification that used to apply to the literal name `terminal_exec`
 * now applies to each of Omega's own command tools (`SHELL_LIKE_TOOL_NAMES`, by built-in identity: lead ruling 128).
 *
 * WHAT THIS GATE CANNOT SEE, said out loud: the runtime only consults an approval handler for a call
 * that is approval-GATED (`approvalRiskThreshold`, an `approval` policy, a `destructive` annotation, or
 * `approvalRequired`). `web-command.ts` passes {@link webReducedTrustApprovalRequirement}, so in a reduced
 * directory every call that reaches the network gets here (`web_search`, `web_fetch`). A tool with no
 * annotations at all is still never gated and no posture here can refuse it; the sandbox denylist +
 * anti-leak (`web-command.ts` `webSandboxFactory`) remain the layer that governs at execution time.
 */
import { builtInToolCallName, classifyHardenedCommandRisk, classifyOmegaCommandRisk, terminalExecArgumentsNeedShell, type OmegaCommandRiskLevel, type SandboxCommandInspection, type ToolApprovalDecision, type ToolApprovalRequest } from "@omega/core";
import { SHELL_LIKE_TOOL_NAMES, SHELL_LINE_ESCALATIONS, notOmegasCommandRefusal, outsideWorkspacePathForWorkspace, terminalCommandEscalation } from "./chat/approval-gate.js";
import { hasHiddenApprovalText } from "./chat/terminal-text-sanitizer.js";
import { assessWebFetchEgress, webFetchEgressApprovalRequirement } from "./chat/web-fetch-egress-gate.js";
import { REDUCED_TRUST_WAY_OUT, reducedNetworkApprovalRequirement, reducedTrustSessionNotice, unattendedReducedTrustDecision, unattendedReducedTrustRefusal } from "./chat/unattended-trust-gate.js";
import { commandLineFromArgs, quotedCommandLineFromArgs } from "./chat/utils.js"; import { approvalToolSource, approvalToolSourceLabel, vouchedReadOnly } from "./chat/approval-tool-source.js";

const RISK_RANK: Readonly<Record<OmegaCommandRiskLevel, number>> = { low: 0, moderate: 1, high: 2, critical: 3 };
function maxCommandRisk(a: OmegaCommandRiskLevel, b: OmegaCommandRiskLevel): OmegaCommandRiskLevel {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

/** The command risk levels `omega web` runs without asking. It cannot ask, so it refuses every other level. */
const WEB_AUTO_APPROVED_RISKS: readonly OmegaCommandRiskLevel[] = ["low"];

/** What the Safety tab and `GET /api/posture` say about approvals, read from the rules {@link createWebApprovalHandler} applies. */
export function webApprovalPosture(trustAllowsAutoApprovals: () => boolean): {
  readonly policy: "fail-closed";
  readonly autoApprove: readonly OmegaCommandRiskLevel[];
  readonly denied: readonly OmegaCommandRiskLevel[];
  readonly note: string;
} {
  const trusted = trustAllowsAutoApprovals();
  const autoApprove = trusted ? WEB_AUTO_APPROVED_RISKS : [];
  return {
    policy: "fail-closed",
    autoApprove,
    denied: (Object.keys(RISK_RANK) as OmegaCommandRiskLevel[]).filter((level) => !autoApprove.includes(level)),
    note: trusted
      ? "Nobody can approve a command here, so every command above low risk is refused, and so is a low-risk one that omega chat would ask about."
      : "This directory has reduced trust: only tools that read inside the workspace run, and commands, writes and network tools are refused."
  };
}

export interface WebApprovalGateOptions {
  /**
   * The directory-trust posture of the workspace THIS SERVER serves, read FRESH on every call so a
   * decision recorded mid-session applies to the very next tool call. `true` ONLY for a verified
   * `trusted` decision; a directory the operator ran REDUCED, an undecided one and a log that fails
   * verification are all `false`. Built by `directoryTrustAutoApprovalGate` — the same shared
   * constructor the chat assemblies use.
   */
  readonly trustAllowsAutoApprovals: () => boolean;
  /**
   * The sandbox's own verdict on a shell-like call before it runs (`inspectBeforeApproval` over the
   * web sandbox). A refusal is final, and what the shell-line guard cannot check in advance (`eval`,
   * `$(…)`, an unset variable, a path built at run time) is denied here: this surface cannot ask, and
   * the chat gate would have. Omitted only by tests of the trust rule alone.
   */
  readonly inspect?: (request: ToolApprovalRequest) => Promise<SandboxCommandInspection | undefined>;
  /** Optional environment map for `OMEGA_WEB_FETCH_ALLOWED_DOMAINS` egress checks. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Workspace root served by this web instance, for outside-workspace path/symlink escalation parity with chat. */
  readonly workspaceRoot?: string;
}

/** What a reduced directory refuses, and where the action can still run. */
export function webReducedTrustRefusal(toolName: string): string {
  return unattendedReducedTrustRefusal(toolName, REDUCED_TRUST_WAY_OUT);
}

/**
 * Build the web surface's tool-approval handler.
 *
 * Outside a reduced directory: a command line of Omega's own command tools is risk-classified (low risk runs;
 * anything above it is refused, because a non-interactive session cannot ask), and Omega's other tools are approved (the
 * web sandbox governs them as they run). A tool that is NOT Omega's own, whatever its name, is refused unless its source
 * counts its hints and it declares `readOnly: true`: see {@link webToolNotOmegasDecision}.
 */
export function createWebApprovalHandler(
  options: WebApprovalGateOptions
): (request: ToolApprovalRequest) => Promise<ToolApprovalDecision> {
  return async function webApproveTool(request: ToolApprovalRequest): Promise<ToolApprovalDecision> {
    const builtIn = builtInToolCallName(request) ?? ""; // Omega's own tool, by identity, never a name alone
    // A reduced directory withholds this surface's auto-approvals. Local reads are untouched — the same
    // half of the posture the terminal leaves alone — and a read that reaches the network asks, which
    // here is a refusal. Both are recognised by the tool's own declaration, so an unannotated or
    // later-added acting tool is refused without anyone remembering to extend a list. The rule lives in
    // `unattended-trust-gate.ts` because `omega code-worker` is a FIFTH assembly with the same shape.
    const withheld = unattendedReducedTrustDecision({
      request,
      trustAllowsAutoApprovals: options.trustAllowsAutoApprovals(),
      hint: REDUCED_TRUST_WAY_OUT
    });
    if (withheld !== undefined) {
      return withheld;
    }
    const command = commandLineFromArgs(request.arguments), notOmegas = builtIn === ""; // a tool that is not Omega's own: never more permissive
    if (!SHELL_LIKE_TOOL_NAMES.has(builtIn) && (!notOmegas || command.length === 0)) {
      if (notOmegas) {
        return webToolNotOmegasDecision(request);
      }
      // file_delete is irreversible and fails closed in non-interactive web.
      if (builtIn === "file_delete") {
        return {
          approved: false,
          reason: `Denied: file_delete requires interactive confirmation (web is non-interactive).`
        };
      }
      // unrestricted web_fetch / web_fetch_many requires host allowlist (OMEGA_WEB_FETCH_ALLOWED_DOMAINS) or interactive approval.
      if (builtIn === "web_fetch" || builtIn === "web_fetch_many") {
        const egress = assessWebFetchEgress(builtIn, request.arguments, {
          ...(options.env !== undefined ? { env: options.env } : {})
        });
        if (egress.requiresApproval) {
          return {
            approved: false,
            reason: `Denied: ${egress.reason ?? `${builtIn} requires interactive approval`} (web is non-interactive).`
          };
        }
      }
      // Omega's own non-destructive file tools: allow (the sandbox anti-leak/denylist governs them at execution time). Never the default for any other tool.
      return { approved: true, reason: "Sandbox-governed web tool." };
    }
    if (command.length === 0) {
      return { approved: true, reason: "Empty command." };
    }
    const inspection = await options.inspect?.(request); // a command line a tool that is not Omega's own carries gets Omega's own command tools' checks first
    if (inspection?.refusal !== undefined) {
      return { approved: false, reason: notOmegas ? notOmegasCommandRefusal(request, inspection.refusal) : inspection.refusal, metadata: { posture: "sandbox-policy" } };
    }
    const unresolved = inspection?.unresolved[0];
    if (unresolved !== undefined) {
      return {
        approved: false,
        reason: `Denied: part of this command line can only be checked when the shell runs it (${unresolved.factor}); web is non-interactive, so it cannot ask.`
      };
    }
    // match chat's round-1 hardening — combine core + hardened classifiers,
    // run terminalCommandEscalation (inline interpreters, remote packages, opaque/egress, shell writes,
    // untrusted artifact execution), and auto-run ONLY clean low-risk commands.
    const rawArgs = request.arguments as Record<string, unknown> | undefined;
    const stdin = rawArgs !== undefined && typeof rawArgs["stdin"] === "string" ? rawArgs["stdin"] : undefined;
    const cwd = rawArgs !== undefined && typeof rawArgs["cwd"] === "string" ? rawArgs["cwd"] : undefined;
    const rawCommand = commandLineFromArgs(request.arguments, true);
    if (hasHiddenApprovalText([rawCommand, cwd, stdin])) {
      return {
        approved: false,
        reason: "Denied: command contains hidden control characters and requires interactive approval; web is non-interactive."
      };
    }
    const baseRisk = classifyOmegaCommandRisk(command);
    const hardenedRisk = classifyHardenedCommandRisk({ command, ...(stdin !== undefined ? { stdin } : {}) });
    const argvLine = quotedCommandLineFromArgs(request.arguments);
    const argvRisk = argvLine === undefined ? undefined : classifyHardenedCommandRisk({ command: argvLine, ...(stdin !== undefined ? { stdin } : {}) });
    const level = maxCommandRisk(maxCommandRisk(baseRisk.level, hardenedRisk.level), argvRisk?.level ?? "low");
    const structuredTerminalExec = builtIn === "terminal_exec" && !terminalExecArgumentsNeedShell(request.arguments);
    const escalation = terminalCommandEscalation(command, {
      ...(structuredTerminalExec ? { escalateFileWrites: true } : SHELL_LINE_ESCALATIONS),
      ...(stdin !== undefined ? { stdin } : {}),
      ...(cwd !== undefined ? { cwd } : {})
    }) ?? (outsideWorkspacePathForWorkspace(request, options.workspaceRoot) !== undefined ? "outside_workspace_path" : undefined);
    if (escalation !== undefined) {
      return {
        approved: false,
        reason: `Denied: command requires interactive approval (${escalation}); web is non-interactive.`
      };
    }
    if (WEB_AUTO_APPROVED_RISKS.includes(level)) {
      return notOmegas ? webToolNotOmegasDecision(request) : { approved: true, reason: `Risk ${level}; auto-approved.` };
    }
    // Moderate/high/critical in a non-interactive web session → fail-closed deny.
    return { approved: false, reason: `Denied: ${level}-risk command requires interactive approval (web is non-interactive).` };
  };
}

/**
 * `omega web`'s decision for a call of a tool that is NOT Omega's own. The web sandbox governs only
 * Omega's own tools as they run, and nobody is at the page to ask, so such a call is refused unless its source is one
 * whose hints count (defined in code, or Omega's OpenAPI import) and it declares `readOnly: true`. An MCP, forged,
 * team-written, composite or no-provenance tool's own `readOnly` does not count, so it is always refused here.
 */
export function webToolNotOmegasDecision(request: ToolApprovalRequest): ToolApprovalDecision {
  const name = String(request.toolName);
  const label = approvalToolSourceLabel(approvalToolSource(request));
  if (vouchedReadOnly(request)) {
    return { approved: true, reason: `Read-only ${name}: ${label} that declares itself read-only.` };
  }
  const why = request.annotations?.readOnly === true
    ? `it is ${label}, whose own read-only claim does not count`
    : `it is ${label} that does not declare itself read-only`;
  return { approved: false, reason: `Denied: ${name} is not one of Omega's own tools, and ${why}; web is non-interactive, so it cannot ask.` };
}

/**
 * The web surface's runtime `approvalRequired` posture: in a REDUCED directory, every call to a tool that
 * reaches the network is sent to {@link createWebApprovalHandler}, whatever the tool's own policy says
 * (`web_search` is low risk and `web_fetch` asks nobody by its own policy), and refused there.
 */
export function webReducedTrustApprovalRequirement(
  trustAllowsAutoApprovals: () => boolean,
  env?: Readonly<Record<string, string | undefined>>
): ReturnType<typeof reducedNetworkApprovalRequirement> {
  const reducedNetwork = reducedNetworkApprovalRequirement(trustAllowsAutoApprovals);
  const webFetchEgress = webFetchEgressApprovalRequirement(() => "default", undefined, env);
  return (tool, call) => reducedNetwork(tool, call) ?? webFetchEgress(tool, call);
}

/**
 * The one line `omega web` prints when its server starts over a REDUCED directory: commands and network
 * tools ask, nobody can answer in the browser chat, so they are refused, and the command that trusts the directory.
 * "" when trust withholds nothing.
 */
export function webReducedTrustNotice(trustAllowsAutoApprovals: () => boolean, workspaceRoot: string): string {
  return trustAllowsAutoApprovals()
    ? ""
    : reducedTrustSessionNotice({ surface: "omega web", directory: workspaceRoot, outcome: "refuse" });
}
