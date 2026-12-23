// A typed client for the `/studio/v1` protocol: one concern. It is browser-safe (fetch only, type-only
// imports), authorizes every request with the token from the page link, and reads streams with the
// fetch-based SSE reader, so the same client serves the Studio page, tests and scripts.

import type { StudioErrorBody } from "../errors.js";
import type { StudioHistoryPage, StudioRunState, StudioThreadState } from "../history.js";
import type { StudioGraphDocument } from "../graph.js";
import type { StudioInfo } from "../info.js";
import type {
  StudioKeyedStoreItem, StudioKeyedStoreNamespacesQuery, StudioKeyedStorePut, StudioKeyedStoreSearch, StudioKeyedStoreSearchResult,
  StudioMemoryCreate, StudioMemoryRecord, StudioMemoryUpdate, StudioRunMemory, StudioRunMemoryQuery, StudioRunStoreItem, StudioRunStoreItems, StudioRunStoreNamespaces,
  StudioRunStoreNamespacesQuery, StudioRunStoreSearch, StudioRunStorePut, StudioRunStorePutResult, StudioRunStoreDeleteResult
} from "../memory.js";
import type {
  StudioProjectMemoryBlocks, StudioProjectMemoryErase, StudioProjectMemoryErased, StudioProjectMemoryRecords, StudioProjectMemoryRecordsQuery
} from "../memory-project.js";
import type { StudioEntry, StudioEntryList } from "../manifest.js";
import type { StudioEntrySchemas } from "../schemas.js";
import type { StudioEntrySubgraphs } from "../subgraphs.js";
import type { StudioHandoffGraph } from "../handoffs.js";
import type { StudioThreadHistoryRequest } from "../history-query.js";
import type {
  StudioEntryRunRequest, StudioRunListPage, StudioRunRequestView, StudioRunView, StudioThread, StudioThreadCreateRequest, StudioThreadDeleted, StudioThreadDeleteOptions,
  StudioThreadCount, StudioThreadCountRequest, StudioThreadList, StudioThreadSelectedList, StudioThreadUpdateRequest
} from "../thread.js";
import { STUDIO_STARTED_IN_HEADER } from "../auth.js";
import type { StudioCheckpointState } from "../history.js";
import type { StudioDeploymentErased } from "../deployment-erase.js";
import type { RunControlRecord as StudioDeploymentControlRecord } from "../run-control.js";
import type { StudioContinueRequest, StudioResumeRequest } from "../run.js";
import type { StudioRunDrift } from "../drift.js";
import type { StudioRunSteerResult } from "../run-steer.js";
import type { StudioSocietyControlRequest, StudioSocietyControlResult } from "../society-control.js";
import type { StudioTeamAddResult } from "../team.js";
import { parseStudioBulkCancelRequest, type StudioBulkCancelControlResult, type StudioBulkCancelResult, type StudioCancelAction, type StudioRunControlAnswer, type StudioRunPolicy, type StudioStreamMode } from "../stream-modes.js";
import type { StudioChatEditRequest, StudioChatRetryRequest, StudioChatSendRequest, StudioChatView } from "../chat.js";
import type {
  StudioPreset, StudioPresetCatalog, StudioPresetCount, StudioPresetCreateRequest, StudioPresetDefaultAnswer, StudioPresetDeleted, StudioPresetDiff, StudioPresetFilter,
  StudioPresetSearchRequest, StudioPresetSearchResult, StudioPresetUpdateRequest, StudioPresetVersionRequest
} from "../presets.js";
import {
  STUDIO_DATASET_BULK_CONTENT_TYPES,
  type StudioDataset, type StudioDatasetDeleted, type StudioDatasetList, type StudioDatasetRowAdded, type StudioDatasetRowDeleted, type StudioDatasetRowPreview, type StudioDatasetRowRequest,
  type StudioDatasetRowUpdate, type StudioDatasetRowUpdated, type StudioDatasetRowsAdded, type StudioDatasetBulkFormat, type StudioDatasetVersion, type StudioDatasetVersionList
} from "../dataset.js";
import {
  parseStudioEvaluatorCreateRequest, parseStudioEvaluatorVersion, parseStudioEvaluatorList, parseStudioEvaluatorDeleted,
  type StudioEvaluatorCreateRequest, type StudioEvaluatorVersion, type StudioEvaluatorList, type StudioEvaluatorDeleted
} from "../evaluator-registry.js";
import type { StudioExperiment, StudioExperimentCreateRequest, StudioExperimentDeleted, StudioExperimentList } from "../experiment.js";
import type { StudioExperimentComparison } from "../experiment-compare.js";
import { parseStudioPromptList, parseStudioPromptTagDeleted, parseStudioPromptTagList, parseStudioPromptTagRequest, parseStudioPromptTagSet, parseStudioPromptVersionAnswer, parseStudioPromptVersionList, parseStudioPromptVersionRequest, type StudioPromptList, type StudioPromptListQuery, type StudioPromptTagDeleted, type StudioPromptTagList, type StudioPromptTagSet, type StudioPromptVersionAnswer, type StudioPromptVersionList, type StudioPromptVersionRequest } from "../prompts.js";
import {
  parseStudioAnnotationQueueAddRequest, parseStudioAnnotationQueueRequest, parseStudioAnnotationQueueReviewRequest, STUDIO_ANNOTATION_QUEUE_PROTOCOL,
  type StudioAnnotationQueue, type StudioAnnotationQueueAdded, type StudioAnnotationQueueAnswer, type StudioAnnotationQueueClaim, type StudioAnnotationQueueDeleted,
  type StudioAnnotationQueueItemList, type StudioAnnotationQueueList, type StudioAnnotationQueueQuery, type StudioAnnotationQueueRequest,
  type StudioAnnotationQueueReviewed, type StudioAnnotationQueueReviewRequest
} from "../annotation-queue.js";
import { parseStudioRunFeedback, parseStudioRunFeedbackDeleted, parseStudioRunFeedbackList, parseStudioRunFeedbackRequest, parseStudioRunFeedbackCreated, STUDIO_RUN_FEEDBACK_SOURCE_HEADER, type StudioRunFeedback, type StudioRunFeedbackDeleted, type StudioRunFeedbackList, type StudioRunFeedbackQuery, type StudioRunFeedbackRequest } from "../run-feedback.js";
import { parseStudioTracingProject, parseStudioTracingProjectCreateRequest, parseStudioTracingProjectCreated, parseStudioTracingProjectDeleted, parseStudioTracingProjectList, parseStudioTracingProjectUpdateRequest, type StudioTracingProject, type StudioTracingProjectCreateRequest, type StudioTracingProjectDeleted, type StudioTracingProjectList, type StudioTracingProjectQuery, type StudioTracingProjectUpdateRequest } from "../project.js";
import { parseStudioRunEvaluationRequest, parseStudioRunEvaluation, parseStudioRunEvaluationList, type StudioRunEvaluationRequest, type StudioRunEvaluation, type StudioRunEvaluationList } from "../run-evaluation.js";
import { parseStudioSubgraphCheckpoints, type StudioForkPreview, type StudioForkRequest, type StudioForkResult, type StudioSubgraphCheckpoints, type StudioThreadCopyRequest, type StudioThreadSeedRequest, type StudioThreadStateUpdate, type StudioThreadStateUpdateResult } from "../fork.js";
import type { StudioThreadImportRequest } from "../thread-import.js";
import type { StudioNodeSource, StudioSourceSaved, StudioSourceSaveRequest, StudioSourceUndoRequest } from "../source.js";
import type { StudioInterruptsResolved, StudioInterruptsResolveRequest } from "../interrupt.js";
import type { StudioThreadPruneRequest, StudioThreadPruneResult } from "../thread-prune.js";
import { parseStudioRunShareCreated, parseStudioRunShareList, parseStudioRunShareRevoked, parseStudioRunShareStatus, parseStudioRunShareRequest, type StudioRunShareCreated, type StudioRunShareList, type StudioRunShareRequest, type StudioRunShareRevoked, type StudioRunShareStatus } from "../run-share.js";
import { parseStudioRunStats, type StudioRunStats } from "../run-stats.js";
import { getRunAnalytics, type StudioRunAnalytics, type StudioRunAnalyticsQuery } from "../run-analytics.js";
import { resolveInterrupts, type StudioResolveOptions } from "./controls.js"; import { decideApproval, getApproval, listApprovals, type StudioApprovalQuery } from "./approvals.js"; import type { ApprovalDecided, ApprovalDecideRequest, ApprovalList, ApprovalRecordV1 } from "../approvals.js";
import { withClosingRevisionRetry, withStaleSocketRetry, withStudioToken, type StudioFetch } from "./fetch.js";
import { openStudioEventStream, type StudioEventStream, type StudioEventStreamOptions } from "./sse.js";

export interface StudioClientOptions {
  /** Such as `http://127.0.0.1:4191` (the page uses its own origin). */
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: StudioFetch;
  /** A Studio page's own client: each run it starts (run, runOnThread, runBatch) says so, see StudioRunOptions.startedIn. */
  readonly startedIn?: "graph";
}

/** Filters and paging for listRuns (GET /studio/v1/runs); every field is optional. */
export interface StudioRunListQuery {
  readonly traceId?: string;
  readonly status?: string;
  readonly feedbackKey?: string; // with feedbackValue: only that value, compared as text
  readonly feedbackValue?: string;
  readonly project?: string; // a tracing project id: only the runs recorded into it
  readonly cron?: string; // a schedule (cron) id: only the runs it started, its firings and its Run nows
  readonly since?: string; // an ISO instant: only runs created at or after it
  readonly until?: string; // an ISO instant: only runs created before it
  readonly entry?: string; // an entry id, or "(none)" for runs with no entry, as run analytics groups them
  readonly model?: string; // a model label, or "(unnamed)", "(none)" or "(unknown)", as run analytics groups them
  readonly limit?: number;
  readonly offset?: number;
}

