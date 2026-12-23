import {
  FileAgentMailboxStore,
  createOmegaDelegatedWorkerSupervisorPoolReceipt,
  isDelegatedWorkSession,
  omegaDelegatedWorkArtifactRecordToJson,
  type AgentMailboxDelivery,
  type AgentMailboxSnapshot,
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactStore
} from "@omega/core";
import {
  runDelegatedWorkWorkerPoolJobs,
  type DelegatedWorkLaneExecutor,
  type DelegatedWorkWorkerPoolJob
} from "./delegated-work-lane-runner.js";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import type { DelegatedWorkDispatchLearnedPolicy } from "./delegated-work-routing-policy.js";

interface DelegatedWorkWorkerPoolServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

export interface DelegatedWorkWorkerPoolWorkerConfig {
  readonly workerId: string;
  readonly adapterId?: string;
  readonly adapterRecordId?: string;
  readonly adapterStorePath?: string;
  readonly workerRuntimeAdmissionRecordId?: string;
  readonly workerRuntimeAdmissionId?: string;
  readonly workerRuntimeId?: string;
  readonly workerRuntimeEvalId?: string;
  readonly workerRuntimeEvalScore?: number;
  readonly workerRuntimeAdmissionStatus?: string;
  readonly workerRuntimeControlReady?: boolean;
  readonly workerRuntimeControlAnswers?: number;
  readonly workerRuntimeQuestionEvents?: number;
  readonly workerRuntimeAnsweredQuestionRate?: number;
  readonly workerRuntimeAdmissionSelection?: "auto" | "explicit";
  readonly runtimeKind?: string;
  readonly roles?: readonly string[];
  readonly capabilityRefs?: readonly string[];
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly claimer?: string;
  readonly maxDeliveries?: number;
  readonly watch?: boolean;
}

