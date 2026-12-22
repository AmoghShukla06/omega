// The auth action table (seam): every `/studio/v1` operation as a resource and an action, and the handler that
// decides each one. The front server admits a request with the bearer token, finds its operation, and asks the
// handler for that resource and action whether it may go on. Until the auth hooks land (W3-OSS-AUTH-HOOKS:
// workspace members, any JWT issuer, a project's own hook) every handler allows: this table is the shape they
// fill in, and a contract test keeps it total (an operation the table does not classify fails it). Resources and
// actions follow LangSmith's custom-auth vocabulary where it has a word (threads, assistants, create, read,
// update, delete, search, create_run); `assistants` are run presets, `receipts` the audit trail of every write.
//
// A row with `operatorOnly` is a Studio operation that acts on the deployment itself: a project's source files, session model
// keys, Try this call (any prompt, model or tool list through the deployment's own provider credentials), deploy status,
// starts and tokens, samples, stopping, resuming and erasing the deployment, and the project memory store (--memory-store). Only the deployment's operator may call it: `{ kind: "token" }` (the serve bearer on a
// deployment without project authentication) or `{ kind: "service" }` (the platform's service identity). A `user`, `channel`
// or `dispatch` principal is refused with 403 and a fixed reason before any handler is asked, so no handler (and no
// allow-all) can open it to an app user; a handler still decides afterwards for the operator. The serve-mode OpenAPI document
// marks these `x-omega-serve-operator-only` (openapi-voice.ts), and the test keeps both the same. A row with `refused` is an
// operation omega serve does not offer at all: it is refused with 403 and that reason before any handler is asked (no row
// uses it now).

import type { IncomingHttpHeaders } from "node:http";

export type ServeResource =
  "server" | "entries" | "assistants" | "threads" | "runs" | "receipts" | "datasets" | "evaluators" | "experiments" | "dev" | "docs" | "store" | "metrics" | "deployment" | "crons" | "prices" | "prompts" | "projects" | "annotationQueues";
export type ServeAction = "read" | "search" | "create" | "update" | "delete" | "create_run" | "cancel" | "stream" | "write" | "share";

export interface ServeOperationAction {
  readonly resource: ServeResource;
  readonly action: ServeAction;
}

/** A table row: the operation's resource and action, and, for an operation omega serve does not offer, why; or that only the deployment's operator may call it. */
export interface ServeOperationRow extends ServeOperationAction {
  /** Why omega serve does not offer the operation: it is refused with 403 and this reason before any handler is asked, whoever calls. */
  readonly refused?: string;
  /** Only the deployment's operator (`token` or `service` principal) may call it; every other principal is refused 403 before any handler is asked. */
  readonly operatorOnly?: true;
}

// Price edits (setPrice, removePrice) are offered as prices:write: an auth handler must allow them (loopback serve needs none).

