import {
  FileSubagentSessionStore,
  enqueueCodeWorkerPatchMerge,
  enqueueCodeWorkerPatchReview,
  createDelegatedWorkSessionFromSubagentSession,
  createOmegaCodeReviewReceipt,
  createOmegaMergeReconciliationReceipt,
  createOmegaRestCycleConsolidation,
  isOmegaWorkerPatchCapture,
  isDelegatedWorkSession,
  isOmegaCodeReviewReceipt,
  isOmegaMergeReconciliationReceipt,
  isOmegaRestCycleConsolidation,
  isOmegaWorktreeScopeHandoffEval,
  openCodeWorkerPatchReleaseGate,
  omegaDelegatedWorkArtifactRecordToJson,
  recordCodeWorkerPatchConsolidation,
  recordCodeWorkerPatchMerge,
  recordCodeWorkerPatchReviewOutcome,
  rejectCodeWorkerPatchReleaseGate,
  type AgentEndpointKind,
  type CodeReviewFindingSeverity,
  type CodeReviewReceiptStatus,
  type CodeReviewRisk,
  type DelegatedWorkCommandStatus, type DelegatedWorkSession,
  type JsonObject,
  type JsonValue,
  type MergeReconciliationStatus,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type OmegaCodeWorkerPatchReleaseGate,
  type RestCycleConsolidationStatus
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";

export interface DelegatedWorkReceiptCommandDeps {
  readonly normalizeServerUrl: (value: string) => string;
  readonly serverAuthFromArgs: (args: string[]) => DelegatedWorkServerAuth;
  readonly postServerJson: (serverUrl: string, pathname: string, body: JsonObject, auth: DelegatedWorkServerAuth) => Promise<JsonObject>;
  readonly getRemoteDelegatedWorkArtifactRecord: (serverUrl: string, auth: DelegatedWorkServerAuth, recordId: string) => Promise<OmegaDelegatedWorkArtifactRecord | undefined>;
  readonly saveRemoteDelegatedWorkArtifactRecord: (serverUrl: string, auth: DelegatedWorkServerAuth, body: JsonObject) => Promise<OmegaDelegatedWorkArtifactRecord>;
  readonly remoteDelegatedWorkArtifactRecordFromResponse: (response: JsonObject, pathname: string) => OmegaDelegatedWorkArtifactRecord;
  readonly printDelegatedWorkRecord: (input: {
    readonly storePath: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
  readonly printDelegatedWorkRemoteRecord: (input: {
    readonly serverUrl: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
}

interface DelegatedWorkServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

const FROM_SUBAGENT_VALUE_FLAGS = [
  "--store",
  "--delegated-work-store",
  "--subagent-session-store",
  "--session-store",
  "--session-id",
  "--subagent-session-id",
  "--record-id",
  "--id",
  "--plan-id",
  "--work-item-id",
  "--context-lease-id",
  "--worktree-lease-id",
  "--artifact-ref",
  "--proof-ref",
  "--proof-receipt-ref",
  "--evidence-ref",
  "--source",
  "--tag",
  "--created-at",
  "--metadata-json",
  "--record-metadata-json"
] as const;

const REVIEW_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--session-record-id",
  "--delegated-work-record-id",
  "--record",
  "--review-record-id",
  "--record-id",
  "--id",
  "--receipt-id",
  "--reviewed-at",
  "--created-at",
  "--reviewer-id",
  "--reviewer",
  "--reviewer-name",
  "--reviewer-kind",
  "--status",
  "--risk",
  "--finding",
  "--finding-ref",
  "--patch-ref",
  "--artifact-ref",
  "--worktree-scope-handoff-eval-record-id",
  "--worktree-scope-handoff-eval-record",
  "--scope-handoff-eval-record-id",
  "--scope-handoff-eval-record",
  "--handoff-scope-eval-record-id",
  "--handoff-scope-eval-record",
  "--proof-ref",
  "--proof-receipt-ref",
  "--required-change",
  "--review-command",
  "--review-command-status",
  "--review-command-artifact-ref", "--command-timeout-ms", "--cwd", "--run-commands",
  "--evidence-ref",
  "--summary",
  "--source",
  "--tag",
  "--metadata-json",
  "--record-metadata-json"
] as const;

const MERGE_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--session-record-id",
  "--session-record",
  "--review-record-id",
  "--review-record",
  "--merge-record-id",
  "--record-id",
  "--id",
  "--receipt-id",
  "--reconciled-at",
  "--created-at",
  "--integrator-id",
  "--integrator",
  "--integrator-name",
  "--integrator-kind",
  "--status",
  "--accepted-artifact-ref",
  "--rejected-artifact-ref",
  "--rewritten-artifact-ref",
  "--patch-ref",
  "--accepted-patch-ref",
  "--rejected-patch-ref",
  "--rewritten-patch-ref",
  "--worktree-scope-handoff-eval-record-id",
  "--worktree-scope-handoff-eval-record",
  "--scope-handoff-eval-record-id",
  "--scope-handoff-eval-record",
  "--handoff-scope-eval-record-id",
  "--handoff-scope-eval-record",
  "--proof-ref",
  "--proof-receipt-ref",
  "--merge-command",
  "--merge-command-status",
  "--merge-command-artifact-ref", "--command-timeout-ms", "--cwd", "--run-commands",
  "--rollback-ref",
  "--follow-up-work-item-id",
  "--evidence-ref",
  "--summary",
  "--source",
  "--tag",
  "--metadata-json",
  "--record-metadata-json"
] as const;

const REST_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--session-record-id",
  "--session-record",
  "--review-record-id",
  "--review-record",
  "--merge-record-id",
  "--merge-record",
  "--rest-record-id",
  "--consolidation-record-id",
  "--record-id",
  "--id",
  "--receipt-id",
  "--consolidated-at",
  "--created-at",
  "--status",
  "--archived-transcript-ref",
  "--discovery-ref",
  "--learning-artifact-ref",
  "--memory-ref",
  "--context-pack-ref",
  "--retired-tactic-ref",
  "--next-work-item-id",
  "--evidence-ref",
  "--summary",
  "--source",
  "--tag",
  "--metadata-json",
  "--record-metadata-json"
] as const;

const PATCH_RELEASE_GATE_VALUE_FLAGS = [
  "--store",
  "--delegated-work-store",
  "--patch-record-id",
  "--patch-record",
  "--review-record-id",
  "--review-record",
  "--merge-record-id",
  "--merge-record",
  "--rest-record-id",
  "--rest-record",
  "--consolidation-record-id",
  "--record-id",
  "--id",
  "--gate-id",
  "--opened-at",
  "--created-at",
  "--actor-ref",
  "--evidence-ref",
  "--source",
  "--tag",
  "--metadata-json",
  "--record-metadata-json"
] as const;

export async function delegatedWorkReviewCommand(
  args: string[],
  deps: DelegatedWorkReceiptCommandDeps
): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkReviewRemote(args, remoteServerUrl, deps);
  }
  const storePath = delegatedWorkStorePath(args);
  const sessionRecordId = valueAfter(args, "--session-record-id") ??
    valueAfter(args, "--delegated-work-record-id") ??
    valueAfter(args, "--record") ??
    firstPositionalArg(args, REVIEW_VALUE_FLAGS);
  if (sessionRecordId === undefined) {
    throw new Error("Usage: omega delegated-work review <sessionRecordId> [--store .omega/delegated-work.json] [--status approved|changes-requested|rejected|needs-review] [--review-command cmd [--review-command-status passed|failed|not-run]] [--json]\n--review-command runs in the worker's sandbox when allowlisted (git apply|merge|diff|status with only their listed options, or the declared test command); a --review-command-status is recorded as stated, not run; --no-run-commands records without running.");
  }
  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const sessionRecord = await store.get(sessionRecordId);
    if (sessionRecord === undefined) {
      throw new Error(`Delegated-work session record not found: ${sessionRecordId}`);
    }
    if (!isDelegatedWorkSession(sessionRecord.artifact)) {
      throw new Error(`Delegated-work record ${sessionRecordId} is ${sessionRecord.kind}; expected delegated_work_session.`);
    }
    const worktreeScopeHandoffEvalGate = await requirePassingWorktreeScopeHandoffEvalRecords(
      args,
      (recordId) => store.get(recordId),
      "review"
    );
    const reviewedAt = valueAfter(args, "--reviewed-at") ?? valueAfter(args, "--created-at");
    const reviewRecordId = valueAfter(args, "--review-record-id") ?? valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
    const receiptId = valueAfter(args, "--receipt-id");
    const summary = valueAfter(args, "--summary");
    const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer") ?? "agent:reviewer";
    const reviewerName = valueAfter(args, "--reviewer-name");
    const reviewerKind = reviewerKindFromCli(valueAfter(args, "--reviewer-kind"));
    const metadata = jsonObjectArg(args, "--metadata-json");
    const recordMetadata = jsonObjectArg(args, "--record-metadata-json");
    const findings = reviewFindingsFromArgs(args);
    const requiredChanges = uniqueCliStrings([
      ...valuesAfter(args, "--required-change"),
      ...findings
        .filter((finding) => finding.severity === "blocking")
        .map((finding) => finding.summary)
    ]);
    const receipt = createOmegaCodeReviewReceipt({
      session: sessionRecord.artifact,
      ...(receiptId !== undefined ? { receiptId } : {}),
      ...(reviewedAt !== undefined ? { reviewedAt } : {}),
      reviewer: {
        id: reviewerId,
        kind: reviewerKind,
        ...(reviewerName !== undefined ? { name: reviewerName } : {})
      },
      ...(valueAfter(args, "--status") !== undefined ? { status: codeReviewStatusFromCli(valueAfter(args, "--status")!) } : {}),
      ...(valueAfter(args, "--risk") !== undefined ? { risk: codeReviewRiskFromCli(valueAfter(args, "--risk")!) } : {}),
      findings,
      patchRefs: valuesAfter(args, "--patch-ref"),
      artifactRefs: uniqueCliStrings([
        ...valuesAfter(args, "--artifact-ref"),
        ...worktreeScopeHandoffEvalGate.recordRefs,
        `omega://delegated-work-artifact-records/${sessionRecord.id}`
      ]),
      proofReceiptRefs: uniqueCliStrings([
        ...valuesAfter(args, "--proof-ref"),
        ...valuesAfter(args, "--proof-receipt-ref")
      ]),
      requiredChanges,
      commands: await recordedCommandsFromArgs(args, "review", sessionRecord.artifact, codeReviewCommandStatusFromCli),
      evidenceRefs: uniqueCliStrings([
        ...valuesAfter(args, "--evidence-ref"),
        ...worktreeScopeHandoffEvalGate.recordRefs,
        `omega://delegated-work-artifact-records/${sessionRecord.id}`
      ]),
      ...(summary !== undefined ? { summary } : {}),
      metadata: {
        reviewedRecordId: sessionRecord.id,
        reviewedArtifactId: sessionRecord.artifactId,
        ...(worktreeScopeHandoffEvalGate.recordIds.length > 0
          ? { worktreeScopeHandoffEvalRecordIds: [...worktreeScopeHandoffEvalGate.recordIds] }
          : {}),
        ...(metadata ?? {})
      }
    });
    const reviewRecord = await store.save({
      ...(reviewRecordId !== undefined ? { id: reviewRecordId } : {}),
      artifact: receipt,
      source: valueAfter(args, "--source") ?? "code-review",
      tags: uniqueCliStrings(["review", ...valuesAfter(args, "--tag")]),
      ...(reviewedAt !== undefined ? { createdAt: reviewedAt } : {}),
      ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
    });
    deps.printDelegatedWorkRecord({ storePath, record: reviewRecord, json: hasFlag(args, "--json") });
    return hasFlag(args, "--check") && receipt.status !== "approved" ? 1 : 0;
  });
}