export interface DelegatedWorkWorkerPoolCommandDeps {
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly valuesAfter: (args: string[], flag: string) => string[];
  readonly hasFlag: (args: string[], flag: string) => boolean;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly sanitizeCliId: (value: string) => string;
  readonly writeJson: (value: unknown) => void;
  readonly delegatedWorkArgsUseNativeCodeWorker: (args: string[]) => boolean;
  readonly delegatedWorkWorkerPoolConfig: (args: string[]) => Promise<JsonObject | undefined>;
  readonly delegatedWorkWorkerPoolString: (value: JsonObject | undefined, key: string, ...aliases: string[]) => string | undefined;
  readonly delegatedWorkWorkerPoolBoolean: (value: JsonObject | undefined, key: string, ...aliases: string[]) => boolean;
  readonly delegatedWorkWorkerPoolSessionId: (args: string[], config: JsonObject | undefined) => string;
  readonly delegatedWorkWorkerPoolWorkers: (
    args: string[],
    config: JsonObject | undefined,
    snapshot: AgentMailboxSnapshot
  ) => DelegatedWorkWorkerPoolWorkerConfig[];
  readonly delegatedWorkWorkerPoolResolveRuntimeAdmissions: (
    args: string[],
    config: JsonObject | undefined,
    workers: DelegatedWorkWorkerPoolWorkerConfig[],
    remote?: { readonly serverUrl: string; readonly auth: DelegatedWorkWorkerPoolServerAuth }
  ) => Promise<DelegatedWorkWorkerPoolWorkerConfig[]>;
  readonly delegatedWorkWorkerPoolLearnedPolicyFromArgs: (
    args: string[],
    storePath: string,
    remote?: { readonly serverUrl: string; readonly auth: DelegatedWorkWorkerPoolServerAuth }
  ) => Promise<DelegatedWorkDispatchLearnedPolicy | undefined>;
  readonly delegatedWorkLearnedDispatchPolicyApplication: (
    policy: DelegatedWorkDispatchLearnedPolicy,
    workerIds: readonly string[],
    explicitRoutes: ReadonlyMap<string, string>
  ) => JsonObject;
  readonly delegatedWorkWorkerPoolConcurrency: (
    args: string[],
    config: JsonObject | undefined,
    workerCount: number,
    learnedPolicy?: DelegatedWorkDispatchLearnedPolicy
  ) => number;
  readonly delegatedWorkWorkerPoolMaxRetries: (
    args: string[],
    config: JsonObject | undefined,
    learnedPolicy?: DelegatedWorkDispatchLearnedPolicy
  ) => number;
  readonly delegatedWorkWorkerPoolMailboxStorePath: (args: string[], config: JsonObject | undefined) => string;
  readonly delegatedWorkWorkerPoolDelegatedWorkStorePath: (args: string[], config: JsonObject | undefined) => string;
  readonly delegatedWorkWorkerPoolSubagentSessionStorePath: (args: string[], config: JsonObject | undefined) => string;
  readonly delegatedWorkWorkerPoolAppendRetryDeliveries: (input: {
    readonly args: string[];
    readonly config: JsonObject | undefined;
    readonly snapshot: AgentMailboxSnapshot;
    readonly sourceDeliveryIds: readonly string[];
    readonly workerId: string;
    readonly retryAttempt: number;
    readonly serverUrl?: string | undefined;
    readonly auth?: DelegatedWorkWorkerPoolServerAuth | undefined;
  }) => Promise<AgentMailboxDelivery[]>;
  readonly delegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs: (
    args: string[],
    config: JsonObject | undefined,
    worker: DelegatedWorkWorkerPoolWorkerConfig,
    sessionId: string
  ) => string[];
  readonly delegatedWorkWorkerPoolMailboxArgs: (
    args: string[],
    config: JsonObject | undefined,
    worker: DelegatedWorkWorkerPoolWorkerConfig,
    sessionId: string,
    serverUrl: string | undefined
  ) => string[];
  readonly delegatedWorkWorkerPoolRuntimeAdmissionSummaries: (workers: readonly DelegatedWorkWorkerPoolWorkerConfig[]) => JsonObject[];
  readonly normalizeServerUrl: (input: string) => string;
  readonly serverAuthFromArgs: (args: string[]) => DelegatedWorkWorkerPoolServerAuth;
  readonly getRemoteAgentMailboxSnapshot: (
    serverUrl: string,
    auth: DelegatedWorkWorkerPoolServerAuth,
    sessionId: string
  ) => Promise<AgentMailboxSnapshot>;
  readonly listRemoteDelegatedWorkArtifactRecords: (
    serverUrl: string,
    auth: DelegatedWorkWorkerPoolServerAuth
  ) => Promise<OmegaDelegatedWorkArtifactRecord[]>;
  readonly saveRemoteDelegatedWorkArtifactRecord: (
    serverUrl: string,
    auth: DelegatedWorkWorkerPoolServerAuth,
    input: JsonObject
  ) => Promise<OmegaDelegatedWorkArtifactRecord>;
  readonly executeDelegatedWorkLaneJob: (job: {
    readonly runArgs: readonly string[];
    readonly executor: DelegatedWorkLaneExecutor;
  }, onDeliveryFailed: (failure: { readonly stops: boolean; readonly lasts: boolean }) => void) => Promise<number>;
}

