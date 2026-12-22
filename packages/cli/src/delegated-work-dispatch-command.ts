import path from "node:path";
import {
  FileAgentMailboxStore,
  activeOmegaWorktreeLeaseRecords,
  createOmegaDelegatedWorkDispatchRunReceipt,
  evaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflicts,
  isDelegatedWorkSession,
  isOmegaWorktreeLease,
  omegaDelegatedWorkArtifactRecordToJson,
  omegaDelegatedWorkDispatchPlanToMailboxInputs,
  parseOmegaDelegatedWorkDispatchPlan,
  summarizeAgentMailboxSession,
  summarizeOmegaWorktreeLeaseConflictEval,
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactStore,
  type OmegaWorktreeLease
} from "@omega/core";
import { agentEndpointKindFromCli, agentMailboxPolicyFromArgs } from "./agent-mailbox-command.js";
import {
  runDelegatedWorkDispatchRunWorkerJobs,
  type DelegatedWorkDispatchRunWorkerJob,
  type DelegatedWorkLaneExecutor
} from "./delegated-work-lane-runner.js";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { createDelegatedWorkDispatchNativeCodeWorkerMailboxArgs } from "./delegated-work-native-code-worker.js";

interface DelegatedWorkDispatchServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

export interface DelegatedWorkDispatchLearnedPolicy {
  readonly source: "profile" | "memory";
  readonly sourceRecordId: string;
  readonly profileId?: string;
  readonly profileRecordId?: string;
  readonly memoryRecordId?: string;
  readonly workerAdapterRoutes: ReadonlyMap<string, string>;
  readonly workerExecutionMode?: "parallel" | "sequential";
  readonly workerConcurrency?: number;
  readonly workerRuntimeAdmissions: readonly JsonObject[];
  readonly workerRouteMetadata: ReadonlyMap<string, JsonObject>;
  readonly sourceDispatchRunRecordIds: readonly string[];
  readonly sourceSupervisorPoolRecordIds: readonly string[];
}

export interface DelegatedWorkWorkerRuntimeAdmissionRouteResolution {
  readonly workerAdapterRoutes: ReadonlyMap<string, string>;
  readonly workerRouteMetadata: ReadonlyMap<string, JsonObject>;
  readonly workerRuntimeAdmissions: readonly JsonObject[];
}

export interface DelegatedWorkWorkerRuntimeAdmissionRouteResolutionOptions {
  readonly skipAutoWorkerIds?: ReadonlySet<string>;
}

type DispatchPlanMailboxInputs = ReturnType<typeof omegaDelegatedWorkDispatchPlanToMailboxInputs>;

export interface DelegatedWorkDispatchPlanPrintInput {
  readonly planPath: string;
  readonly planId: string;
  readonly session: AgentMailboxSession;
  readonly deliveries: readonly AgentMailboxDelivery[];
  readonly json: boolean;
  readonly mailboxStorePath?: string;
  readonly delegatedWorkStorePath?: string;
  readonly serverUrl?: string;
  readonly dispatchPlanRecord?: OmegaDelegatedWorkArtifactRecord;
}

export interface DelegatedWorkDispatchRunMailboxArgsContext {
  readonly planId: string;
  readonly sessionId: string;
  readonly workerId: string;
  readonly deliveryCount: number;
  readonly mailboxStorePath: string;
  readonly delegatedWorkStorePath: string;
  readonly subagentSessionStorePath: string;
  readonly workerAdapterRecordId?: string;
}

