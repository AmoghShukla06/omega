import { CONTEXT_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { readFile } from "node:fs/promises";
import { ownField } from "./own-fields.js";
import {
  FileContextRepairPolicyStore,
  FileContextVersionRegistry,
  FileContextVersionRepairPolicyApplicationStore,
  SqliteContextRepairPolicyStore,
  applyContextRepairPolicyRollback, contextRepairPolicyNotice, contextRepairPolicyQuarantineReason, optInContextRepairPolicyAcrossUsers, retireContextRepairPolicy,
  assembleContextPack,
  applyContextVersionRepairPolicy,
  compareContextVersionRepair,
  createContextVersionRepairOptimizationPlan,
  evaluateContextRepairPolicyRollbackRehearsal,
  rehearseContextVersionRepairOptimizationPlan,
  contextRepairPolicyRecordToJson,
  contextRepairPolicyRollbackApplicationToJson,
  contextRepairPolicyRollbackRehearsalToJson,
  contextVersionRecordDiffToJson,
  contextVersionRecordToJson,
  contextVersionRepairOptimizationPlanToJson,
  contextVersionRepairComparisonToJson,
  contextVersionRepairPolicyApplicationToJson,
  contextVersionRepairRehearsalToJson,
  createId,
  diffContextVersionRecords,
  formatContextVersionRecord,
  formatContextRepairPolicyRecord,
  formatContextVersionRepairOptimizationPlan,
  formatContextVersionRepairComparison,
  formatContextVersionRepairPolicyApplication,
  formatContextVersionRepairRehearsal,
  planContextRepairPolicyPromotion,
  parseAgentSpec,
  summarizeContextRepairPolicyRecord,
  summarizeContextVersionRecord,
  summarizeContextVersionRepairOptimizationPlan,
  summarizeContextVersionRepairComparison,
  summarizeContextVersionRepairPolicyApplication,
  summarizeContextVersionRepairRehearsal,
  type AgentSpec,
  type ContextRepairPolicyRecord,
  type ContextRepairPolicyRecordFilter,
  type ContextRepairPolicyRecordStatus,
  type ContextVersionRecord,
  type ContextVersionRecordFilter,
  type ContextVersionRepairPolicyApplicationFilter,
  type ContextVersionSource,
  type JsonObject,
  type RuntimeContext
} from "@omega/core";
import { openNamedMemoryFile } from "./project-memory-store.js";

export interface ContextCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
}

const DEFAULT_CONTEXT_STORE = ".omega/contexts.json";
const DEFAULT_MEMORY_STORE = ".omega/memory.json";
const DEFAULT_REPAIR_POLICY_STORE = ".omega/context-repair-policies.json";
const DEFAULT_REPAIR_POLICY_RECORD_STORE = ".omega/context-repair-policy-records.json";
const CONTEXT_SOURCES = ["runtime", "snapshot_replay", "manual", "eval", "release"] as const;

export async function contextCommand(args: string[], io: ContextCommandIo = { stdout: process.stdout }): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);

  if (!command || command === "help" || command === "--help") {
    printContextHelp(io);
    return 0;
  }

  if (command === "capture") {
    await contextCapture(commandArgs, io);
    return 0;
  }

  if (command === "list" || command === "ls") {
    await contextList(commandArgs, io);
    return 0;
  }

  if (command === "get") {
    await contextGet(commandArgs, io);
    return 0;
  }

  if (command === "diff") {
    await contextDiff(commandArgs, io);
    return 0;
  }

  if (command === "repair-compare" || command === "compare-repair") {
    await contextRepairCompare(commandArgs, io);
    return 0;
  }

  if (command === "repair-optimize" || command === "optimize-repair") {
    await contextRepairOptimize(commandArgs, io);
    return 0;
  }

  if (command === "repair-rehearse" || command === "rehearse-repair") {
    await contextRepairRehearse(commandArgs, io);
    return 0;
  }

  if (command === "repair-apply" || command === "apply-repair-policy") {
    await contextRepairApply(commandArgs, io);
    return 0;
  }

  if (command === "repair-policy-list" || command === "repair-applications") {
    await contextRepairPolicyList(commandArgs, io);
    return 0;
  }

  if (command === "repair-policy-get") {
    await contextRepairPolicyGet(commandArgs, io);
    return 0;
  }

  if (command === "repair-policy-promote" || command === "promote-repair-policy") {
    await contextRepairPolicyPromote(commandArgs, io);
    return 0;
  }

  if (command === "repair-policy-record-list" || command === "repair-policy-records") {
    await contextRepairPolicyRecordList(commandArgs, io);
    return 0;
  }

  if (command === "repair-policy-record-get") {
    await contextRepairPolicyRecordGet(commandArgs, io);
    return 0;
  }

  if (command === "repair-policy-rollback-rehearse" || command === "rehearse-repair-policy-rollback") {
    await contextRepairPolicyRollbackRehearse(commandArgs, io);
    return 0;
  }

  if (command === "repair-policy-rollback" || command === "apply-repair-policy-rollback") {
    await contextRepairPolicyRollback(commandArgs, io);
    return 0;
  }

  if (command === "repair-policy-retire" || command === "retire-repair-policy") { await contextRepairPolicyGovernanceCommand(command, commandArgs, io); return 0; } if (command === "repair-policy-cross-user-opt-in") { await contextRepairPolicyGovernanceCommand(command, commandArgs, io); return 0; } throw new Error(`Unknown context command: ${command}`); // governed
}

function printContextHelp(io: ContextCommandIo): void {
  // Rendered from CONTEXT_COMMANDS so `omega help --all` cannot list fewer commands than this does.
  io.stdout.write(`omega context

Commands:
${renderFamilyHelp(CONTEXT_COMMANDS)}

${CONTEXT_COMMANDS.footer ?? ""}
`);
}