export async function delegatedWorkMergeCommand(
  args: string[],
  deps: DelegatedWorkReceiptCommandDeps
): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkMergeRemote(args, remoteServerUrl, deps);
  }
  const storePath = delegatedWorkStorePath(args);
  const positionalSessionRecordId = firstPositionalArg(args, MERGE_VALUE_FLAGS);
  const sessionRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--session-record-id"),
    ...valuesAfter(args, "--session-record"),
    ...(positionalSessionRecordId !== undefined ? [positionalSessionRecordId] : [])
  ]);
  const reviewRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--review-record-id"),
    ...valuesAfter(args, "--review-record")
  ]);
  if (sessionRecordIds.length === 0 && reviewRecordIds.length === 0) {
    throw new Error("Usage: omega delegated-work merge <sessionRecordId> --review-record-id <reviewRecordId> [--store .omega/delegated-work.json] [--merge-command cmd [--merge-command-status passed|failed|not-run]] [--json]\n--merge-command runs in the worker's sandbox when allowlisted (git apply|merge|diff|status with only their listed options, or the declared test command); a --merge-command-status is recorded as stated, not run; --no-run-commands records without running.");
  }

  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const sessions = [];
    const reviews = [];
    for (const recordId of sessionRecordIds) {
      const record = await store.get(recordId);
      if (record === undefined) {
        throw new Error(`Delegated-work session record not found: ${recordId}`);
      }
      if (!isDelegatedWorkSession(record.artifact)) {
        throw new Error(`Delegated-work record ${recordId} is ${record.kind}; expected delegated_work_session.`);
      }
      sessions.push(record.artifact);
    }
    for (const recordId of reviewRecordIds) {
      const record = await store.get(recordId);
      if (record === undefined) {
        throw new Error(`Delegated-work review record not found: ${recordId}`);
      }
      if (!isOmegaCodeReviewReceipt(record.artifact)) {
        throw new Error(`Delegated-work record ${recordId} is ${record.kind}; expected code_review_receipt.`);
      }
      reviews.push(record.artifact);
    }
    const worktreeScopeHandoffEvalGate = await requirePassingWorktreeScopeHandoffEvalRecords(
      args,
      (recordId) => store.get(recordId),
      "merge"
    );

    const explicitAcceptedArtifactRefs = valuesAfter(args, "--accepted-artifact-ref");
    const rejectedArtifactRefs = valuesAfter(args, "--rejected-artifact-ref");
    const rewrittenArtifactRefs = valuesAfter(args, "--rewritten-artifact-ref");
    const acceptedPatchRefs = uniqueCliStrings([
      ...valuesAfter(args, "--accepted-patch-ref"),
      ...valuesAfter(args, "--patch-ref")
    ]);
    const rejectedPatchRefs = valuesAfter(args, "--rejected-patch-ref");
    const rewrittenPatchRefs = valuesAfter(args, "--rewritten-patch-ref");
    const defaultAcceptedRefs = explicitAcceptedArtifactRefs.length === 0 &&
      rejectedArtifactRefs.length === 0 &&
      rewrittenArtifactRefs.length === 0
      ? sessionRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`)
      : [];
    const reconciledAt = valueAfter(args, "--reconciled-at") ?? valueAfter(args, "--created-at");
    const mergeRecordId = valueAfter(args, "--merge-record-id") ?? valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
    const receiptId = valueAfter(args, "--receipt-id");
    const summary = valueAfter(args, "--summary");
    const integratorId = valueAfter(args, "--integrator-id") ?? valueAfter(args, "--integrator") ?? "agent:integrator";
    const integratorName = valueAfter(args, "--integrator-name");
    const integratorKind = reviewerKindFromCli(valueAfter(args, "--integrator-kind"));
    const metadata = jsonObjectArg(args, "--metadata-json");
    const recordMetadata = jsonObjectArg(args, "--record-metadata-json");
    const receipt = createOmegaMergeReconciliationReceipt({
      ...(receiptId !== undefined ? { receiptId } : {}),
      ...(reconciledAt !== undefined ? { reconciledAt } : {}),
      integrator: {
        id: integratorId,
        kind: integratorKind,
        ...(integratorName !== undefined ? { name: integratorName } : {})
      },
      ...(valueAfter(args, "--status") !== undefined ? { status: mergeStatusFromCli(valueAfter(args, "--status")!) } : {}),
      sessions,
      reviews,
      acceptedArtifactRefs: uniqueCliStrings([...explicitAcceptedArtifactRefs, ...defaultAcceptedRefs]),
      rejectedArtifactRefs,
      rewrittenArtifactRefs,
      ...(acceptedPatchRefs.length > 0 ? { acceptedPatchRefs } : {}),
      ...(rejectedPatchRefs.length > 0 ? { rejectedPatchRefs } : {}),
      ...(rewrittenPatchRefs.length > 0 ? { rewrittenPatchRefs } : {}),
      proofReceiptRefs: uniqueCliStrings([
        ...valuesAfter(args, "--proof-ref"),
        ...valuesAfter(args, "--proof-receipt-ref")
      ]),
      commands: await recordedCommandsFromArgs(args, "merge", sessions[0], codeReviewCommandStatusFromCli),
      rollbackRefs: valuesAfter(args, "--rollback-ref"),
      followUpWorkItemIds: valuesAfter(args, "--follow-up-work-item-id"),
      evidenceRefs: uniqueCliStrings([
        ...valuesAfter(args, "--evidence-ref"),
        ...worktreeScopeHandoffEvalGate.recordRefs,
        ...sessionRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`),
        ...reviewRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`)
      ]),
      ...(summary !== undefined ? { summary } : {}),
      metadata: {
        sessionRecordIds,
        reviewRecordIds,
        ...(worktreeScopeHandoffEvalGate.recordIds.length > 0
          ? { worktreeScopeHandoffEvalRecordIds: [...worktreeScopeHandoffEvalGate.recordIds] }
          : {}),
        ...(metadata ?? {})
      }
    });
    const mergeRecord = await store.save({
      ...(mergeRecordId !== undefined ? { id: mergeRecordId } : {}),
      artifact: receipt,
      source: valueAfter(args, "--source") ?? "merge-reconciliation",
      tags: uniqueCliStrings(["merge", ...valuesAfter(args, "--tag")]),
      ...(reconciledAt !== undefined ? { createdAt: reconciledAt } : {}),
      ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
    });
    deps.printDelegatedWorkRecord({ storePath, record: mergeRecord, json: hasFlag(args, "--json") });
    return hasFlag(args, "--check") && (receipt.status === "blocked" || receipt.status === "rejected") ? 1 : 0;
  });
}

async function delegatedWorkReviewRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkReceiptCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const auth = deps.serverAuthFromArgs(args);
  const sessionRecordId = valueAfter(args, "--session-record-id") ??
    valueAfter(args, "--delegated-work-record-id") ??
    valueAfter(args, "--record") ??
    firstPositionalArg(args, REVIEW_VALUE_FLAGS);
  if (sessionRecordId === undefined) {
    throw new Error("Usage: omega delegated-work review <sessionRecordId> --server http://127.0.0.1:8787 [--status approved|changes-requested|rejected|needs-review] [--review-command cmd [--review-command-status passed|failed|not-run]] [--json]\nWith --server nothing runs locally: --review-command is recorded with the status you give (not_run when none).");
  }
  await requirePassingWorktreeScopeHandoffEvalRecords(
    args,
    (recordId) => deps.getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, recordId),
    "review"
  );
  const pathname = `/delegated-work-artifacts/${pathSegment(sessionRecordId)}/review`;
  const response = await deps.postServerJson(
    serverUrl,
    pathname,
    delegatedWorkReviewRemoteBody(args),
    auth
  );
  const record = deps.remoteDelegatedWorkArtifactRecordFromResponse(response, pathname);
  deps.printDelegatedWorkRemoteRecord({ serverUrl, record, json: hasFlag(args, "--json") });
  return hasFlag(args, "--check") && record.status !== "approved" ? 1 : 0;
}

async function delegatedWorkMergeRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkReceiptCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const auth = deps.serverAuthFromArgs(args);
  const positionalSessionRecordId = firstPositionalArg(args, MERGE_VALUE_FLAGS);
  const sessionRecordId = valueAfter(args, "--session-record-id") ??
    valueAfter(args, "--session-record") ??
    positionalSessionRecordId;
  if (sessionRecordId === undefined) {
    throw new Error("Usage: omega delegated-work merge <sessionRecordId> --review-record-id <reviewRecordId> --server http://127.0.0.1:8787 [--merge-command cmd [--merge-command-status passed|failed|not-run]] [--json]\nWith --server nothing runs locally: --merge-command is recorded with the status you give (not_run when none).");
  }
  await requirePassingWorktreeScopeHandoffEvalRecords(
    args,
    (recordId) => deps.getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, recordId),
    "merge"
  );
  const pathname = `/delegated-work-artifacts/${pathSegment(sessionRecordId)}/merge`;
  const response = await deps.postServerJson(
    serverUrl,
    pathname,
    delegatedWorkMergeRemoteBody(args),
    auth
  );
  const record = deps.remoteDelegatedWorkArtifactRecordFromResponse(response, pathname);
  deps.printDelegatedWorkRemoteRecord({ serverUrl, record, json: hasFlag(args, "--json") });
  return hasFlag(args, "--check") && (record.status === "blocked" || record.status === "rejected") ? 1 : 0;
}

export async function delegatedWorkRestCommand(
  args: string[],
  deps: DelegatedWorkReceiptCommandDeps
): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkRestRemote(args, remoteServerUrl, deps);
  }
  const storePath = delegatedWorkStorePath(args);
  const positionalRecordId = firstPositionalArg(args, REST_VALUE_FLAGS);
  const sessionRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--session-record-id"),
    ...valuesAfter(args, "--session-record")
  ]);
  const reviewRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--review-record-id"),
    ...valuesAfter(args, "--review-record")
  ]);
  const mergeRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--merge-record-id"),
    ...valuesAfter(args, "--merge-record"),
    ...(positionalRecordId !== undefined ? [positionalRecordId] : [])
  ]);
  if (sessionRecordIds.length === 0 && reviewRecordIds.length === 0 && mergeRecordIds.length === 0) {
    throw new Error("Usage: omega delegated-work rest <mergeRecordId> [--session-record-id id] [--review-record-id id] [--store .omega/delegated-work.json] [--json]");
  }

  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const sessions = [];
    const reviews = [];
    const merges = [];
    for (const recordId of sessionRecordIds) {
      const record = await store.get(recordId);
      if (record === undefined) {
        throw new Error(`Delegated-work session record not found: ${recordId}`);
      }
      if (!isDelegatedWorkSession(record.artifact)) {
        throw new Error(`Delegated-work record ${recordId} is ${record.kind}; expected delegated_work_session.`);
      }
      sessions.push(record.artifact);
    }
    for (const recordId of reviewRecordIds) {
      const record = await store.get(recordId);
      if (record === undefined) {
        throw new Error(`Delegated-work review record not found: ${recordId}`);
      }
      if (!isOmegaCodeReviewReceipt(record.artifact)) {
        throw new Error(`Delegated-work record ${recordId} is ${record.kind}; expected code_review_receipt.`);
      }
      reviews.push(record.artifact);
    }
    for (const recordId of mergeRecordIds) {
      const record = await store.get(recordId);
      if (record === undefined) {
        throw new Error(`Delegated-work merge record not found: ${recordId}`);
      }
      if (!isOmegaMergeReconciliationReceipt(record.artifact)) {
        throw new Error(`Delegated-work record ${recordId} is ${record.kind}; expected merge_reconciliation_receipt.`);
      }
      merges.push(record.artifact);
    }

    const consolidatedAt = valueAfter(args, "--consolidated-at") ?? valueAfter(args, "--created-at");
    const restRecordId = valueAfter(args, "--rest-record-id") ?? valueAfter(args, "--consolidation-record-id") ?? valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
    const receiptId = valueAfter(args, "--receipt-id");
    const summary = valueAfter(args, "--summary");
    const metadata = jsonObjectArg(args, "--metadata-json");
    const recordMetadata = jsonObjectArg(args, "--record-metadata-json");
    const archivedTranscriptRefs = valuesAfter(args, "--archived-transcript-ref");
    const discoveryRefs = valuesAfter(args, "--discovery-ref");
    const learningArtifactRefs = valuesAfter(args, "--learning-artifact-ref");
    const memoryRefs = valuesAfter(args, "--memory-ref");
    const contextPackRefs = valuesAfter(args, "--context-pack-ref");
    const retiredTacticRefs = valuesAfter(args, "--retired-tactic-ref");
    const nextWorkItemIds = valuesAfter(args, "--next-work-item-id");
    const receipt = createOmegaRestCycleConsolidation({
      ...(receiptId !== undefined ? { receiptId } : {}),
      ...(consolidatedAt !== undefined ? { consolidatedAt } : {}),
      ...(valueAfter(args, "--status") !== undefined ? { status: restStatusFromCli(valueAfter(args, "--status")!) } : {}),
      sessions,
      reviews,
      merges,
      ...(archivedTranscriptRefs.length > 0 ? { archivedTranscriptRefs } : {}),
      ...(discoveryRefs.length > 0 ? { discoveryRefs } : {}),
      ...(learningArtifactRefs.length > 0 ? { learningArtifactRefs } : {}),
      ...(memoryRefs.length > 0 ? { memoryRefs } : {}),
      ...(contextPackRefs.length > 0 ? { contextPackRefs } : {}),
      ...(retiredTacticRefs.length > 0 ? { retiredTacticRefs } : {}),
      ...(nextWorkItemIds.length > 0 ? { nextWorkItemIds } : {}),
      evidenceRefs: uniqueCliStrings([
        ...valuesAfter(args, "--evidence-ref"),
        ...sessionRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`),
        ...reviewRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`),
        ...mergeRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`)
      ]),
      ...(summary !== undefined ? { summary } : {}),
      metadata: {
        sessionRecordIds,
        reviewRecordIds,
        mergeRecordIds,
        ...(metadata ?? {})
      }
    });
    const restRecord = await store.save({
      ...(restRecordId !== undefined ? { id: restRecordId } : {}),
      artifact: receipt,
      source: valueAfter(args, "--source") ?? "rest-cycle",
      tags: uniqueCliStrings(["rest", ...valuesAfter(args, "--tag")]),
      ...(consolidatedAt !== undefined ? { createdAt: consolidatedAt } : {}),
      ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
    });
    deps.printDelegatedWorkRecord({ storePath, record: restRecord, json: hasFlag(args, "--json") });
    return hasFlag(args, "--check") && receipt.status !== "ready" ? 1 : 0;
  });
}