/** Every operation id of the Studio protocol (serve and dev answer the same ones), classified. */
export const SERVE_ACTION_TABLE: Readonly<Record<string, ServeOperationRow>> = {
  getInfo: { resource: "server", action: "read" },
  stopDeployment: { resource: "deployment", action: "update", operatorOnly: true },
  resumeDeployment: { resource: "deployment", action: "update", operatorOnly: true },
  getDeploymentStop: { resource: "deployment", action: "read" }, listLocalDeployments: { resource: "deployment", action: "read" }, getLocalDeployment: { resource: "deployment", action: "read" }, listLocalDeploymentEvents: { resource: "deployment", action: "read" },
  // Erases the deployment's data (bridge database role and schema, every thread): the destructive deployment action.
  eraseDeploymentData: { resource: "deployment", action: "delete", operatorOnly: true },
  getDeployToken: { resource: "dev", action: "read", operatorOnly: true },
  getDeploy: { resource: "dev", action: "read", operatorOnly: true },
  startDeploy: { resource: "dev", action: "create", operatorOnly: true },
  // Worker lifecycle only (pid, exit code or signal, and the failure text GET /info reports too); omega serve runs
  // its worker with --reload=off, so no file-change event carries a path. No source, environment or prompt.
  streamDev: { resource: "dev", action: "stream" },
  streamChanges: { resource: "runs", action: "stream" },
  getPrices: { resource: "server", action: "read" },
  setPrice: { resource: "prices", action: "write" },
  removePrice: { resource: "prices", action: "write" },
  // Which providers have a credential, by environment variable name and whether it is set: never a value.
  getModelKeys: { resource: "server", action: "read" },
  setModelKey: { resource: "server", action: "update", operatorOnly: true },
  forgetModelKey: { resource: "server", action: "update", operatorOnly: true },
  getSamples: { resource: "server", action: "read", operatorOnly: true },
  createSample: { resource: "server", action: "create", operatorOnly: true },
  getOpenApi: { resource: "docs", action: "read" },
  getDocs: { resource: "docs", action: "read" },
  listEntries: { resource: "entries", action: "search" },
  getEntry: { resource: "entries", action: "read" },
  getEntryGraph: { resource: "entries", action: "read" },
  getEntrySchemas: { resource: "entries", action: "read" },
  listEntryUi: { resource: "entries", action: "read" },
  getEntryUiFile: { resource: "entries", action: "read" },
  getEntrySubgraphs: { resource: "entries", action: "read" },
  getEntrySubgraph: { resource: "entries", action: "read" },
  getEntryHandoffs: { resource: "entries", action: "read" },
  // Model ids and availability only (no credentials), so A2A and MCP callers can pick an omega.model.
  getModels: { resource: "entries", action: "read" },
  // Whether the models an entry calls have a credential here, and the setup line: names and status only.
  getEntryModelNeed: { resource: "entries", action: "read" },
  getNodeSource: { resource: "entries", action: "read", operatorOnly: true },
  saveNodeSource: { resource: "entries", action: "update", operatorOnly: true },
  undoNodeSource: { resource: "entries", action: "update", operatorOnly: true },
  // Puts an agent the entry carries on its team (the membership applies to every later run of the entry): the deployment's operator only.
  addTeamMember: { resource: "entries", action: "update", operatorOnly: true },
  listPresets: { resource: "assistants", action: "search" },
  searchPresets: { resource: "assistants", action: "search" },
  countPresets: { resource: "assistants", action: "search" },
  createPreset: { resource: "assistants", action: "create" },
  setDefaultPreset: { resource: "assistants", action: "update" },
  getPreset: { resource: "assistants", action: "read" },
  deletePreset: { resource: "assistants", action: "delete" },
  createPresetVersion: { resource: "assistants", action: "update" },
  updatePreset: { resource: "assistants", action: "update" },
  activatePresetVersion: { resource: "assistants", action: "update" },
  diffPresetVersions: { resource: "assistants", action: "read" },
  createThread: { resource: "threads", action: "create" },
  listThreads: { resource: "threads", action: "search" },
  countThreads: { resource: "threads", action: "search" },
  getThread: { resource: "threads", action: "read" },
  updateThread: { resource: "threads", action: "update" },
  deleteThread: { resource: "threads", action: "delete" },
  pruneThreads: { resource: "threads", action: "delete" },
  getThreadState: { resource: "threads", action: "read" },
  getThreadHistory: { resource: "threads", action: "read" },
  queryThreadHistory: { resource: "threads", action: "read" },
  getThreadTotals: { resource: "threads", action: "read" },
  listThreadSubgraphCheckpoints: { resource: "threads", action: "read" },
  copyThread: { resource: "threads", action: "create" },
  importThread: { resource: "threads", action: "create" },
  // A seed writes native state into a thread that exists (decided on the path thread, as copyThread's source): threads:create, then runs:create
  // as the state write updateThreadState gates. It stamps nothing.
  seedThread: { resource: "threads", action: "create" },
  streamThread: { resource: "threads", action: "stream" },
  getChat: { resource: "threads", action: "read" },
  sendChatMessage: { resource: "threads", action: "create_run" },
  editChatMessage: { resource: "threads", action: "create_run" },
  retryChatReply: { resource: "threads", action: "create_run" },
  createThreadRun: { resource: "threads", action: "create_run" },
  createThreadRunStream: { resource: "threads", action: "create_run" },
  createRunStream: { resource: "runs", action: "create" },
  listThreadRuns: { resource: "runs", action: "search" },
  createRun: { resource: "runs", action: "create" },
  createCron: { resource: "runs", action: "create" },
  createThreadCron: { resource: "threads", action: "create_run" }, updateCron: { resource: "runs", action: "update" },
  deleteCron: { resource: "runs", action: "delete" },
  createRunBatch: { resource: "runs", action: "create" }, recordScriptRun: { resource: "runs", action: "create" }, appendScriptRunEvent: { resource: "runs", action: "create" }, registerScriptApproval: { resource: "runs", action: "create" }, awaitScriptApproval: { resource: "runs", action: "create" }, decideScriptApproval: { resource: "runs", action: "create" }, withdrawScriptApproval: { resource: "runs", action: "create" },
  listRuns: { resource: "runs", action: "search" }, listScriptRuns: { resource: "runs", action: "read" },
  getRunStats: { resource: "runs", action: "search" },
  getRunAnalytics: { resource: "runs", action: "search" },
  getRun: { resource: "runs", action: "read" }, getScriptRun: { resource: "runs", action: "read" }, listScriptRunEvents: { resource: "runs", action: "read" },
  deleteRun: { resource: "runs", action: "delete" },
  evaluateRun: { resource: "runs", action: "update" },
  listRunEvaluations: { resource: "runs", action: "read" },
  addRunFeedback: { resource: "runs", action: "update" },
  listRunFeedback: { resource: "runs", action: "read" },
  deleteRunFeedback: { resource: "runs", action: "update" },
  // Tracing projects: named groups runs are recorded into. Decided like any other action (the `*` handler covers them).
  createProject: { resource: "projects", action: "write" },
  listProjects: { resource: "projects", action: "read" },
  getProject: { resource: "projects", action: "read" },
  updateProject: { resource: "projects", action: "write" },
  deleteProject: { resource: "projects", action: "delete" },
  // Restoring undoes a delete, so it is decided as projects:delete: a handler that refuses deletes refuses restores too.
  restoreProject: { resource: "projects", action: "delete" },
  createAnnotationQueue: { resource: "annotationQueues", action: "write" },
  listAnnotationQueues: { resource: "annotationQueues", action: "read" },
  getAnnotationQueue: { resource: "annotationQueues", action: "read" },
  deleteAnnotationQueue: { resource: "annotationQueues", action: "delete" },
  addAnnotationQueueItems: { resource: "annotationQueues", action: "write" },
  listAnnotationQueueItems: { resource: "annotationQueues", action: "read" },
  claimAnnotationQueueItem: { resource: "annotationQueues", action: "write" },
  reviewAnnotationQueueItem: { resource: "annotationQueues", action: "write" },
  removeAnnotationQueueItem: { resource: "annotationQueues", action: "write" },
  // A public share link: runs:share decides, and runs:read on the same run must allow as well (serveSecondActionOf).
  shareRun: { resource: "runs", action: "share" },
  getRunShare: { resource: "runs", action: "share" },
  listRunShares: { resource: "runs", action: "share" },
  unshareRun: { resource: "runs", action: "share" },
  // The one route with no token: exempt from the serve token and the auth handlers by its exact path (mounts/shared-run.ts).
  readSharedRun: { resource: "runs", action: "read" },
  joinRun: { resource: "runs", action: "read" },
  getRunFile: { resource: "runs", action: "read" },
  getRunDrift: { resource: "runs", action: "read" },
  getRunState: { resource: "runs", action: "read" },
  listRunCheckpoints: { resource: "runs", action: "read" },
  getRunCheckpoint: { resource: "runs", action: "read" },
  streamRun: { resource: "runs", action: "stream" },
  cancelRun: { resource: "runs", action: "cancel" },
  cancelRuns: { resource: "runs", action: "cancel" },
  // A steer adds a message to a running agent turn, a change to the run that its cancel holders make: it is gated as cancel is.
  steerRun: { resource: "runs", action: "cancel" },
  // Run control: a pause parks the run at its next step boundary, decided like a cancel (runs:cancel).
  pauseRun: { resource: "runs", action: "cancel" },
  rerunRun: { resource: "runs", action: "create" },
  continueRun: { resource: "runs", action: "update" },
  resumeRun: { resource: "runs", action: "update" },
  forkRun: { resource: "runs", action: "create" },
  updateThreadState: { resource: "runs", action: "create" },
  getRunBreakpoints: { resource: "runs", action: "read" },
  putRunBreakpoints: { resource: "runs", action: "update" },
  getRunCalls: { resource: "runs", action: "read" },
  getRunTrace: { resource: "runs", action: "read" },
  getRunTraceTree: { resource: "runs", action: "read" },
  getRunTotals: { resource: "runs", action: "read" },
  getRunMemory: { resource: "runs", action: "read" },
  deleteRunMemory: { resource: "runs", action: "update" },
  createRunMemory: { resource: "runs", action: "update" },
  updateRunMemory: { resource: "runs", action: "update" },
  // A LangGraph entry Store read through the run, read-only, like getRunMemory.
  listRunStoreNamespaces: { resource: "runs", action: "read" },
  searchRunStore: { resource: "runs", action: "read" },
  getRunStoreItem: { resource: "runs", action: "read" },
  // Item put and delete: local omega dev only (the route refuses under serve before any child call); classified so no operation goes unlisted.
  putRunStoreItem: { resource: "runs", action: "update" },
  deleteRunStoreItem: { resource: "runs", action: "update" },
  // the project memory store the operator named at startup (--memory-store), across every owner and session: the operator's only.
  listProjectMemoryRecords: { resource: "deployment", action: "read", operatorOnly: true },
  listProjectMemoryBlocks: { resource: "deployment", action: "read", operatorOnly: true },
  eraseProjectMemory: { resource: "deployment", action: "delete", operatorOnly: true },
  getRunCallTry: { resource: "runs", action: "read", operatorOnly: true }, getChatSessionTranscript: { resource: "runs", action: "read", operatorOnly: true }, // A saved omega chat session is the operator's terminal session: an app user does not read it.
  tryRunCall: { resource: "runs", action: "create", operatorOnly: true },
  // What waits on a person: an interrupt belongs to its run, and resolving one continues the run (like resumeRun).
  listInterrupts: { resource: "runs", action: "search" }, listApprovals: { resource: "runs", action: "search" },
  streamInterrupts: { resource: "runs", action: "stream" }, streamApprovals: { resource: "runs", action: "stream" },
  getInterrupt: { resource: "runs", action: "read" }, getApproval: { resource: "runs", action: "read" },
  resolveInterrupt: { resource: "runs", action: "update" },
  resolveInterrupts: { resource: "runs", action: "update" }, decideApproval: { resource: "runs", action: "update" },
  // A society control (pause, resume, stop or steer one member; hold or release new work) changes how its run goes on, like decideApproval.
  controlSocietyMember: { resource: "runs", action: "update" }, controlSociety: { resource: "runs", action: "update" },
  listReceipts: { resource: "receipts", action: "search" },
  verifyReceipts: { resource: "receipts", action: "read" },
  listDatasets: { resource: "datasets", action: "search" },
  getDataset: { resource: "datasets", action: "read" },
  listDatasetVersions: { resource: "datasets", action: "read" },
  getDatasetVersion: { resource: "datasets", action: "read" },
  deleteDataset: { resource: "datasets", action: "delete" },
  addDatasetRow: { resource: "datasets", action: "update" },
  addDatasetRows: { resource: "datasets", action: "update" },
  updateDatasetRow: { resource: "datasets", action: "update" },
  deleteDatasetRow: { resource: "datasets", action: "update" },
  // The row a step would make, read from the run (nothing is written): reading the run is enough.
  previewDatasetRow: { resource: "runs", action: "read" },
  createEvaluator: { resource: "evaluators", action: "create" },
  listEvaluators: { resource: "evaluators", action: "search" },
  getEvaluator: { resource: "evaluators", action: "read" },
  getEvaluatorVersion: { resource: "evaluators", action: "read" },
  deleteEvaluator: { resource: "evaluators", action: "delete" },
  startExperiment: { resource: "experiments", action: "create" }, importExperiment: { resource: "experiments", action: "create" },
  listExperiments: { resource: "experiments", action: "search" },
  getExperiment: { resource: "experiments", action: "read" },
  compareExperiments: { resource: "experiments", action: "read" },
  cancelExperiment: { resource: "experiments", action: "cancel" },
  deleteExperiment: { resource: "experiments", action: "delete" },
  // The prompt hub: a prompt is stamped by the write that creates it (createPromptVersion) and every operation is scoped by the allow's filter.
  listPrompts: { resource: "prompts", action: "search" },
  listPromptVersions: { resource: "prompts", action: "read" },
  getPromptVersion: { resource: "prompts", action: "read" },
  listPromptTags: { resource: "prompts", action: "read" },
  getPromptTag: { resource: "prompts", action: "read" },
  createPromptVersion: { resource: "prompts", action: "create" },
  setPromptTag: { resource: "prompts", action: "update" },
  deletePromptTag: { resource: "prompts", action: "delete" }
};