async function contextCapture(args: string[], io: ContextCommandIo): Promise<void> {
  const specPath = valueAfter(args, "--spec") ?? "omega.agent.json";
  const input = valueAfter(args, "--input") ?? valueAfter(args, "--query");
  if (!input) {
    throw new Error("Usage: omega context capture --spec omega.agent.json --input <text>");
  }
  const agent = parseAgentSpec(JSON.parse(await readFile(specPath, "utf8")));
  const context = contextFromArgs(args, agent);
  const memory = openNamedMemoryFile(memoryStorePathFromArgs(args));
  const pack = await assembleContextPack({
    memory,
    agent,
    input: {
      input,
      ...(context.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
      ...(context.userId !== undefined ? { userId: context.userId } : {}),
      ...(context.workspaceId !== undefined ? { workspaceId: context.workspaceId } : {}), ...(ownField(context, "orgId") !== undefined ? { orgId: ownField(context, "orgId")! } : {}) // the flags' own org (P-POLL B2)
    },
    context
  });
  const record = await contextStoreFromArgs(args).capture(definedObject({
    pack,
    agent,
    context,
    source: sourceFromArgs(args) ?? "manual",
    capture: hasFlag(args, "--rendered") ? "rendered" : "summary",
    label: valueAfter(args, "--label"),
    metadata: metadataFromArgs(args)
  }) as unknown as Parameters<FileContextVersionRegistry["capture"]>[0]);
  output(io, args, {
    store: contextStorePathFromArgs(args),
    memoryStore: memoryStorePathFromArgs(args),
    spec: specPath,
    context: contextVersionRecordToJson(record)
  }, [formatContextVersionRecord(record)]);
}

async function contextList(args: string[], io: ContextCommandIo): Promise<void> {
  const records = await contextStoreFromArgs(args).list(definedObject({
    agentId: valueAfter(args, "--agent-id"),
    runId: valueAfter(args, "--run-id"),
    traceId: valueAfter(args, "--trace-id"),
    sessionId: valueAfter(args, "--session-id"),
    userId: valueAfter(args, "--user-id"),
    workspaceId: valueAfter(args, "--workspace-id"),
    source: sourceFromArgs(args),
    label: valueAfter(args, "--label"),
    limit: optionalInt(args, "--limit")
  }) as ContextVersionRecordFilter);
  output(io, args, {
    store: contextStorePathFromArgs(args),
    count: records.length,
    contexts: records.map((record) => hasFlag(args, "--full") ? contextVersionRecordToJson(record) : summarizeContextVersionRecord(record))
  }, records.map((record) => `${record.id} ${record.contextVersionId} ${record.agentId} refs=${record.version.refs.length}`));
}

async function contextGet(args: string[], io: ContextCommandIo): Promise<void> {
  const id = firstPositionalArg(args, CONTEXT_GET_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const record = await requiredContextRecord(args, id);
  output(io, args, { store: contextStorePathFromArgs(args), context: contextVersionRecordToJson(record) }, [formatContextVersionRecord(record)]);
}

async function contextDiff(args: string[], io: ContextCommandIo): Promise<void> {
  const fromId = valueAfter(args, "--from");
  const toId = valueAfter(args, "--to");
  if (!fromId || !toId) {
    throw new Error("Usage: omega context diff --from <contextRecordId> --to <contextRecordId>");
  }
  const from = await requiredContextRecord(args, fromId);
  const to = await requiredContextRecord(args, toId);
  const diff = diffContextVersionRecords(from, to);
  output(io, args, { store: contextStorePathFromArgs(args), diff: contextVersionRecordDiffToJson(diff) }, [
    `context diff ${diff.changed ? "changed" : "unchanged"} (+${String(diff.stats.added)} -${String(diff.stats.removed)} ~${String(diff.stats.changed)})`
  ]);
}

async function contextRepairCompare(args: string[], io: ContextCommandIo): Promise<void> {
  const beforeId = valueAfter(args, "--before") ?? valueAfter(args, "--from");
  const afterId = valueAfter(args, "--after") ?? valueAfter(args, "--to");
  if (!beforeId || !afterId) {
    throw new Error("Usage: omega context repair-compare --before <contextRecordId> --after <contextRecordId>");
  }
  const before = await requiredContextRecord(args, beforeId);
  const after = await requiredContextRecord(args, afterId);
  const comparison = compareContextVersionRepair(before, after, repairComparisonOptionsFromArgs(args));
  output(io, args, {
    store: contextStorePathFromArgs(args),
    summary: summarizeContextVersionRepairComparison(comparison),
    comparison: contextVersionRepairComparisonToJson(comparison)
  }, [formatContextVersionRepairComparison(comparison)]);
}

function repairComparisonOptionsFromArgs(args: string[]): Parameters<typeof compareContextVersionRepair>[2] {
  return definedObject({
    maxEstimatedTokens: optionalInt(args, "--max-estimated-tokens") ?? optionalInt(args, "--maxEstimatedTokens"),
    maxOmitted: optionalInt(args, "--max-omitted") ?? optionalInt(args, "--maxOmitted"),
    minAddedRefs: optionalInt(args, "--min-added-refs") ?? optionalInt(args, "--minAddedRefs"),
    maxRemovedRefs: optionalInt(args, "--max-removed-refs") ?? optionalInt(args, "--maxRemovedRefs"),
    requireSameAgent: hasFlag(args, "--allow-agent-change") ? false : undefined,
    requireSameWorkspace: hasFlag(args, "--allow-workspace-change") ? false : undefined,
    requireSameSession: hasFlag(args, "--require-same-session") || hasFlag(args, "--requireSameSession") ? true : undefined
  }) as Parameters<typeof compareContextVersionRepair>[2];
}

async function contextRepairOptimize(args: string[], io: ContextCommandIo): Promise<void> {
  const beforeId = valueAfter(args, "--before") ?? valueAfter(args, "--from");
  const afterId = valueAfter(args, "--after") ?? valueAfter(args, "--to");
  if (!beforeId || !afterId) {
    throw new Error("Usage: omega context repair-optimize --before <contextRecordId> --after <contextRecordId>");
  }
  const before = await requiredContextRecord(args, beforeId);
  const after = await requiredContextRecord(args, afterId);
  const comparison = compareContextVersionRepair(before, after, repairComparisonOptionsFromArgs(args));
  const plan = createContextVersionRepairOptimizationPlan(comparison, repairOptimizationOptionsFromArgs(args));
  output(io, args, {
    store: contextStorePathFromArgs(args),
    memoryStore: memoryStorePathFromArgs(args),
    comparison: contextVersionRepairComparisonToJson(comparison),
    summary: summarizeContextVersionRepairOptimizationPlan(plan),
    plan: contextVersionRepairOptimizationPlanToJson(plan)
  }, [formatContextVersionRepairOptimizationPlan(plan)]);
}

async function contextRepairRehearse(args: string[], io: ContextCommandIo): Promise<void> {
  const beforeId = valueAfter(args, "--before") ?? valueAfter(args, "--from");
  const afterId = valueAfter(args, "--after") ?? valueAfter(args, "--to");
  if (!beforeId || !afterId) {
    throw new Error("Usage: omega context repair-rehearse --before <contextRecordId> --after <contextRecordId>");
  }
  const before = await requiredContextRecord(args, beforeId);
  const after = await requiredContextRecord(args, afterId);
  const comparison = compareContextVersionRepair(before, after, repairComparisonOptionsFromArgs(args));
  const plan = createContextVersionRepairOptimizationPlan(comparison, repairOptimizationOptionsFromArgs(args));
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, repairRehearsalOptionsFromArgs(args));
  output(io, args, {
    store: contextStorePathFromArgs(args),
    memoryStore: memoryStorePathFromArgs(args),
    comparison: contextVersionRepairComparisonToJson(comparison),
    plan: contextVersionRepairOptimizationPlanToJson(plan),
    summary: summarizeContextVersionRepairRehearsal(rehearsal),
    rehearsal: contextVersionRepairRehearsalToJson(rehearsal)
  }, [formatContextVersionRepairRehearsal(rehearsal)]);
}

async function contextRepairApply(args: string[], io: ContextCommandIo): Promise<void> {
  const beforeId = valueAfter(args, "--before") ?? valueAfter(args, "--from");
  const afterId = valueAfter(args, "--after") ?? valueAfter(args, "--to");
  if (!beforeId || !afterId) {
    throw new Error("Usage: omega context repair-apply --before <contextRecordId> --after <contextRecordId> --actor <id>");
  }
  const before = await requiredContextRecord(args, beforeId);
  const after = await requiredContextRecord(args, afterId);
  const comparison = compareContextVersionRepair(before, after, repairComparisonOptionsFromArgs(args));
  const plan = createContextVersionRepairOptimizationPlan(comparison, repairOptimizationOptionsFromArgs(args));
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, repairRehearsalOptionsFromArgs(args));
  const application = applyContextVersionRepairPolicy(rehearsal, definedObject({
    policyId: valueAfter(args, "--policy-id") ?? valueAfter(args, "--policy"),
    actorId: valueAfter(args, "--actor") ?? valueAfter(args, "--reviewer"),
    dryRun: hasFlag(args, "--dry-run"),
    allowWarnings: hasFlag(args, "--allow-warnings"),
    requirePromoteReady: hasFlag(args, "--promote-ready-optional") ? false : undefined,
    requireActorReview: hasFlag(args, "--actor-optional") ? false : undefined,
    applicationEvidenceRefs: valuesAfter(args, "--application-evidence", "--application-evidence-ref")
  }) as Parameters<typeof applyContextVersionRepairPolicy>[1]);
  const recordedApplication = hasFlag(args, "--no-record")
    ? application
    : await repairPolicyApplicationStoreFromArgs(args).save(application);
  output(io, args, {
    store: contextStorePathFromArgs(args),
    memoryStore: memoryStorePathFromArgs(args),
    applicationStore: repairPolicyApplicationStorePathFromArgs(args),
    recorded: !hasFlag(args, "--no-record"),
    comparison: contextVersionRepairComparisonToJson(comparison),
    plan: contextVersionRepairOptimizationPlanToJson(plan),
    rehearsal: contextVersionRepairRehearsalToJson(rehearsal),
    summary: summarizeContextVersionRepairPolicyApplication(recordedApplication),
    application: contextVersionRepairPolicyApplicationToJson(recordedApplication)
  }, [formatContextVersionRepairPolicyApplication(recordedApplication)]);
}