export interface DelegatedWorkDispatchCommandDeps {
  readonly dispatchPlanValueFlags: readonly string[];
  readonly dispatchRunValueFlags: readonly string[];
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly valuesAfter: (args: string[], flag: string) => string[];
  readonly firstPositionalArg: (args: string[], valueFlags?: readonly string[]) => string | undefined;
  readonly hasFlag: (args: string[], flag: string) => boolean;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly sanitizeCliId: (value: string) => string;
  readonly writeJson: (value: unknown) => void;
  readonly readJsonFile: (filePath: string) => Promise<unknown>;
  readonly isJsonObject: (value: unknown) => value is JsonObject;
  readonly delegatedWorkDispatchString: (value: JsonValue | undefined) => string | undefined;
  readonly delegatedWorkStorePath: (args: string[]) => string;
  readonly delegatedWorkMailboxStorePath: (args: string[]) => string;
  readonly delegatedWorkDispatchRunLearnedPolicyFromArgs: (
    args: string[],
    storePath: string,
    remote?: { readonly serverUrl: string; readonly auth: DelegatedWorkDispatchServerAuth }
  ) => Promise<DelegatedWorkDispatchLearnedPolicy | undefined>;
  readonly delegatedWorkWorkerAdapterRoutesFromArgs: (args: string[]) => Map<string, string>;
  readonly delegatedWorkMailboxDeliveryInputWorkerId: (
    deliveryInput: DispatchPlanMailboxInputs["deliveries"][number]
  ) => string | undefined;
  readonly delegatedWorkWorkerRuntimeAdmissionRouteResolution: (
    args: string[],
    config: JsonObject | undefined,
    workerIds: readonly string[],
    remote?: { readonly serverUrl: string; readonly auth: DelegatedWorkDispatchServerAuth },
    options?: DelegatedWorkWorkerRuntimeAdmissionRouteResolutionOptions
  ) => Promise<DelegatedWorkWorkerRuntimeAdmissionRouteResolution>;
  readonly delegatedWorkAssertCompatibleWorkerAdapterRoutes: (
    primaryRoutes: ReadonlyMap<string, string>,
    secondaryRoutes: ReadonlyMap<string, string>,
    secondaryLabel: string
  ) => void;
  readonly delegatedWorkMergeWorkerAdapterRoutes: (
    explicitRoutes: ReadonlyMap<string, string>,
    learnedRoutes: ReadonlyMap<string, string> | undefined
  ) => Map<string, string>;
  readonly delegatedWorkMergeWorkerRouteMetadata: (
    learnedMetadata: ReadonlyMap<string, JsonObject> | undefined,
    directMetadata: ReadonlyMap<string, JsonObject>,
    directRoutes: ReadonlyMap<string, string>
  ) => Map<string, JsonObject>;
  readonly delegatedWorkLearnedDispatchPolicyApplication: (
    policy: DelegatedWorkDispatchLearnedPolicy,
    workerIds: readonly string[],
    explicitRoutes: ReadonlyMap<string, string>
  ) => JsonObject;
  readonly delegatedWorkDispatchPlanApplyWorkerAdapterRoutes: (
    deliveryInputs: DispatchPlanMailboxInputs["deliveries"],
    workerAdapterRoutes: ReadonlyMap<string, string>,
    explicitRoutes: ReadonlyMap<string, string>,
    learnedPolicyApplication: JsonObject | undefined,
    routeMetadata?: ReadonlyMap<string, JsonObject>
  ) => DispatchPlanMailboxInputs["deliveries"];
  readonly delegatedWorkDispatchPlanMailboxInputsWithRecord: (
    sessionInput: DispatchPlanMailboxInputs["session"],
    deliveryInputs: DispatchPlanMailboxInputs["deliveries"],
    record: OmegaDelegatedWorkArtifactRecord
  ) => DispatchPlanMailboxInputs;
  readonly normalizeServerUrl: (input: string) => string;
  readonly serverAuthFromArgs: (args: string[]) => DelegatedWorkDispatchServerAuth;
  readonly saveRemoteDelegatedWorkArtifactRecord: (
    serverUrl: string,
    auth: DelegatedWorkDispatchServerAuth,
    input: JsonObject
  ) => Promise<OmegaDelegatedWorkArtifactRecord>;
  readonly listRemoteDelegatedWorkArtifactRecords: (
    serverUrl: string,
    auth: DelegatedWorkDispatchServerAuth,
    filter: {
      readonly kind?: string;
      readonly status?: string;
      readonly limit?: number;
    }
  ) => Promise<OmegaDelegatedWorkArtifactRecord[]>;
  readonly ensureRemoteAgentMailboxSession: (
    serverUrl: string,
    auth: DelegatedWorkDispatchServerAuth,
    sessionId: string,
    input: JsonObject
  ) => Promise<AgentMailboxSession>;
  readonly appendRemoteAgentMailboxDelivery: (
    serverUrl: string,
    auth: DelegatedWorkDispatchServerAuth,
    sessionId: string,
    input: JsonObject
  ) => Promise<AgentMailboxDelivery>;
  readonly printDelegatedWorkDispatchPlanResult: (input: DelegatedWorkDispatchPlanPrintInput) => void;
  readonly delegatedWorkArgsUseNativeCodeWorker: (args: string[]) => boolean;
  readonly delegatedWorkWorkerRuntimeAdmissionSummariesFromDeliveries: (
    deliveries: readonly AgentMailboxDelivery[]
  ) => JsonObject[];
  readonly delegatedWorkWorkerRuntimeAdmissionMetadataByWorker: (
    admissions: readonly JsonObject[]
  ) => Map<string, JsonObject>;
  readonly delegatedWorkDispatchRunWorkerAdapterId: (
    workerId: string,
    deliveries: readonly AgentMailboxDelivery[],
    routes: ReadonlyMap<string, string>
  ) => string | undefined;
  readonly delegatedWorkDispatchRunMailboxArgs: (
    args: string[],
    context: DelegatedWorkDispatchRunMailboxArgsContext
  ) => string[];
  readonly delegatedWorkDispatchRunWorkerConcurrency: (
    args: string[],
    workerCount: number,
    learnedPolicy?: DelegatedWorkDispatchLearnedPolicy
  ) => number;
  readonly executeDelegatedWorkLaneJob: (job: {
    readonly runArgs: readonly string[];
    readonly executor: DelegatedWorkLaneExecutor;
  }, onDeliveryFailed: (failure: { readonly stops: boolean; readonly lasts: boolean }) => void) => Promise<number>;
}

