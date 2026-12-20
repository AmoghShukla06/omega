/**
 * The runtime's approval gate, for a sandbox command run during one tool call.
 *
 * A sandbox's `commandApproval` grades a command `requires_approval`. The policy's own `commandApprover` decides when
 * it has one. Without one, a command a tool runs while the runtime executes that tool call goes to the runtime's
 * approval gate (`approveTool`, through `resolveToolApproval`, with its `tool.approval.*` trace events). The request
 * is its own action, never the tool call's: tool name {@link SANDBOX_COMMAND_APPROVAL_TOOL_NAME}, arguments
 * `{ command, program? }` (the whole line, and the program a rule matched), the command's risk, and call id
 * `<tool call id>.sandbox-command-<n>-<nonce>`, so a grant or a remembered decision for the tool call does not cover it.
 *
 * Opt-in: a policy asks the gate only with `commandApproval: { ask: "approveTool" }`; without it the default is the refusal.
 * The gate exists only while the runtime has an `approveTool` and only until that tool call ends. Outside it (a
 * direct `sandbox.run`, a run with no `approveTool`, a nested run's own work, work a tool leaves running after it
 * returns), there is no gate and the command is refused as before. The gate is held in an `AsyncLocalStorage` this
 * module keeps to itself, so no command, policy or tool can supply one: only the runtime opens it.
 *
 * Internal: not exported from the package index.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { ownField } from "./own-fields.js";
import type { OmegaCommandRiskLevel, OmegaWorkerCommandApproval } from "./worker-command-approval.js";
import { redactSecretsInText } from "./secret-redaction.js";
import type { JsonObject, SandboxProgramCapabilityGrant, ToolApprovalDecision, ToolDefinition, ToolRiskLevel } from "./types.js";

/**
 * The tool name of a sandbox command's approval request (no tool of this name runs). Reserved: `ToolRegistry.register`,
 * the MCP import and the forge refuse a tool of this name (`built-in-tool-identity.ts`), so no real tool call carries it.
 * An approval handler must ask a person about every request of this name, and must never remember, always-allow or
 * session-grant it: the request is one command with its own working directory and environment.
 */
export const SANDBOX_COMMAND_APPROVAL_TOOL_NAME = "omega_sandbox_command";

/** What the runtime puts to its gate about one command. */
export interface SandboxCommandApprovalRequest {
  /** A tool named {@link SANDBOX_COMMAND_APPROVAL_TOOL_NAME} carrying the command's risk; it never runs. */
  readonly tool: ToolDefinition;
  readonly arguments: JsonObject;
  readonly reason: string;
  /** Counts the commands asked about under one tool call (its retries included), from 1. */
  readonly sequence: number;
}

/** Asks the runtime's gate about one command; true only for a plain approval. */
export type SandboxCommandApprovalGate = (approval: OmegaWorkerCommandApproval, context: SandboxCommandGateContext) => Promise<boolean>;

/** What the gate is told about one command, beyond its grade: all of it goes to the request and binds the approval. */
export interface SandboxCommandGateContext {
  /** The whole line that runs on approval. */
  readonly command: string;
  /** Every program of the line that is held for approval (the whole line is not repeated here). */
  readonly programs: readonly string[];
  /** Where the command runs: the resolved working directory. */
  readonly cwd?: string;
  /** The NAMES of the environment variables the command sets (never their values). */
  readonly envNames: readonly string[];
  /** A Docker sandbox's mounts, as `source:target[:ro]`. */
  readonly mounts?: readonly string[];
  /** Optional standard input payload passed to the command (redacted before presentation). */
  readonly stdin?: string;
  /** The selected direct-program capability grant, if any. */
  readonly capabilityGrant?: SandboxProgramCapabilityGrant;
}

const RISK_ORDER: readonly OmegaCommandRiskLevel[] = ["low", "moderate", "high", "critical"];

/**
 * One approval for a line: the HIGHEST risk over every held grade, and every reason of every grade (each program's reasons
 * name that program), so a request never shows the mildest of several held programs.
 */
export function mergeCommandApprovals(held: readonly { readonly approval: OmegaWorkerCommandApproval; readonly program?: string }[]): OmegaWorkerCommandApproval {
  let top = held[0]!.approval;
  for (const { approval } of held) if (RISK_ORDER.indexOf(approval.riskLevel) > RISK_ORDER.indexOf(top.riskLevel)) top = approval;
  const reasons = new Set<string>();
  for (const { approval, program } of held) for (const reason of approval.reasons) reasons.add(program === undefined ? reason : `${program}: ${reason}`);
  return { ...top, riskLevel: top.riskLevel, reasons: [...reasons] };
}

/** The most text of a command the request carries; longer is cut. */
const REQUEST_TEXT_MAX_CHARS = 4_000;