async function contextRepairPolicyList(args: string[], io: ContextCommandIo): Promise<void> {
  const applications = await repairPolicyApplicationStoreFromArgs(args).list(repairPolicyApplicationFilterFromArgs(args));
  output(io, args, {
    applicationStore: repairPolicyApplicationStorePathFromArgs(args),
    count: applications.length,
    // Filtered rows carry the applied policy patch; a summary alone forced operators to re-fetch every application by id.
    applications: applications.map((application) => ({ ...summarizeContextVersionRepairPolicyApplication(application), policyPatch: application.policyPatch }))
  }, applications.length === 0
    ? ["No context repair policy applications found."]
    : applications.map(formatContextVersionRepairPolicyApplication));
}

async function contextRepairPolicyGet(args: string[], io: ContextCommandIo): Promise<void> {
  const id = args.find((arg) => !arg.startsWith("--"));
  if (!id) {
    throw new Error("Usage: omega context repair-policy-get <applicationId>");
  }
  const application = await repairPolicyApplicationStoreFromArgs(args).get(id);
  if (application === undefined) {
    throw new Error(`Context repair policy application not found: ${id}`);
  }
  output(io, args, {
    applicationStore: repairPolicyApplicationStorePathFromArgs(args),
    summary: summarizeContextVersionRepairPolicyApplication(application),
    application: contextVersionRepairPolicyApplicationToJson(application)
  }, [formatContextVersionRepairPolicyApplication(application)]);
}