export async function delegatedWorkDispatchPlanCommand(
  args: string[],
  deps: DelegatedWorkDispatchCommandDeps
): Promise<number> {
  const {
    dispatchPlanValueFlags,
    valueAfter,
    valuesAfter,
    firstPositionalArg,
    hasFlag,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    readJsonFile,
    isJsonObject,
    delegatedWorkDispatchString,
    delegatedWorkStorePath,
    delegatedWorkMailboxStorePath,
    delegatedWorkDispatchRunLearnedPolicyFromArgs,
    delegatedWorkWorkerAdapterRoutesFromArgs,
    delegatedWorkMailboxDeliveryInputWorkerId,
    delegatedWorkWorkerRuntimeAdmissionRouteResolution,
    delegatedWorkAssertCompatibleWorkerAdapterRoutes,
    delegatedWorkMergeWorkerAdapterRoutes,
    delegatedWorkMergeWorkerRouteMetadata,
    delegatedWorkLearnedDispatchPolicyApplication,
    delegatedWorkDispatchPlanApplyWorkerAdapterRoutes,
    delegatedWorkDispatchPlanMailboxInputsWithRecord,
    normalizeServerUrl,
    serverAuthFromArgs,
    saveRemoteDelegatedWorkArtifactRecord,
    listRemoteDelegatedWorkArtifactRecords,
    ensureRemoteAgentMailboxSession,
    appendRemoteAgentMailboxDelivery,
    printDelegatedWorkDispatchPlanResult
  } = deps;

  const planPath = valueAfter(args, "--plan") ??
    valueAfter(args, "--plan-file") ??
    firstPositionalArg(args, dispatchPlanValueFlags);
  if (planPath === undefined) {
    throw new Error("Usage: omega delegated-work dispatch-plan <plan.json> [--mailbox-store .omega/agent-mailboxes.json|--server http://127.0.0.1:8787] [--json]");
  }
  const planFile = await readJsonFile(planPath);
  if (!isJsonObject(planFile)) {
    throw new Error(`Delegated-work dispatch plan must be a JSON object: ${planPath}`);
  }
  const rawPlan = dispatchPlanWithPolicyFlags(planFile, args);

  const fromValue = valueAfter(args, "--from") ?? valueAfter(args, "--from-id");
  const toValue = valueAfter(args, "--to") ??
    valueAfter(args, "--to-id") ??
    valueAfter(args, "--worker") ??
    valueAfter(args, "--worker-id");
  const dispatchPlan = parseOmegaDelegatedWorkDispatchPlan(rawPlan, cleanCliJson({
    planId: delegatedWorkDispatchString(rawPlan.id) ??
      delegatedWorkDispatchString(rawPlan.planId) ??
      sanitizeCliId(path.basename(planPath, path.extname(planPath))),
    sessionId: valueAfter(args, "--session-id"),
    objective: valueAfter(args, "--objective"),
    createdAt: valueAfter(args, "--created-at"),
    conversationId: valueAfter(args, "--conversation-id"),
    taskId: valueAfter(args, "--task-id"),
    traceId: valueAfter(args, "--trace-id"),
    ...(fromValue !== undefined ? { from: fromValue } : {}),
    ...(valueAfter(args, "--from-kind") !== undefined ? { fromKind: agentEndpointKindFromCli(valueAfter(args, "--from-kind")!) } : {}),
    ...(toValue !== undefined ? { to: toValue } : {}),
    ...(hasFlag(args, "--no-ack") ? { noAck: true } : {}),
    availableAt: valueAfter(args, "--available-at"),
    expiresAt: valueAfter(args, "--expires-at"),
    expectedResponseBy: valueAfter(args, "--expected-response-by"),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    sourceRef: planPath,
    metadata: {
      dispatchPlanPath: planPath,
      source: "omega-cli",
      surface: "delegated-work-dispatch-plan"
    }
  }) as Parameters<typeof parseOmegaDelegatedWorkDispatchPlan>[1]);
  const serverUrlInput = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  const serverUrl = serverUrlInput !== undefined ? normalizeServerUrl(serverUrlInput) : undefined;
  const auth = serverUrl !== undefined ? serverAuthFromArgs(args) : undefined;
  const delegatedWorkArtifactStorePath = delegatedWorkStorePath(args);
  const worktreeLeaseLedgerRecords = serverUrl !== undefined && auth !== undefined
    ? await listRemoteDelegatedWorkArtifactRecords(serverUrl, auth, { kind: "worktree_lease" })
    : await withDelegatedWorkArtifactStore(
        delegatedWorkArtifactStorePath,
        (artifactStore) => artifactStore.list({ kind: "worktree_lease" })
      );
  const existingWorktreeLeaseRecords = activeOmegaWorktreeLeaseRecords(worktreeLeaseLedgerRecords);
  const existingWorktreeLeases = worktreeLeasesFromDelegatedWorkRecords(existingWorktreeLeaseRecords);
  const worktreeScopeConflictEvaluatedAt =
    valueAfter(args, "--worktree-scope-conflict-evaluated-at") ?? valueAfter(args, "--evaluated-at");
  const worktreeScopeConflictEval = evaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflicts(dispatchPlan, {
    ...(worktreeScopeConflictEvaluatedAt !== undefined ? { evaluatedAt: worktreeScopeConflictEvaluatedAt } : {}),
    existingLeases: existingWorktreeLeases,
    evidenceRefs: [
      ...valuesAfter(args, "--worktree-scope-conflict-evidence-ref"),
      ...existingWorktreeLeaseRecords.map((record) => `omega://delegated-work-artifact-records/${record.id}`)
    ],
    metadata: cleanCliJson({
      planPath,
      worktreeLeaseLedgerRecords: worktreeLeaseLedgerRecords.length,
      existingWorktreeLeaseRecords: existingWorktreeLeaseRecords.length,
      source: "omega-cli",
      surface: "delegated-work-dispatch-plan"
    })
  });
  if (worktreeScopeConflictEval.status === "blocked" && !hasFlag(args, "--allow-worktree-scope-conflicts")) {
    throw new Error(`Delegated-work dispatch plan has blocking worktree scope conflicts: ${worktreeScopeConflictEval.summary}`);
  }
  const mailboxInputsBase = omegaDelegatedWorkDispatchPlanToMailboxInputs(dispatchPlan);
  const planId = dispatchPlan.planId;
  const sessionId = dispatchPlan.sessionId;
  const learnedDispatchPolicy = await delegatedWorkDispatchRunLearnedPolicyFromArgs(
    args,
    delegatedWorkArtifactStorePath,
    serverUrl !== undefined && auth !== undefined ? { serverUrl, auth } : undefined
  );
  const explicitWorkerAdapterRoutes = delegatedWorkWorkerAdapterRoutesFromArgs(args);
  const deliveryWorkerIds = uniqueCliStrings(
    mailboxInputsBase.deliveries
      .map(delegatedWorkMailboxDeliveryInputWorkerId)
      .filter((workerId): workerId is string => workerId !== undefined)
  );
  const admittedWorkerRoutes = await delegatedWorkWorkerRuntimeAdmissionRouteResolution(
    args,
    undefined,
    deliveryWorkerIds,
    serverUrl !== undefined && auth !== undefined ? { serverUrl, auth } : undefined,
    { skipAutoWorkerIds: new Set(explicitWorkerAdapterRoutes.keys()) }
  );
  delegatedWorkAssertCompatibleWorkerAdapterRoutes(explicitWorkerAdapterRoutes, admittedWorkerRoutes.workerAdapterRoutes, "worker runtime admission");
  const directWorkerAdapterRoutes = delegatedWorkMergeWorkerAdapterRoutes(admittedWorkerRoutes.workerAdapterRoutes, explicitWorkerAdapterRoutes);
  const workerAdapterRoutes = delegatedWorkMergeWorkerAdapterRoutes(directWorkerAdapterRoutes, learnedDispatchPolicy?.workerAdapterRoutes);
  const workerRouteMetadata = delegatedWorkMergeWorkerRouteMetadata(
    learnedDispatchPolicy?.workerRouteMetadata,
    admittedWorkerRoutes.workerRouteMetadata,
    directWorkerAdapterRoutes
  );
  const learnedPolicyApplication = learnedDispatchPolicy !== undefined
    ? delegatedWorkLearnedDispatchPolicyApplication(learnedDispatchPolicy, deliveryWorkerIds, directWorkerAdapterRoutes)
    : undefined;
  const deliveryInputs = delegatedWorkDispatchPlanApplyWorkerAdapterRoutes(
    mailboxInputsBase.deliveries,
    workerAdapterRoutes,
    directWorkerAdapterRoutes,
    learnedPolicyApplication,
    workerRouteMetadata
  );
  const sessionInput = mailboxInputsBase.session;
  const dispatchPlanRecordId = valueAfter(args, "--dispatch-plan-record-id") ?? valueAfter(args, "--record-id");
  const dispatchPlanRecordInput = cleanCliJson({
    ...(dispatchPlanRecordId !== undefined ? { id: dispatchPlanRecordId } : {}),
    artifact: dispatchPlan,
    source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-dispatch-plan",
    tags: uniqueCliStrings([
      "dispatch-plan",
      "manager-dispatch",
      ...valuesAfter(args, "--tag")
    ]),
    metadata: {
      planPath,
      mailboxSessionId: sessionId,
      deliveryIds: deliveryInputs.map((delivery) => delivery.id),
      worktreeScopeConflictEval: summarizeOmegaWorktreeLeaseConflictEval(worktreeScopeConflictEval),
      ...(learnedPolicyApplication !== undefined ? { learnedDispatchPolicy: learnedPolicyApplication } : {}),
      ...(workerAdapterRoutes.size > 0 ? { workerAdapterRoutes: Object.fromEntries(workerAdapterRoutes) } : {}),
      ...(admittedWorkerRoutes.workerRuntimeAdmissions.length > 0 ? { workerRuntimeAdmissions: admittedWorkerRoutes.workerRuntimeAdmissions } : {}),
      source: "omega-cli",
      surface: "delegated-work-dispatch-plan"
    }
  }) as unknown as Parameters<OmegaDelegatedWorkArtifactStore["save"]>[0];
  if (serverUrl !== undefined && auth !== undefined) {
    const dispatchPlanRecord = await saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth, dispatchPlanRecordInput as unknown as JsonObject);
    const mailboxInputs = delegatedWorkDispatchPlanMailboxInputsWithRecord(sessionInput, deliveryInputs, dispatchPlanRecord);
    const session = await ensureRemoteAgentMailboxSession(serverUrl, auth, sessionId, mailboxInputs.session as unknown as JsonObject);
    const deliveries = [];
    for (const deliveryInput of mailboxInputs.deliveries) {
      deliveries.push(await appendRemoteAgentMailboxDelivery(serverUrl, auth, session.id, deliveryInput as unknown as JsonObject));
    }
    if (!hasFlag(args, "--quiet")) {
      printDelegatedWorkDispatchPlanResult({
        planPath,
        planId,
        session,
        deliveries,
        serverUrl,
        dispatchPlanRecord,
        json: hasFlag(args, "--json")
      });
    }
    return 0;
  }

  const storePath = delegatedWorkMailboxStorePath(args);
  const store = new FileAgentMailboxStore(storePath);
  const dispatchPlanRecord = await withDelegatedWorkArtifactStore(
    delegatedWorkArtifactStorePath,
    (artifactStore) => artifactStore.save(dispatchPlanRecordInput)
  );
  const mailboxInputs = delegatedWorkDispatchPlanMailboxInputsWithRecord(sessionInput, deliveryInputs, dispatchPlanRecord);
  const existing = await store.getSession(sessionId);
  const session = existing ?? await store.saveSession(mailboxInputs.session);
  const deliveries = [];
  for (const deliveryInput of mailboxInputs.deliveries) {
    deliveries.push(await store.appendDelivery(deliveryInput));
  }
  if (!hasFlag(args, "--quiet")) {
    printDelegatedWorkDispatchPlanResult({
      planPath,
      planId,
      session,
      deliveries,
      mailboxStorePath: storePath,
      delegatedWorkStorePath: delegatedWorkArtifactStorePath,
      dispatchPlanRecord,
      json: hasFlag(args, "--json")
    });
  }
  return 0;
}