export async function delegatedWorkPatchReleaseGateCommand(
  args: string[],
  deps: DelegatedWorkReceiptCommandDeps
): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    const serverUrl = deps.normalizeServerUrl(remoteServerUrl);
    const auth = deps.serverAuthFromArgs(args);
    return delegatedWorkPatchReleaseGateWithRecordAccess(args, {
      getRecord: (recordId) => deps.getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, recordId),
      saveRecord: (recordInput) => deps.saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth, cleanJsonObject(recordInput as unknown as Record<string, unknown>)),
      printRecord: (record, json) => deps.printDelegatedWorkRemoteRecord({ serverUrl, record, json })
    });
  }
  const storePath = delegatedWorkStorePath(args);
  return withDelegatedWorkArtifactStore(storePath, (store) =>
    delegatedWorkPatchReleaseGateWithRecordAccess(args, {
      getRecord: (recordId) => store.get(recordId),
      saveRecord: (recordInput) => store.save(recordInput),
      printRecord: (record, json) => deps.printDelegatedWorkRecord({ storePath, record, json })
    })
  );
}

async function delegatedWorkPatchReleaseGateWithRecordAccess(
  args: string[],
  access: {
    readonly getRecord: (recordId: string) => Promise<OmegaDelegatedWorkArtifactRecord | undefined>;
    readonly saveRecord: (input: OmegaDelegatedWorkArtifactRecordCreateInput) => Promise<OmegaDelegatedWorkArtifactRecord>;
    readonly printRecord: (record: OmegaDelegatedWorkArtifactRecord, json: boolean) => void;
  }
): Promise<number> {
  const positionalPatchRecordId = firstPositionalArg(args, PATCH_RELEASE_GATE_VALUE_FLAGS);
  const patchRecordId = valueAfter(args, "--patch-record-id") ??
    valueAfter(args, "--patch-record") ??
    positionalPatchRecordId;
  if (patchRecordId === undefined) {
    throw new Error("Usage: omega delegated-work patch-release-gate <patchRecordId> [--review-record-id id] [--merge-record-id id] [--rest-record-id id] [--store .omega/delegated-work.json|--server http://127.0.0.1:8787] [--check] [--json]");
  }

  const patchRecord = await access.getRecord(patchRecordId);
  if (patchRecord === undefined) {
    throw new Error(`Delegated-work patch record not found: ${patchRecordId}`);
  }
  if (!isOmegaWorkerPatchCapture(patchRecord.artifact)) {
    throw new Error(`Delegated-work record ${patchRecordId} is ${patchRecord.kind}; expected worker_patch_capture.`);
  }

  const reviewRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--review-record-id"),
    ...valuesAfter(args, "--review-record")
  ]);
  const mergeRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--merge-record-id"),
    ...valuesAfter(args, "--merge-record")
  ]);
  const restRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--rest-record-id"),
    ...valuesAfter(args, "--rest-record"),
    ...valuesAfter(args, "--consolidation-record-id")
  ]);
  const metadata = jsonObjectArg(args, "--metadata-json");
  const openedAt = valueAfter(args, "--opened-at") ?? valueAfter(args, "--created-at");
  const gateId = valueAfter(args, "--gate-id");
  const actorRef = valueAfter(args, "--actor-ref");
  const actor = actorRef !== undefined ? { actorRef } : {};
  const evidenceRefs = uniqueCliStrings([
    ...valuesAfter(args, "--evidence-ref"),
    `omega://delegated-work-artifact-records/${patchRecord.id}`
  ]);
  let gate: OmegaCodeWorkerPatchReleaseGate = openCodeWorkerPatchReleaseGate({
    ...(gateId !== undefined ? { gateId } : {}),
    ...(openedAt !== undefined ? { openedAt } : {}),
    patch: patchRecord.artifact,
    policy: {
      reviewRequired: !hasFlag(args, "--no-review-required"),
      mergeRequired: !hasFlag(args, "--no-merge-required"),
      restCycleRequired: !hasFlag(args, "--no-rest-cycle-required")
    },
    evidenceRefs,
    metadata: {
      patchRecordId: patchRecord.id,
      patchRecordRef: `omega://delegated-work-artifact-records/${patchRecord.id}`,
      ...(metadata ?? {})
    }
  });

  for (const reviewRecordId of reviewRecordIds) {
    if (gate.stage === "rejected") {
      break;
    }
    const reviewRecord = await access.getRecord(reviewRecordId);
    if (reviewRecord === undefined) {
      throw new Error(`Delegated-work review record not found: ${reviewRecordId}`);
    }
    if (!isOmegaCodeReviewReceipt(reviewRecord.artifact)) {
      throw new Error(`Delegated-work record ${reviewRecordId} is ${reviewRecord.kind}; expected code_review_receipt.`);
    }
    if (gate.stage === "captured") {
      gate = enqueueCodeWorkerPatchReview(gate, {
        at: reviewRecord.artifact.reviewedAt,
        ...actor,
        evidenceRefs: [`omega://delegated-work-artifact-records/${reviewRecord.id}`]
      });
    }
    gate = recordCodeWorkerPatchReviewOutcome(gate, {
      at: reviewRecord.artifact.reviewedAt,
      approved: reviewRecord.artifact.status === "approved",
      ...actor,
      receiptRef: `omega://delegated-work-artifact-records/${reviewRecord.id}`,
      note: reviewRecord.artifact.summary,
      evidenceRefs: [`omega://delegated-work-artifact-records/${reviewRecord.id}`]
    });
  }

  if (gate.stage !== "rejected") {
    for (const mergeRecordId of mergeRecordIds) {
      const mergeRecord = await access.getRecord(mergeRecordId);
      if (mergeRecord === undefined) {
        throw new Error(`Delegated-work merge record not found: ${mergeRecordId}`);
      }
      if (!isOmegaMergeReconciliationReceipt(mergeRecord.artifact)) {
        throw new Error(`Delegated-work record ${mergeRecordId} is ${mergeRecord.kind}; expected merge_reconciliation_receipt.`);
      }
      if (mergeRecord.artifact.status !== "merged") {
        gate = rejectCodeWorkerPatchReleaseGate(gate, {
          at: mergeRecord.artifact.reconciledAt,
          ...actor,
          receiptRef: `omega://delegated-work-artifact-records/${mergeRecord.id}`,
          note: mergeRecord.artifact.summary,
          blockedReason: `Merge reconciliation status is ${mergeRecord.artifact.status}.`,
          evidenceRefs: [`omega://delegated-work-artifact-records/${mergeRecord.id}`]
        });
        break;
      }
      if (gate.stage === "captured" || gate.stage === "reviewed") {
        gate = enqueueCodeWorkerPatchMerge(gate, {
          at: mergeRecord.artifact.reconciledAt,
          ...actor,
          evidenceRefs: [`omega://delegated-work-artifact-records/${mergeRecord.id}`]
        });
      }
      gate = recordCodeWorkerPatchMerge(gate, {
        at: mergeRecord.artifact.reconciledAt,
        ...actor,
        receiptRef: `omega://delegated-work-artifact-records/${mergeRecord.id}`,
        evidenceRefs: [`omega://delegated-work-artifact-records/${mergeRecord.id}`]
      });
    }
  }

  if (gate.stage !== "rejected") {
    for (const restRecordId of restRecordIds) {
      const restRecord = await access.getRecord(restRecordId);
      if (restRecord === undefined) {
        throw new Error(`Delegated-work rest-cycle record not found: ${restRecordId}`);
      }
      if (!isOmegaRestCycleConsolidation(restRecord.artifact)) {
        throw new Error(`Delegated-work record ${restRecordId} is ${restRecord.kind}; expected rest_cycle_consolidation.`);
      }
      if (restRecord.artifact.status !== "ready") {
        gate = rejectCodeWorkerPatchReleaseGate(gate, {
          at: restRecord.artifact.consolidatedAt,
          ...actor,
          receiptRef: `omega://delegated-work-artifact-records/${restRecord.id}`,
          note: restRecord.artifact.summary,
          blockedReason: `Rest-cycle consolidation status is ${restRecord.artifact.status}.`,
          evidenceRefs: [`omega://delegated-work-artifact-records/${restRecord.id}`]
        });
        break;
      }
      gate = recordCodeWorkerPatchConsolidation(gate, {
        at: restRecord.artifact.consolidatedAt,
        ...actor,
        receiptRef: `omega://delegated-work-artifact-records/${restRecord.id}`,
        evidenceRefs: [`omega://delegated-work-artifact-records/${restRecord.id}`]
      });
    }
  }

  const recordId = valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
  const recordMetadata = jsonObjectArg(args, "--record-metadata-json");
  const record = await access.saveRecord({
    ...(recordId !== undefined ? { id: recordId } : {}),
    artifact: gate,
    source: valueAfter(args, "--source") ?? "patch-release-gate",
    tags: uniqueCliStrings(["patch-release-gate", ...valuesAfter(args, "--tag")]),
    ...(openedAt !== undefined ? { createdAt: openedAt } : {}),
    ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
  });
  access.printRecord(record, hasFlag(args, "--json"));
  return hasFlag(args, "--check") && gate.stage !== "consolidated" ? 1 : 0;
}