async function contextRepairPolicyPromote(args: string[], io: ContextCommandIo): Promise<void> {
  const id = firstPositionalArg(args, REPAIR_POLICY_PROMOTE_VALUE_FLAGS) ?? valueAfter(args, "--application-id");
  if (!id) {
    throw new Error("Usage: omega context repair-policy-promote <applicationId>");
  }
  const application = await repairPolicyApplicationStoreFromArgs(args).get(id);
  if (application === undefined) {
    throw new Error(`Context repair policy application not found: ${id}`);
  }
  // The policy is bound to the org and user of the context record it prefers.
  const preferredId = typeof application.policyPatch["preferredContextRecordId"] === "string"
    ? application.policyPatch["preferredContextRecordId"]
    : application.candidateContextRecordId;
  const capture = await contextStoreFromArgs(args).get(preferredId);
  if (capture === undefined) {
    throw new Error(`Context record not found: ${preferredId} (in ${contextStorePathFromArgs(args)}). A context repair policy is bound to the org and user of the context it prefers; pass --store with the context store that holds it.`);
  }
  const promotion = planContextRepairPolicyPromotion(definedObject({
    application,
    capture,
    policyId: valueAfter(args, "--policy-id") ?? valueAfter(args, "--policy"),
    status: contextRepairPolicyPromotionStatusFromArgs(args),
    releaseId: valueAfter(args, "--release-id"),
    ownerId: valueAfter(args, "--owner"),
    reviewerId: valueAfter(args, "--reviewer") ?? valueAfter(args, "--actor"),
    reviewNotes: valueAfter(args, "--review-notes"),
    tags: valuesAfter(args, "--tag", "--tags"),
    metadata: metadataFromArgs(args)
  }) as unknown as Parameters<typeof planContextRepairPolicyPromotion>[0]);
  if (!promotion.ready || promotion.createInput === undefined) {
    output(io, args, definedObject({
      applicationStore: repairPolicyApplicationStorePathFromArgs(args),
      policyStore: repairPolicyRecordStorePathFromArgs(args),
      promotion: promotionToJson(promotion),
      recorded: false
    }) as JsonObject, [`Context repair policy promotion blocked: ${promotion.reasons.join("; ")}`]);
    return;
  }
  const record = hasFlag(args, "--dry-run") || hasFlag(args, "--no-record")
    ? undefined
    : await (await repairPolicyRecordStoreFromArgs(args)).save(promotion.createInput);
  output(io, args, definedObject({
    applicationStore: repairPolicyApplicationStorePathFromArgs(args),
    policyStore: repairPolicyRecordStorePathFromArgs(args),
    promotion: promotionToJson(promotion),
    recorded: record !== undefined,
    record: record !== undefined ? contextRepairPolicyRecordToJson(record) as unknown as JsonObject : undefined,
    summary: record !== undefined ? summarizeContextRepairPolicyRecord(record) : promotion.summary
  }) as JsonObject, record !== undefined
    ? [formatContextRepairPolicyRecord(record)]
    : ["Context repair policy promotion is ready but was not recorded."]);
}

async function contextRepairPolicyRecordList(args: string[], io: ContextCommandIo): Promise<void> {
  const records = await (await repairPolicyRecordStoreFromArgs(args)).list(repairPolicyRecordFilterFromArgs(args));
  output(io, args, {
    policyStore: repairPolicyRecordStorePathFromArgs(args),
    count: records.length,
    records: await Promise.all(records.map(async (record) => withQuarantine(
      hasFlag(args, "--full") ? contextRepairPolicyRecordToJson(record) as unknown as JsonObject : summarizeContextRepairPolicyRecord(record),
      await quarantineNotice(args, record)
    )))
  }, records.length === 0
    ? ["No context repair policy records found."]
    : await Promise.all(records.map((record) => formatPolicyRecord(args, record))));
}

async function contextRepairPolicyRecordGet(args: string[], io: ContextCommandIo): Promise<void> {
  const id = firstPositionalArg(args, REPAIR_POLICY_RECORD_GET_VALUE_FLAGS) ?? valueAfter(args, "--id");
  if (!id) {
    throw new Error("Usage: omega context repair-policy-record-get <policyRecordId>");
  }
  const record = await requiredContextRepairPolicyRecord(args, id);
  output(io, args, {
    policyStore: repairPolicyRecordStorePathFromArgs(args),
    summary: summarizeContextRepairPolicyRecord(record),
    record: withQuarantine(contextRepairPolicyRecordToJson(record) as unknown as JsonObject, await quarantineNotice(args, record))
  }, [await formatPolicyRecord(args, record)]);
}

async function contextRepairPolicyRollbackRehearse(args: string[], io: ContextCommandIo): Promise<void> {
  const current = await currentRepairPolicyRecordFromArgs(args, "repair-policy-rollback-rehearse");
  const rollback = await rollbackRepairPolicyRecordFromArgs(args, current);
  const rehearsal = evaluateContextRepairPolicyRollbackRehearsal(current, rollback, definedObject({
    expectedRollbackPolicyRecordId: valueAfter(args, "--expected-rollback") ?? valueAfter(args, "--expected-rollback-id"),
    requireReleaseReadyCurrent: hasFlag(args, "--allow-current-candidate") ? false : undefined,
    requireReleaseReadyRollback: hasFlag(args, "--allow-rollback-candidate") ? false : undefined,
    metadata: metadataFromArgs(args)
  }) as Parameters<typeof evaluateContextRepairPolicyRollbackRehearsal>[2]);
  output(io, args, definedObject({
    policyStore: repairPolicyRecordStorePathFromArgs(args),
    current: summarizeContextRepairPolicyRecord(current),
    rollback: rollback !== undefined ? summarizeContextRepairPolicyRecord(rollback) : undefined,
    rehearsal: contextRepairPolicyRollbackRehearsalToJson(rehearsal)
  }) as JsonObject, [`context repair policy rollback rehearsal ${rehearsal.status} ${rehearsal.currentPolicyRecordId} -> ${rehearsal.rollbackPolicyRecordId ?? "missing"}`]);
}