/** Which runs a bulk cancel stops: up to 100 run ids, or a thread's queued (`pending`), `running` or `all` of both. */
export type StudioBulkCancelSelection = { readonly action?: StudioCancelAction; readonly reason?: string } &
  ({ readonly runIds: readonly string[] } | { readonly threadId: string; readonly status: "pending" | "running" | "all" });
export interface StudioRunOptions {
  /** Answer 202 at the run's first event (a background run; `join` waits for it). */
  readonly background?: boolean;
  /** Replaying the same key returns the same run and starts no second one (kept 24 hours). */
  readonly idempotencyKey?: string;
  /** A Studio page's own Graph start: the run's stamp (startedBy) says a person started it in Graph. */
  readonly startedIn?: "graph";
}

/** What a deployment stop asks for (POST /studio/v1/deployment/stop); the server records who asked. */
export interface StudioDeploymentStopInput {
  readonly reason?: string;
  /** Also cancel runs already in progress (default false: they keep going). */
  readonly cancelInFlight?: boolean;
}

/** What a deployment resume names (POST /studio/v1/deployment/resume); the server records who asked. */
export interface StudioDeploymentResumeInput {
  /**
   * The shared row version for the resume's compare-and-set, taken from the stop GET. If the row or this server is
   * stopped, a different row version answers 409, even if the row reads running and only this server is stopped.
   * Without a version, a stopped row can be lifted only at a version this server wrote for the same actor in the mode it requested; while the row reads running, it lifts this server's local stop, including an emergency stop it kept.
   */
  readonly version?: number;
  readonly reason?: string;
}

/** The deployment's stop state: `stopped` is null while it accepts new work. */
export interface StudioDeploymentStopState {
  /** The stop GET can report this server's stronger local emergency ahead of a weaker peer stop on the shared row. */
  readonly stopped: { readonly at: string; readonly by: string; readonly reason?: string; readonly cancelInFlight: boolean } | null;
  /** On a bound stop GET, the shared row version a resume names for its compare-and-set. */
  readonly version?: number;
  /** On a read: the last stop, emergency stop or resume this server process applied (omega.run-control/v1), when there is one. */
  readonly control?: StudioDeploymentControlRecord;
}

/** A stop or resume answer: the stop state and the run-control record of this action (applied, or a noop). */
export interface StudioDeploymentControlled extends StudioDeploymentStopState {
  readonly control: StudioDeploymentControlRecord;
}

/** The runs one batch started, in the order they were sent (POST /studio/v1/runs/batch). */
export interface StudioRunBatch { readonly runs: readonly StudioRunView[] }

export type StudioStreamHandlers = Pick<StudioEventStreamOptions, "onFrame" | "onHeartbeat" | "onReconnect" | "lastEventId" | "signal">;

/** A run file read through {@link StudioClient.getRunFile}. */
export interface StudioRunFileDownload {
  readonly name: string;
  readonly mediaType: string;
  readonly data: Uint8Array;
}

/** A refused request, with the server's error code. */
export class StudioClientError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "StudioClientError";
  }
}

export class StudioClient {
  private readonly base: string;
  private readonly doFetch: StudioFetch;

  constructor(private readonly options: StudioClientOptions) {
    this.base = options.baseUrl.replace(/\/+$/, "");
    this.doFetch = options.fetch ?? withClosingRevisionRetry(withStaleSocketRetry((input, init) => fetch(input, init)));
  }

  /** Streams a `/studio/v1` path with this client's token; `open` streams (true) never end on `studio.end`. */
  openStream(path: string, handlers: StudioStreamHandlers, open = false): StudioEventStream {
    return openStudioEventStream({
      ...handlers, url: this.base + path, token: this.options.token, fetch: this.doFetch, ...(open ? { isTerminal: () => false } : {})
    });
  }

  /** Apply a set of waiting decisions in one resume, retaining one receipt per interrupt. */
  resolveInterrupts(request: StudioInterruptsResolveRequest, options: StudioResolveOptions = {}): Promise<StudioInterruptsResolved> {
    return resolveInterrupts(this, request, options);
  }

  info(): Promise<StudioInfo> { return this.get("/studio/v1/info"); }

  /** Whether the deployment is stopped, and by whom. */
  getDeploymentStop(): Promise<StudioDeploymentStopState> { return this.get("/studio/v1/deployment/stop"); }
  /** Stops new work on the deployment (a resume lets it in again); the answer carries the action's run-control record. */
  stopDeployment(input: StudioDeploymentStopInput = {}): Promise<StudioDeploymentControlled> {
    return this.send("POST", "/studio/v1/deployment/stop", input);
  }
  /** Lets the deployment accept new work again; pass `version` from GET or control.version to lift the stop it showed. */
  resumeDeployment(input: StudioDeploymentResumeInput = {}): Promise<StudioDeploymentControlled> { return this.send("POST", "/studio/v1/deployment/resume", input); }

  entries(): Promise<StudioEntryList> { return this.get("/studio/v1/entries"); }
  entry(entryId: string): Promise<StudioEntry> { return this.get(`/studio/v1/entries/${enc(entryId)}`); }
  /** The entry's declared graph, with nested graphs opened `xray` levels deep. */
  entryGraph(entryId: string, xray = 0): Promise<StudioGraphDocument> {
    return this.get(`/studio/v1/entries/${enc(entryId)}/graph${xray > 0 ? `?xray=${xray}` : ""}`);
  }
  /** The entry's declared schemas (input from the manifest; null where nothing was declared). */
  entrySchemas(entryId: string): Promise<StudioEntrySchemas> { return this.get(`/studio/v1/entries/${enc(entryId)}/schemas`); }
  /**
   * The entry's nested workflow and map graphs with the schemas each declares. Without `namespace` it lists the root's
   * direct children (every level with `recurse: true`); with one it lists that subgraph (and its descendants with `recurse: true`).
   */
  entrySubgraphs(entryId: string, options: { readonly namespace?: string; readonly recurse?: boolean } = {}): Promise<StudioEntrySubgraphs> {
    const namespace = Object.hasOwn(options, "namespace") ? options.namespace : undefined;
    const recurse = Object.hasOwn(options, "recurse") ? options.recurse : undefined;
    if (namespace !== undefined && (typeof namespace !== "string" || namespace === "")) {
      return Promise.reject(new StudioClientError(400, "invalid_request", "namespace must be a non-empty string", { field: "namespace" }));
    }
    if (recurse !== undefined && typeof recurse !== "boolean") {
      return Promise.reject(new StudioClientError(400, "invalid_request", "recurse must be true or false", { field: "recurse" }));
    }
    const base = `/studio/v1/entries/${enc(entryId)}/subgraphs${namespace === undefined ? "" : `/${enc(namespace)}`}`;
    return this.get(recurse === undefined ? base : `${base}?recurse=${recurse}`);
  }
  /** The handoff routes the entry's agent specs declare, with their approval locks (handoffs.ts). */
  entryHandoffs(entryId: string): Promise<StudioHandoffGraph> { return this.get(`/studio/v1/entries/${enc(entryId)}/handoffs`); }