async function delegatedWorkRestRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkReceiptCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const positionalRecordId = firstPositionalArg(args, REST_VALUE_FLAGS);
  const mergeRecordId = valueAfter(args, "--merge-record-id") ??
    valueAfter(args, "--merge-record") ??
    positionalRecordId;
  if (mergeRecordId === undefined) {
    throw new Error("Usage: omega delegated-work rest <mergeRecordId> --server http://127.0.0.1:8787 [--session-record-id id] [--review-record-id id] [--json]");
  }
  const pathname = `/delegated-work-artifacts/${pathSegment(mergeRecordId)}/rest`;
  const response = await deps.postServerJson(
    serverUrl,
    pathname,
    delegatedWorkRestRemoteBody(args),
    deps.serverAuthFromArgs(args)
  );
  const record = deps.remoteDelegatedWorkArtifactRecordFromResponse(response, pathname);
  deps.printDelegatedWorkRemoteRecord({ serverUrl, record, json: hasFlag(args, "--json") });
  return hasFlag(args, "--check") && record.status !== "ready" ? 1 : 0;
}

export async function delegatedWorkFromSubagentCommand(
  args: string[],
  deps: DelegatedWorkReceiptCommandDeps
): Promise<number> {
  const sessionId = valueAfter(args, "--session-id") ??
    valueAfter(args, "--subagent-session-id") ??
    firstPositionalArg(args, FROM_SUBAGENT_VALUE_FLAGS);
  if (sessionId === undefined) {
    throw new Error("Usage: omega delegated-work from-subagent <sessionId> [--subagent-session-store .omega/subagent-sessions.json] [--store .omega/delegated-work.json] [--json]");
  }
  const subagentSessionStorePath = valueAfter(args, "--subagent-session-store") ??
    valueAfter(args, "--session-store") ??
    ".omega/subagent-sessions.json";
  const subagentStore = new FileSubagentSessionStore(subagentSessionStorePath);
  const session = await subagentStore.get(sessionId);
  if (session === undefined) {
    throw new Error(`Unknown subagent session: ${sessionId}`);
  }
  const artifact = createDelegatedWorkSessionFromSubagentSession(session, fromSubagentOptions(args));
  const storePath = delegatedWorkStorePath(args);
  const recordId = valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
  const createdAt = valueAfter(args, "--created-at");
  const recordMetadata = jsonObjectArg(args, "--record-metadata-json");
  const record = await withDelegatedWorkArtifactStore(storePath, (store) => store.save({
    ...(recordId !== undefined ? { id: recordId } : {}),
    artifact,
    source: valueAfter(args, "--source") ?? "subagent-session",
    tags: valuesAfter(args, "--tag"),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
  }));
  if (hasFlag(args, "--json")) {
    writeJson({
      storePath,
      subagentSessionStorePath,
      record: omegaDelegatedWorkArtifactRecordToJson(record)
    });
  } else {
    deps.printDelegatedWorkRecord({ storePath, record, json: false });
  }
  return 0;
}