/** The tracing project reads that show run counts: they are hidden from a caller whose runs are scoped (see authDecision). */
export const SERVE_PROJECT_COUNT_OPERATIONS: readonly string[] = ["listProjects", "getProject", "restoreProject"];

/**
 * An operation that is also another (resource, action) decision on the same request, asked after its own decision allowed.
 * An import is createThread plus seeded checkpoint state, the power updateThreadState gates as runs:create: threads:create
 * stays the decision that stamps the thread, and runs:create must allow as well. A seed (seedThread) is threads:create then runs:create the same way, on a thread that exists; it stamps nothing.
 * Run analytics (getRunAnalytics) is runs:search then runs:read: its answer holds per-run totals and feedback, which getRunTotals and
 * listRunFeedback gate as runs:read, so both must allow and both filters scope it (serveSecondScopeOf). Where handlers are configured, its
 * runs:read allow must carry a filter or come from a `getRunAnalytics` handler (serveRunAnalyticsReadRefusal).
 * Run share operations are runs:share then runs:read on the same run.
 */
export function serveSecondActionOf(operationId: string): ServeOperationAction | undefined {
  if (operationId === "getRunAnalytics" || operationId === "shareRun" || operationId === "getRunShare"
      || operationId === "listRunShares" || operationId === "unshareRun") return { resource: "runs", action: "read" };
  return operationId === "importThread" || operationId === "seedThread" ? { resource: "runs", action: "create" } : undefined;
}

/** The operations whose second decision's filter scopes the answer too; the others keep only the first decision's scope. */
const SERVE_SECOND_SCOPED_OPERATIONS: readonly string[] = ["getRunAnalytics"];

/**
 * The scope Studio gets once an allowed second decision is in. For getRunAnalytics it is both filters at once: Studio's scope is
 * an equality filter (every entry must match), so the intersection is the union of the entries. Null refuses (403): a malformed
 * second filter, a key the two filters give different values (an equality filter cannot match nothing, so this is refused rather
 * than sent), or a union over the bounds (8 entries, 4096 bytes). Any other operation keeps the first scope as it is.
 */
export function serveSecondScopeOf(operationId: string, scope: Readonly<Record<string, string>> | undefined, second: ServeAuthDecision): Readonly<Record<string, string>> | null | undefined {
  if (!SERVE_SECOND_SCOPED_OPERATIONS.includes(operationId) || !second.allow || !serveHasFilter(second)) return scope;
  const also = boundedRecord(second.filter);
  if (also === null) return null;
  if (scope === undefined) return also;
  if (Object.entries(also).some(([key, value]) => Object.hasOwn(scope, key) && scope[key] !== value)) return null;
  return boundedRecord(Object.assign(Object.create(null), scope, also));
}