export async function delegatedWorkWorkerPoolCommand(
  args: string[],
  deps: DelegatedWorkWorkerPoolCommandDeps
): Promise<number> {
  const {
    valueAfter,
    valuesAfter,
    hasFlag,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    delegatedWorkArgsUseNativeCodeWorker,
    delegatedWorkWorkerPoolConfig,
    delegatedWorkWorkerPoolString,
    delegatedWorkWorkerPoolBoolean,
    delegatedWorkWorkerPoolSessionId,
    delegatedWorkWorkerPoolWorkers,
    delegatedWorkWorkerPoolResolveRuntimeAdmissions,
    delegatedWorkWorkerPoolLearnedPolicyFromArgs,
    delegatedWorkLearnedDispatchPolicyApplication,
    delegatedWorkWorkerPoolConcurrency,
    delegatedWorkWorkerPoolMaxRetries,
    delegatedWorkWorkerPoolMailboxStorePath,
    delegatedWorkWorkerPoolDelegatedWorkStorePath,
    delegatedWorkWorkerPoolSubagentSessionStorePath,
    delegatedWorkWorkerPoolAppendRetryDeliveries,
    delegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs,
    delegatedWorkWorkerPoolMailboxArgs,
    delegatedWorkWorkerPoolRuntimeAdmissionSummaries,
    normalizeServerUrl,
    serverAuthFromArgs,
    getRemoteAgentMailboxSnapshot,
    listRemoteDelegatedWorkArtifactRecords,
    saveRemoteDelegatedWorkArtifactRecord,
    executeDelegatedWorkLaneJob
  } = deps;

  const config = await delegatedWorkWorkerPoolConfig(args);
  const remoteServerUrl = valueAfter(args, "--server") ??
    valueAfter(args, "--server-url") ??
    delegatedWorkWorkerPoolString(config, "server", "serverUrl");
  const serverUrl = remoteServerUrl !== undefined ? normalizeServerUrl(remoteServerUrl) : undefined;
  const nativeCodeWorker = delegatedWorkArgsUseNativeCodeWorker(args) ||
    delegatedWorkWorkerPoolBoolean(config, "nativeCodeWorker", "codeWorker");
  if (nativeCodeWorker && serverUrl !== undefined) {
    throw new Error("omega delegated-work worker-pool --native-code-worker currently supports local mailbox stores only. Use hosted mailbox-run daemons for remote workers.");
  }
  const auth = serverUrl !== undefined ? serverAuthFromArgs(args) : undefined;
  const sessionId = delegatedWorkWorkerPoolSessionId(args, config);
  const delegatedWorkStorePath = delegatedWorkWorkerPoolDelegatedWorkStorePath(args, config);
  const startedAt = new Date().toISOString();
  const initialSnapshot = serverUrl !== undefined && auth !== undefined
    ? await getRemoteAgentMailboxSnapshot(serverUrl, auth, sessionId)
    : await new FileAgentMailboxStore(delegatedWorkWorkerPoolMailboxStorePath(args, config)).snapshot(sessionId);
  const initialWorkers = delegatedWorkWorkerPoolWorkers(args, config, initialSnapshot);
  const learnedWorkerPoolPolicy = await delegatedWorkWorkerPoolLearnedPolicyFromArgs(
    args,
    delegatedWorkStorePath,
    serverUrl !== undefined && auth !== undefined ? { serverUrl, auth } : undefined
  );
  const directWorkerAdapterRoutes = delegatedWorkWorkerPoolDirectAdapterRoutes(initialWorkers);
  const learnedPolicyApplication = learnedWorkerPoolPolicy !== undefined
    ? delegatedWorkLearnedDispatchPolicyApplication(
        learnedWorkerPoolPolicy,
        initialWorkers.map((worker) => worker.workerId),
        directWorkerAdapterRoutes
      )
    : undefined;
  const learnedWorkers = learnedWorkerPoolPolicy !== undefined
    ? delegatedWorkWorkerPoolApplyLearnedPolicy(initialWorkers, learnedWorkerPoolPolicy, directWorkerAdapterRoutes, cleanCliJson)
    : initialWorkers;
  const workers = await delegatedWorkWorkerPoolResolveRuntimeAdmissions(
    args,
    config,
    learnedWorkers,
    serverUrl !== undefined && auth !== undefined ? { serverUrl, auth } : undefined
  );
  if (workers.length === 0) {
    throw new Error("Delegated-work worker pool requires at least one --worker or one claimable delivery in the session.");
  }
  const workerConcurrency = delegatedWorkWorkerPoolConcurrency(args, config, workers.length, learnedWorkerPoolPolicy);
  const workerExecutionMode = workerConcurrency > 1 ? "parallel" : "sequential";
  const continueOnFailure = hasFlag(args, "--continue-on-failure") ||
    delegatedWorkWorkerPoolBoolean(config, "continueOnFailure");
  const maxRetries = delegatedWorkWorkerPoolMaxRetries(args, config, learnedWorkerPoolPolicy);
  const beforeRecords = serverUrl !== undefined && auth !== undefined
    ? await listRemoteDelegatedWorkArtifactRecords(serverUrl, auth)
    : await withDelegatedWorkArtifactStore(delegatedWorkStorePath, (store) => store.list());
  const beforeRecordIds = new Set(beforeRecords.map((record) => record.id));
  const supervisedDeliveryIdsByWorker = new Map<string, Set<string>>();
  const activeDeliveryIdsByWorker = new Map<string, string[]>();
  for (const worker of workers) {
    const deliveryIds = initialSnapshot.deliveries
      .filter((delivery) => delivery.message.to.id === worker.workerId && (delivery.status === "queued" || delivery.status === "claimed"))
      .map((delivery) => delivery.id);
    supervisedDeliveryIdsByWorker.set(worker.workerId, new Set(deliveryIds));
    activeDeliveryIdsByWorker.set(worker.workerId, deliveryIds);
  }
  const retryDeliveryIds: string[] = [];
  const workerRuns: JsonObject[] = [], lastingFailures = new Set<string>();
  let activeWorkers = workers;
  for (let attempt = 1; activeWorkers.length > 0 && attempt <= maxRetries + 1; attempt += 1) {
    const jobs = activeWorkers.map((worker) => {
      const activeDeliveryIds = activeDeliveryIdsByWorker.get(worker.workerId) ?? [];
      const laneWorker = cleanCliJson({
        ...worker,
        ...(activeDeliveryIds.length > 0 ? { maxDeliveries: activeDeliveryIds.length } : {})
      }) as unknown as DelegatedWorkWorkerPoolWorkerConfig;
      return cleanCliJson({
        workerId: worker.workerId,
        attempt,
        runArgs: nativeCodeWorker
          ? delegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs(args, config, laneWorker, sessionId)
          : delegatedWorkWorkerPoolMailboxArgs(args, config, laneWorker, sessionId, serverUrl),
        executor: nativeCodeWorker ? "native_code_worker" : "delegated_work_mailbox",
        adapterId: laneWorker.adapterId,
        adapterRecordId: laneWorker.adapterRecordId,
        workerRuntimeAdmissionRecordId: laneWorker.workerRuntimeAdmissionRecordId,
        workerRuntimeAdmissionId: laneWorker.workerRuntimeAdmissionId,
        workerRuntimeId: laneWorker.workerRuntimeId,
        workerRuntimeEvalId: laneWorker.workerRuntimeEvalId,
        workerRuntimeAdmissionSelection: laneWorker.workerRuntimeAdmissionSelection
      }) as unknown as DelegatedWorkWorkerPoolJob;
    });
    const runResult = await runDelegatedWorkWorkerPoolJobs(jobs, {
      concurrency: Math.min(workerConcurrency, jobs.length),
      continueOnFailure,
      executeJob: executeDelegatedWorkLaneJob
    });
    workerRuns.push(...runResult.workerRuns); for (const workerId of runResult.lastingFailures) lastingFailures.add(workerId);
    if (!runResult.failure || attempt > maxRetries) {
      break;
    }
    const attemptSnapshot = serverUrl !== undefined && auth !== undefined
      ? await getRemoteAgentMailboxSnapshot(serverUrl, auth, sessionId)
      : await new FileAgentMailboxStore(delegatedWorkWorkerPoolMailboxStorePath(args, config)).snapshot(sessionId);
    const failedWorkerIds = new Set(runResult.workerRuns
      .filter((workerRun) => typeof workerRun.exitCode === "number" && workerRun.exitCode !== 0)
      .map((workerRun) => typeof workerRun.workerId === "string" ? workerRun.workerId : "agent:worker"));
    const nextActiveWorkers: DelegatedWorkWorkerPoolWorkerConfig[] = [];
    for (const worker of activeWorkers) {
      if (!failedWorkerIds.has(worker.workerId)) {
        continue;
      }
      const sourceDeliveryIds = activeDeliveryIdsByWorker.get(worker.workerId) ?? [];
      const retryDeliveries = await delegatedWorkWorkerPoolAppendRetryDeliveries({
        args,
        config,
        snapshot: attemptSnapshot,
        sourceDeliveryIds,
        workerId: worker.workerId,
        retryAttempt: attempt,
        serverUrl,
        auth
      });
      if (retryDeliveries.length === 0) {
        continue;
      }
      const supervised = supervisedDeliveryIdsByWorker.get(worker.workerId) ?? new Set<string>();
      for (const delivery of retryDeliveries) {
        supervised.add(delivery.id);
        retryDeliveryIds.push(delivery.id);
      }
      supervisedDeliveryIdsByWorker.set(worker.workerId, supervised);
      activeDeliveryIdsByWorker.set(worker.workerId, retryDeliveries.map((delivery) => delivery.id));
      nextActiveWorkers.push(worker);
    }
    activeWorkers = nextActiveWorkers;
  }
  const finalRunByWorker = new Map<string, JsonObject>();
  for (const workerRun of workerRuns) {
    const workerId = typeof workerRun.workerId === "string" ? workerRun.workerId : "agent:worker";
    finalRunByWorker.set(workerId, workerRun.exitCode === 0 && lastingFailures.has(workerId) ? { ...workerRun, exitCode: 1 } : workerRun);
  }
  const failure = [...finalRunByWorker.values()].some((workerRun) => typeof workerRun.exitCode === "number" && workerRun.exitCode !== 0);
  const endedAt = new Date().toISOString();
  const finalSnapshot = serverUrl !== undefined && auth !== undefined
    ? await getRemoteAgentMailboxSnapshot(serverUrl, auth, sessionId)
    : await new FileAgentMailboxStore(delegatedWorkWorkerPoolMailboxStorePath(args, config)).snapshot(sessionId);
  const afterRecords = serverUrl !== undefined && auth !== undefined
    ? await listRemoteDelegatedWorkArtifactRecords(serverUrl, auth)
    : await withDelegatedWorkArtifactStore(delegatedWorkStorePath, (store) => store.list());
  const newWorkerRecords = afterRecords.filter((record) => !beforeRecordIds.has(record.id) && record.kind === "delegated_work_session");
  const supervisedDeliveryIds = uniqueCliStrings([...supervisedDeliveryIdsByWorker.values()].flatMap((ids) => [...ids]));
  const workerInputs = workers.map((worker) => {
    const workerId = worker.workerId;
    const workerRun = finalRunByWorker.get(workerId);
    const workerSupervisedDeliveryIds = [...(supervisedDeliveryIdsByWorker.get(workerId) ?? new Set<string>())];
    const finalDeliveries = finalSnapshot.deliveries.filter((delivery) => workerSupervisedDeliveryIds.includes(delivery.id));
    const deliveryRefs = finalDeliveries.map((delivery) => `omega://agent-mailbox-deliveries/${delivery.id}`);
    const workItemIds = uniqueCliStrings(finalDeliveries
      .map((delivery) => delivery.message.taskId)
      .filter((taskId): taskId is string => typeof taskId === "string" && taskId.trim() !== ""));
    const delegatedWorkRecordIds = newWorkerRecords
      .filter((record) => isDelegatedWorkSession(record.artifact) && (
        record.artifact.worker.id === workerId ||
        (record.artifact.workItemId !== undefined && workItemIds.includes(record.artifact.workItemId)) ||
        record.artifact.evidenceRefs.some((ref) => deliveryRefs.includes(ref))
      ))
      .map((record) => record.id);
    const exitCode = typeof workerRun?.exitCode === "number" ? workerRun.exitCode : 1;
    const attempts = workerRuns.filter((item) => item.workerId === workerId).length;
    const workerRetryDeliveryIds = finalDeliveries
      .filter((delivery) => typeof delivery.parentDeliveryId === "string")
      .map((delivery) => delivery.id);
    const processed = delegatedWorkRecordIds.length;
    const acknowledged = finalDeliveries.filter((delivery) => delivery.acknowledgement !== undefined).length;
    const pending = finalDeliveries.filter((delivery) => delivery.acknowledgement === undefined).length;
    return cleanCliJson({
      workerId,
      status: exitCode !== 0 ? "failed" : processed === 0 ? "idle" : "ready",
      adapterId: worker.adapterId,
      adapterRecordId: typeof workerRun?.adapterRecordId === "string" ? workerRun.adapterRecordId : worker.adapterRecordId,
      runtimeKind: worker.runtimeKind,
      roles: worker.roles,
      capabilityRefs: worker.capabilityRefs,
      deliveryIds: finalDeliveries.map((delivery) => delivery.id),
      retryDeliveryIds: workerRetryDeliveryIds,
      delegatedWorkRecordIds,
      attempts,
      retried: workerRetryDeliveryIds.length,
      processed,
      acknowledged,
      pending,
      failed: exitCode === 0 ? 0 : 1,
      exitCode,
      evidenceRefs: delegatedWorkRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-worker-pool",
        workerExecutor: nativeCodeWorker ? "native_code_worker" : "delegated_work_mailbox",
        workerRuntimeAdmissionRecordId: worker.workerRuntimeAdmissionRecordId,
        workerRuntimeAdmissionId: worker.workerRuntimeAdmissionId,
        workerRuntimeId: worker.workerRuntimeId,
        workerRuntimeEvalId: worker.workerRuntimeEvalId,
        workerRuntimeEvalScore: worker.workerRuntimeEvalScore,
        workerRuntimeAdmissionStatus: worker.workerRuntimeAdmissionStatus,
        workerRuntimeAdmissionSelection: worker.workerRuntimeAdmissionSelection,
        ...(typeof workerRun?.stoppedReason === "string" ? { stoppedReason: workerRun.stoppedReason } : {})
      }
    });
  });
  const workerRuntimeAdmissions = delegatedWorkWorkerPoolRuntimeAdmissionSummaries(workers);
  const receiptId = valueAfter(args, "--receipt-id") ?? valueAfter(args, "--pool-receipt-id");
  const poolId = valueAfter(args, "--pool-id") ??
    delegatedWorkWorkerPoolString(config, "poolId") ??
    `worker-pool-${sanitizeCliId(sessionId)}`;
  const planId = valueAfter(args, "--plan-id") ?? delegatedWorkWorkerPoolString(config, "planId");
  const supervisorId = valueAfter(args, "--supervisor") ??
    valueAfter(args, "--supervisor-id") ??
    delegatedWorkWorkerPoolString(config, "supervisorId") ??
    "agent:main";
  const receipt = createOmegaDelegatedWorkerSupervisorPoolReceipt(cleanCliJson({
    ...(receiptId !== undefined ? { receiptId } : {}),
    poolId,
    windowStartedAt: startedAt,
    windowEndedAt: endedAt,
    supervisor: { id: supervisorId, kind: "agent" },
    ...(planId !== undefined ? { planId } : {}),
    sessionId,
    workerExecutionMode,
    workerConcurrency,
    workers: workerInputs,
    deliveryIds: supervisedDeliveryIds,
    retryDeliveryIds,
    delegatedWorkRecordIds: newWorkerRecords.map((record) => record.id),
    evidenceRefs: newWorkerRecords.map((record) => `omega://delegated-work-artifact-records/${record.id}`),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-worker-pool",
      ...(serverUrl !== undefined ? { serverUrl } : { mailboxStorePath: delegatedWorkWorkerPoolMailboxStorePath(args, config) }),
      subagentSessionStorePath: delegatedWorkWorkerPoolSubagentSessionStorePath(args, config),
      workerExecutor: nativeCodeWorker ? "native_code_worker" : "delegated_work_mailbox",
      workerExecutionMode,
      workerConcurrency,
      ...(learnedPolicyApplication !== undefined ? { learnedWorkerPoolPolicy: learnedPolicyApplication } : {}),
      ...(workerRuntimeAdmissions.length > 0 ? { workerRuntimeAdmissions } : {}),
      retryPolicy: {
        maxRetries,
        retryDeliveryIds
      }
    }
  }) as unknown as Parameters<typeof createOmegaDelegatedWorkerSupervisorPoolReceipt>[0]);
  const recordInput = cleanCliJson({
    ...(valueAfter(args, "--record-id") !== undefined ? { id: valueAfter(args, "--record-id")! } : {}),
    artifact: receipt,
    source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-worker-pool",
    tags: uniqueCliStrings(["worker-supervisor-pool", "worker-pool", sessionId, ...valuesAfter(args, "--tag")]),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-worker-pool",
      workerExecutor: nativeCodeWorker ? "native_code_worker" : "delegated_work_mailbox",
      workerExecutionMode,
      workerConcurrency,
      ...(learnedPolicyApplication !== undefined ? { learnedWorkerPoolPolicy: learnedPolicyApplication } : {}),
      ...(workerRuntimeAdmissions.length > 0 ? { workerRuntimeAdmissions } : {}),
      retryPolicy: {
        maxRetries,
        retryDeliveryIds
      }
    }
  }) as unknown as Parameters<OmegaDelegatedWorkArtifactStore["save"]>[0];
  const poolRecord = serverUrl !== undefined && auth !== undefined
    ? await saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth, recordInput as unknown as JsonObject)
    : await withDelegatedWorkArtifactStore(delegatedWorkStorePath, (store) => store.save(recordInput));
  const result = cleanCliJson({
    poolId,
    sessionId,
    ...(planId !== undefined ? { planId } : {}),
    ...(serverUrl !== undefined ? { serverUrl } : { mailboxStorePath: delegatedWorkWorkerPoolMailboxStorePath(args, config) }),
    delegatedWorkStorePath: serverUrl === undefined ? delegatedWorkStorePath : undefined,
    subagentSessionStorePath: delegatedWorkWorkerPoolSubagentSessionStorePath(args, config),
    workerExecutor: nativeCodeWorker ? "native_code_worker" : "delegated_work_mailbox",
    workerExecutionMode,
    workerConcurrency,
    learnedWorkerPoolPolicy: learnedPolicyApplication,
    ...(workerRuntimeAdmissions.length > 0 ? { workerRuntimeAdmissions } : {}),
    retryPolicy: {
      maxRetries,
      retryDeliveryIds
    },
    workers: workerRuns,
    workerRecords: newWorkerRecords.map(omegaDelegatedWorkArtifactRecordToJson),
    poolRecord: omegaDelegatedWorkArtifactRecordToJson(poolRecord),
    metrics: receipt.metrics
  });
  if (hasFlag(args, "--json")) {
    writeJson(result);
  } else {
    process.stdout.write(`Worker supervisor pool: ${poolRecord.id} ${receipt.status}; processed ${receipt.metrics.processed}/${receipt.metrics.dispatched} deliveries across ${receipt.metrics.workers} workers.\n`);
  }
  return failure || receipt.status === "blocked" ? 1 : 0;
}