  createThread(request: StudioThreadCreateRequest = {}, idempotencyKey?: string): Promise<StudioThread> {
    return this.send("POST", "/studio/v1/threads", request, idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey });
  }

  /** With `select`, each thread carries only the selected fields and `id`. */
  listThreads(query: Record<string, string> & { readonly select: string }): Promise<StudioThreadSelectedList>;
  listThreads(query?: Record<string, string>): Promise<StudioThreadList>;
  listThreads(query: Record<string, string> = {}): Promise<StudioThreadList | StudioThreadSelectedList> {
    return this.get(`/studio/v1/threads${querySuffix(new URLSearchParams(query))}`);
  }

  /** How many threads listThreads returns across all pages for these filters. */
  countThreads(filters: StudioThreadCountRequest = {}): Promise<StudioThreadCount> { return this.send("POST", "/studio/v1/threads/count", filters); }

  getThread(threadId: string): Promise<StudioThread> { return this.get(`/studio/v1/threads/${enc(threadId)}`); }
  updateThread(threadId: string, update: StudioThreadUpdateRequest): Promise<StudioThread> {
    return this.send("PATCH", `/studio/v1/threads/${enc(threadId)}`, update);
  }
  /** Erases this deployment's data (serve mode): the host bridge database first, then every thread. 500 `erase_incomplete` keeps the records. */
  eraseDeploymentData(deploymentId: string): Promise<StudioDeploymentErased> { return this.send("DELETE", `/studio/v1/deployments/${enc(deploymentId)}/data`); }
  deleteThread(threadId: string, options: StudioThreadDeleteOptions = {}): Promise<StudioThreadDeleted> {
    const erase = Object.hasOwn(options, "eraseTranscript") && options.eraseTranscript === true ? "?eraseTranscript=true" : "";
    return this.send("DELETE", `/studio/v1/threads/${enc(threadId)}${erase}`);
  }
  /** Deletes up to 100 threads independently, skipping busy and missing ones, and those updated since `updatedBefore` (thread-prune.ts). */
  pruneThreads(request: StudioThreadPruneRequest): Promise<StudioThreadPruneResult> { return this.send("POST", "/studio/v1/threads/prune", request); }
  threadRuns(threadId: string): Promise<StudioRunListPage> { return this.get(`/studio/v1/threads/${enc(threadId)}/runs`); }
  /** The newest run's state, or a checkpoint snapshot from any run linked to this thread. */
  threadState(threadId: string, options: { checkpointId?: string; subgraphs?: boolean } = {}): Promise<StudioThreadState> {
    const query = [
      ...(options.checkpointId === undefined ? [] : [`checkpointId=${enc(options.checkpointId)}`]),
      ...(options.subgraphs === undefined ? [] : [`subgraphs=${options.subgraphs}`])
    ].join("&");
    return this.get(`/studio/v1/threads/${enc(threadId)}/state${query === "" ? "" : `?${query}`}`);
  }
  threadHistory(threadId: string, page: { limit?: number; before?: string } = {}): Promise<StudioHistoryPage> {
    return this.get(`/studio/v1/threads/${enc(threadId)}/history${pageQuery(page)}`);
  }

  /** A thread's history asked with LangGraph's body (`limit`, `before`, `metadata`, `checkpoint`): the same page as the GET form. */
  queryThreadHistory(threadId: string, request: StudioThreadHistoryRequest = {}): Promise<StudioHistoryPage> {
    return this.send("POST", `/studio/v1/threads/${enc(threadId)}/history`, request);
  }

  /** A stateful run on a thread. */
  runOnThread(threadId: string, request: StudioEntryRunRequest, options: StudioRunOptions = {}): Promise<StudioRunView> {
    return this.send("POST", `/studio/v1/threads/${enc(threadId)}/runs`, request, runHeaders(this.started(options)));
  }

  /** A stateless run: no thread is created or kept. */
  run(request: StudioEntryRunRequest, options: StudioRunOptions = {}): Promise<StudioRunView> {
    return this.send("POST", "/studio/v1/runs", request, runHeaders(this.started(options)));
  }

  /**
   * Starts 1 to 100 stateless background runs in order (POST /studio/v1/runs/batch). Send the same `idempotencyKey` on a
   * retry: runs that already started are returned, not started again.
   */
  runBatch(requests: readonly StudioEntryRunRequest[], options: Pick<StudioRunOptions, "idempotencyKey"> = {}): Promise<StudioRunBatch> {
    return this.send("POST", "/studio/v1/runs/batch", { runs: requests }, {
      ...(options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey }),
      ...(this.options.startedIn === undefined ? {} : { [STUDIO_STARTED_IN_HEADER]: this.options.startedIn })
    });
  }

  /** Control one society member. The route stores only a digest of a steer note in its receipt. */
  societyMemberControl(runId: string, taskId: string, request: StudioSocietyControlRequest): Promise<StudioSocietyControlResult> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/society/members/${enc(taskId)}/control`, request);
  }

  /** Hold or release a society's admissions. */
  societyControl(runId: string, request: StudioSocietyControlRequest): Promise<StudioSocietyControlResult> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/society/control`, request);
  }

  /** A run start's options with this client's own `startedIn` (a Studio page's client) when the call names none. */
  private started(options: StudioRunOptions): StudioRunOptions {
    return options.startedIn !== undefined || this.options.startedIn === undefined ? options : { ...options, startedIn: this.options.startedIn };
  }

  /** Evaluations of an existing run; these methods never execute the entry again. */
  readonly runs = {
    evaluate: async (runId: string, request: StudioRunEvaluationRequest): Promise<StudioRunEvaluation> => parseStudioRunEvaluation(await this.send("POST", `/studio/v1/runs/${enc(runId)}/evaluations`, parseStudioRunEvaluationRequest(request))),
    listEvaluations: async (runId: string): Promise<StudioRunEvaluationList> => parseStudioRunEvaluationList(await this.get(`/studio/v1/runs/${enc(runId)}/evaluations`))
  };

  /**
   * Public share links of a finished run (studio-run-share/1). `create` answers the link once (its token and url are null on an
   * idempotent replay); a live share answers 409 `share_exists` unless `rotate` is true. `status` and `list` never carry a token.
   */
  readonly shares = {
    create: async (runId: string, request: StudioRunShareRequest = {}, options: { readonly rotate?: boolean; readonly idempotencyKey?: string } = {}): Promise<StudioRunShareCreated> =>
      parseStudioRunShareCreated(await this.send("POST", `/studio/v1/runs/${enc(runId)}/share${options.rotate === true ? "?rotate=true" : ""}`, parseStudioRunShareRequest(request),
        options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey })),
    status: async (runId: string): Promise<StudioRunShareStatus> => parseStudioRunShareStatus(await this.get(`/studio/v1/runs/${enc(runId)}/share`)),
    list: async (runId: string, query: { readonly limit?: number; readonly cursor?: string } = {}): Promise<StudioRunShareList> => {
      const params = [...(query.limit === undefined ? [] : [`limit=${enc(String(query.limit))}`]), ...(query.cursor === undefined ? [] : [`cursor=${enc(query.cursor)}`])];
      return parseStudioRunShareList(await this.get(`/studio/v1/runs/${enc(runId)}/shares${params.length === 0 ? "" : `?${params.join("&")}`}`));
    },
    revoke: async (runId: string): Promise<StudioRunShareRevoked> => parseStudioRunShareRevoked(await this.send("DELETE", `/studio/v1/runs/${enc(runId)}/share`))
  };

  /** Annotation queues (studio-annotation-queue/1): runs for people to review one at a time; a review writes the run's feedback. */
  readonly annotationQueues = {
    create: async (request: StudioAnnotationQueueRequest): Promise<StudioAnnotationQueue> =>
      queueReply<StudioAnnotationQueueAnswer>(await this.send("POST", "/studio/v1/annotation-queues", parseStudioAnnotationQueueRequest(request))).queue,
    list: async (query: Partial<StudioAnnotationQueueQuery> = {}): Promise<StudioAnnotationQueueList> =>
      queueReply(await this.get(`/studio/v1/annotation-queues${queueQuery(query)}`)),
    get: async (queueId: string): Promise<StudioAnnotationQueue> =>
      queueReply<StudioAnnotationQueueAnswer>(await this.get(`/studio/v1/annotation-queues/${enc(queueId)}`)).queue,
    /** A queue with pending items is refused (queue_not_empty, 409) unless `force` is true. */
    delete: async (queueId: string, options: { readonly force?: boolean } = {}): Promise<StudioAnnotationQueueDeleted> =>
      queueReply(await this.send("DELETE", `/studio/v1/annotation-queues/${enc(queueId)}${options.force === true ? "?force=true" : ""}`)),
    addRuns: async (queueId: string, runIds: readonly string[]): Promise<StudioAnnotationQueueAdded> =>
      queueReply(await this.send("POST", `/studio/v1/annotation-queues/${enc(queueId)}/items`, parseStudioAnnotationQueueAddRequest({ runIds }))),
    listItems: async (queueId: string, query: Partial<StudioAnnotationQueueQuery> = {}): Promise<StudioAnnotationQueueItemList> =>
      queueReply(await this.get(`/studio/v1/annotation-queues/${enc(queueId)}/items${queueQuery(query)}`)),
    /** The next pending item, held for the caller for 30 minutes, with its run; null when nothing is waiting (204). `skip` passes over items (and releases the caller's hold on them); `item` claims that one pending item instead. */
    claim: async (queueId: string, options: { readonly skip?: readonly string[]; readonly item?: string } = {}): Promise<StudioAnnotationQueueClaim | null> => {
      const skip = Object.hasOwn(options, "skip") ? options.skip ?? [] : [];
      const item = Object.hasOwn(options, "item") ? options.item : undefined;
      const params = [...skip.map((id) => `skip=${enc(id)}`), ...(item === undefined ? [] : [`item=${enc(item)}`])];
      const answer = await this.send<StudioAnnotationQueueClaim | undefined>("POST", `/studio/v1/annotation-queues/${enc(queueId)}/next${params.length === 0 ? "" : `?${params.join("&")}`}`);
      return answer === undefined || answer === null ? null : queueReply(answer);
    },
    review: async (queueId: string, itemId: string, request: StudioAnnotationQueueReviewRequest, options: { readonly source?: "studio" } = {}): Promise<StudioAnnotationQueueReviewed> =>
      queueReply(await this.send("POST", `/studio/v1/annotation-queues/${enc(queueId)}/items/${enc(itemId)}/review`, parseStudioAnnotationQueueReviewRequest(request),
        options.source === "studio" ? { [STUDIO_RUN_FEEDBACK_SOURCE_HEADER]: "studio" } : {})),
    removeItem: async (queueId: string, itemId: string): Promise<StudioAnnotationQueueDeleted> =>
      queueReply(await this.send("DELETE", `/studio/v1/annotation-queues/${enc(queueId)}/items/${enc(itemId)}`))
  };

  /** Human feedback on a stored run: the write answers {protocol, feedback} and this returns the feedback; delete removes only the caller's own item. */
  async addRunFeedback(runId: string, request: StudioRunFeedbackRequest, options: StudioRunFeedbackOptions = {}): Promise<StudioRunFeedback> {
    const headers = {
      ...(options.source === "studio" ? { [STUDIO_RUN_FEEDBACK_SOURCE_HEADER]: "studio" } : {}),
      ...(options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey })
    };
    return parseStudioRunFeedbackCreated(await this.send("POST", `/studio/v1/runs/${enc(runId)}/feedback`, parseStudioRunFeedbackRequest(request), headers)).feedback;
  }
  async listRunFeedback(runId: string, query: StudioRunFeedbackQuery = {}): Promise<StudioRunFeedbackList> {
    const params = [
      ...(query.key === undefined ? [] : [`key=${enc(query.key)}`]), ...(query.limit === undefined ? [] : [`limit=${enc(String(query.limit))}`]),
      ...(query.cursor === undefined ? [] : [`cursor=${enc(query.cursor)}`])
    ];
    return parseStudioRunFeedbackList(await this.get(`/studio/v1/runs/${enc(runId)}/feedback${params.length === 0 ? "" : `?${params.join("&")}`}`));
  }
  async deleteRunFeedback(runId: string, feedbackId: string): Promise<StudioRunFeedbackDeleted> { return parseStudioRunFeedbackDeleted(await this.send("DELETE", `/studio/v1/runs/${enc(runId)}/feedback/${enc(feedbackId)}`)); }
  /** The prompt hub (studio-prompt/1): versions are append-only per prompt id; a push names the version it follows. */
  listPrompts(query: StudioPromptListQuery = {}): Promise<StudioPromptList> { return this.getPrompts("/studio/v1/prompts", query).then(parseStudioPromptList); }
  listPromptVersions(promptId: string, query: Omit<StudioPromptListQuery, "tag"> = {}): Promise<StudioPromptVersionList> {
    return this.getPrompts(`/studio/v1/prompts/${enc(promptId)}/versions`, query).then(parseStudioPromptVersionList);
  }
  /** One version by id, or the newest with `latest`. */
  async getPromptVersion(promptId: string, versionId: string): Promise<StudioPromptVersionAnswer> {
    return parseStudioPromptVersionAnswer(await this.get(`/studio/v1/prompts/${enc(promptId)}/versions/${enc(versionId)}`));
  }
  async listPromptTags(promptId: string): Promise<StudioPromptTagList> { return parseStudioPromptTagList(await this.get(`/studio/v1/prompts/${enc(promptId)}/tags`)); }
  async getPromptTag(promptId: string, tag: string): Promise<StudioPromptVersionAnswer> { return parseStudioPromptVersionAnswer(await this.get(`/studio/v1/prompts/${enc(promptId)}/tags/${enc(tag)}`)); }
  /** Pushes the next version: 201 with `created: true`, or 200 with `created: false` when the content matches the latest version. A stale `previousVersionId` is a 409 version_conflict naming `details.latestVersionId`. */
  async createPromptVersion(promptId: string, request: StudioPromptVersionRequest, options: { readonly idempotencyKey?: string } = {}): Promise<StudioPromptVersionAnswer> {
    return parseStudioPromptVersionAnswer(await this.send("POST", `/studio/v1/prompts/${enc(promptId)}/versions`, parseStudioPromptVersionRequest(request),
      options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey }));
  }
  async setPromptTag(promptId: string, tag: string, versionId: string, options: { readonly idempotencyKey?: string } = {}): Promise<StudioPromptTagSet> {
    return parseStudioPromptTagSet(await this.send("PUT", `/studio/v1/prompts/${enc(promptId)}/tags/${enc(tag)}`, parseStudioPromptTagRequest({ versionId }),
      options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey }));
  }
  async deletePromptTag(promptId: string, tag: string): Promise<StudioPromptTagDeleted> { return parseStudioPromptTagDeleted(await this.send("DELETE", `/studio/v1/prompts/${enc(promptId)}/tags/${enc(tag)}`)); }
  private getPrompts(path: string, query: StudioPromptListQuery): Promise<unknown> {
    const params = new URLSearchParams();
    for (const name of ["limit", "cursor", "tag"] as const) if (query[name] !== undefined) params.set(name, String(query[name]));
    return this.get(`${path}${querySuffix(params)}`);
  }
  /** Tracing projects: named groups runs are recorded into. A run joins one with `project` (id or name) on its request; deleting a project keeps its runs. */
  async createProject(request: StudioTracingProjectCreateRequest, options: { readonly idempotencyKey?: string } = {}): Promise<StudioTracingProject> {
    const headers = options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey };
    return parseStudioTracingProjectCreated(await this.send("POST", "/studio/v1/projects", parseStudioTracingProjectCreateRequest(request), headers)).project;
  }
  async listProjects(query: StudioTracingProjectQuery = {}): Promise<StudioTracingProjectList> {
    const params = [...(query.limit === undefined ? [] : [`limit=${enc(String(query.limit))}`]), ...(query.cursor === undefined ? [] : [`cursor=${enc(query.cursor)}`])];
    return parseStudioTracingProjectList(await this.get(`/studio/v1/projects${params.length === 0 ? "" : `?${params.join("&")}`}`));
  }
  async getProject(projectId: string): Promise<StudioTracingProject> { return parseStudioTracingProject(await this.get(`/studio/v1/projects/${enc(projectId)}`)); }
  async updateProject(projectId: string, update: StudioTracingProjectUpdateRequest, options: { readonly idempotencyKey?: string } = {}): Promise<StudioTracingProject> {
    const headers = options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey };
    return parseStudioTracingProject(await this.send("PATCH", `/studio/v1/projects/${enc(projectId)}`, parseStudioTracingProjectUpdateRequest(update), headers));
  }
  async deleteProject(projectId: string): Promise<StudioTracingProjectDeleted> { return parseStudioTracingProjectDeleted(await this.send("DELETE", `/studio/v1/projects/${enc(projectId)}`)); }
  /** Restores a tracing project deleted in the last 10 minutes, with its runs. */
  async restoreProject(projectId: string): Promise<StudioTracingProject> { return parseStudioTracingProject(await this.send("POST", `/studio/v1/projects/${enc(projectId)}/restore`)); }
  /** Runs newest first; `traceId` keeps only the run(s) with that trace id, `status` is one status or a comma-separated list; `include: "chat"` adds omega serve's saved omega chat sessions (chat-session-run.ts). */
  listRuns(query: StudioRunListQuery & { readonly include?: "chat" } = {}): Promise<StudioRunListPage> {
    const params = new URLSearchParams();
    for (const name of ["traceId", "status", "feedbackKey", "feedbackValue", "project", "since", "until", "entry", "model", "limit", "offset", "cron", "include"] as const) {
      if (Object.hasOwn(query, name) && query[name] !== undefined) params.set(name, String(query[name]));
    }
    return this.get(`/studio/v1/runs${querySuffix(params)}`);
  }
  /** Counts of the runs by status, lifecycle seconds and worker capacity (GET /studio/v1/runs/stats): a fixed-size answer (the server still lists the runs to count them). */
  async getRunStats(): Promise<StudioRunStats> { return parseStudioRunStats(await this.get("/studio/v1/runs/stats")); }
  /** Windowed run counts, timing, cost and feedback with optional bucket-local groups. */
  getRunAnalytics(query: Partial<StudioRunAnalyticsQuery> = {}): Promise<StudioRunAnalytics> { return getRunAnalytics(this, query); }
  getRun(runId: string): Promise<StudioRunView> { return this.get(`/studio/v1/runs/${enc(runId)}`); }
  /** One file of a succeeded run's output (GET /studio/v1/runs/{runId}/files/{index}): its name, type and bytes. A refusal is a StudioClientError: `not_found` for an unknown run or index and for a url entry (open the `url` the run view lists), `run_file_not_served` for a listed file over a limit. */
  async getRunFile(runId: string, index: number): Promise<StudioRunFileDownload> {
    const path = `/studio/v1/runs/${enc(runId)}/files/${index}`;
    if (!isRequestPath(path)) throw new StudioClientError(400, "invalid_request", REQUEST_PATH_REFUSAL);
    const response = await this.doFetch(this.base + path, withStudioToken(this.options.token, { method: "GET", headers: { accept: "*/*" } }));
    if (!response.ok) {
      const text = await response.text();
      let error: StudioErrorBody["error"] | undefined;
      try { error = (JSON.parse(text) as StudioErrorBody | undefined)?.error; } catch { error = undefined; }
      throw new StudioClientError(response.status, error?.code ?? "invalid_request", error?.message ?? `Request failed (${response.status})`, error?.details);
    }
    const disposition = response.headers.get("content-disposition") ?? "";
    return {
      name: dispositionName(disposition),
      mediaType: response.headers.get("content-type") ?? "application/octet-stream",
      data: new Uint8Array(await response.arrayBuffer())
    };
  }
  /** What a run was started with (GET /studio/v1/runs/{runId}?include=request): the caller's metadata and the input, read only when asked. */
  async getRunRequest(runId: string): Promise<StudioRunRequestView | undefined> {
    return (await this.get<StudioRunView>(`/studio/v1/runs/${enc(runId)}?include=request`)).request;
  }
  /** Deletes a finished local run and its stored data (DELETE /studio/v1/runs/{runId}); its thread stays. */
  deleteRun(runId: string): Promise<{ readonly deleted: string }> { return this.send("DELETE", `/studio/v1/runs/${enc(runId)}`); }
  getRunMemory(runId: string, query?: StudioRunMemoryQuery): Promise<StudioRunMemory> {
    const params = new URLSearchParams();
    if (query !== undefined) {
      for (const name of ["q", "mode", "scope"] as const) {
        if (Object.hasOwn(query, name) && query[name] !== undefined) params.set(name, String(query[name]));
      }
    }
    return this.get(`/studio/v1/runs/${enc(runId)}/memory${querySuffix(params)}`);
  }
  createRunMemory(runId: string, memory: StudioMemoryCreate): Promise<{ readonly record: StudioMemoryRecord }> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/memory`, memory);
  }
  updateRunMemory(runId: string, recordId: string, update: StudioMemoryUpdate): Promise<{ readonly record: StudioMemoryRecord }> {
    return this.send("PATCH", `/studio/v1/runs/${enc(runId)}/memory/${enc(recordId)}`, update);
  }
  deleteRunMemory(runId: string, recordId: string): Promise<{ readonly deleted: true }> {
    return this.send("DELETE", `/studio/v1/runs/${enc(runId)}/memory/${enc(recordId)}`);
  }
  /** The project memory store's records (GET /studio/v1/memory/records, `omega serve --memory-store`), newest first; each given field must match. */
  listProjectMemoryRecords(query: StudioProjectMemoryRecordsQuery = {}): Promise<StudioProjectMemoryRecords> {
    const params = new URLSearchParams();
    for (const name of ["workspaceId", "ownerId", "sessionId", "scope", "limit"] as const) {
      if (Object.hasOwn(query, name) && query[name] !== undefined) params.set(name, String(query[name]));
    }
    return this.get(`/studio/v1/memory/records${storeQuery(params)}`);
  }
  /** The project memory store's shared blocks (GET /studio/v1/memory/blocks), of one workspace when `workspaceId` is given. */
  listProjectMemoryBlocks(query: { readonly workspaceId?: string } = {}): Promise<StudioProjectMemoryBlocks> {
    const params = new URLSearchParams();
    if (Object.hasOwn(query, "workspaceId") && query.workspaceId !== undefined) params.set("workspaceId", query.workspaceId);
    return this.get(`/studio/v1/memory/blocks${storeQuery(params)}`);
  }
  /**
   * Erases, as one set erase, every record of the project memory store whose owner is `ownerId`, whose workspace is `workspaceId`
   * or whose session is one of `sessionIds` (POST /studio/v1/memory/erase); answers a deletion receipt per record.
   */
  eraseProjectMemory(body: StudioProjectMemoryErase, options: { readonly idempotencyKey?: string } = {}): Promise<StudioProjectMemoryErased> {
    return this.send("POST", "/studio/v1/memory/erase", body, options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey });
  }
  /** Read-only namespaces of the run's LangGraph entry Store (namespace components never contain dots). */
  listRunStoreNamespaces(runId: string, query: StudioRunStoreNamespacesQuery = {}): Promise<StudioRunStoreNamespaces> {
    const params = new URLSearchParams();
    if (Object.hasOwn(query, "prefix") && query.prefix !== undefined && query.prefix.length > 0) params.set("prefix", query.prefix.join("."));
    if (Object.hasOwn(query, "suffix") && query.suffix !== undefined && query.suffix.length > 0) params.set("suffix", query.suffix.join("."));
    if (Object.hasOwn(query, "maxDepth") && query.maxDepth !== undefined) params.set("maxDepth", String(query.maxDepth));
    if (Object.hasOwn(query, "limit") && query.limit !== undefined) params.set("limit", String(query.limit));
    if (Object.hasOwn(query, "offset") && query.offset !== undefined) params.set("offset", String(query.offset));
    return this.get(`/studio/v1/runs/${enc(runId)}/memory/store/namespaces${querySuffix(params)}`);
  }
  /** Read-only item search of the run's LangGraph entry Store. */
  searchRunStore(runId: string, search: StudioRunStoreSearch = {}): Promise<StudioRunStoreItems> {
    const params = new URLSearchParams();
    if (Object.hasOwn(search, "namespacePrefix") && search.namespacePrefix !== undefined && search.namespacePrefix.length > 0) params.set("namespace", search.namespacePrefix.join("."));
    if (Object.hasOwn(search, "filter") && search.filter !== undefined) params.set("filter", JSON.stringify(search.filter));
    if (Object.hasOwn(search, "limit") && search.limit !== undefined) params.set("limit", String(search.limit));
    if (Object.hasOwn(search, "offset") && search.offset !== undefined) params.set("offset", String(search.offset));
    return this.get(`/studio/v1/runs/${enc(runId)}/memory/store/items${querySuffix(params)}`);
  }
  /** One item of the run's LangGraph entry Store; `item: null` when the namespace holds no such key. */
  getRunStoreItem(runId: string, namespace: readonly string[], key: string): Promise<StudioRunStoreItem> {
    return this.get(`/studio/v1/runs/${enc(runId)}/memory/store/item${querySuffix(new URLSearchParams({ namespace: namespace.join("."), key }))}`);
  }
  /** `POST /studio/v1/store/namespaces`: the namespaces of the server's keyed store (not a run's LangGraph Store), as a bare array. */
  listStoreNamespaces(query: StudioKeyedStoreNamespacesQuery = {}): Promise<readonly (readonly string[])[]> {
    const body: Record<string, unknown> = {};
    if (Object.hasOwn(query, "prefix") && query.prefix !== undefined) body.prefix = query.prefix;
    if (Object.hasOwn(query, "suffix") && query.suffix !== undefined) body.suffix = query.suffix;
    if (Object.hasOwn(query, "maxDepth") && query.maxDepth !== undefined) body.max_depth = query.maxDepth;
    if (Object.hasOwn(query, "limit") && query.limit !== undefined) body.limit = query.limit;
    if (Object.hasOwn(query, "offset") && query.offset !== undefined) body.offset = query.offset;
    return this.send("POST", "/studio/v1/store/namespaces", body);
  }
  /** `POST /studio/v1/store/items/search`: keyed store items under a namespace prefix (empty: every namespace). */
  searchStoreItems(search: StudioKeyedStoreSearch = {}): Promise<StudioKeyedStoreSearchResult> {
    const body: Record<string, unknown> = { namespace_prefix: Object.hasOwn(search, "namespacePrefix") && search.namespacePrefix !== undefined ? search.namespacePrefix : [] };
    for (const field of ["query", "filter", "limit", "offset"] as const) if (Object.hasOwn(search, field) && search[field] !== undefined) body[field] = search[field];
    return this.send("POST", "/studio/v1/store/items/search", body);
  }
  /** `GET /studio/v1/store/items`: one keyed store item. It never sends `refresh_ttl`, so reading does not restart a TTL. */
  getStoreItem(namespace: readonly string[], key: string): Promise<StudioKeyedStoreItem> {
    return this.get(`/studio/v1/store/items${querySuffix(new URLSearchParams({ namespace: JSON.stringify(namespace), key }))}`);
  }
  /** `PUT /studio/v1/store/items`: replaces the whole item. It sends `ttlSeconds` only when given and never `index`. */
  putStoreItem(put: StudioKeyedStorePut): Promise<StudioKeyedStoreItem> {
    const body: Record<string, unknown> = { namespace: put.namespace, key: put.key, value: put.value };
    if (Object.hasOwn(put, "ttlSeconds") && put.ttlSeconds !== undefined) body.ttlSeconds = put.ttlSeconds;
    return this.send("PUT", "/studio/v1/store/items", body);
  }
  /** `DELETE /studio/v1/store/items`: one keyed store item; 404 when no live item has this namespace and key. */
  deleteStoreItem(namespace: readonly string[], key: string): Promise<{ readonly deleted: true }> {
    return this.send("DELETE", `/studio/v1/store/items${querySuffix(new URLSearchParams({ namespace: JSON.stringify(namespace), key }))}`);
  }
  /** Puts one item into the run's LangGraph entry Store (omega dev only; omega serve answers 403). */
  putRunStoreItem(runId: string, item: StudioRunStorePut): Promise<StudioRunStorePutResult> {
    return this.send("PUT", `/studio/v1/runs/${enc(runId)}/memory/store/item`, item);
  }
  /** Deletes one item of the run's LangGraph entry Store (omega dev only); `deleted: false` when the key was absent. */
  deleteRunStoreItem(runId: string, namespace: readonly string[], key: string): Promise<StudioRunStoreDeleteResult> {
    return this.send("DELETE", `/studio/v1/runs/${enc(runId)}/memory/store/item${querySuffix(new URLSearchParams({ namespace: namespace.join("."), key }))}`);
  }
  join(runId: string): Promise<StudioRunView> { return this.get(`/studio/v1/runs/${enc(runId)}/join`); }
  /**
   * Cancel a run: `interrupt` (default) keeps it with every checkpoint; `rollback` deletes it, leaving a tombstone.
   * `wait: false` returns as soon as the executing run is signalled (the run may still be `running`); default waits for it to stop.
   * `reason` is recorded with the cancel; the answer carries the cancel's run-control record under `control`.
   */
  cancel(runId: string, action: StudioCancelAction = "interrupt", options: { readonly wait?: boolean; readonly reason?: string } = {}): Promise<StudioRunControlAnswer> {
    const asked = [...(action === "interrupt" ? [] : [`action=${action}`]), ...(options.wait === false ? ["wait=false"] : [])];
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/cancel${asked.length === 0 ? "" : `?${asked.join("&")}`}`, options.reason === undefined ? {} : { reason: options.reason });
  }
  /**
   * Pause a run at its next step boundary (POST /studio/v1/runs/{runId}/pause): the step in flight finishes and the run waits
   * `paused` for `resumePaused` (or a Continue). A queued run parks before its first step once it starts (the answer is then 202).
   */
  pauseRun(runId: string, request: { readonly reason?: string } = {}): Promise<StudioRunControlAnswer> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/pause`, request);
  }
  /** Resume a paused run from its last checkpoint, or lift a pause still pending (POST /studio/v1/runs/{runId}/resume with a control body). */
  resumePaused(runId: string, request: { readonly reason?: string } = {}, options: Pick<StudioRunOptions, "background"> = {}): Promise<StudioRunControlAnswer> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/resume`, request, runHeaders(options));
  }
  /**
   * Steer a running agent turn (POST /studio/v1/runs/{runId}/steer): the message is folded in at the run's next tool
   * boundary. `runId` may be an asked agent's run. The answer says whether it was delivered, and at which step.
   */
  steer(runId: string, message: string): Promise<StudioRunSteerResult> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/steer`, { message });
  }
  /** Cancels several runs in one call (POST /studio/v1/runs/cancel); runs already ended come back in `skipped`. Not transactional. */
  async cancelRuns(selection: StudioBulkCancelSelection): Promise<StudioBulkCancelControlResult> {
    return this.send("POST", "/studio/v1/runs/cancel", parseStudioBulkCancelRequest(selection));
  }
  /** Run again: a new run with the run's input on its thread; the run it repeats stays as it is. */
  rerun(runId: string, policy: StudioRunPolicy = {}, options: StudioRunOptions = {}): Promise<StudioRunView> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/rerun`, policy, runHeaders(options));
  }
  /** Continue an interrupted or paused run from its last durable checkpoint (same run id and input). */
  continueRun(runId: string, request: StudioContinueRequest = {}, options: Pick<StudioRunOptions, "background"> = {}): Promise<StudioRunView> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/continue`, request, runHeaders(options));
  }
  /** Resume a run waiting at its current checkpoint, with the decision its approval node waits for (a reject carries `approval.reason`). */
  resume(runId: string, request: StudioResumeRequest, options: Pick<StudioRunOptions, "background"> = {}): Promise<StudioRunView> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/resume`, request, runHeaders(options));
  }
  runState(runId: string): Promise<StudioRunState> { return this.get(`/studio/v1/runs/${enc(runId)}/state`); }
  checkpoints(runId: string, page: { limit?: number; before?: string } = {}): Promise<StudioHistoryPage> {
    return this.get(`/studio/v1/runs/${enc(runId)}/checkpoints${pageQuery(page)}`);
  }
  checkpoint(runId: string, checkpointId: string): Promise<StudioCheckpointState> {
    return this.get(`/studio/v1/runs/${enc(runId)}/checkpoints/${enc(checkpointId)}`);
  }

  /** A ROOT checkpoint's declared-subgraph checkpoints (Python LangGraph bridge entries), newest first, at most 64. */
  async listThreadSubgraphCheckpoints(threadId: string, checkpointId: string): Promise<StudioSubgraphCheckpoints> {
    return parseStudioSubgraphCheckpoints(await this.get(`/studio/v1/threads/${enc(threadId)}/checkpoints/${enc(checkpointId)}/subgraphs`));
  }

  /** The plan of a fork (a patch) or replay (none) from one of the run's checkpoints; nothing is created. */
  previewFork(runId: string, request: StudioForkRequest): Promise<StudioForkPreview> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/fork?dryRun=1`, request);
  }
  /** A new run on the run's thread from one of its checkpoints (the run it came from never changes). */
  fork(runId: string, request: StudioForkRequest, options: StudioRunOptions = {}): Promise<StudioForkResult> {
    return this.send("POST", `/studio/v1/runs/${enc(runId)}/fork`, request, runHeaders(options));
  }
  /**
   * LangGraph's update_state: write `values` as `asNode`'s output at a checkpoint of the thread. The result is a NEW run on the
   * thread, paused at the edited checkpoint (nothing executed); `continueRun` runs on from it.
   */
  updateThreadState(threadId: string, request: StudioThreadStateUpdate, options: Pick<StudioRunOptions, "background"> = {}): Promise<StudioThreadStateUpdateResult> {
    return this.send("POST", `/studio/v1/threads/${enc(threadId)}/state`, request, runHeaders(options));
  }
  /** A Python LangGraph bridge thread's first native state, before any run: one checkpoint per superstep, no run created. */
  seedThread(threadId: string, request: StudioThreadSeedRequest): Promise<StudioThread> {
    return this.send("POST", `/studio/v1/threads/${enc(threadId)}/seed`, request);
  }
  /** An independent copy of a thread and every run on it. */
  copyThread(threadId: string, request: StudioThreadCopyRequest = {}): Promise<StudioThread> {
    return this.send("POST", `/studio/v1/threads/${enc(threadId)}/copy`, request);
  }

  /** A new local thread holding a thread read from another Studio server, run by run (omega dev only). */
  importThread(request: StudioThreadImportRequest): Promise<StudioThread> {
    return this.send("POST", "/studio/v1/threads/import", request);
  }

  /** The project file holding a node's own code, and where in it that code is (`source-edit`: omega dev only). */
  nodeSource(entryId: string, nodeId: string): Promise<StudioNodeSource> {
    return this.get(`/studio/v1/entries/${enc(entryId)}/nodes/${enc(nodeId)}/source`);
  }
  /** Writes the whole file back while it still has `baseHash`; omega dev reloads on the change. */
  saveNodeSource(entryId: string, nodeId: string, request: StudioSourceSaveRequest): Promise<StudioSourceSaved> {
    return this.send("PUT", `/studio/v1/entries/${enc(entryId)}/nodes/${enc(nodeId)}/source`, request);
  }
  /** Puts back what Studio's last write to the node's file replaced, while the file is still that write (`hash`). */
  undoNodeSource(entryId: string, nodeId: string, request: StudioSourceUndoRequest): Promise<StudioSourceSaved> {
    return this.send("POST", `/studio/v1/entries/${enc(entryId)}/nodes/${enc(nodeId)}/source/undo`, request);
  }

  /** Whether the run ran on the graph its entry declares now, and whether each checkpoint could be forked. */
  runDrift(runId: string): Promise<StudioRunDrift> { return this.get(`/studio/v1/runs/${enc(runId)}/drift`); }

  /** The thread's chat: the transcript to `leaf` (default: its newest reply), with each message's branches or attempts. */
  chat(threadId: string, leaf?: string): Promise<StudioChatView> {
    return this.get(`/studio/v1/threads/${enc(threadId)}/chat${leaf === undefined ? "" : `?leaf=${enc(leaf)}`}`);
  }
  /** Says something to the thread's agent; the reply is a run on the thread (stream it, cancel it to stop). */
  sendChatMessage(threadId: string, request: StudioChatSendRequest, options: StudioRunOptions = {}): Promise<StudioRunView> {
    return this.send("POST", `/studio/v1/threads/${enc(threadId)}/chat/messages`, request, runHeaders(options));
  }
  /** Sends an edited message in place of turn `turnId`: a new branch after the same reply. */
  editChatMessage(threadId: string, turnId: string, request: StudioChatEditRequest, options: StudioRunOptions = {}): Promise<StudioRunView> {
    return this.send("POST", `/studio/v1/threads/${enc(threadId)}/chat/turns/${enc(turnId)}/edit`, request, runHeaders(options));
  }
  /** Answers the message of reply `runId` again: another attempt (optionally under another preset); the earlier ones are kept. */
  retryChatReply(threadId: string, runId: string, options: StudioRunOptions = {}, request: StudioChatRetryRequest = {}): Promise<StudioRunView> {
    return this.send("POST", `/studio/v1/threads/${enc(threadId)}/chat/replies/${enc(runId)}/retry`, request, runHeaders(options));
  }

  /** The entry's run presets (every version), its default preset, and what a preset of it can set. */
  presets(entryId: string): Promise<StudioPresetCatalog> { return this.get(`/studio/v1/entries/${enc(entryId)}/presets`); }
  createPreset(entryId: string, request: StudioPresetCreateRequest): Promise<StudioPreset> {
    return this.send("POST", `/studio/v1/entries/${enc(entryId)}/presets`, request);
  }
  /** The preset a run that names none uses; null: the entry as written. */
  setDefaultPreset(entryId: string, presetId: string | null): Promise<StudioPresetDefaultAnswer> {
    return this.send("POST", `/studio/v1/entries/${enc(entryId)}/presets/default`, { presetId });
  }
  /** Puts an agent the entry carries on its team; every later run of the entry offers it to the entry's other agents. */
  addTeamMember(entryId: string, agentId: string): Promise<StudioTeamAddResult> {
    return this.send("POST", `/studio/v1/entries/${enc(entryId)}/team`, { agentId });
  }
  /** Presets of every entry that match the filters: one sorted page and how many match in all (LangGraph assistants search). */
  searchPresets(request: Partial<StudioPresetSearchRequest> = {}): Promise<StudioPresetSearchResult> {
    return this.send("POST", "/studio/v1/presets/search", request);
  }
  /** How many presets of every entry match the filters. */
  countPresets(filter: StudioPresetFilter = {}): Promise<StudioPresetCount> { return this.send("POST", "/studio/v1/presets/count", filter); }
  preset(presetId: string): Promise<StudioPreset> { return this.get(`/studio/v1/presets/${enc(presetId)}`); }
  /** Deletes the preset; with `deleteThreads: true` also the threads that used it (LangGraph `delete_threads`), answered under `threads`. */
  deletePreset(presetId: string, options: { readonly deleteThreads?: boolean } = {}): Promise<StudioPresetDeleted> {
    const query = options.deleteThreads === undefined ? "" : `?deleteThreads=${options.deleteThreads ? "true" : "false"}`;
    return this.send("DELETE", `/studio/v1/presets/${enc(presetId)}${query}`);
  }
  /** The next version (the whole configuration); it becomes active. */
  createPresetVersion(presetId: string, request: StudioPresetVersionRequest): Promise<StudioPreset> {
    return this.send("POST", `/studio/v1/presets/${enc(presetId)}/versions`, request);
  }
  /** LangGraph's assistant update: the fields given change, the rest is kept (see StudioPresetUpdateRequest). */
  updatePreset(presetId: string, request: StudioPresetUpdateRequest): Promise<StudioPreset> {
    return this.send("PATCH", `/studio/v1/presets/${enc(presetId)}`, request);
  }
  activatePresetVersion(presetId: string, version: number): Promise<StudioPreset> {
    return this.send("POST", `/studio/v1/presets/${enc(presetId)}/activate`, { version });
  }
  presetDiff(presetId: string, from: number, to: number): Promise<StudioPresetDiff> {
    return this.get(`/studio/v1/presets/${enc(presetId)}/diff?from=${from}&to=${to}`);
  }

  /** Named evaluator specs: writes return a version, reads validate the registry wire contract. */
  readonly evaluators = {
    create: async (request: StudioEvaluatorCreateRequest): Promise<StudioEvaluatorVersion> =>
      parseStudioEvaluatorVersion(await this.send("POST", "/studio/v1/evaluators", parseStudioEvaluatorCreateRequest(request))),
    list: async (options: { readonly limit?: number; readonly offset?: number } = {}): Promise<StudioEvaluatorList> => {
      const query = new URLSearchParams();
      for (const key of ["limit", "offset"] as const) {
        const value = Object.hasOwn(options, key) ? options[key] : undefined;
        if (value === undefined) continue;
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (key === "limit" ? 1 : 0)) throw new StudioClientError(400, "invalid_evaluator", `${key} must be a valid page integer`);
        query.set(key, String(value));
      }
      const search = query.toString();
      return parseStudioEvaluatorList(await this.get(`/studio/v1/evaluators${search === "" ? "" : `?${search}`}`));
    },
    get: async (name: string): Promise<StudioEvaluatorVersion> => parseStudioEvaluatorVersion(await this.get(`/studio/v1/evaluators/${enc(name)}`)),
    getVersion: async (name: string, version: number): Promise<StudioEvaluatorVersion> => {
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0) throw new StudioClientError(400, "invalid_evaluator", "version must be a positive safe integer");
      return parseStudioEvaluatorVersion(await this.get(`/studio/v1/evaluators/${enc(name)}/versions/${version}`));
    },
    remove: async (name: string): Promise<StudioEvaluatorDeleted> =>
      parseStudioEvaluatorDeleted(await this.send("DELETE", `/studio/v1/evaluators/${enc(name)}`))
  };

  /** Local datasets (`.omega/studio/datasets/scopes/<key hash>/<name>.jsonl`): every dataset with its row count. */
  datasets(): Promise<StudioDatasetList> { return this.get("/studio/v1/datasets"); }
  dataset(name: string): Promise<StudioDataset> { return this.get(`/studio/v1/datasets/${enc(name)}`); }
  /** Immutable version snapshots of a dataset (`v1`, `v2`, ...). */
  datasetVersions(name: string): Promise<StudioDatasetVersionList> { return this.get(`/studio/v1/datasets/${enc(name)}/versions`); }
  /** As-of read of a dataset at a specific version (`1` or `"v1"`). */
  datasetVersion(name: string, version: number | string): Promise<StudioDatasetVersion> {
    return this.get(`/studio/v1/datasets/${enc(name)}/versions/${enc(String(version))}`);
  }
  deleteDataset(name: string): Promise<StudioDatasetDeleted> { return this.send("DELETE", `/studio/v1/datasets/${enc(name)}`); }
  /** Adds a row (a step of a run, or an input and output); the dataset is made when it is new. */
  addDatasetRow(name: string, request: StudioDatasetRowRequest): Promise<StudioDatasetRowAdded> {
    return this.send("POST", `/studio/v1/datasets/${enc(name)}/rows`, request);
  }
  /**
   * Adds many rows at once from JSON Lines (`jsonl`: one row object per line) or CSV (`csv`: a header row; input and reference
   * cells are JSON): all or nothing, 1 to 1000 rows. A refusal (422 `invalid_rows`) lists each bad line in `details.errors`.
   */
  addDatasetRows(name: string, text: string, format: StudioDatasetBulkFormat, options: { readonly idempotencyKey?: string } = {}): Promise<StudioDatasetRowsAdded> {
    return this.sendText("POST", `/studio/v1/datasets/${enc(name)}/rows:bulk`, text, STUDIO_DATASET_BULK_CONTENT_TYPES[format],
      options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey });
  }
  deleteDatasetRow(name: string, rowId: string): Promise<StudioDatasetRowDeleted> {
    return this.send("DELETE", `/studio/v1/datasets/${enc(name)}/rows/${enc(rowId)}`);
  }
  /** Replaces a row's input, its reference output, or both; its id, source and time stay (the last write wins). */
  updateDatasetRow(name: string, rowId: string, update: StudioDatasetRowUpdate): Promise<StudioDatasetRowUpdated> {
    return this.send("PATCH", `/studio/v1/datasets/${enc(name)}/rows/${enc(rowId)}`, update);
  }
  /** The row Keep as a test would keep from a step of a run (absent superstep: the node's newest step); writes nothing. */
  previewDatasetRow(runId: string, step: { readonly nodeId: string; readonly superstep?: number }): Promise<StudioDatasetRowPreview> {
    const search = new URLSearchParams({ nodeId: step.nodeId, ...(step.superstep === undefined ? {} : { superstep: String(step.superstep) }) });
    return this.get(`/studio/v1/runs/${enc(runId)}/test-row?${search.toString()}`);
  }
  /** Starts an experiment (dataset × preset) in the background: 202 with it as it starts. */
  startExperiment(request: StudioExperimentCreateRequest): Promise<StudioExperiment> { return this.send("POST", "/studio/v1/experiments", request); }
  /** Experiments, newest first (optionally of one dataset or entry). */
  experiments(filter: { readonly dataset?: string; readonly entry?: string } = {}): Promise<StudioExperimentList> {
    const search = new URLSearchParams(Object.entries(filter).filter(([, value]) => value !== undefined) as Array<[string, string]>).toString();
    return this.get(`/studio/v1/experiments${search === "" ? "" : `?${search}`}`);
  }
  experiment(experimentId: string): Promise<StudioExperiment> { return this.get(`/studio/v1/experiments/${enc(experimentId)}`); }

  /** Compares an experiment with a baseline experiment of the same entry and dataset (core's compareWorkflowEvalRuns). */
  compareExperiments(experimentId: string, baselineId: string): Promise<StudioExperimentComparison> {
    return this.get(`/studio/v1/experiments/${enc(experimentId)}/compare?baseline=${enc(baselineId)}`);
  }

  /** Cancels a running experiment and aborts its active runs. */
  cancelExperiment(experimentId: string): Promise<StudioExperiment> {
    return this.send("POST", `/studio/v1/experiments/${enc(experimentId)}/cancel`);
  }

  /** Deletes a finished experiment record. */
  deleteExperiment(experimentId: string): Promise<StudioExperimentDeleted> {
    return this.send("DELETE", `/studio/v1/experiments/${enc(experimentId)}`);
  }

  /** Streams a run's events from after `lastEventId` (default: from the start) until it settles. */
  streamRun(runId: string, handlers: StudioStreamHandlers): StudioEventStream {
    return openStudioEventStream({ ...handlers, url: `${this.base}/studio/v1/runs/${enc(runId)}/stream`, token: this.options.token, fetch: this.doFetch });
  }

  /**
   * Streams a run in modes: each frame's event is its mode and its data a `StudioModeFrame`. `subgraphs: false`
   * leaves out nested graphs' frames.
   */
  streamRunModes(runId: string, modes: readonly StudioStreamMode[], handlers: StudioStreamHandlers, subgraphs = true): StudioEventStream {
    const query = `streamMode=${modes.map(enc).join(",")}${subgraphs ? "" : "&subgraphs=false"}`;
    return openStudioEventStream({
      ...handlers, url: `${this.base}/studio/v1/runs/${enc(runId)}/stream?${query}`, token: this.options.token, fetch: this.doFetch
    });
  }

  /** Streams every run on a thread with run-qualified ids; it stays open for runs started later. */
  streamThread(threadId: string, handlers: StudioStreamHandlers): StudioEventStream {
    return openStudioEventStream({
      ...handlers, url: `${this.base}/studio/v1/threads/${enc(threadId)}/stream`, token: this.options.token, fetch: this.doFetch,
      isTerminal: () => false
    });
  }

  /** Streams `omega dev`'s worker events (reloading, reloaded, exited); it stays open. */
  streamDev(handlers: StudioStreamHandlers): StudioEventStream {
    return openStudioEventStream({
      ...handlers, url: `${this.base}/studio/v1/dev/stream`, token: this.options.token, fetch: this.doFetch, isTerminal: () => false
    });
  }

  /** The project's local Docker deployments (omega serve), by name, each with its recorded status; `source` narrows to one source. */
  async listLocalDeployments(query: StudioLocalDeploymentListQuery = {}): Promise<StudioLocalDeployment[]> {
    const source = Object.hasOwn(query, "source") ? query.source : undefined;
    return parseStudioLocalDeployments(await this.get(`/studio/v1/deployments${source === undefined ? "" : `?source=${enc(source)}`}`));
  }
  /** One local Docker deployment (omega serve) and its revisions, newest first; 404 `not_found` for any other name. */
  async getLocalDeployment(name: string): Promise<StudioLocalDeploymentDetail> {
    return parseStudioLocalDeploymentDetail(await this.get(`/studio/v1/deployments/${enc(name)}`));
  }
  /** A page of a local Docker deployment's audit events (omega serve), newest first, with total and nextOffset. */
  async listLocalDeploymentEvents(name: string, query: StudioLocalDeploymentEventQuery = {}): Promise<StudioLocalDeploymentEventPage> {
    const params = new URLSearchParams();
    for (const field of ["limit", "offset"] as const) {
      const value = Object.hasOwn(query, field) ? query[field] : undefined;
      if (value !== undefined) params.set(field, String(value));
    }
    return parseStudioLocalDeploymentEventPage(await this.get(`/studio/v1/deployments/${enc(name)}/events${storeQuery(params)}`));
  }
  /**
   * Records an orchestration-script run (PUT /studio/v1/script-runs/{runId}): creates it, or updates it keeping the first
   * startedAt. The record is checked first and a key it does not name is refused here (400 invalid_request, nothing sent).
   */
  async recordScriptRun(runId: string, record: StudioScriptRunRecord): Promise<StudioScriptRun> {
    return this.send("PUT", `/studio/v1/script-runs/${enc(runId)}`, checkedScriptRunBody((await import("../script-run.js")).parseStudioScriptRunRecord(record)));
  }
  /** Appends a script.approval or script.receipt event to a recorded run; the event is checked first, as recordScriptRun checks its record. */
  async appendScriptRunEvent(runId: string, event: StudioScriptRunEvent): Promise<StudioScriptRunEventView> {
    return this.send("POST", `/studio/v1/script-runs/${enc(runId)}/events`, checkedScriptRunBody((await import("../script-run.js")).parseStudioScriptRunEvent(event)));
  }
  /** A page of orchestration-script runs, newest startedAt first; with no query the server's defaults apply (50 runs from the first). */
  listScriptRuns(query: StudioScriptRunListQuery = {}): Promise<StudioScriptRunListPage> {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    const sessionId = Object.hasOwn(query, "sessionId") ? query.sessionId : undefined; if (sessionId !== undefined) params.set("sessionId", sessionId);
    return this.get(`/studio/v1/script-runs${storeQuery(params)}`);
  }
  /** One orchestration-script run with its events in seq order. */
  getScriptRun(runId: string): Promise<StudioScriptRunDetail> { return this.get(`/studio/v1/script-runs/${enc(runId)}`); }
  /** An orchestration-script run's events in seq order. */
  listScriptRunEvents(runId: string): Promise<StudioScriptRunEventList> { return this.get(`/studio/v1/script-runs/${enc(runId)}/events`); }

  private get<T>(path: string): Promise<T> { return this.send("GET", path); }

  /** One request to a `/studio/v1` path with this client's token: JSON in, JSON out, a refusal as StudioClientError. */
  async send<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    return this.request<T>(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? undefined : "application/json", headers);
  }

  /** A request whose body is text of `contentType` (a bulk import): the answer is read as `send` reads it. */
  private sendText<T>(method: string, path: string, text: string, contentType: string, headers: Record<string, string> = {}): Promise<T> {
    return this.request<T>(method, path, text, contentType, headers);
  }

  private async request<T>(method: string, path: string, body: string | undefined, contentType: string | undefined, headers: Record<string, string>): Promise<T> {
    if (!isRequestPath(path)) throw new StudioClientError(400, "invalid_request", REQUEST_PATH_REFUSAL);
    const init: RequestInit = {
      method,
      headers: { accept: "application/json", ...(contentType === undefined ? {} : { "content-type": contentType }), ...headers },
      ...(body === undefined ? {} : { body })
    };
    const response = await this.doFetch(this.base + path, withStudioToken(this.options.token, init));
    const text = await response.text();
    const value = text === "" ? undefined : JSON.parse(text) as unknown;
    if (!response.ok) {
      const error = (value as StudioErrorBody | undefined)?.error;
      throw new StudioClientError(response.status, error?.code ?? "invalid_request", error?.message ?? `Request failed (${response.status})`, error?.details);
    }
    return value as T;
  }

  /** Approvals matching the filters (pending by default), one page at a time. */
  listApprovals(filter: StudioApprovalQuery = {}): Promise<ApprovalList> { return listApprovals(this, filter); }
  /** One approval record. */
  getApproval(approvalId: string): Promise<ApprovalRecordV1> { return getApproval(this, approvalId); }
  /** Decide an approval (approve, deny with a reason, edit, respond, answer or continue). */
  decideApproval(approvalId: string, request: ApprovalDecideRequest, options: StudioResolveOptions = {}): Promise<ApprovalDecided> {
    return decideApproval(this, approvalId, request, options);
  }
  /** Chat script approvals (POST /studio/v1/script-approvals...): each body is checked first, as recordScriptRun checks its record. */
  registerScriptApproval(request: ScriptApprovalRegisterRequest): Promise<ScriptApprovalRegistered> { return registerScriptApproval(this, request); }
  awaitScriptApproval(approvalId: string, request: ScriptApprovalWaitRequest): Promise<ScriptApprovalWaitResult> { return awaitScriptApproval(this, approvalId, request); }
  decideScriptApproval(approvalId: string, request: ScriptApprovalDecideRequest): Promise<ScriptApprovalDecided> { return decideScriptApproval(this, approvalId, request); }
  withdrawScriptApproval(approvalId: string, request: ScriptApprovalWithdrawRequest): Promise<ScriptApprovalWithdrawn> { return withdrawScriptApproval(this, approvalId, request); }
}

/** The name of a download: the RFC 5987 `filename*` when present, else the quoted `filename`. */
function dispositionName(disposition: string): string {
  const extended = /filename\*\s*=\s*UTF-8''([^;\s]*)/i.exec(disposition)?.[1];
  if (extended !== undefined) {
    try { return decodeURIComponent(extended); } catch { /* use the plain name */ }
  }
  return /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(disposition)?.[1]?.replace(/\\(.)/g, "$1") ?? "";
}

function runHeaders(options: StudioRunOptions): Record<string, string> {
  return {
    ...(options.background === true ? { prefer: "respond-async" } : {}),
    ...(options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey }),
    ...(options.startedIn === undefined ? {} : { [STUDIO_STARTED_IN_HEADER]: options.startedIn })
  };
}

function pageQuery(page: { limit?: number; before?: string }): string {
  const params = new URLSearchParams();
  if (page.limit !== undefined) params.set("limit", String(page.limit));
  if (page.before !== undefined) params.set("before", page.before);
  return querySuffix(params);
}

/** `source: "studio"` is the Studio page labelling its own writes; `idempotencyKey` makes a retry replay the first answer. */
export interface StudioRunFeedbackOptions { readonly source?: "studio"; readonly idempotencyKey?: string }
const enc = (value: string) => encodeURIComponent(value);

/** A queue answer must carry the protocol name; anything else is not from a server that speaks it. */
function queueReply<T>(value: unknown): T {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, "protocol") || (value as { protocol: unknown }).protocol !== STUDIO_ANNOTATION_QUEUE_PROTOCOL) {
    throw new StudioClientError(502, "invalid_request", "The server's answer is not an annotation queue answer");
  }
  return value as T;
}
function queueQuery(query: Partial<StudioAnnotationQueueQuery>): string {
  const params = new URLSearchParams();
  for (const name of ["limit", "cursor", "status"] as const) {
    const value: unknown = Object.hasOwn(query, name) ? query[name] : undefined;
    if (value !== undefined) params.set(name, String(value));
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

function querySuffix(params: URLSearchParams): string {
  const search = params.toString();
  return search === "" ? "" : `?${search}`;
}
const storeQuery = querySuffix;

/** A checked script-run body, or the refusal as a 400 invalid_request naming the field, before anything is sent. */
function checkedScriptRunBody<T>(parsed: StudioScriptRunParseResult<T>): T {
  if (!parsed.ok) throw new StudioClientError(400, "invalid_request", parsed.message, { field: parsed.field });
  return parsed.value;
}

// Imported last (imports are hoisted) so the line numbers above stay as the docs cite them.
import { awaitScriptApproval, decideScriptApproval, registerScriptApproval, withdrawScriptApproval } from "./script-approvals.js";
import type {
  ScriptApprovalDecided, ScriptApprovalDecideRequest, ScriptApprovalRegisterRequest, ScriptApprovalRegistered, ScriptApprovalWaitRequest,
  ScriptApprovalWaitResult, ScriptApprovalWithdrawn, ScriptApprovalWithdrawRequest
} from "../script-approvals.js";
import {
  parseStudioLocalDeploymentDetail, parseStudioLocalDeploymentEventPage, parseStudioLocalDeployments, type StudioLocalDeployment, type StudioLocalDeploymentDetail,
  type StudioLocalDeploymentEventPage, type StudioLocalDeploymentEventQuery, type StudioLocalDeploymentListQuery
} from "../local-deployments.js";

// Imported here, at the end, so the lines above keep their numbers (public docs cite them).
import type {
  StudioScriptRun, StudioScriptRunDetail, StudioScriptRunEvent,
  StudioScriptRunEventList, StudioScriptRunEventView, StudioScriptRunListPage, StudioScriptRunListQuery,
  StudioScriptRunParseResult, StudioScriptRunRecord
} from "../script-run.js";
import { isRequestPath, REQUEST_PATH_REFUSAL } from "./request-path.js";