/** A user authenticated by the deployment's own hook. */
export interface ServeUserPrincipal {
  readonly kind: "user";
  readonly id: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

/** The identity admitted by the front server for this request. */
export type ServePrincipal = { readonly kind: "token" } | ServeUserPrincipal | ServeServicePrincipal | { readonly kind: "channel"; readonly id: string } | { readonly kind: "dispatch"; readonly id: string };

/** Authentication reads metadata only; the request body remains available to the mount. */
export type ServeAuthenticate = (request: {
  readonly method: string;
  readonly pathname: string;
  readonly headers: Readonly<IncomingHttpHeaders>;
}) => ServeUserPrincipal | null | undefined | Promise<ServeUserPrincipal | null | undefined>;

/** Persisted context for explicitly supported existing-thread/run reads, mutations and stream admission; not collection filtering. */
export type ServeResourceContext =
  | { readonly kind: "thread"; readonly state: "found"; readonly threadId: string; readonly metadata: Readonly<Record<string, unknown>> }
  | { readonly kind: "thread"; readonly state: "missing"; readonly threadId: string }
  | { readonly kind: "run"; readonly state: "linked"; readonly runId: string; readonly threadId: string; readonly metadata: Readonly<Record<string, unknown>> }
  | { readonly kind: "run"; readonly state: "missing" | "unbound"; readonly runId: string }
  | { readonly kind: "run"; readonly state: "orphan"; readonly runId: string; readonly threadId: string }
  | { readonly kind: "unsupported" };

/** What a handler is asked: the operation and how the caller proved who it is. */
export interface ServeAuthRequest extends ServeOperationAction {
  readonly operationId: string;
  readonly method: string;
  readonly pathname: string;
  /** The front's request-local authenticated identity. */
  readonly principal: ServePrincipal;
  /** Detached persisted metadata, supplied by startAgentServer when an authorization handler runs. */
  readonly resourceContext?: ServeResourceContext;
  /** Set by the server only, on the ask that computes the caller's stamp for a run naming a filtered entry: a check, nothing is created. */
  readonly stampCheck?: true;
}

/**
 * A handler's answer. A refusal names its status: 403 (seen, not allowed) or 404 (not shown to this caller). On createThread,
 * copyThread, importThread, createPreset and createProject (and a stateless createRun or createRunStream, for a kept pause's thread; and addDatasetRow or addDatasetRows, for the dataset a write creates) an allow may stamp server-owned metadata (at most 8 string keys) that the caller cannot set or change. When an
 * allow that creates a thread (createThread, copyThread, importThread), creates a preset (createPreset), creates a tracing project (createProject), stamps a kept pause's thread (a stateless createRun or createRunStream) or writes dataset rows (addDatasetRow, addDatasetRows) carries a `filter`, its `metadata` must satisfy that filter (every filter entry an equal own metadata entry), else the create is refused with 403 before any run starts and nothing is created. On
 * listThreads, countThreads or pruneThreads it may return a `filter` of exact server-stamped metadata values that scopes the operation. On an
 * operation by thread id or run id (get, update, delete, stream, cancel, state, interrupts, ...) the `filter` must match the target's persisted
 * metadata, else the caller gets 404, whether or not the handler reads `resourceContext`; a missing target is allowed and an unbound or orphan
 * run is 404. A filter that is not at most 8 string entries is refused. A getThread filter also constrains reuse of that thread by createThread.
 */
export type ServeAuthDecision =
  | { readonly allow: true; readonly metadata?: Readonly<Record<string, string>>; readonly filter?: Readonly<Record<string, string>> }
  | { readonly allow: false; readonly status: 403 | 404; readonly reason: string; readonly entryFilter?: Readonly<Record<string, string>> };

// Plain character checks: a stamp decision never depends on the mutable RegExp.prototype.
const STAMP_KEY_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.:-";
const stampText = (text: string, max: number, allowed?: string) => text.length >= 1 && text.length <= max &&
  Array.from(text).every(char => allowed === undefined ? char >= " " && char <= "~" : allowed.includes(char));

// A stateless create (createRun, createRunStream) stamps too: a stateless bridge run that ends at interrupt() keeps its pause as a
// thread, and that thread carries this decision's stamp (K3-A1). Without it the kept pause is refused (kept_pause_unscoped).
// A dataset has no create operation: it comes into being with its first row, so the writes that can create one stamp it
// (Studio records the stamp only for the write that does; adding to an existing dataset never re-stamps it).
export const STAMPING_OPERATIONS: readonly string[] = ["createThread", "copyThread", "importThread", "createRun", "createRunStream", "createPreset", "createPromptVersion", "addDatasetRow", "addDatasetRows", "createEvaluator", "createProject", "createAnnotationQueue"];

/** The stamp an allow carries for a thread, preset, tracing project or annotation queue create, copy or import, a stateless run create, or a dataset row write: undefined for none, null when it is malformed. */
export function serveThreadStampOf(operationId: string, decision: ServeAuthDecision): Readonly<Record<string, string>> | null | undefined {
  if (!decision.allow || !STAMPING_OPERATIONS.includes(operationId) || !Object.hasOwn(decision, "metadata")) return undefined;
  return boundedRecord(decision.metadata);
}

/**
 * The owner stamp a `crons:create` allow carries: undefined for none, null when it is malformed. The stamp is stored on the
 * cron (stateless and newThread crons included) and never shown in a response.
 */
export function serveCronStampOf(decision: ServeAuthDecision): Readonly<Record<string, string>> | null | undefined {
  if (!decision.allow || !Object.hasOwn(decision, "metadata")) return undefined;
  return boundedRecord(decision.metadata);
}

/**
 * The scope a `crons` allow carries: undefined for none, null when the filter is malformed. A cron is in scope when every
 * filter key and value is in its owner stamp exactly.
 */
export function serveCronScopeOf(decision: ServeAuthDecision): Readonly<Record<string, string>> | null | undefined {
  if (!decision.allow || !serveHasFilter(decision)) return undefined;
  return boundedRecord(decision.filter);
}

// The whole-chain check reveals every user's entry count and break positions, so a filtered check is refused, never run whole.
// Presets are scoped like threads: a preset created under a stamping decision carries that stamp, and a scoped caller sees
// only presets whose stamp matches. A preset with no stamp (written before presets were stamped, or by a server-internal
// caller) is shown only to an unscoped caller.
/** Every annotation queue operation: a filter an allow carries on one reaches Studio, which shows the caller only runs inside it. */
const ANNOTATION_QUEUE_OPERATIONS = ["createAnnotationQueue", "listAnnotationQueues", "getAnnotationQueue", "deleteAnnotationQueue", "addAnnotationQueueItems",
  "listAnnotationQueueItems", "claimAnnotationQueueItem", "reviewAnnotationQueueItem", "removeAnnotationQueueItem"];
const UNSCOPABLE_LISTS = ["verifyReceipts", "recordScriptRun", "appendScriptRunEvent", "registerScriptApproval", "awaitScriptApproval", "decideScriptApproval", "withdrawScriptApproval", "listScriptRuns", "getScriptRun", "listScriptRunEvents"];
const PROJECT_SCOPED_OPERATIONS = ["listProjects", "getProject", "updateProject", "deleteProject", "restoreProject"];

/**
 * The state writes (a state update, a seed) keep their filter as the scope Studio checks the thread against once the body is in
 * (x-omega-thread-scope): decided on a missing id, the filter matched nothing, and the thread may be another caller's by the write (SEED-1).
 */
const SERVE_SCOPED_STATE_WRITES: readonly string[] = ["updateThreadState", "seedThread"];

/**
 * The scope an allow carries for a thread, preset or tracing project list or by-id operation: undefined for none, null when malformed or
 * unscopable (whole-chain verifyReceipts).
 */
export function serveThreadScopeOf(operationId: string, decision: ServeAuthDecision): Readonly<Record<string, string>> | null | undefined {
  if (decision.allow && UNSCOPABLE_LISTS.includes(operationId) && serveHasFilter(decision)) return null;
  if (!decision.allow || !["getThread", "listThreads", "countThreads", "pruneThreads", "listRuns", "getRunStats", "getRunAnalytics", "listInterrupts", "streamInterrupts", "listApprovals", "streamApprovals", "listCrons", "getCron", "updateCron", "runCron", "deleteCron", "listReceipts", "verifyReceipts", "streamChanges", ...ANNOTATION_QUEUE_OPERATIONS,
    "listPresets", "searchPresets", "countPresets", "getPreset", "updatePreset", "deletePreset", "createPresetVersion", "activatePresetVersion", "diffPresetVersions", "setDefaultPreset",
    // A prompt is scoped by its stamp: the write that creates it stamps it, and every prompt read and write is under the filter.
    "listPrompts", "listPromptVersions", "getPromptVersion", "listPromptTags", "getPromptTag", "createPromptVersion", "setPromptTag", "deletePromptTag",
    // Tracing projects are scoped like presets: a project created under a stamping decision carries its stamp.
    "listProjects", "getProject", "updateProject", "deleteProject", "restoreProject",
    // A run names a preset, or takes the entry's default: both are scoped too.
    "createCron", "createThreadCron",
    "createRun", "createRunStream", "createThreadRun", "createThreadRunStream", "createRunBatch", "sendChatMessage", "rerunRun", "forkRun", "startExperiment", "importExperiment",
    // A state write's filter, which Studio checks the thread against again after the body read.
    ...SERVE_SCOPED_STATE_WRITES,
    // Datasets and evaluators are stamped by the write that creates them and scoped like threads and presets; experiments are scoped by their dataset.
    "listDatasets", "getDataset", "listDatasetVersions", "getDatasetVersion", "deleteDataset", "addDatasetRow", "addDatasetRows", "updateDatasetRow", "deleteDatasetRow",
    "createEvaluator", "listEvaluators", "getEvaluator", "getEvaluatorVersion", "deleteEvaluator",
    "listExperiments", "getExperiment", "compareExperiments", "cancelExperiment", "deleteExperiment"].includes(operationId) || !serveHasFilter(decision)) return undefined;
  const scope = boundedRecord(decision.filter);
  // {counts: "hidden"} is the front's own marker for a caller whose runs are scoped but whose projects are not (see authDecision):
  // a project filter that reads the same would be taken for it, so it is refused.
  if (PROJECT_SCOPED_OPERATIONS.includes(operationId) && scope !== null && Object.keys(scope).length === 1 && scope.counts === "hidden") return null;
  return scope;
}

/** At most 8 bounded printable-ASCII string entries that serialize to 4096 bytes or fewer; null otherwise. */
function boundedRecord(value: unknown): Readonly<Record<string, string>> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 8) return null;
  for (const [key, item] of entries) {
    if (!stampText(key, 64, STAMP_KEY_CHARS) || key.startsWith("omega:") || typeof item !== "string" || (item !== "" && !stampText(item, 256))) return null;
  }
  // Studio refuses a header over 4096 bytes; quotes and backslashes double when serialized.
  return JSON.stringify(Object.fromEntries(entries)).length > 4096 ? null : Object.assign(Object.create(null), Object.fromEntries(entries)) as Record<string, string>;
}