async function contextRepairPolicyRollback(args: string[], io: ContextCommandIo): Promise<void> {
  const current = await currentRepairPolicyRecordFromArgs(args);
  const rollback = await rollbackRepairPolicyRecordFromArgs(args, current);
  if (rollback === undefined) {
    throw new Error(current.previousVersionId === undefined && valueAfter(args, "--rollback") === undefined && valueAfter(args, "--rollback-policy-record") === undefined
      ? `Context repair policy record ${current.id} is the first version of ${current.policyId}: there is no earlier version to roll back to. Retire it instead, and runs get the baseline context: omega context repair-policy-retire ${current.id} --actor <id>`
      : "Rollback policy record not found. Pass --rollback <policyRecordId> or use a record with previousVersionId.");
  }
  assertSameTenantRollback(current, rollback);
  const rollbackActor = valueAfter(args, "--approved-by") ?? valueAfter(args, "--reviewer") ?? valueAfter(args, "--actor");
  if ((hasFlag(args, "--execute") || hasFlag(args, "--apply")) && rollbackActor === undefined) {
    throw new Error("An executed context repair policy rollback needs the approving actor: pass --approved-by <id> (or --reviewer, --actor).");
  }
  const rehearsal = evaluateContextRepairPolicyRollbackRehearsal(current, rollback, definedObject({
    expectedRollbackPolicyRecordId: valueAfter(args, "--expected-rollback") ?? valueAfter(args, "--expected-rollback-id"),
    requireReleaseReadyCurrent: hasFlag(args, "--allow-current-candidate") ? false : undefined,
    requireReleaseReadyRollback: hasFlag(args, "--allow-rollback-candidate") ? false : undefined,
    metadata: metadataFromArgs(args)
  }) as Parameters<typeof evaluateContextRepairPolicyRollbackRehearsal>[2]);
  const rollbackApplication = applyContextRepairPolicyRollback(current, rollback, rehearsal, definedObject({
    execute: hasFlag(args, "--execute") || hasFlag(args, "--apply"),
    approved: hasFlag(args, "--approved") || hasFlag(args, "--approve"),
    approvalId: valueAfter(args, "--approval-id"),
    approvedBy: rollbackActor,
    reason: valueAfter(args, "--reason"),
    metadata: metadataFromArgs(args)
  }) as Parameters<typeof applyContextRepairPolicyRollback>[3]);
  let persisted = false;
  if (rollbackApplication.status === "applied" && !hasFlag(args, "--no-record")) {
    const store = await repairPolicyRecordStoreFromArgs(args);
    // One write: the earlier version is promoted and the current one retired together, or neither changes.
    await store.promoteAndRetire(rollback.id, definedObject({
      reviewerId: rollbackActor,
      reviewNotes: valueAfter(args, "--reason") ?? `Rollback from ${current.id}.`,
      metadata: {
        rolledBackBy: rollbackActor ?? null,
        rollbackApplicationId: rollbackApplication.id,
        rollbackFromPolicyRecordId: current.id,
        rollbackRehearsalId: rehearsal.id
      }
    }) as NonNullable<Parameters<FileContextRepairPolicyStore["promoteAndRetire"]>[1]>, current.id, definedObject({
      reviewerId: rollbackActor,
      reviewNotes: valueAfter(args, "--reason") ?? `Rolled back to ${rollback.id}.`,
      metadata: {
        rolledBackBy: rollbackActor ?? null,
        rollbackApplicationId: rollbackApplication.id,
        rolledBackToPolicyRecordId: rollback.id,
        rollbackRehearsalId: rehearsal.id
      }
    }) as NonNullable<Parameters<FileContextRepairPolicyStore["promoteAndRetire"]>[3]>);
    persisted = true;
  }
  output(io, args, {
    policyStore: repairPolicyRecordStorePathFromArgs(args),
    persisted,
    rehearsal: contextRepairPolicyRollbackRehearsalToJson(rehearsal),
    rollback: contextRepairPolicyRollbackApplicationToJson(rollbackApplication)
  }, [`context repair policy rollback ${rollbackApplication.status} persisted=${String(persisted)}`]);
}

function repairRehearsalOptionsFromArgs(args: string[]): Parameters<typeof rehearseContextVersionRepairOptimizationPlan>[1] {
  return definedObject({
    reviewedActionIds: valuesAfter(args, "--reviewed-action", "--reviewed-actions"),
    completedActionIds: valuesAfter(args, "--completed-action", "--completed-actions"),
    rehearsalEvidenceRefs: valuesAfter(args, "--rehearsal-evidence", "--rehearsal-evidence-ref"),
    requireReviewEvidence: hasFlag(args, "--review-optional") ? false : undefined,
    requireRehearsalEvidence: hasFlag(args, "--rehearsal-optional") ? false : undefined,
    requireActionCompletion: hasFlag(args, "--require-action-completion"),
    reviewerId: valueAfter(args, "--reviewer")
  }) as Parameters<typeof rehearseContextVersionRepairOptimizationPlan>[1];
}

function repairOptimizationOptionsFromArgs(args: string[]): Parameters<typeof createContextVersionRepairOptimizationPlan>[1] {
  return definedObject({
    contextStorePath: contextStorePathFromArgs(args),
    memoryStorePath: memoryStorePathFromArgs(args),
    minScoreToPromote: optionalNumber(args, "--min-score-to-promote") ?? optionalNumber(args, "--minScoreToPromote"),
    targetMaxOmitted: optionalInt(args, "--target-max-omitted") ?? optionalInt(args, "--targetMaxOmitted"),
    targetMaxEstimatedTokens: optionalInt(args, "--target-max-estimated-tokens") ?? optionalInt(args, "--targetMaxEstimatedTokens"),
    requireHumanReview: hasFlag(args, "--require-human-review") || hasFlag(args, "--requireHumanReview") ? true : undefined
  }) as Parameters<typeof createContextVersionRepairOptimizationPlan>[1];
}