function fromSubagentOptions(
  args: string[]
): NonNullable<Parameters<typeof createDelegatedWorkSessionFromSubagentSession>[1]> {
  const planId = valueAfter(args, "--plan-id");
  const workItemId = valueAfter(args, "--work-item-id");
  const contextLeaseIds = valuesAfter(args, "--context-lease-id");
  const worktreeLeaseIds = valuesAfter(args, "--worktree-lease-id");
  const artifactRefs = valuesAfter(args, "--artifact-ref");
  const proofReceiptRefs = uniqueCliStrings([
    ...valuesAfter(args, "--proof-ref"),
    ...valuesAfter(args, "--proof-receipt-ref")
  ]);
  const evidenceRefs = valuesAfter(args, "--evidence-ref");
  const metadata = jsonObjectArg(args, "--metadata-json");
  return {
    ...(planId !== undefined ? { planId } : {}),
    ...(workItemId !== undefined ? { workItemId } : {}),
    ...(contextLeaseIds.length > 0 ? { contextLeaseIds } : {}),
    ...(worktreeLeaseIds.length > 0 ? { worktreeLeaseIds } : {}),
    ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
    ...(proofReceiptRefs.length > 0 ? { proofReceiptRefs } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function reviewFindingsFromArgs(args: string[]): Array<{
  readonly severity: CodeReviewFindingSeverity;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
}> {
  const evidenceRefs = valuesAfter(args, "--finding-ref");
  return valuesAfter(args, "--finding").map((value) => {
    const parsed = parseSeverityPrefixedText(value, ["info", "warning", "blocking"], "warning");
    return {
      severity: parsed.kind,
      summary: parsed.text,
      evidenceRefs
    };
  });
}

/**
 * `--review-command` values are RECORDED on the receipt, never executed. The Nth
 * `--review-command-status` belongs to the Nth command; a command with no stated status is
 * `not_run` (the same default core's `normalizeCommands` applies), never an unearned `passed`.
 */
function reviewCommandsFromArgs(args: string[]): Array<{
  readonly cmd: string;
  readonly status: DelegatedWorkCommandStatus;
  readonly artifactRefs: readonly string[];
}> {
  const statuses = valuesAfter(args, "--review-command-status").map(codeReviewCommandStatusFromCli);
  const artifactRefs = valuesAfter(args, "--review-command-artifact-ref");
  return valuesAfter(args, "--review-command").map((cmd, index) => ({
    cmd,
    status: statuses[index] ?? "not_run",
    artifactRefs
  }));
}

/** `--merge-command` values are recorded, never executed; an unstated status is `not_run` (see {@link reviewCommandsFromArgs}). */
function mergeCommandsFromArgs(args: string[]): Array<{
  readonly cmd: string;
  readonly status: DelegatedWorkCommandStatus;
  readonly artifactRefs: readonly string[];
}> {
  const statuses = valuesAfter(args, "--merge-command-status").map(codeReviewCommandStatusFromCli);
  const artifactRefs = valuesAfter(args, "--merge-command-artifact-ref");
  return valuesAfter(args, "--merge-command").map((cmd, index) => ({
    cmd,
    status: statuses[index] ?? "not_run",
    artifactRefs
  }));
}

async function requirePassingWorktreeScopeHandoffEvalRecords(
  args: readonly string[],
  getRecord: (recordId: string) => Promise<OmegaDelegatedWorkArtifactRecord | undefined>,
  surface: "review" | "merge"
): Promise<{ readonly recordIds: readonly string[]; readonly recordRefs: readonly string[] }> {
  const recordIds = worktreeScopeHandoffEvalRecordIdsFromArgs(args);
  if (recordIds.length === 0) {
    if (hasFlag(args, "--require-worktree-scope-handoff-eval")) {
      throw new Error(`Delegated-work ${surface} requires at least one passing worktree scope handoff eval record.`);
    }
    return { recordIds: [], recordRefs: [] };
  }
  for (const recordId of recordIds) {
    const record = await getRecord(recordId);
    if (record === undefined) {
      throw new Error(`Worktree scope handoff eval record not found for delegated-work ${surface}: ${recordId}`);
    }
    if (!isOmegaWorktreeScopeHandoffEval(record.artifact)) {
      throw new Error(`Delegated-work record ${recordId} is ${record.kind}; expected worktree_scope_handoff_eval.`);
    }
    if (record.artifact.status !== "passed") {
      throw new Error(`Worktree scope handoff eval ${recordId} is ${record.artifact.status}; delegated-work ${surface} requires a passing eval.`);
    }
  }
  return {
    recordIds,
    recordRefs: recordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`)
  };
}

function worktreeScopeHandoffEvalRecordIdsFromArgs(args: readonly string[]): string[] {
  return uniqueCliStrings([
    ...valuesAfter(args, "--worktree-scope-handoff-eval-record-id"),
    ...valuesAfter(args, "--worktree-scope-handoff-eval-record"),
    ...valuesAfter(args, "--scope-handoff-eval-record-id"),
    ...valuesAfter(args, "--scope-handoff-eval-record"),
    ...valuesAfter(args, "--handoff-scope-eval-record-id"),
    ...valuesAfter(args, "--handoff-scope-eval-record")
  ]);
}

function delegatedWorkReviewRemoteBody(args: string[]): JsonObject {
  const reviewedAt = valueAfter(args, "--reviewed-at") ?? valueAfter(args, "--created-at");
  const reviewRecordId = valueAfter(args, "--review-record-id") ?? valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
  const receiptId = valueAfter(args, "--receipt-id");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer");
  const reviewerName = valueAfter(args, "--reviewer-name");
  const reviewerKind = reviewerKindFromCli(valueAfter(args, "--reviewer-kind"));
  const status = valueAfter(args, "--status") !== undefined ? codeReviewStatusFromCli(valueAfter(args, "--status")!) : undefined;
  const risk = valueAfter(args, "--risk") !== undefined ? codeReviewRiskFromCli(valueAfter(args, "--risk")!) : undefined;
  return cleanJsonObject({
    ...(reviewRecordId !== undefined ? { reviewRecordId } : {}),
    ...(receiptId !== undefined ? { receiptId } : {}),
    ...(reviewedAt !== undefined ? { reviewedAt } : {}),
    ...(reviewerId !== undefined ? { reviewerId } : {}),
    ...(reviewerName !== undefined ? { reviewerName } : {}),
    reviewerKind,
    ...(status !== undefined ? { status } : {}),
    ...(risk !== undefined ? { risk } : {}),
    findings: reviewFindingsFromArgs(args),
    patchRefs: valuesAfter(args, "--patch-ref"),
    artifactRefs: valuesAfter(args, "--artifact-ref"),
    proofReceiptRefs: uniqueCliStrings([
      ...valuesAfter(args, "--proof-ref"),
      ...valuesAfter(args, "--proof-receipt-ref")
    ]),
    worktreeScopeHandoffEvalRecordIds: worktreeScopeHandoffEvalRecordIdsFromArgs(args),
    requireWorktreeScopeHandoffEval: hasFlag(args, "--require-worktree-scope-handoff-eval"),
    requiredChanges: valuesAfter(args, "--required-change"),
    reviewCommands: reviewCommandsFromArgs(args),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    ...(valueAfter(args, "--summary") !== undefined ? { summary: valueAfter(args, "--summary")! } : {}),
    ...(valueAfter(args, "--source") !== undefined ? { source: valueAfter(args, "--source")! } : {}),
    tags: valuesAfter(args, "--tag"),
    ...(jsonObjectArg(args, "--metadata-json") !== undefined ? { metadata: jsonObjectArg(args, "--metadata-json")! } : {}),
    ...(jsonObjectArg(args, "--record-metadata-json") !== undefined ? { recordMetadata: jsonObjectArg(args, "--record-metadata-json")! } : {})
  });
}

function delegatedWorkMergeRemoteBody(args: string[]): JsonObject {
  const reviewRecordIds = uniqueCliStrings([
    ...valuesAfter(args, "--review-record-id"),
    ...valuesAfter(args, "--review-record")
  ]);
  const reconciledAt = valueAfter(args, "--reconciled-at") ?? valueAfter(args, "--created-at");
  const mergeRecordId = valueAfter(args, "--merge-record-id") ?? valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
  const receiptId = valueAfter(args, "--receipt-id");
  const integratorId = valueAfter(args, "--integrator-id") ?? valueAfter(args, "--integrator");
  const integratorName = valueAfter(args, "--integrator-name");
  const integratorKind = reviewerKindFromCli(valueAfter(args, "--integrator-kind"));
  const status = valueAfter(args, "--status") !== undefined ? mergeStatusFromCli(valueAfter(args, "--status")!) : undefined;
  return cleanJsonObject({
    ...(mergeRecordId !== undefined ? { mergeRecordId } : {}),
    ...(receiptId !== undefined ? { receiptId } : {}),
    ...(reconciledAt !== undefined ? { reconciledAt } : {}),
    ...(integratorId !== undefined ? { integratorId } : {}),
    ...(integratorName !== undefined ? { integratorName } : {}),
    integratorKind,
    ...(status !== undefined ? { status } : {}),
    reviewRecordIds,
    acceptedArtifactRefs: valuesAfter(args, "--accepted-artifact-ref"),
    rejectedArtifactRefs: valuesAfter(args, "--rejected-artifact-ref"),
    rewrittenArtifactRefs: valuesAfter(args, "--rewritten-artifact-ref"),
    acceptedPatchRefs: uniqueCliStrings([
      ...valuesAfter(args, "--accepted-patch-ref"),
      ...valuesAfter(args, "--patch-ref")
    ]),
    rejectedPatchRefs: valuesAfter(args, "--rejected-patch-ref"),
    rewrittenPatchRefs: valuesAfter(args, "--rewritten-patch-ref"),
    proofReceiptRefs: uniqueCliStrings([
      ...valuesAfter(args, "--proof-ref"),
      ...valuesAfter(args, "--proof-receipt-ref")
    ]),
    worktreeScopeHandoffEvalRecordIds: worktreeScopeHandoffEvalRecordIdsFromArgs(args),
    requireWorktreeScopeHandoffEval: hasFlag(args, "--require-worktree-scope-handoff-eval"),
    mergeCommands: mergeCommandsFromArgs(args),
    rollbackRefs: valuesAfter(args, "--rollback-ref"),
    followUpWorkItemIds: valuesAfter(args, "--follow-up-work-item-id"),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    ...(valueAfter(args, "--summary") !== undefined ? { summary: valueAfter(args, "--summary")! } : {}),
    ...(valueAfter(args, "--source") !== undefined ? { source: valueAfter(args, "--source")! } : {}),
    tags: valuesAfter(args, "--tag"),
    ...(jsonObjectArg(args, "--metadata-json") !== undefined ? { metadata: jsonObjectArg(args, "--metadata-json")! } : {}),
    ...(jsonObjectArg(args, "--record-metadata-json") !== undefined ? { recordMetadata: jsonObjectArg(args, "--record-metadata-json")! } : {})
  });
}

function delegatedWorkRestRemoteBody(args: string[]): JsonObject {
  const status = valueAfter(args, "--status") !== undefined ? restStatusFromCli(valueAfter(args, "--status")!) : undefined;
  const consolidatedAt = valueAfter(args, "--consolidated-at") ?? valueAfter(args, "--created-at");
  const restRecordId = valueAfter(args, "--rest-record-id") ??
    valueAfter(args, "--consolidation-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--id");
  return cleanJsonObject({
    ...(restRecordId !== undefined ? { recordId: restRecordId } : {}),
    ...(valueAfter(args, "--receipt-id") !== undefined ? { receiptId: valueAfter(args, "--receipt-id")! } : {}),
    ...(consolidatedAt !== undefined ? { consolidatedAt } : {}),
    ...(status !== undefined ? { status } : {}),
    sessionRecordIds: uniqueCliStrings([
      ...valuesAfter(args, "--session-record-id"),
      ...valuesAfter(args, "--session-record")
    ]),
    reviewRecordIds: uniqueCliStrings([
      ...valuesAfter(args, "--review-record-id"),
      ...valuesAfter(args, "--review-record")
    ]),
    archivedTranscriptRefs: valuesAfter(args, "--archived-transcript-ref"),
    discoveryRefs: valuesAfter(args, "--discovery-ref"),
    learningArtifactRefs: valuesAfter(args, "--learning-artifact-ref"),
    memoryRefs: valuesAfter(args, "--memory-ref"),
    contextPackRefs: valuesAfter(args, "--context-pack-ref"),
    retiredTacticRefs: valuesAfter(args, "--retired-tactic-ref"),
    nextWorkItemIds: valuesAfter(args, "--next-work-item-id"),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    ...(valueAfter(args, "--summary") !== undefined ? { summary: valueAfter(args, "--summary")! } : {}),
    ...(valueAfter(args, "--source") !== undefined ? { source: valueAfter(args, "--source")! } : {}),
    tags: valuesAfter(args, "--tag"),
    ...(jsonObjectArg(args, "--metadata-json") !== undefined ? { metadata: jsonObjectArg(args, "--metadata-json")! } : {}),
    ...(jsonObjectArg(args, "--record-metadata-json") !== undefined ? { recordMetadata: jsonObjectArg(args, "--record-metadata-json")! } : {})
  });
}

function parseSeverityPrefixedText<T extends string>(value: string, kinds: readonly T[], fallback: T): {
  readonly kind: T;
  readonly text: string;
} {
  const separator = value.indexOf(":");
  if (separator > 0) {
    const rawKind = value.slice(0, separator).trim().replace(/-/g, "_") as T;
    if (kinds.includes(rawKind)) {
      const text = value.slice(separator + 1).trim();
      return { kind: rawKind, text: text || "Review finding requires follow-up." };
    }
  }
  return { kind: fallback, text: value.trim() || "Review finding requires follow-up." };
}

function codeReviewStatusFromCli(value: string): CodeReviewReceiptStatus {
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "approved" || normalized === "changes_requested" || normalized === "rejected" || normalized === "needs_review") {
    return normalized;
  }
  throw new Error(`Unsupported delegated-work review status: ${value}`);
}

function codeReviewRiskFromCli(value: string): CodeReviewRisk {
  if (value === "low" || value === "medium" || value === "high" || value === "critical") {
    return value;
  }
  throw new Error(`Unsupported delegated-work review risk: ${value}`);
}

function codeReviewCommandStatusFromCli(value: string): DelegatedWorkCommandStatus {
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "passed" || normalized === "failed" || normalized === "not_run") {
    return normalized;
  }
  throw new Error(`Unsupported delegated-work review command status: ${value}`);
}

function mergeStatusFromCli(value: string): MergeReconciliationStatus {
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "merged" || normalized === "partially_merged" || normalized === "rejected" || normalized === "blocked") {
    return normalized;
  }
  throw new Error(`Unsupported delegated-work merge status: ${value}`);
}

function restStatusFromCli(value: string): RestCycleConsolidationStatus {
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "ready" || normalized === "needs_review" || normalized === "blocked") {
    return normalized;
  }
  throw new Error(`Unsupported delegated-work rest status: ${value}`);
}

function reviewerKindFromCli(value: string | undefined): AgentEndpointKind {
  if (value === undefined) {
    return "agent";
  }
  const normalized = value.trim().replace(/-/g, "_");
  if (
    normalized === "agent" ||
    normalized === "workflow_node" ||
    normalized === "subagent" ||
    normalized === "remote_agent" ||
    normalized === "human" ||
    normalized === "tool" ||
    normalized === "system"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported delegated-work reviewer kind: ${value}`);
}

function delegatedWorkStorePath(args: readonly string[]): string {
  return valueAfter(args, "--store") ??
    valueAfter(args, "--delegated-work-store") ??
    ".omega/delegated-work.json";
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
}

function positionalArgs(args: readonly string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function jsonObjectArg(args: readonly string[], flag: string): JsonObject | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = jsonValue(JSON.parse(value));
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

function uniqueCliStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter((value) => value.length > 0)));
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    if (Array.isArray(raw) && raw.length === 0) {
      continue;
    }
    output[key] = jsonValue(raw);
  }
  return output as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function jsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// Imported last (hoisted) so the line numbers above are unchanged.
import { recordedCommandsFromArgs } from "./delegated-work-recorded-commands.js";
import { pathSegment } from "./path-segment.js";