/** Whether an allow carries a filter: an own `filter` field that is not undefined (an explicit `filter: undefined` is absent). */
/** Whether an allow's filter is a bounded record of strings (the form every filter match needs). */
export function serveFilterIsRecord(decision: ServeAuthDecision): boolean {
  return decision.allow && serveHasFilter(decision) && boundedRecord(decision.filter) !== null;
}

export function serveHasFilter(decision: ServeAuthDecision): boolean {
  return decision.allow && Object.hasOwn(decision, "filter") && decision.filter !== undefined;
}

/**
 * The cron routes of one cron. Their filter is the cron mount's own scope (a stamped thread, then the crons owner stamp), so it is
 * never matched or dropped as a by-id thread filter: the decision keeps it and the mount enforces it, whether or not the cron's
 * thread still exists.
 */
const CRON_BY_ID_OPERATIONS: ReadonlySet<string> = new Set(["getCron", "updateCron", "runCron", "deleteCron"]);
export function serveCronByIdOperation(operationId: string): boolean {
  return CRON_BY_ID_OPERATIONS.has(operationId);
}

/**
 * The create of a schedule on a thread, and a run on a thread. Its filter is matched against that thread like any by-id filter, and
 * then kept: the schedule records it as its creator's scope (and checks the preset it names against it), and a run names its tracing
 * project only inside it (serveProjectScopeOf), so it cannot be dropped on a match.
 */
export function serveRetainsFilter(operationId: string): boolean {
  return operationId === "createThreadCron" || serveThreadRunOperation(operationId) || SERVE_SCOPED_STATE_WRITES.includes(operationId);
}

/** A run on a thread: its kept filter scopes the tracing project it names and nothing else (the preset and the thread stay by-id matches). */
export function serveThreadRunOperation(operationId: string): boolean {
  return operationId === "createThreadRun" || operationId === "createThreadRunStream";
}

/**
 * The scope a thread run's allow carries for the tracing project it names: undefined for none, null when malformed.
 * A thread run's filter is not forwarded as a thread scope (the front sends it only as this project scope), so the run's preset and thread stay by-id matches.
 */
export function serveProjectScopeOf(operationId: string, decision: ServeAuthDecision): Readonly<Record<string, string>> | null | undefined {
  if (!decision.allow || !serveThreadRunOperation(operationId) || !serveHasFilter(decision)) return undefined;
  return boundedRecord(decision.filter);
}

const FILTER_NOT_FOUND = { allow: false, status: 404, reason: "Not found" } as const;

/**
 * Applies an allow's `filter` to the target of a by-id thread or run operation, for every handler (raw TypeScript or
 * LangGraph). A found thread or linked run must carry every filter entry as an own metadata entry, else 404; a match
 * drops the filter and keeps any `metadata` stamp. A missing target has nothing to hide, so it is allowed. An unbound or
 * orphan run cannot be matched, so it is 404. A filter that is not a bounded record of strings is refused with 403.
 * Collection operations (`unsupported`) and decisions without a filter pass unchanged: a list's filter is its scope.
 */