async function requiredContextRecord(args: string[], id: string | undefined): Promise<ContextVersionRecord> {
  if (!id) {
    throw new Error("Expected context record id.");
  }
  const record = await contextStoreFromArgs(args).get(id);
  if (record === undefined) {
    throw new Error(`Context record not found: ${id}`);
  }
  return record;
}

function contextStoreFromArgs(args: string[]): FileContextVersionRegistry {
  return new FileContextVersionRegistry(contextStorePathFromArgs(args));
}

function repairPolicyApplicationStoreFromArgs(args: string[]): FileContextVersionRepairPolicyApplicationStore {
  return new FileContextVersionRepairPolicyApplicationStore(repairPolicyApplicationStorePathFromArgs(args));
}

async function repairPolicyRecordStoreFromArgs(args: string[]): Promise<FileContextRepairPolicyStore | SqliteContextRepairPolicyStore> {
  const storePath = repairPolicyRecordStorePathFromArgs(args);
  return isSqliteStorePath(storePath) || hasFlag(args, "--policy-store-sqlite")
    ? SqliteContextRepairPolicyStore.open(storePath)
    : new FileContextRepairPolicyStore(storePath);
}

function contextStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--store") ?? valueAfter(args, "--context-store") ?? DEFAULT_CONTEXT_STORE;
}

function repairPolicyApplicationStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--application-store") ?? valueAfter(args, "--repair-policy-store") ?? DEFAULT_REPAIR_POLICY_STORE;
}

function repairPolicyRecordStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--policy-store") ?? valueAfter(args, "--repair-policy-record-store") ?? DEFAULT_REPAIR_POLICY_RECORD_STORE;
}

function isSqliteStorePath(storePath: string): boolean {
  return /\.(?:sqlite|sqlite3|db)$/i.test(storePath);
}

function repairPolicyApplicationFilterFromArgs(args: string[]): ContextVersionRepairPolicyApplicationFilter {
  return definedObject({
    policyId: valueAfter(args, "--policy-id") ?? valueAfter(args, "--policy"),
    rehearsalId: valueAfter(args, "--rehearsal-id"),
    planId: valueAfter(args, "--plan-id"),
    comparisonId: valueAfter(args, "--comparison-id"),
    before: valueAfter(args, "--before") ?? valueAfter(args, "--from"),
    after: valueAfter(args, "--after") ?? valueAfter(args, "--to"),
    status: valueAfter(args, "--status"),
    decision: valueAfter(args, "--decision"),
    applied: hasFlag(args, "--applied") ? true : hasFlag(args, "--not-applied") ? false : undefined,
    actorId: valueAfter(args, "--actor") ?? valueAfter(args, "--reviewer"),
    limit: optionalInt(args, "--limit")
  }) as ContextVersionRepairPolicyApplicationFilter;
}

function repairPolicyRecordFilterFromArgs(args: string[]): ContextRepairPolicyRecordFilter {
  return definedObject({
    policyId: valueAfter(args, "--policy-id") ?? valueAfter(args, "--policy"),
    applicationId: valueAfter(args, "--application-id"),
    status: valueAfter(args, "--status") as ContextRepairPolicyRecordStatus | undefined,
    statuses: valuesAfter(args, "--statuses"),
    candidateContextRecordId: valueAfter(args, "--candidate") ?? valueAfter(args, "--candidate-context-id"),
    rollbackContextRecordId: valueAfter(args, "--rollback") ?? valueAfter(args, "--rollback-context-id"),
    releaseId: valueAfter(args, "--release-id"),
    ownerId: valueAfter(args, "--owner"),
    reviewerId: valueAfter(args, "--reviewer"),
    tag: valueAfter(args, "--tag"),
    tags: valuesAfter(args, "--tags"),
    limit: optionalInt(args, "--limit")
  }) as ContextRepairPolicyRecordFilter;
}

function contextRepairPolicyPromotionStatusFromArgs(args: string[]): "accepted" | "promoted" | undefined {
  const status = valueAfter(args, "--status");
  if (status === undefined) {
    return undefined;
  }
  if (status === "accepted" || status === "promoted") {
    return status;
  }
  throw new Error("--status must be accepted or promoted.");
}

async function requiredContextRepairPolicyRecord(args: string[], id: string): Promise<ContextRepairPolicyRecord> {
  const record = await (await repairPolicyRecordStoreFromArgs(args)).get(id);
  if (record === undefined) {
    throw new Error(`Context repair policy record not found: ${id}`);
  }
  return record;
}

async function currentRepairPolicyRecordFromArgs(
  args: string[],
  command: "repair-policy-rollback" | "repair-policy-rollback-rehearse" = "repair-policy-rollback"
): Promise<ContextRepairPolicyRecord> {
  const currentId = valueAfter(args, "--current") ?? valueAfter(args, "--current-policy-record") ?? firstPositionalArg(args, REPAIR_POLICY_ROLLBACK_VALUE_FLAGS);
  if (!currentId) {
    throw new Error(`Usage: omega context ${command} --current <policyRecordId>`);
  }
  return requiredContextRepairPolicyRecord(args, currentId);
}

async function rollbackRepairPolicyRecordFromArgs(args: string[], current: ContextRepairPolicyRecord): Promise<ContextRepairPolicyRecord | undefined> {
  const rollbackId = valueAfter(args, "--rollback") ?? valueAfter(args, "--rollback-policy-record") ?? current.previousVersionId;
  return rollbackId !== undefined ? (await repairPolicyRecordStoreFromArgs(args)).get(rollbackId) : undefined;
}

function memoryStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--memory-store") ?? DEFAULT_MEMORY_STORE;
}