function shown(text: string): string {
  const redacted = redactSecretsInText(text);
  return redacted.length > REQUEST_TEXT_MAX_CHARS ? `${redacted.slice(0, REQUEST_TEXT_MAX_CHARS)}…` : redacted;
}

interface OpenGate { readonly ask: SandboxCommandApprovalGate; open: boolean }

const gates = new AsyncLocalStorage<OpenGate | undefined>();
const sequences = new WeakMap<object, number>();
const TOOL_RISK: Readonly<Record<OmegaCommandRiskLevel, ToolRiskLevel>> = { low: "low", moderate: "medium", high: "high", critical: "critical" };

/**
 * Runs `body` (one tool call's execution) with the runtime's gate open for the sandbox commands it runs, and closes
 * the gate when `body` settles. With no `ask` (the runtime has no `approveTool`, or a run starts), `body` runs with
 * no gate, so a nested run never reaches an outer call's gate. `call` keys the command count across retries.
 */
export function withSandboxCommandApprovalGate<T>(
  ask: ((request: SandboxCommandApprovalRequest) => Promise<ToolApprovalDecision>) | undefined,
  body: () => Promise<T>,
  call?: object
): Promise<T> {
  if (ask === undefined) return gates.run(undefined, body);
  const key = call ?? {};
  const gate: OpenGate = {
    open: true,
    ask: async (approval, context) => {
      const rawStdin = ownField(context, "stdin");
      if (!gate.open || [context.command, ...context.programs, ...(context.mounts ?? []), ...(rawStdin !== undefined ? [rawStdin] : [])].some((text) => redactSecretsInText(text).length > REQUEST_TEXT_MAX_CHARS)) return false; // a yes covers the whole line, so a line the request would cut is refused, not asked
      const sequence = (sequences.get(key) ?? 0) + 1;
      sequences.set(key, sequence);
      const programs = context.programs.map(shown);
      const command = shown(context.command);
      const stdinShown = rawStdin !== undefined ? shown(rawStdin) : undefined;
      const decision = await ask({
        tool: commandApprovalTool(TOOL_RISK[approval.riskLevel] ?? "critical"),
        arguments: {
          command,
          ...(programs.length > 0 ? { programs } : {}),
          ...(context.cwd !== undefined ? { cwd: context.cwd } : {}),
          envNames: [...context.envNames],
          ...(context.mounts !== undefined ? { mounts: context.mounts.map(shown) } : {}),
          ...(stdinShown !== undefined ? { stdin: stdinShown } : {}),
          ...(context.capabilityGrant === undefined ? {} : {
            capabilityGrant: {
              program: context.capabilityGrant.program,
              ...(context.capabilityGrant.credentialPaths === undefined ? {} : { credentialPaths: [...context.capabilityGrant.credentialPaths] }),
              ...(context.capabilityGrant.socketPaths === undefined ? {} : { socketPaths: [...context.capabilityGrant.socketPaths] }),
              ...(context.capabilityGrant.envVars === undefined ? {} : { envVars: [...context.capabilityGrant.envVars] })
            }
          })
        },
        reason: shown(`Sandbox command requires approval (risk ${approval.riskLevel}): ${context.command}${context.programs.length > 0 ? ` (programs: ${context.programs.join(", ")})` : ""}${stdinShown !== undefined ? ` [stdin: ${stdinShown.length} chars]` : ""} — ${approval.reasons.join("; ")}`),
        sequence
      });
      // An approval with edited arguments cannot apply to a command, so only a plain yes runs it.
      return gate.open && decision.approved === true && !Object.hasOwn(decision, "arguments");
    }
  };
  return gates.run(gate, async () => body()).finally(() => { gate.open = false; });
}

/** The gate open for the tool call this code runs in, or undefined when there is none. */
export function sandboxCommandApprovalGate(): SandboxCommandApprovalGate | undefined {
  const gate = gates.getStore();
  return gate !== undefined && gate.open ? gate.ask : undefined;
}

function commandApprovalTool(risk: ToolRiskLevel): ToolDefinition {
  return {
    name: SANDBOX_COMMAND_APPROVAL_TOOL_NAME,
    description: "A shell command a sandbox's commandApproval holds for approval. Never executed as a tool.",
    inputSchema: { type: "object", properties: { command: { type: "string" }, programs: { type: "array", items: { type: "string" } }, cwd: { type: "string" }, envNames: { type: "array", items: { type: "string" } }, mounts: { type: "array", items: { type: "string" } }, stdin: { type: "string" }, capabilityGrant: { type: "object" } }, required: ["command", "envNames"], additionalProperties: false },
    annotations: { risk, approval: { mode: "always" } },
    execute: () => { throw new Error("omega_sandbox_command is an approval request, not a tool."); }
  };
}