export function applyServeFilter(context: ServeResourceContext | undefined, decision: ServeAuthDecision, keepFilter = false): ServeAuthDecision {
  if (!decision.allow || !serveHasFilter(decision) || context === undefined || context.kind === "unsupported") return decision;
  const filter = boundedRecord(decision.filter);
  if (filter === null) return { allow: false, status: 403, reason: "Resource authorization unavailable." };
  if (context.state === "found" || context.state === "linked") {
    const metadata = context.metadata;
    if (!Object.entries(filter).every(([key, value]) => Object.hasOwn(metadata, key) && metadata[key] === value)) return FILTER_NOT_FOUND;
  } else if (context.state !== "missing") return FILTER_NOT_FOUND;
  // A matched filter that the operation keeps as its scope (a schedule's creator scope) stays on the decision.
  if (keepFilter) return decision;
  // A copy's filter is its source's read filter; the copy keeps its own stamp.
  return Object.hasOwn(decision, "metadata") ? { allow: true, metadata: decision.metadata! } : { allow: true };
}

/**
 * An entry's implicit assistant has fixed, empty metadata, so a LangGraph owner filter never matches it: the entry reads and the
 * entry list a filtered caller makes are answered with this refusal (404), which the LangGraph mount tells apart from a policy's own
 * refusal. The filter hides the entry as an assistant; it does not forbid the run that names the entry, which the thread or run
 * decision gates.
 */
export const SERVE_ENTRY_FILTER_REASON = "No entry carries the metadata this filter asks for.";
/** The entry reads and list a LangGraph filter is matched against an entry's fixed metadata for. */
export const SERVE_ENTRY_FILTER_OPERATIONS: readonly string[] = ["listEntries", "getEntry", "getEntryGraph", "getEntrySchemas", "getEntrySubgraphs", "getEntrySubgraph"];

/** Why a create that stamps a new thread is refused when its allow carries a filter the stamp does not satisfy. */
export const SERVE_UNSTAMPED_SCOPE_REASON = "A scoped caller's new thread must be stamped for its scope.";

/** The operations that stamp a new thread from their allow: every member of STAMPING_OPERATIONS (createThread, copyThread's target, importThread, and a stateless createRun or createRunStream, whose kept pause is stamped). A thread run is not one. */
export function serveStampsNewThread(operationId: string): boolean {
  return STAMPING_OPERATIONS.includes(operationId);
}

/** Whether a request is the decision that stamps the new thread: importThread's second decision (runs:create) is not. */
export function serveIsStampingDecision(request: Pick<ServeAuthRequest, "operationId" | "resource" | "action">): boolean {
  if (!serveStampsNewThread(request.operationId)) return false;
  const second = serveSecondActionOf(request.operationId);
  return second === undefined || request.resource !== second.resource || request.action !== second.action;
}

/**
 * Whether an allow may stamp a new thread. An allow without a `filter` always may. An allow with one may only when its
 * `metadata` stamp satisfies that same filter: every filter entry an own metadata entry with an equal value. A malformed
 * filter or stamp, or a filter with no stamp, does not satisfy it (fail closed: a handler that scopes reads but would
 * create unscoped rows is a misconfiguration). A refusal is not an allow and always passes.
 */
export function serveStampSatisfiesFilter(decision: ServeAuthDecision): boolean {
  if (!decision.allow || !serveHasFilter(decision)) return true;
  const filter = boundedRecord(decision.filter);
  const stamp = Object.hasOwn(decision, "metadata") ? boundedRecord(decision.metadata) : null;
  return filter !== null && stamp !== null && Object.entries(filter).every(([key, value]) => Object.hasOwn(stamp, key) && stamp[key] === value);
}

export type ServeAuthHandler = (request: ServeAuthRequest) => ServeAuthDecision | Promise<ServeAuthDecision>;

/**
 * Handlers by `resource:action`, then by `resource`, then `*`; a request none answers is allowed (allow-all). Price writes (`prices:write`) look up only `prices:write`, then `prices`: `*` does not cover them.
 * One operation id is a key too: `getRunAnalytics` decides run analytics' runs:read decision in place of `runs:read`, `runs` and `*`. It is
 * the deployment's explicit opt-in to analytics over the runs:search scope alone (see serveRunAnalyticsReadRefusal); it decides nothing else.
 */
export type ServeAuthHandlers = Readonly<Partial<Record<`${ServeResource}:${ServeAction}` | ServeResource | "*" | typeof SERVE_RUN_ANALYTICS_KEY, ServeAuthHandler>>>;

/** The one operation-id key of an auth table: run analytics' runs:read decision (serveHandlerOf). */
export const SERVE_RUN_ANALYTICS_KEY = "getRunAnalytics";

export const SERVE_ALLOW_ALL: ServeAuthHandlers = {};
/** Ordinary requests allow by default; this fallback is not an explicit grant to delegate future runs. */
export const SERVE_IMPLICIT_ALLOW = Object.freeze({ allow: true } as const);

/**
 * Whether the caller may read one preset (assistants:read, getPreset). Naming a preset anywhere, a schedule included,
 * needs this. No project handlers means allow-all: true. Any refusal, a throwing handler or a malformed answer is false.
 * `handlers` should be the server's bound handlers, so the resource context and filters apply as on any other decision.
 */
export async function servePresetReadable(handlers: ServeAuthHandlers | undefined, principal: ServePrincipal, presetId: string): Promise<boolean> {
  if (handlers === undefined) return true;
  try {
    const decision = await decideServeRequest(handlers, {
      resource: "assistants", action: "read", operationId: "getPreset", method: "GET",
      pathname: `/studio/v1/presets/${encodeURIComponent(presetId)}`, principal
    });
    return typeof decision === "object" && decision !== null && Object.hasOwn(decision, "allow") && decision.allow === true;
  } catch { return false; }
}

/** The resource and action of an operation, or undefined when the table does not classify it. */
export function serveActionOf(operationId: string): ServeOperationAction | undefined {
  const row = rowOf(operationId);
  return row === undefined ? undefined : { resource: row.resource, action: row.action };
}

/** The table's row for an operation id: own entries only, so an inherited name (`constructor`, `__proto__`) has none. */
function rowOf(operationId: string): ServeOperationRow | undefined {
  return Object.hasOwn(SERVE_ACTION_TABLE, operationId) ? SERVE_ACTION_TABLE[operationId] : undefined;
}

/** Why omega serve does not offer an operation at all, or undefined when it does. */
export function serveRefusalOf(operationId: string): string | undefined {
  const row = rowOf(operationId);
  return row !== undefined && Object.hasOwn(row, "refused") ? row.refused : undefined;
}