function contextFromArgs(args: string[], agent: AgentSpec): RuntimeContext {
  return {
    runId: valueAfter(args, "--run-id") ?? createId("run"),
    traceId: valueAfter(args, "--trace-id") ?? createId("trace"),
    agent,
    sessionId: valueAfter(args, "--session-id") ?? createId("session"),
    ...(valueAfter(args, "--user-id") !== undefined ? { userId: valueAfter(args, "--user-id")! } : {}),
    ...(valueAfter(args, "--workspace-id") !== undefined ? { workspaceId: valueAfter(args, "--workspace-id")! } : {}),
    ...(valueAfter(args, "--org-id") !== undefined ? { orgId: valueAfter(args, "--org-id")! } : {})
  };
}

function sourceFromArgs(args: string[]): ContextVersionSource | undefined {
  const source = valueAfter(args, "--source");
  if (source === undefined) {
    return undefined;
  }
  if (CONTEXT_SOURCES.includes(source as ContextVersionSource)) {
    return source as ContextVersionSource;
  }
  throw new Error(`Unsupported context source: ${source}`);
}

function metadataFromArgs(args: string[]): JsonObject | undefined {
  const raw = valueAfter(args, "--metadata");
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("--metadata must be a JSON object.");
  }
  return parsed;
}

function output(io: ContextCommandIo, args: string[], json: JsonObject, lines: readonly string[]): void {
  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
    return;
  }
  io.stdout.write(`${lines.join("\n")}\n`);
}

function promotionToJson(promotion: ReturnType<typeof planContextRepairPolicyPromotion>): JsonObject {
  return definedObject({
    ready: promotion.ready,
    reasons: [...promotion.reasons],
    summary: promotion.summary,
    createInput: promotion.createInput === undefined
      ? undefined
      : {
          policyId: promotion.createInput.policyId,
          status: promotion.createInput.status,
          releaseId: promotion.createInput.releaseId,
          ownerId: promotion.createInput.ownerId,
          reviewerId: promotion.createInput.reviewerId,
          reviewNotes: promotion.createInput.reviewNotes,
          tags: promotion.createInput.tags,
          metadata: promotion.createInput.metadata,
          applicationId: promotion.createInput.application.id
        }
  }) as JsonObject;
}

