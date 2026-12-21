/**
 * {@link compileAgentDefinition} — map a parsed {@link AgentDefinition} onto the REAL
 * {@link ManagedAgentSpecInput} the managed-agents registry accepts, so a hand-authored file BITES at
 * execution time (it is not a parallel toy model). The mapping is exact:
 *
 *   name        -> spec.id + spec.name          model    -> spec.metadata.modelRoute (no first-class
 *   description -> spec.purpose (the role duty)              route field on the spec yet)
 *   instructions-> spec.instructions (the FILE BODY / system prompt the planner threads)
 *   tools       -> spec.allowedTools            skills   -> spec.allowedSkills
 *   memory      -> spec.memoryScope (OmegaMemoryScopeRef; defaults to an `agent` scope keyed on the name)
 *   sandbox     -> spec.sandboxPolicy (`sandbox.kind` is required: no silent local host execution)
 *   approvals   -> spec.approvalPolicy (riskyActions defaults to the `require_approval` FLOOR)
 *   budgets     -> spec.budget (bare maxCostUsd/maxTokens are perTask sugar)
 *   schedule    -> spec.schedule (validated for FORMAT by the registry)   channels -> spec.channels
 *
 * The result is a well-formed input `createManagedAgentSpec` accepts; the registry performs the final
 * fail-closed validation (cron format, budget bounds, the instructions size cap).
 */

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../../harness-os-contracts.js";
import type {
  ManagedAgentSpecInput,
  ManagedApprovalPolicy,
  ManagedBudget,
  ManagedBudgetLimit,
  ManagedChannel,
  ManagedSandboxPolicy
} from "../../harness-os-managed-agents.js";
import type { JsonObject } from "../../types.js";
import { AgentDefinitionError } from "./errors.js";
import type { AgentDefinition, AgentDefinitionBudgetLimit } from "./types.js";
import { OMEGA_AGENT_DEFINITION_PROTOCOL } from "./types.js";

/** Options for {@link compileAgentDefinition}. */
export interface CompileAgentDefinitionOptions {
  /** The owning account/tenant identity stamped on the spec. Required. */
  readonly accountId: string;
  /** Optional owner identity. */
  readonly ownerId?: string;
  /** Extra metadata merged onto the spec's `metadata` (below the definition-provenance keys). */
  readonly metadata?: JsonObject;
}

/** Compile a definition into a `ManagedAgentSpecInput`. Pure mapping; the registry validates the result. */
export function compileAgentDefinition(def: AgentDefinition, options: CompileAgentDefinitionOptions): ManagedAgentSpecInput {
  if (typeof options.accountId !== "string" || options.accountId.trim().length === 0) {
    throw new Error("compileAgentDefinition requires a non-empty accountId.");
  }
  const metadata: JsonObject = {
    ...(options.metadata ?? {}),
    ...jsonObjectFromUnknownMetadata(def),
    agentDefinition: OMEGA_AGENT_DEFINITION_PROTOCOL,
    ...(def.metadata.source !== undefined ? { agentDefinitionSource: def.metadata.source } : {}),
    ...(def.metadata.sourcePath !== undefined ? { agentDefinitionPath: def.metadata.sourcePath } : {}),
    ...(def.model !== undefined ? { modelRoute: def.model } : {})
  };

  const input: ManagedAgentSpecInput = {
    id: def.name,
    name: def.name,
    purpose: def.description,
    accountId: options.accountId.trim(),
    ...(options.ownerId !== undefined && options.ownerId.trim().length > 0 ? { ownerId: options.ownerId.trim() } : {}),
    ...(def.instructions.length > 0 ? { instructions: def.instructions } : {}),
    ...(def.tools !== undefined ? { allowedTools: [...def.tools] } : {}),
    ...(def.skills !== undefined ? { allowedSkills: [...def.skills] } : {}),
    memoryScope: compileMemoryScope(def),
    sandboxPolicy: compileSandbox(def),
    approvalPolicy: compileApprovals(def),
    ...(compileBudget(def) !== undefined ? { budget: compileBudget(def)! } : {}),
    ...(def.schedule !== undefined ? { schedule: def.schedule } : {}),
    ...(def.channels !== undefined ? { channels: compileChannels(def) } : {}),
    metadata
  };
  return input;
}

function compileMemoryScope(def: AgentDefinition): OmegaMemoryScopeRef {
  const scope = def.memory?.scope ?? "agent";
  const id = def.memory?.id ?? `${def.name}-scope`;
  return createMemoryScopeRef({
    id,
    scope,
    // Bind the agent-scoped ref to the agent by name so its memory is keyed like the workspace default.
    ...(scope === "agent" ? { agentId: def.name } : {})
  });
}