/** The one reason an app user, channel or dispatch subject is given for an operator-only operation. */
export const SERVE_OPERATOR_ONLY_REASON = "Only the deployment's operator can do this; app users cannot.";

/**
 * The refusal reason when an operation is operator-only and the principal is not the deployment's operator (`token` or
 * `service`); undefined when the operation is open to the principal. No handler can lift it: it is asked before any.
 */
export function serveOperatorOnlyRefusal(operationId: string, principal: ServePrincipal): string | undefined {
  const row = rowOf(operationId);
  if (row === undefined || !Object.hasOwn(row, "operatorOnly") || row.operatorOnly !== true) return undefined;
  return principal.kind === "token" || principal.kind === "service" ? undefined : SERVE_OPERATOR_ONLY_REASON;
}

/** The resources whose `delete` falls back to their `<resource>:write` handler. */
const DELETE_DECIDED_BY_WRITE: ReadonlySet<ServeResource> = new Set(["projects", "annotationQueues"]);

/**
 * The handler that decides a request: `resource:action`, then `resource`, then `*`; a price write skips `*` (it is not covered by it).
 * Run analytics' second decision (getRunAnalytics as runs:read) asks the `getRunAnalytics` key first; its runs:search decision does not.
 * A project or annotation queue delete without a `<resource>:delete` handler asks `<resource>:write` before `resource` and `*`.
 */
export function serveHandlerOf(handlers: ServeAuthHandlers, request: Pick<ServeAuthRequest, "resource" | "action" | "operationId">): ServeAuthHandler | undefined {
  const analytics = serveRunAnalyticsReadRequest(request) ? handlers[SERVE_RUN_ANALYTICS_KEY] : undefined;
  return analytics ?? handlers[`${request.resource}:${request.action}`]
    ?? (request.action === "delete" && DELETE_DECIDED_BY_WRITE.has(request.resource) ? handlers[`${request.resource}:write`] : undefined)
    ?? handlers[request.resource] ?? (request.resource === "prices" ? undefined : handlers["*"]);
}

/** Whether a request is run analytics' runs:read decision, the one the `getRunAnalytics` key decides. */
export function serveRunAnalyticsReadRequest(request: Pick<ServeAuthRequest, "resource" | "action" | "operationId">): boolean {
  return request.operationId === SERVE_RUN_ANALYTICS_KEY && request.resource === "runs" && request.action === "read";
}

/**
 * Whether the table opts in to run analytics with a `getRunAnalytics` handler (own or inherited): a value serveHandlerOf then picks,
 * so not null; a table that throws on lookup does not opt in.
 */
export function serveHasRunAnalyticsHandler(handlers: ServeAuthHandlers | undefined): boolean {
  try { return handlers !== undefined && (handlers[SERVE_RUN_ANALYTICS_KEY] ?? undefined) !== undefined; } catch { return false; }
}

// Every resource and action a handler key can name (the ServeResource and ServeAction unions, kept whole by these record types).
export const SERVE_KEY_RESOURCES: Readonly<Record<ServeResource, true>> = { server: true, entries: true, assistants: true, threads: true, runs: true,
  receipts: true, datasets: true, evaluators: true, experiments: true, dev: true, docs: true, store: true, metrics: true, deployment: true, crons: true,
  prices: true, prompts: true, projects: true, annotationQueues: true };
export const SERVE_KEY_ACTIONS: Readonly<Record<ServeAction, true>> = { read: true, search: true, create: true, update: true, delete: true, create_run: true,
  cancel: true, stream: true, write: true, share: true };

/**
 * Whether a table holds a handler: a value other than undefined or null under any key a lookup reads (`*`, `getRunAnalytics`,
 * `<resource>`, `<resource>:<action>`; own or inherited). An empty table, or one of undefined or null values (authentication alone),
 * holds none: every lookup misses, so it decides as the allow-all table does. A malformed value (not a function) counts, as dispatch
 * calls it and fails closed; so does a table that throws on lookup.
 */
export function serveHasHandlers(handlers: ServeAuthHandlers | undefined): boolean {
  if (handlers === undefined) return false;
  const table = handlers as Readonly<Record<string, unknown>>;
  const has = (key: string) => (table[key] ?? undefined) !== undefined;
  try {
    return has("*") || has(SERVE_RUN_ANALYTICS_KEY) || Object.keys(SERVE_KEY_RESOURCES).some(resource =>
      has(resource) || Object.keys(SERVE_KEY_ACTIONS).some(action => has(`${resource}:${action}`)));
  } catch { return true; }
}

/** Why run analytics is refused to a deployment with handlers whose runs:read allow names no filter and that has not opted in. */
export const SERVE_RUN_ANALYTICS_REASON = "Run analytics needs a runs:read filter or a getRunAnalytics handler.";

/**
 * The refusal for run analytics once its runs:read decision allowed, or undefined to go on. Its answer narrows to any window, so
 * with an unfiltered runs:read it reads one run's exact cost, tokens and feedback that getRunTotals and listRunFeedback decide
 * per run (a runs:read handler sees no run there: resourceContext is `unsupported`). So where handlers are configured, an allow
 * must carry a filter (then intersected with the runs:search scope, serveSecondScopeOf) or come from the deployment's explicit
 * `getRunAnalytics` handler. With no handlers (single tenant) nothing changes. A refusal decision is the caller's to report.
 */
export function serveRunAnalyticsReadRefusal(configured: boolean, optedIn: boolean, decision: ServeAuthDecision): { readonly status: 403; readonly reason: string } | undefined {
  return configured && !optedIn && decision.allow && !serveHasFilter(decision) ? { status: 403, reason: SERVE_RUN_ANALYTICS_REASON } : undefined;
}

/** Refuses an operation omega serve does not offer, and an operator-only one for any principal but the operator, before any handler is asked; otherwise asks the most specific handler; with none, allows. */
export async function decideServeRequest(handlers: ServeAuthHandlers, request: ServeAuthRequest): Promise<ServeAuthDecision> {
  const refused = serveRefusalOf(request.operationId);
  if (refused !== undefined) return { allow: false, status: 403, reason: refused };
  const operatorOnly = serveOperatorOnlyRefusal(request.operationId, request.principal);
  if (operatorOnly !== undefined) return { allow: false, status: 403, reason: operatorOnly };
  const handler = serveHandlerOf(handlers, request);
  return handler === undefined ? (request.resource === "prices" ? PRICE_WRITE_NEEDS_HANDLER : SERVE_IMPLICIT_ALLOW) : serveValidDecision(await handler(request));
}

/**
 * The scope a run read's items name tracing projects within, or undefined for any other decision. A run list item names the
 * tracing project its run was recorded into, and a deleted one's name: only the projects the caller's projects read decision
 * covers, asked as the project list for every handler shape (separate runs and projects handlers, one handler or `*` deciding both,
 * resource keys, LangGraph auth), whether or not the run read's own allow carries a filter. The run read's decision itself is left
 * as the handler answered it, so its own filter scopes the read as before.
 */