function firstPositionalArg(args: string[], valueFlags: ReadonlySet<string>): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (valueFlags.has(arg)) {
      index += 1;
      continue;
    }
    if (!arg.startsWith("--")) {
      return arg;
    }
  }
  return undefined;
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: string[], ...flags: string[]): string[] | undefined {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!flags.includes(arg)) {
      continue;
    }
    const value = args[index + 1];
    if (value !== undefined) {
      values.push(...value.split(",").map((entry) => entry.trim()).filter(Boolean));
    }
    index += 1;
  }
  return values.length > 0 ? values : undefined;
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} must be an integer.`);
  }
  return parsed;
}

function optionalNumber(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} must be a finite number.`);
  }
  return parsed;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function definedObject(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const CONTEXT_GET_VALUE_FLAGS = new Set([
  "--id",
  "--org-id",
  "--store",
  "--context-store",
  "--agent-id",
  "--run-id",
  "--trace-id",
  "--session-id",
  "--user-id",
  "--workspace-id",
  "--source",
  "--label",
  "--limit",
  "--metadata"
]);

const REPAIR_POLICY_PROMOTE_VALUE_FLAGS = new Set([
  "--application-id",
  "--store",
  "--context-store",
  "--application-store",
  "--repair-policy-store",
  "--policy-store",
  "--repair-policy-record-store",
  "--policy-id",
  "--policy",
  "--status",
  "--release-id",
  "--owner",
  "--reviewer",
  "--actor",
  "--review-notes",
  "--tag",
  "--tags",
  "--metadata"
]);

const REPAIR_POLICY_RECORD_GET_VALUE_FLAGS = new Set([
  "--id",
  "--store",
  "--context-store",
  "--application-store",
  "--policy-store",
  "--repair-policy-record-store",
  "--policy-id",
  "--policy",
  "--status",
  "--statuses",
  "--candidate",
  "--candidate-context-id",
  "--rollback",
  "--rollback-context-id",
  "--release-id",
  "--owner",
  "--reviewer",
  "--tag",
  "--tags",
  "--limit",
  "--metadata"
]);

const REPAIR_POLICY_ROLLBACK_VALUE_FLAGS = new Set([
  "--current",
  "--actor",
  "--current-policy-record",
  "--rollback",
  "--rollback-policy-record",
  "--expected-rollback",
  "--expected-rollback-id",
  "--policy-store",
  "--repair-policy-record-store",
  "--approval-id",
  "--approved-by",
  "--reviewer",
  "--reason",
  "--metadata"
]);

// ---------------------------------------------------------------------------
// Governed repair-policy commands and the tenancy of policy records
// ---------------------------------------------------------------------------

/**
 * `repair-policy-retire` and `repair-policy-cross-user-opt-in`: true when `command` is one of them
 * (and it ran), false otherwise.
 */
async function contextRepairPolicyGovernanceCommand(command: string, args: string[], io: ContextCommandIo): Promise<boolean> {
  if (command === "repair-policy-retire" || command === "retire-repair-policy") {
    await contextRepairPolicyRetire(args, io);
    return true;
  }
  if (command === "repair-policy-cross-user-opt-in") {
    await contextRepairPolicyCrossUserOptIn(args, io);
    return true;
  }
  return false;
}

/**
 * Retires one policy record, with `--actor` as its reviewer and a retire receipt in its metadata.
 * Retiring the only promoted version of an agent's policy gives its runs the baseline context again.
 */
async function contextRepairPolicyRetire(args: string[], io: ContextCommandIo): Promise<void> {
  const id = firstPositionalArg(args, REPAIR_POLICY_GOVERNANCE_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const actorId = valueAfter(args, "--actor") ?? valueAfter(args, "--reviewer");
  if (!id || actorId === undefined) {
    throw new Error("Usage: omega context repair-policy-retire <policyRecordId> --actor <id> [--reason <text>]");
  }
  const store = await repairPolicyRecordStoreFromArgs(args);
  const { record, receipt } = await retireContextRepairPolicy(store, definedObject({
    policyRecordId: id,
    actorId,
    reason: valueAfter(args, "--reason")
  }) as unknown as Parameters<typeof retireContextRepairPolicy>[1]);
  output(io, args, {
    policyStore: repairPolicyRecordStorePathFromArgs(args),
    persisted: true,
    receipt: receipt as unknown as JsonObject,
    record: summarizeContextRepairPolicyRecord(record)
  }, [`context repair policy ${record.policyId} v${String(record.version)} (${record.id}) retired by ${receipt.actorId}; receipt ${receipt.id}`]);
}

/**
 * An org admin's explicit same-org opt-in (or, with `--revoke`, its withdrawal) for a user-bound
 * policy record to shape every user's runs in its org. Needs `--actor`, `--actor-role org_admin`,
 * `--approved` and the policy's org (`--org-id`; none for a policy bound to no org); prints the receipt.
 */
async function contextRepairPolicyCrossUserOptIn(args: string[], io: ContextCommandIo): Promise<void> {
  const id = firstPositionalArg(args, REPAIR_POLICY_GOVERNANCE_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const actorId = valueAfter(args, "--actor");
  const actorRole = valueAfter(args, "--actor-role");
  if (!id || actorId === undefined || actorRole === undefined) {
    throw new Error("Usage: omega context repair-policy-cross-user-opt-in <policyRecordId> --actor <id> --actor-role org_admin --approved [--org-id <org>] [--approval-id <id>] [--reason <text>] [--revoke]");
  }
  const store = await repairPolicyRecordStoreFromArgs(args);
  const { record, receipt } = await optInContextRepairPolicyAcrossUsers(store, definedObject({
    policyRecordId: id,
    allow: !hasFlag(args, "--revoke"),
    actorId,
    actorRole,
    orgId: valueAfter(args, "--org-id") ?? null,
    approved: hasFlag(args, "--approved"),
    approvalId: valueAfter(args, "--approval-id"),
    reason: valueAfter(args, "--reason")
  }) as unknown as Parameters<typeof optInContextRepairPolicyAcrossUsers>[1]);
  output(io, args, {
    policyStore: repairPolicyRecordStorePathFromArgs(args),
    persisted: true,
    receipt: receipt as unknown as JsonObject,
    record: summarizeContextRepairPolicyRecord(record)
  }, [`context repair policy ${record.policyId} v${String(record.version)} (${record.id}) ${receipt.allow ? "shapes every user's runs" : "shapes only its user's runs again"} in ${receipt.orgId === null ? "no org" : `org ${receipt.orgId}`}; receipt ${receipt.id} by ${receipt.actorId}`]);
}

/** A rollback restores a version of the same org and user, and never a quarantined one. */
function assertSameTenantRollback(current: ContextRepairPolicyRecord, rollback: ContextRepairPolicyRecord): void {
  if (contextRepairPolicyQuarantineReason(rollback) !== undefined) {
    throw new Error(`Rollback policy record ${rollback.id} is quarantined (no binding to an org and user), so no run would apply it. Re-promote its application instead: ${contextRepairPolicyNotice(rollback, "unbound").repromoteCommand}`);
  }
  const tenant = (record: ContextRepairPolicyRecord): string => { // own fields only (P-POLL B2): an inherited binding or user is none
    const binding = ownField(record, "binding"), userId = binding === undefined ? undefined : ownField(binding, "userId");
    return binding === undefined ? "no binding" : `${binding.orgId === null ? "no org" : `org ${binding.orgId}`}${userId !== undefined ? `, user ${userId}` : ""}`;
  };
  if (ownField(current, "binding") !== undefined && tenant(current) !== tenant(rollback)) {
    throw new Error(`A context repair policy rollback stays within one org and user: ${current.id} is bound to ${tenant(current)}, ${rollback.id} to ${tenant(rollback)}.`);
  }
}

/** The quarantine notice of `record`, naming this command's stores, or `undefined` when it is sound. */
async function quarantineNotice(args: string[], record: ContextRepairPolicyRecord): Promise<ReturnType<typeof contextRepairPolicyNotice> | undefined> {
  const preferredId = record.policyPatch["preferredContextRecordId"];
  const preferred = ownField(record, "binding") !== undefined && typeof preferredId === "string" ? await contextStoreFromArgs(args).get(preferredId) : undefined;
  const reason = contextRepairPolicyQuarantineReason(record, preferred);
  return reason === undefined ? undefined : contextRepairPolicyNotice(record, reason, definedObject({
    contextStore: valueAfter(args, "--store") ?? valueAfter(args, "--context-store"),
    applicationStore: valueAfter(args, "--application-store") ?? valueAfter(args, "--repair-policy-store"),
    policyStore: valueAfter(args, "--policy-store") ?? valueAfter(args, "--repair-policy-record-store")
  }));
}

function withQuarantine(json: JsonObject, notice: ReturnType<typeof contextRepairPolicyNotice> | undefined): JsonObject {
  return notice === undefined ? json : { ...json, quarantined: true, notice: notice as unknown as JsonObject };
}

async function formatPolicyRecord(args: string[], record: ContextRepairPolicyRecord): Promise<string> {
  const notice = await quarantineNotice(args, record);
  const text = formatContextRepairPolicyRecord(record).split("\n").filter((line) => !line.includes(" is quarantined: ")).join("\n");
  return notice === undefined ? text : `${text}\n${notice.message}`;
}

const REPAIR_POLICY_GOVERNANCE_VALUE_FLAGS = new Set([
  "--id",
  "--actor",
  "--actor-role",
  "--reviewer",
  "--reason",
  "--org-id",
  "--approval-id",
  "--policy-store",
  "--repair-policy-record-store"
]);