function worktreeLeasesFromDelegatedWorkRecords(
  records: readonly OmegaDelegatedWorkArtifactRecord[]
): OmegaWorktreeLease[] {
  return records.flatMap((record) => {
    if (isOmegaWorktreeLease(record.artifact)) {
      return [record.artifact];
    }
    return record.kind === "worktree_lease"
      ? [record.artifact as unknown as OmegaWorktreeLease]
      : [];
  });
}

export async function delegatedWorkDispatchRunCommand(
  args: string[],
  deps: DelegatedWorkDispatchCommandDeps
): Promise<number> {
  const {
    dispatchRunValueFlags,
    valueAfter,
    valuesAfter,
    firstPositionalArg,
    hasFlag,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    readJsonFile,
    isJsonObject,
    delegatedWorkDispatchString,
    delegatedWorkStorePath,
    delegatedWorkMailboxStorePath,
    delegatedWorkDispatchRunLearnedPolicyFromArgs,
    delegatedWorkWorkerAdapterRoutesFromArgs,
    delegatedWorkMergeWorkerAdapterRoutes,
    delegatedWorkLearnedDispatchPolicyApplication,
    delegatedWorkArgsUseNativeCodeWorker,
    delegatedWorkWorkerRuntimeAdmissionSummariesFromDeliveries,
    delegatedWorkWorkerRuntimeAdmissionMetadataByWorker,
    delegatedWorkDispatchRunWorkerAdapterId,
    delegatedWorkDispatchRunMailboxArgs,
    delegatedWorkDispatchRunWorkerConcurrency,
    executeDelegatedWorkLaneJob
  } = deps;

  if (valueAfter(args, "--server") !== undefined || valueAfter(args, "--server-url") !== undefined) {
    throw new Error("omega delegated-work dispatch-run currently supports local mailbox/delegated-work stores. Use dispatch-plan plus hosted mailbox-run for remote workers.");
  }
  const planPath = valueAfter(args, "--plan") ??
    valueAfter(args, "--plan-file") ??
    firstPositionalArg(args, dispatchRunValueFlags);
  if (planPath === undefined) {
    throw new Error("Usage: omega delegated-work dispatch-run <plan.json> --command <cli>|--adapter-id <id> [--mailbox-store .omega/agent-mailboxes.json] [--store .omega/delegated-work.json] [--json]");
  }
  const planFile = await readJsonFile(planPath);
  if (!isJsonObject(planFile)) {
    throw new Error(`Delegated-work dispatch run plan must be a JSON object: ${planPath}`);
  }
  const rawPlan = dispatchPlanWithPolicyFlags(planFile, args);
  const fromValue = valueAfter(args, "--from") ?? valueAfter(args, "--from-id");
  const toValue = valueAfter(args, "--to") ??
    valueAfter(args, "--to-id") ??
    valueAfter(args, "--worker") ??
    valueAfter(args, "--worker-id");
  const dispatchPlan = parseOmegaDelegatedWorkDispatchPlan(rawPlan, cleanCliJson({
    planId: delegatedWorkDispatchString(rawPlan.id) ??
      delegatedWorkDispatchString(rawPlan.planId) ??
      sanitizeCliId(path.basename(planPath, path.extname(planPath))),
    sessionId: valueAfter(args, "--session-id"),
    objective: valueAfter(args, "--objective"),
    createdAt: valueAfter(args, "--created-at"),
    conversationId: valueAfter(args, "--conversation-id"),
    taskId: valueAfter(args, "--task-id"),
    traceId: valueAfter(args, "--trace-id"),
    ...(fromValue !== undefined ? { from: fromValue } : {}),
    ...(valueAfter(args, "--from-kind") !== undefined ? { fromKind: agentEndpointKindFromCli(valueAfter(args, "--from-kind")!) } : {}),
    ...(toValue !== undefined ? { to: toValue } : {}),
    ...(hasFlag(args, "--no-ack") ? { noAck: true } : {}),
    availableAt: valueAfter(args, "--available-at"),
    expiresAt: valueAfter(args, "--expires-at"),
    expectedResponseBy: valueAfter(args, "--expected-response-by"),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    sourceRef: planPath,
    metadata: {
      dispatchPlanPath: planPath,
      source: "omega-cli",
      surface: "delegated-work-dispatch-run"
    }
  }) as Parameters<typeof parseOmegaDelegatedWorkDispatchPlan>[1]);
  const startedAt = new Date().toISOString();

  const dispatchExit = await delegatedWorkDispatchPlanCommand([...args, "--quiet"], deps);
  if (dispatchExit !== 0) {
    return dispatchExit;
  }

  const mailboxStorePath = delegatedWorkMailboxStorePath(args);
  const delegatedWorkStorePathValue = delegatedWorkStorePath(args);
  const subagentSessionStorePath = valueAfter(args, "--subagent-session-store") ??
    valueAfter(args, "--session-store") ??
    ".omega/subagent-sessions.json";
  const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
  const pendingDeliveries = await mailboxStore.listDeliveries({
    sessionId: dispatchPlan.sessionId,
    status: "queued"
  });
  const dispatchDeliveryIds = pendingDeliveries.map((delivery) => delivery.id);
  const nativeCodeWorker = delegatedWorkArgsUseNativeCodeWorker(args);
  const workerIds = uniqueCliStrings(pendingDeliveries.map((delivery) => delivery.message.to.id));
  const workerRuntimeAdmissions = delegatedWorkWorkerRuntimeAdmissionSummariesFromDeliveries(pendingDeliveries);
  const workerRuntimeAdmissionMetadata = delegatedWorkWorkerRuntimeAdmissionMetadataByWorker(workerRuntimeAdmissions);
  const learnedDispatchPolicy = await delegatedWorkDispatchRunLearnedPolicyFromArgs(args, delegatedWorkStorePathValue);
  const explicitWorkerAdapterRoutes = delegatedWorkWorkerAdapterRoutesFromArgs(args);
  const workerAdapterRoutes = delegatedWorkMergeWorkerAdapterRoutes(explicitWorkerAdapterRoutes, learnedDispatchPolicy?.workerAdapterRoutes);
  const learnedPolicyApplication = learnedDispatchPolicy !== undefined
    ? delegatedWorkLearnedDispatchPolicyApplication(learnedDispatchPolicy, workerIds, explicitWorkerAdapterRoutes)
    : undefined;
  const routedUnknownWorkers = [...explicitWorkerAdapterRoutes.keys()].filter((workerId) => !workerIds.includes(workerId));
  if (routedUnknownWorkers.length > 0) {
    throw new Error(`Worker adapter route targets missing from dispatch plan: ${routedUnknownWorkers.join(", ")}`);
  }
  const workerJobs: DelegatedWorkDispatchRunWorkerJob[] = [];
  for (const workerId of workerIds) {
    const workerDeliveries = pendingDeliveries.filter((delivery) => delivery.message.to.id === workerId);
    const deliveryCount = workerDeliveries.length;
    const workerAdapterRecordId = delegatedWorkDispatchRunWorkerAdapterId(workerId, workerDeliveries, workerAdapterRoutes);
    const runArgs = nativeCodeWorker
      ? createDelegatedWorkDispatchNativeCodeWorkerMailboxArgs(args, {
          planId: dispatchPlan.planId,
          sessionId: dispatchPlan.sessionId,
          workerId,
          deliveryCount,
          mailboxStorePath,
          delegatedWorkStorePath: delegatedWorkStorePathValue
        })
      : delegatedWorkDispatchRunMailboxArgs(args, {
          planId: dispatchPlan.planId,
          sessionId: dispatchPlan.sessionId,
          workerId,
          deliveryCount,
          mailboxStorePath,
          delegatedWorkStorePath: delegatedWorkStorePathValue,
          subagentSessionStorePath,
          ...(workerAdapterRecordId !== undefined ? { workerAdapterRecordId } : {})
        });
    workerJobs.push({
      workerId,
      deliveryCount,
      runArgs,
      executor: nativeCodeWorker ? "native_code_worker" : "delegated_work_mailbox",
      ...(workerAdapterRecordId !== undefined ? { workerAdapterRecordId } : {})
    });
  }
  const resolvedWorkerAdapterRoutes = new Map(workerAdapterRoutes);
  for (const job of workerJobs) {
    if (job.workerAdapterRecordId !== undefined) {
      resolvedWorkerAdapterRoutes.set(job.workerId, job.workerAdapterRecordId);
    }
  }
  const workerConcurrency = delegatedWorkDispatchRunWorkerConcurrency(args, workerJobs.length, learnedDispatchPolicy);
  const workerExecutionMode = workerConcurrency > 1 ? "parallel" : "sequential";
  const { workerRuns, failure } = await runDelegatedWorkDispatchRunWorkerJobs(workerJobs, {
    concurrency: workerConcurrency,
    continueOnFailure: hasFlag(args, "--continue-on-failure"),
    executeJob: executeDelegatedWorkLaneJob
  });

  const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot(dispatchPlan.sessionId);
  const dispatchDeliveryIdSet = new Set(dispatchDeliveryIds);
  const dispatchDeliveries = snapshot.deliveries.filter((delivery) => dispatchDeliveryIdSet.has(delivery.id));
  const records = await withDelegatedWorkArtifactStore(
    delegatedWorkStorePathValue,
    (workStore) => workStore.list({ planId: dispatchPlan.planId })
  );
  const dispatchRecords = records.filter((record) => record.kind === "dispatch_plan" && record.planId === dispatchPlan.planId);
  const workerRecords = records.filter((record) => record.kind === "delegated_work_session");
  const summary = summarizeAgentMailboxSession(snapshot.session, dispatchDeliveries);
  const transcriptSummary = summarizeAgentMailboxSession(snapshot.session, snapshot.deliveries);
  const dispatchPlanRecord = dispatchRecords[0];
  const dispatchPlanRecordRef = dispatchPlanRecord !== undefined
    ? `omega://delegated-work-artifact-records/${dispatchPlanRecord.id}`
    : undefined;
  const workerInputs = workerRuns.map((workerRun) => {
    const workerId = typeof workerRun.workerId === "string" ? workerRun.workerId : "agent:worker";
    const workerDeliveries = dispatchDeliveries.filter((delivery) => delivery.message.to.id === workerId);
    const deliveryIds = workerDeliveries.map((delivery) => delivery.id);
    const deliveryRefs = deliveryIds.map((deliveryId) => `omega://agent-mailbox-deliveries/${deliveryId}`);
    const workItemIds = uniqueCliStrings(workerDeliveries
      .map((delivery) => delivery.message.taskId)
      .filter((taskId): taskId is string => typeof taskId === "string" && taskId.trim() !== ""));
    const delegatedWorkRecordIds = workerRecords
      .filter((record) => isDelegatedWorkSession(record.artifact) && (
        record.artifact.worker.id === workerId ||
        (record.artifact.workItemId !== undefined && workItemIds.includes(record.artifact.workItemId)) ||
        record.artifact.evidenceRefs.some((ref) => deliveryRefs.includes(ref))
      ))
      .map((record) => record.id);
    const admissionMetadata = workerRuntimeAdmissionMetadata.get(workerId);
    return {
      workerId,
      deliveryIds,
      delegatedWorkRecordIds,
      exitCode: typeof workerRun.exitCode === "number" ? workerRun.exitCode : 1,
      evidenceRefs: delegatedWorkRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`),
      ...(admissionMetadata !== undefined ? { metadata: admissionMetadata } : {})
    };
  });
  const dispatchRunReceiptId = valueAfter(args, "--dispatch-run-receipt-id") ??
    valueAfter(args, "--run-receipt-id") ??
    valueAfter(args, "--dispatch-run-record-id");
  const dispatchRunReceipt = createOmegaDelegatedWorkDispatchRunReceipt(cleanCliJson({
    ...(dispatchRunReceiptId !== undefined ? { receiptId: dispatchRunReceiptId } : {}),
    startedAt,
    endedAt: new Date().toISOString(),
    planId: dispatchPlan.planId,
    sessionId: dispatchPlan.sessionId,
    ...(dispatchPlanRecord !== undefined ? { dispatchPlanRecordId: dispatchPlanRecord.id } : {}),
    ...(dispatchPlanRecordRef !== undefined ? { dispatchPlanRecordRef: dispatchPlanRecordRef } : {}),
    deliveryIds: dispatchDeliveries.map((delivery) => delivery.id),
    delegatedWorkRecordIds: workerRecords.map((record) => record.id),
    workers: workerInputs,
    dispatched: dispatchDeliveries.length,
    processed: workerRecords.length,
    acknowledged: summary.acknowledgedCount,
    pending: summary.pendingCount,
    failed: workerRuns.filter((workerRun) => workerRun.exitCode !== 0).length,
    evidenceRefs: uniqueCliStrings([
      ...(dispatchPlanRecordRef !== undefined ? [dispatchPlanRecordRef] : []),
      ...workerRecords.map((record) => `omega://delegated-work-artifact-records/${record.id}`)
    ]),
    metadata: {
      planPath,
      mailboxStorePath,
      delegatedWorkStorePath: delegatedWorkStorePathValue,
      subagentSessionStorePath,
      workerExecutor: nativeCodeWorker ? "native_code_worker" : "delegated_work_mailbox",
      workerExecutionMode,
      workerConcurrency,
      ...(learnedPolicyApplication !== undefined ? { learnedDispatchPolicy: learnedPolicyApplication } : {}),
      ...(resolvedWorkerAdapterRoutes.size > 0 ? { workerAdapterRoutes: Object.fromEntries(resolvedWorkerAdapterRoutes) } : {}),
      ...(workerRuntimeAdmissions.length > 0 ? { workerRuntimeAdmissions } : {}),
      source: "omega-cli",
      surface: "delegated-work-dispatch-run"
    }
  }) as unknown as Parameters<typeof createOmegaDelegatedWorkDispatchRunReceipt>[0]);
  const dispatchRunRecord = await withDelegatedWorkArtifactStore(delegatedWorkStorePathValue, (workStore) => workStore.save({
    artifact: dispatchRunReceipt,
    source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-dispatch-run",
    tags: uniqueCliStrings([
      "dispatch-run",
      "manager-dispatch",
      ...valuesAfter(args, "--tag")
    ]),
    metadata: {
      planPath,
      mailboxSessionId: dispatchPlan.sessionId,
      workerExecutor: nativeCodeWorker ? "native_code_worker" : "delegated_work_mailbox",
      workerExecutionMode,
      workerConcurrency,
      ...(learnedPolicyApplication !== undefined ? { learnedDispatchPolicy: learnedPolicyApplication } : {}),
      ...(resolvedWorkerAdapterRoutes.size > 0 ? { workerAdapterRoutes: Object.fromEntries(resolvedWorkerAdapterRoutes) } : {}),
      ...(workerRuntimeAdmissions.length > 0 ? { workerRuntimeAdmissions } : {}),
      source: "omega-cli",
      surface: "delegated-work-dispatch-run"
    }
  }));
  const result = cleanCliJson({
    planPath,
    planId: dispatchPlan.planId,
    sessionId: dispatchPlan.sessionId,
    mailboxStorePath,
    delegatedWorkStorePath: delegatedWorkStorePathValue,
    subagentSessionStorePath,
    dispatched: dispatchDeliveries.length,
    pending: summary.pendingCount,
    acknowledged: summary.acknowledgedCount,
    processed: workerRecords.length,
    workerExecutor: nativeCodeWorker ? "native_code_worker" : "delegated_work_mailbox",
    workerExecutionMode,
    workerConcurrency,
    learnedDispatchPolicy: learnedPolicyApplication,
    ...(workerRuntimeAdmissions.length > 0 ? { workerRuntimeAdmissions } : {}),
    workers: workerRuns,
    dispatchPlanRecord: dispatchPlanRecord !== undefined ? omegaDelegatedWorkArtifactRecordToJson(dispatchPlanRecord) : undefined,
    dispatchRunRecord: omegaDelegatedWorkArtifactRecordToJson(dispatchRunRecord),
    workerRecords: workerRecords.map(omegaDelegatedWorkArtifactRecordToJson),
    mailboxSummary: summary,
    mailboxTranscriptSummary: transcriptSummary
  });
  if (hasFlag(args, "--json")) {
    writeJson(result);
  } else {
    process.stdout.write([
      `Dispatch run: ${dispatchPlan.planId}`,
      `Session: ${dispatchPlan.sessionId}`,
      `Dispatched: ${dispatchDeliveries.length}`,
      `Processed: ${workerRecords.length}`,
      `Acknowledged: ${summary.acknowledgedCount}`,
      `Execution: ${workerExecutionMode} concurrency=${workerConcurrency}`,
      `Workers: ${workerRuns.map((worker) => `${String(worker.workerId)}:${String(worker.exitCode)}`).join(", ") || "none"}`,
      `Delegated-work store: ${delegatedWorkStorePathValue}`
    ].join("\n") + "\n");
  }
  return failure ? 1 : 0;
}

/**
 * The plan with the mailbox session-policy flags (`--max-pending`, `--claim-lease-ms`, `--max-attempts`,
 * `--allowed-intent`, `--require-ack`, `--no-require-ack`, `--policy-metadata-json`) set over the plan's own
 * `policy`, field by field. The mailbox session the dispatch opens carries the result, and its store enforces it.
 */
function dispatchPlanWithPolicyFlags(plan: JsonObject, args: string[]): JsonObject {
  const flags = agentMailboxPolicyFromArgs(args);
  if (flags === undefined) {
    return plan;
  }
  const own = typeof plan.policy === "object" && plan.policy !== null && !Array.isArray(plan.policy) ? plan.policy : {};
  return { ...plan, policy: { ...own, ...flags } as unknown as JsonObject };
}