export async function serveNameRunProjects(handlers: ServeAuthHandlers, request: ServeAuthRequest, decision: ServeAuthDecision): Promise<Readonly<Record<string, string>> | undefined> {
  if (decision.allow !== true || !SERVE_RUN_PROJECT_READ_OPERATIONS.includes(request.operationId)) return undefined;
  // A projects handler that throws, or allows with a filter that throws once inspected, names no project: the run read's own
  // decision answers, not a server error.
  try {
    return runProjectNaming(await decideServeRequest(handlers, { resource: "projects", action: "read", operationId: "listProjects", method: "GET", pathname: "/studio/v1/projects", principal: request.principal }));
  } catch {
    return SERVE_RUN_PROJECTS_NONE;
  }
}

/** The reads whose answer holds run list items, each naming a tracing project: Studio names only the projects inside the scope the front sends for them. */
export const SERVE_RUN_PROJECT_READ_OPERATIONS: readonly string[] = ["listRuns", "listThreadRuns", "claimAnnotationQueueItem"];
/** Every project, when the projects decision allows with no filter. */
export const SERVE_RUN_PROJECTS_ALL: Readonly<Record<string, string>> = Object.freeze({ "omega:projects": "all" });
/** No project, when the projects decision refuses or carries a filter that is malformed or reads as the counts marker. */
export const SERVE_RUN_PROJECTS_NONE: Readonly<Record<string, string>> = Object.freeze({ "omega:projects": "none" });
function runProjectNaming(projects: ServeAuthDecision): Readonly<Record<string, string>> {
  if (!projects.allow) return SERVE_RUN_PROJECTS_NONE;
  if (!serveHasFilter(projects)) return SERVE_RUN_PROJECTS_ALL;
  const scope = serveThreadScopeOf("listProjects", projects);
  return scope === null || scope === undefined ? SERVE_RUN_PROJECTS_NONE : scope;
}

/** The reason given when a handler's answer is not a well-formed decision. */
export const SERVE_INVALID_DECISION_REASON = "The auth handler refused or returned no valid decision.";

/**
 * A handler's answer as a decision. It allows only when `allow` is exactly `true`. A deny passes as written when its status is 403
 * or 404. Anything else (`false`, `undefined`, a deny with no status or another status, a non-boolean `allow`) is a 403 refusal.
 */
export function serveValidDecision(answer: unknown): ServeAuthDecision {
  if (typeof answer === "object" && answer !== null) {
    const allow = (answer as { readonly allow?: unknown }).allow;
    if (allow === true) return answer as ServeAuthDecision;
    const status = Object.hasOwn(answer, "status") ? (answer as { readonly status?: unknown }).status : undefined;
    if (allow === false && (status === 403 || status === 404)) return answer as ServeAuthDecision;
  }
  return { allow: false, status: 403, reason: SERVE_INVALID_DECISION_REASON };
}

/** A price write no handler decided: refused (deny by default), with the one-line setup hint. */
const PRICE_WRITE_NEEDS_HANDLER = Object.freeze({
  allow: false, status: 403,
  reason: "omega serve changes model prices only when an auth handler allows prices:write; add one (auth table key \"prices:write\"), or serve on loopback."
} as const);

/**
 * Whether a bind address, as given to listen, is loopback only: `localhost`, `::1`, `::ffff:127.0.0.1` or a dotted
 * 127.x.y.z. Anything else is not, deny by default: `0.0.0.0`, `::`, a bracketed `[::1]` (not a bind address Node
 * accepts), the long form `0:0:0:0:0:0:0:1`, an out-of-range octet, and any other hostname. A reverse proxy in front of a
 * loopback bind still makes the deployment public; this cannot see it.
 */
export function serveHostIsLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "::ffff:127.0.0.1" ||
    /^127\.(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){2}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(host);
}

/** The request headers a reverse proxy adds; any of them, with any value, means the peer is not the caller. */
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "via"] as const;

/**
 * Whether the no-handler price-write allowance applies to one request. All of these must hold: the server's listen address
 * is loopback only (a wildcard bind never qualifies, whoever the peer is); the SOCKET's remote address is loopback
 * (`::ffff:127.x` included; never the Host header or the URL); and the request carries none of Forwarded, X-Forwarded-For,
 * X-Forwarded-Host, X-Real-IP or Via. Behind a same-host reverse proxy every public request comes from 127.0.0.1, so a
 * forwarding header, a wildcard bind or a non-loopback peer refuses price edits without a handler.
 */
export function serveLoopbackPriceAllowance(listenHost: string, peer: { readonly remoteAddress?: string | undefined }, headers: Readonly<Record<string, unknown>>): boolean {
  if (!serveHostIsLoopback(listenHost)) return false;
  const remote = peer.remoteAddress;
  if (typeof remote !== "string" || remote === "localhost" || !serveHostIsLoopback(remote)) return false;
  return FORWARDING_HEADERS.every((name) => headers[name] === undefined);
}

/** Whether the table has a handler for price writes (prices:write, then prices; never `*`); a table that throws on lookup counts as having one. */
export function serveHasPriceHandler(handlers: ServeAuthHandlers | undefined): boolean {
  try { const table = handlers ?? SERVE_ALLOW_ALL; return (table["prices:write"] ?? table.prices) !== undefined; } catch { return true; }
}

/** The handlers plus an allow for prices:write; the caller applies it only to a request that passes serveLoopbackPriceAllowance. */
export function serveWithPriceWriteAllowance(handlers: ServeAuthHandlers | undefined): ServeAuthHandlers {
  // A prototype link, not a spread: no getter on the table is read until dispatch looks that key up.
  return Object.create(handlers ?? SERVE_ALLOW_ALL, { "prices:write": { value: () => SERVE_IMPLICIT_ALLOW, enumerable: true } }) as ServeAuthHandlers;
}

/**
 * The platform's service identity, on a deployment with project authentication only (fi-security GAP16 ruling r2). The
 * serve bearer alone identifies the platform endpoint and grants no principal. This identity needs, on one request, that
 * bearer in `Authorization` and the platform credential (held by EE and given to no user or tenant) in
 * `x-omega-platform-authorization`, matched against the digest the deployment is configured with
 * (OMEGA_PLATFORM_CREDENTIAL_DIGEST), and no `x-omega-project-authorization`. It names the platform's own calls (Console
 * reads, checks, replica lookup, cron wake), not a user: it has no id and the project's `authenticate` is not asked. The
 * project's authorization handlers still decide every protected request it makes, so a project that refuses
 * `kind: "service"` breaks those calls. Without project authentication the serve token is `{ kind: "token" }`, as before.
 */
export interface ServeServicePrincipal {
  readonly kind: "service";
}