function compileSandbox(def: AgentDefinition): ManagedSandboxPolicy {
  const kind = def.sandbox?.kind;
  if (kind === undefined) {
    // No silent local host execution: the author picks where the agent's commands run.
    throw new AgentDefinitionError(
      "missing_field",
      `Agent definition "${def.name}" needs an explicit sandbox choice. Add \`sandbox: { kind: container }\` to the frontmatter for isolated execution, or \`sandbox: { kind: local }\` to allow running commands on this host.`,
      { details: { field: "sandbox.kind", name: def.name } }
    );
  }
  return {
    kind,
    ...(def.sandbox?.envPassthrough !== undefined ? { envPassthrough: [...def.sandbox.envPassthrough] } : {}),
    ...(def.sandbox?.browserAllowedOrigins !== undefined
      ? { browserAllowedOrigins: [...def.sandbox.browserAllowedOrigins] }
      : {})
  };
}

function compileApprovals(def: AgentDefinition): ManagedApprovalPolicy {
  // The floor: absent => require_approval (parse already refused any looser value).
  return {
    riskyActions: def.approvals?.riskyActions ?? "require_approval",
    ...(def.approvals?.approvers !== undefined ? { approvers: [...def.approvals.approvers] } : {}),
    // The spec normalizer drops this unless riskyActions is `require_approval`, so a `deny` agent
    // cannot gain unattended execution by also declaring it here.
    ...(def.approvals?.unattended === true ? { unattended: true } : {})
  };
}

function compileBudget(def: AgentDefinition): ManagedBudget | undefined {
  const budgets = def.budgets;
  if (budgets === undefined) {
    return undefined;
  }
  // Bare top-level ceilings are sugar for a perTask limit; merge them under any explicit perTask.
  const barePerTask = limitOf({
    ...(budgets.maxCostUsd !== undefined ? { maxCostUsd: budgets.maxCostUsd } : {}),
    ...(budgets.maxTokens !== undefined ? { maxTokens: budgets.maxTokens } : {}),
    ...(budgets.maxSandboxCpuMs !== undefined ? { maxSandboxCpuMs: budgets.maxSandboxCpuMs } : {}),
    ...(budgets.maxSandboxStorageBytes !== undefined ? { maxSandboxStorageBytes: budgets.maxSandboxStorageBytes } : {})
  });
  const perTask = mergeLimits(barePerTask, budgets.perTask !== undefined ? limitOf(budgets.perTask) : undefined);
  const monthly = budgets.monthly !== undefined ? limitOf(budgets.monthly) : undefined;
  const budget: ManagedBudget = {
    ...(perTask !== undefined ? { perTask } : {}),
    ...(monthly !== undefined ? { monthly } : {})
  };
  return Object.keys(budget).length > 0 ? budget : undefined;
}

function limitOf(limit: AgentDefinitionBudgetLimit): ManagedBudgetLimit | undefined {
  const out: ManagedBudgetLimit = {
    ...(limit.maxCostUsd !== undefined ? { maxCostUsd: limit.maxCostUsd } : {}),
    ...(limit.maxTokens !== undefined ? { maxTokens: limit.maxTokens } : {}),
    ...(limit.maxWallMs !== undefined ? { maxWallMs: limit.maxWallMs } : {}),
    ...(limit.maxSandboxCpuMs !== undefined ? { maxSandboxCpuMs: limit.maxSandboxCpuMs } : {}),
    ...(limit.maxSandboxStorageBytes !== undefined ? { maxSandboxStorageBytes: limit.maxSandboxStorageBytes } : {})
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function mergeLimits(bare: ManagedBudgetLimit | undefined, explicit: ManagedBudgetLimit | undefined): ManagedBudgetLimit | undefined {
  if (bare === undefined) return explicit;
  if (explicit === undefined) return bare;
  return { ...bare, ...explicit };
}

function compileChannels(def: AgentDefinition): readonly ManagedChannel[] {
  return (def.channels ?? []).map((channel) => ({
    id: channel.id,
    kind: channel.kind,
    ...(channel.address !== undefined ? { address: channel.address } : {}),
    ...(channel.taskInput !== undefined ? { taskInput: channel.taskInput } : {})
  }));
}

function jsonObjectFromUnknownMetadata(def: AgentDefinition): JsonObject {
  const out: JsonObject = {};
  for (const key of def.metadata.unknownKeys) {
    const value = def.metadata.unknown?.[key];
    if (isJsonValue(value)) {
      out[key] = value;
    }
  }
  return out;
}

function isJsonValue(value: unknown): value is JsonObject[string] {
  if (value === null) return true;
  const kind = typeof value;
  if (kind === "string" || kind === "number" || kind === "boolean") return true;
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (kind === "object") return Object.values(value as Record<string, unknown>).every(isJsonValue);
  return false;
}