function delegatedWorkWorkerPoolDirectAdapterRoutes(
  workers: readonly DelegatedWorkWorkerPoolWorkerConfig[]
): Map<string, string> {
  const routes = new Map<string, string>();
  for (const worker of workers) {
    const adapterRecordId = worker.adapterRecordId ?? worker.adapterId;
    if (adapterRecordId !== undefined) {
      routes.set(worker.workerId, adapterRecordId);
    }
  }
  return routes;
}

function delegatedWorkWorkerPoolApplyLearnedPolicy(
  workers: readonly DelegatedWorkWorkerPoolWorkerConfig[],
  policy: DelegatedWorkDispatchLearnedPolicy,
  directRoutes: ReadonlyMap<string, string>,
  cleanCliJson: (value: Record<string, unknown>) => JsonObject
): DelegatedWorkWorkerPoolWorkerConfig[] {
  return workers.map((worker) => {
    if (directRoutes.has(worker.workerId)) {
      return worker;
    }
    const adapterRecordId = policy.workerAdapterRoutes.get(worker.workerId);
    const routeMetadata = policy.workerRouteMetadata.get(worker.workerId);
    if (adapterRecordId === undefined && routeMetadata === undefined) {
      return worker;
    }
    return cleanCliJson({
      ...worker,
      ...(adapterRecordId !== undefined ? { adapterRecordId } : {}),
      ...(routeMetadata?.workerAdapterId !== undefined && worker.adapterId === undefined ? { adapterId: routeMetadata.workerAdapterId } : {}),
      ...(routeMetadata?.workerRuntimeAdmissionRecordId !== undefined && worker.workerRuntimeAdmissionRecordId === undefined
        ? { workerRuntimeAdmissionRecordId: routeMetadata.workerRuntimeAdmissionRecordId }
        : {}),
      ...(routeMetadata?.workerRuntimeAdmissionId !== undefined && worker.workerRuntimeAdmissionId === undefined
        ? { workerRuntimeAdmissionId: routeMetadata.workerRuntimeAdmissionId }
        : {}),
      ...(routeMetadata?.workerRuntimeId !== undefined && worker.workerRuntimeId === undefined ? { workerRuntimeId: routeMetadata.workerRuntimeId } : {}),
      ...(routeMetadata?.workerRuntimeEvalId !== undefined && worker.workerRuntimeEvalId === undefined ? { workerRuntimeEvalId: routeMetadata.workerRuntimeEvalId } : {}),
      ...(routeMetadata?.workerRuntimeEvalScore !== undefined && worker.workerRuntimeEvalScore === undefined
        ? { workerRuntimeEvalScore: routeMetadata.workerRuntimeEvalScore }
        : {}),
      ...(routeMetadata?.workerRuntimeAdmissionStatus !== undefined && worker.workerRuntimeAdmissionStatus === undefined
        ? { workerRuntimeAdmissionStatus: routeMetadata.workerRuntimeAdmissionStatus }
        : {}),
      ...(routeMetadata?.workerRuntimeControlReady !== undefined && worker.workerRuntimeControlReady === undefined
        ? { workerRuntimeControlReady: routeMetadata.workerRuntimeControlReady }
        : {}),
      ...(routeMetadata?.workerRuntimeControlAnswers !== undefined && worker.workerRuntimeControlAnswers === undefined
        ? { workerRuntimeControlAnswers: routeMetadata.workerRuntimeControlAnswers }
        : {}),
      ...(routeMetadata?.workerRuntimeQuestionEvents !== undefined && worker.workerRuntimeQuestionEvents === undefined
        ? { workerRuntimeQuestionEvents: routeMetadata.workerRuntimeQuestionEvents }
        : {}),
      ...(routeMetadata?.workerRuntimeAnsweredQuestionRate !== undefined && worker.workerRuntimeAnsweredQuestionRate === undefined
        ? { workerRuntimeAnsweredQuestionRate: routeMetadata.workerRuntimeAnsweredQuestionRate }
        : {}),
      ...(routeMetadata?.workerRuntimeAdmissionSelection !== undefined && worker.workerRuntimeAdmissionSelection === undefined
        ? { workerRuntimeAdmissionSelection: routeMetadata.workerRuntimeAdmissionSelection }
        : {}),
      ...(routeMetadata?.runtimeKind !== undefined && worker.runtimeKind === undefined ? { runtimeKind: routeMetadata.runtimeKind } : {}),
      ...(Array.isArray(routeMetadata?.roles) && worker.roles === undefined ? { roles: routeMetadata.roles } : {}),
      ...(Array.isArray(routeMetadata?.capabilityRefs) && worker.capabilityRefs === undefined ? { capabilityRefs: routeMetadata.capabilityRefs } : {})
    }) as unknown as DelegatedWorkWorkerPoolWorkerConfig;
  });
}
