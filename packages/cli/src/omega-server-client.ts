import {
  isOmegaDelegatedWorkArtifactRecord,
  isOmegaWorkerRuntimeAdmissionRecord,
  parseAgentSpec,
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type AgentMailboxSnapshot,
  type AgentWorkflowRunOutput,
  type DurableRunRecord,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaWorkerRuntimeAdmissionRecord,
  type OmegaWorkerRuntimeAdmissionRecordFilter,
  type RunOutput
} from "@omega/core";
// GATE-CT-006 — every request below goes through this, so a server that is not there is reported
// by name instead of as Node's bare "fetch failed".
import { fetchOmegaServerOrExplain } from "./omega-server-unreachable.js";
import { SseDecoder, type SseEvent } from "./permission-watch.js";

export interface OmegaCliServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

/** A typed HTTP failure lets lease supervision distinguish auth/fence loss from a task failure. */
export class OmegaServerHttpError extends Error {
  constructor(
    readonly pathname: string,
    readonly status: number,
    readonly responseText: string
  ) {
    super(`Omega server ${pathname} failed with ${status}: ${responseText}`);
    this.name = "OmegaServerHttpError";
  }
}

export async function getServerJson(
  serverUrl: string,
  pathname: string,
  auth: OmegaCliServerAuth,
  fetchImpl: typeof fetch = fetch
): Promise<JsonObject> {
  const response = await fetchOmegaServerOrExplain(fetchImpl, serverUrl, pathname, {
    method: "GET",
    headers: auth.headers
  });
  return parseServerJsonResponse(pathname, response);
}

export async function tryGetServerJson(
  serverUrl: string,
  pathname: string,
  auth: OmegaCliServerAuth,
  fetchImpl: typeof fetch = fetch
): Promise<JsonObject | undefined> {
  const response = await fetchOmegaServerOrExplain(fetchImpl, serverUrl, pathname, {
    method: "GET",
    headers: auth.headers
  });
  if (response.status === 404) {
    await response.text();
    return undefined;
  }
  return parseServerJsonResponse(pathname, response);
}

export async function postServerJson(
  serverUrl: string,
  pathname: string,
  body: JsonObject,
  auth: OmegaCliServerAuth,
  fetchImpl: typeof fetch = fetch
): Promise<JsonObject> {
  const response = await fetchOmegaServerOrExplain(fetchImpl, serverUrl, pathname, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...auth.headers
    },
    body: JSON.stringify(maskServerPostBody(pathname, body, serverAuthSecretValues(auth.headers)))
  });
  return parseServerJsonResponse(pathname, response);
}

export async function createRemoteAgentRelease(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  body: JsonObject,
  fetchImpl: typeof fetch = fetch
): Promise<JsonObject> {
  return postServerJson(serverUrl, "/releases", body, auth, fetchImpl);
}

async function parseServerJsonResponse(pathname: string, response: Response): Promise<JsonObject> {
  const text = await response.text();
  const parsed = text ? (JSON.parse(text) as unknown) : null;
  if (!response.ok) {
    throw new OmegaServerHttpError(pathname, response.status, text);
  }
  if (!isJsonObject(parsed)) {
    throw new Error(`Omega server ${pathname} returned a non-object response.`);
  }
  return parsed;
}

export function parseSseJsonObject(event: SseEvent): JsonObject | undefined {
  if (event.data === "[DONE]") {
    return undefined;
  }
  try {
    const parsed = JSON.parse(event.data) as unknown;
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function readJsonObjectField(input: JsonObject, key: string): JsonObject {
  const value = input[key];
  if (!isJsonObject(value)) {
    throw new Error(`Expected object response field: ${key}`);
  }
  return value;
}

export async function claimRemoteRun(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  body: JsonObject
): Promise<DurableRunRecord | undefined> {
  const response = await postServerJson(serverUrl, "/runs/claim-next", body, auth);
  return response.record === null ? undefined : parseDurableRunRecord(response.record);
}

/** How long one `POST /swarm/v1/lease` may wait for work before it answers empty (the hub's own cap). */
export const OMEGA_SWARM_LONG_POLL_MS = 25_000;

/** One society member leased to an outbound `omega worker --swarm`, as `POST /swarm/v1/lease` returns it. */
export interface SwarmWorkLease {
  readonly leaseId: string;
  /** The hub shard's fence; every later call for this lease carries it, so a stale hub owner is refused. */
  readonly fence: number;
  readonly leaseExpiresAt: number;
  readonly item: {
    readonly id: string;
    readonly idempotencyKey: string;
    readonly nodeId: string;
    readonly subtaskId: string;
    readonly kind: string;
    readonly payload: JsonObject;
    readonly attempts: number;
    readonly maxAttempts: number;
    /** Operator notes already waiting for this member. */
    readonly steerNotes: readonly SwarmSteerNote[];
  };
}

/** One operator note for a running member. The hub sends it again until a heartbeat acknowledges its id. */
export interface SwarmSteerNote {
  readonly id: number;
  readonly note: string;
  readonly from: string;
}

/** A member's coalesced progress: no prompt text, one short line at most. */
export interface SwarmProgressUpdate {
  readonly status: "running" | "completed" | "failed";
  readonly lastLine?: string;
  readonly toolName?: string;
  readonly tokens?: { readonly input: number; readonly output: number };
}

/** The worker side of the `/swarm/v1` hub. Each call that names a lease is refused once the lease is gone (404/409). */
export interface SwarmHubClient {
  readonly serverUrl: string;
  readonly swarmId: string;
  lease(request: { readonly workerId: string; readonly labels?: Readonly<Record<string, string>>; readonly waitMs?: number; readonly steerable?: boolean }, signal?: AbortSignal): Promise<SwarmWorkLease | undefined>;
  /** Renews the lease and acknowledges the steer notes the member now has. `held` is false when the hub no longer holds the lease for this worker. */
  heartbeat(workerId: string, lease: SwarmWorkLease, ack?: readonly number[]): Promise<{ readonly held: boolean; readonly steerNotes: readonly SwarmSteerNote[] }>;
  progress(workerId: string, lease: SwarmWorkLease, update: SwarmProgressUpdate): Promise<void>;
  /** Stores the member's transcript with the hub and returns its artifact id. */
  uploadTranscript(workerId: string, lease: SwarmWorkLease, content: string): Promise<string>;
  complete(workerId: string, lease: SwarmWorkLease, result: JsonObject): Promise<void>;
  fail(workerId: string, lease: SwarmWorkLease, error: string, retryable: boolean): Promise<void>;
}

/**
 * The hub client for `omega worker --swarm`. The token is the hub-issued, swarm-scoped interim bearer; it is only sent
 * over HTTPS, or plain HTTP to this machine's loopback.
 */
export function createSwarmHubClient(input: {
  readonly serverUrl: string;
  readonly swarmId: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}): SwarmHubClient {
  const url = new URL(input.serverUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || /^127\./u.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("omega worker --swarm needs an https:// hub URL (plain http only on loopback), so the swarm token never crosses the network in clear text.");
  }
  const serverUrl = input.serverUrl.replace(/\/+$/u, "");
  const auth: OmegaCliServerAuth = { enabled: true, headers: { authorization: `Bearer ${input.token}` } };
  const fetchImpl = input.fetchImpl ?? fetch;
  const post = (pathname: string, body: JsonObject, signal?: AbortSignal) =>
    postServerJson(serverUrl, pathname, { swarmId: input.swarmId, ...body }, auth, signal === undefined ? fetchImpl : (target, init) => fetchImpl(target, { ...init, signal }));
  const held = (workerId: string, lease: SwarmWorkLease): JsonObject => ({ workerId, leaseId: lease.leaseId, fence: lease.fence });
  return {
    serverUrl,
    swarmId: input.swarmId,
    async lease(request, signal) {
      const response = await post("/swarm/v1/lease", {
        workerId: request.workerId,
        waitMs: request.waitMs ?? OMEGA_SWARM_LONG_POLL_MS,
        ...(request.labels !== undefined && Object.keys(request.labels).length > 0 ? { labels: { ...request.labels } } : {}),
        ...(request.steerable === false ? { steerable: false } : {})
      }, signal);
      return response.lease === null || response.lease === undefined ? undefined : parseSwarmWorkLease(response.lease);
    },
    async heartbeat(workerId, lease, ack = []) {
      const response = await post("/swarm/v1/heartbeat", {
        workerId,
        leases: [{ leaseId: lease.leaseId, fence: lease.fence, ...(ack.length > 0 ? { ack: [...ack] } : {}) }]
      });
      const steer = isJsonObject(response.steer) ? response.steer[lease.leaseId] : undefined;
      return { held: response.renewed === 1, steerNotes: parseSwarmSteerNotes(steer) };
    },
    async progress(workerId, lease, update) {
      await post("/swarm/v1/progress", { ...held(workerId, lease), ...(update as unknown as JsonObject) });
    },
    async uploadTranscript(workerId, lease, content) {
      const response = await post("/swarm/v1/artifacts", { ...held(workerId, lease), content });
      if (typeof response.artifactId !== "string") throw new Error("Omega server /swarm/v1/artifacts returned no artifactId.");
      return response.artifactId;
    },
    async complete(workerId, lease, result) {
      await post("/swarm/v1/complete", { ...held(workerId, lease), result });
    },
    async fail(workerId, lease, error, retryable) {
      await post("/swarm/v1/fail", { ...held(workerId, lease), error, retryable });
    }
  };
}

function parseSwarmWorkLease(value: unknown): SwarmWorkLease {
  const item = isJsonObject(value) ? value.item : undefined;
  if (
    !isJsonObject(value) || typeof value.leaseId !== "string" || !Number.isInteger(value.fence) || typeof value.leaseExpiresAt !== "number" ||
    !isJsonObject(item) || typeof item.id !== "string" || typeof item.idempotencyKey !== "string" || typeof item.nodeId !== "string" ||
    typeof item.subtaskId !== "string" || typeof item.kind !== "string" || !isJsonObject(item.payload)
  ) {
    throw new Error("Omega server /swarm/v1/lease returned an invalid lease.");
  }
  return {
    leaseId: value.leaseId,
    fence: value.fence as number,
    leaseExpiresAt: value.leaseExpiresAt,
    item: {
      id: item.id,
      idempotencyKey: item.idempotencyKey,
      nodeId: item.nodeId,
      subtaskId: item.subtaskId,
      kind: item.kind,
      payload: item.payload,
      attempts: typeof item.attempts === "number" ? item.attempts : 0,
      maxAttempts: typeof item.maxAttempts === "number" ? item.maxAttempts : 1,
      steerNotes: parseSwarmSteerNotes(item.steerNotes)
    }
  };
}

function parseSwarmSteerNotes(value: unknown): readonly SwarmSteerNote[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("The swarm hub returned invalid steer notes.");
  return value.map((entry) => {
    if (!isJsonObject(entry) || !Number.isSafeInteger(entry.id) || typeof entry.note !== "string" || typeof entry.from !== "string")
      throw new Error("The swarm hub returned an invalid steer note.");
    return { id: entry.id as number, note: entry.note, from: entry.from };
  });
}

export async function completeRemoteRun(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  id: string,
  output: RunOutput,
  metadata: JsonObject
): Promise<JsonObject> {
  const response = await postServerJson(serverUrl, `/runs/${encodeURIComponent(id)}/complete`, {
    output: JSON.parse(JSON.stringify(output)) as JsonObject,
    metadata
  }, auth);
  return readJsonObjectField(response, "run");
}

export async function failRemoteRun(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  id: string,
  error: string,
  metadata: JsonObject
): Promise<JsonObject> {
  const response = await postServerJson(serverUrl, `/runs/${encodeURIComponent(id)}/fail`, {
    error,
    metadata
  }, auth);
  return readJsonObjectField(response, "run");
}

export async function postRemoteWorkflowRun(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  body: JsonObject,
  streamEvents: JsonObject[]
): Promise<AgentWorkflowRunOutput> {
  const response = await postServerJson(serverUrl, "/workflows/run", body, auth);
  if (Array.isArray(response.streamEvents)) {
    streamEvents.push(...response.streamEvents.filter(isJsonObject));
  }
  return parseRemoteWorkflowRun(readJsonObjectField(response, "workflowRun"));
}

export async function postRemoteWorkflowRunStream(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  body: JsonObject,
  input: {
    readonly streamEvents: JsonObject[];
    readonly onStreamEvent?: (event: JsonObject) => void;
  }
): Promise<AgentWorkflowRunOutput> {
  const response = await fetchOmegaServerOrExplain(fetch, serverUrl, "/workflows/run/stream", {
    method: "POST",
    headers: {
      accept: "text/event-stream",
      "content-type": "application/json",
      ...auth.headers
    },
    body: JSON.stringify(body)
  });
  if (!response.ok || !response.body) {
    throw new Error(`Omega server /workflows/run/stream failed with ${response.status}: ${await response.text()}`);
  }

  const decoder = new SseDecoder();
  const reader = response.body.getReader();
  const textDecoder = new TextDecoder();
  let result: AgentWorkflowRunOutput | undefined;
  try {
    while (true) {
      const chunk = await reader.read();
      const decoded = chunk.done ? textDecoder.decode() : textDecoder.decode(chunk.value, { stream: true });
      const events = decoded ? decoder.push(decoded) : [];
      for (const event of events) {
        const data = parseSseJsonObject(event);
        if (data === undefined) {
          continue;
        }
        if (event.event === "workflow.result") {
          result = parseRemoteWorkflowRun(readJsonObjectField(data, "workflowRun"));
          continue;
        }
        if (event.event === "workflow.error") {
          const message = typeof data.message === "string" ? data.message : "Workflow stream failed.";
          throw new Error(message);
        }
        if (isWorkflowStreamJson(data)) {
          input.streamEvents.push(data);
          input.onStreamEvent?.(data);
        }
      }
      if (chunk.done) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (result === undefined) {
    throw new Error("Omega server workflow stream ended without a workflow.result event.");
  }
  return result;
}

export async function getRemoteAgentMailboxSession(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  sessionId: string
): Promise<AgentMailboxSession> {
  return (await getRemoteAgentMailboxSnapshot(serverUrl, auth, sessionId)).session;
}

export async function getRemoteAgentMailboxSnapshot(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  sessionId: string
): Promise<AgentMailboxSnapshot> {
  const response = await getServerJson(serverUrl, `/agent-mailboxes/${encodeURIComponent(sessionId)}`, auth);
  return readJsonObjectField(response, "snapshot") as unknown as AgentMailboxSnapshot;
}

export async function tryGetRemoteAgentMailboxSnapshot(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  sessionId: string
): Promise<AgentMailboxSnapshot | undefined> {
  const response = await tryGetServerJson(serverUrl, `/agent-mailboxes/${encodeURIComponent(sessionId)}`, auth);
  if (response === undefined) {
    return undefined;
  }
  return readJsonObjectField(response, "snapshot") as unknown as AgentMailboxSnapshot;
}

export async function tryGetRemoteAgentMailboxSession(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  sessionId: string
): Promise<AgentMailboxSession | undefined> {
  const parsed = await tryGetServerJson(serverUrl, `/agent-mailboxes/${encodeURIComponent(sessionId)}`, auth);
  if (parsed === undefined) {
    return undefined;
  }
  const snapshot = readJsonObjectField(parsed, "snapshot");
  return readJsonObjectField(snapshot, "session") as unknown as AgentMailboxSession;
}

export async function ensureRemoteAgentMailboxSession(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  sessionId: string,
  input: JsonObject
): Promise<AgentMailboxSession> {
  const existing = await tryGetRemoteAgentMailboxSession(serverUrl, auth, sessionId);
  if (existing !== undefined) {
    return existing;
  }
  const response = await postServerJson(serverUrl, "/agent-mailboxes", input, auth);
  return readJsonObjectField(response, "agentMailbox") as unknown as AgentMailboxSession;
}

export async function appendRemoteAgentMailboxDelivery(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  sessionId: string,
  input: JsonObject
): Promise<AgentMailboxDelivery> {
  const response = await postServerJson(serverUrl, `/agent-mailboxes/${encodeURIComponent(sessionId)}/deliveries`, input, auth);
  return readJsonObjectField(response, "delivery") as unknown as AgentMailboxDelivery;
}

export async function claimRemoteAgentMailboxDelivery(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  sessionId: string,
  body: Record<string, unknown>
): Promise<AgentMailboxDelivery | undefined> {
  const response = await postServerJson(
    serverUrl,
    `/agent-mailboxes/${encodeURIComponent(sessionId)}/claim`,
    cleanJsonObject(body),
    auth
  );
  return response.claimed === false
    ? undefined
    : readJsonObjectField(response, "delivery") as unknown as AgentMailboxDelivery;
}

export async function acknowledgeRemoteAgentMailboxDelivery(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  deliveryId: string,
  body: JsonObject
): Promise<AgentMailboxDelivery> {
  const response = await postServerJson(serverUrl, `/agent-mailbox-deliveries/${encodeURIComponent(deliveryId)}/ack`, body, auth);
  return readJsonObjectField(response, "delivery") as unknown as AgentMailboxDelivery;
}

export async function saveRemoteDelegatedWorkArtifactRecord(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  body: JsonObject
): Promise<OmegaDelegatedWorkArtifactRecord> {
  const response = await postServerJson(serverUrl, "/delegated-work-artifacts", body, auth);
  return remoteDelegatedWorkArtifactRecordFromResponse(response, "/delegated-work-artifacts");
}

export async function planRemoteWorkerRecovery(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  body: JsonObject
): Promise<JsonObject> {
  return postServerJson(serverUrl, "/workers/recovery-plan", body, auth);
}

export async function applyRemoteWorkerRecovery(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  body: JsonObject
): Promise<JsonObject> {
  return postServerJson(serverUrl, "/workers/apply-recovery", body, auth);
}

export async function getRemoteDelegatedWorkArtifactRecord(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  recordId: string,
  fetchImpl: typeof fetch = fetch
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  const pathname = `/delegated-work-artifacts/${encodeURIComponent(recordId)}`;
  const response = await tryGetServerJson(serverUrl, pathname, auth, fetchImpl);
  if (response === undefined) {
    return undefined;
  }
  return remoteDelegatedWorkArtifactRecordFromResponse(response, pathname);
}

export async function listRemoteDelegatedWorkArtifactRecords(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  filter: {
    readonly sessionId?: string;
    readonly planId?: string;
    readonly kind?: string;
    readonly status?: string;
    readonly source?: string;
    readonly tags?: readonly string[];
    readonly limit?: number;
  } = {}
): Promise<OmegaDelegatedWorkArtifactRecord[]> {
  const params = new URLSearchParams();
  if (filter.sessionId !== undefined) params.set("sessionId", filter.sessionId);
  if (filter.planId !== undefined) params.set("planId", filter.planId);
  if (filter.kind !== undefined) params.set("kind", filter.kind);
  if (filter.status !== undefined) params.set("status", filter.status);
  if (filter.source !== undefined) params.set("source", filter.source);
  for (const tag of filter.tags ?? []) {
    params.append("tag", tag);
  }
  if (filter.limit !== undefined) params.set("limit", String(filter.limit));
  const suffix = params.toString() ? `?${params.toString()}` : "";
  const response = await getServerJson(serverUrl, `/delegated-work-artifacts${suffix}`, auth);
  const records = response.delegatedWorkArtifacts;
  if (!Array.isArray(records)) {
    throw new Error("Omega server /delegated-work-artifacts returned a non-array delegatedWorkArtifacts field.");
  }
  return records
    .filter(isOmegaDelegatedWorkArtifactRecord)
    .map((record) => record as unknown as OmegaDelegatedWorkArtifactRecord);
}

export function remoteDelegatedWorkArtifactRecordFromResponse(
  response: JsonObject,
  pathname: string
): OmegaDelegatedWorkArtifactRecord {
  const record = readJsonObjectField(response, "delegatedWorkArtifact");
  if (!isOmegaDelegatedWorkArtifactRecord(record)) {
    throw new Error(`Omega server ${pathname} returned an invalid delegated-work artifact record.`);
  }
  return record as unknown as OmegaDelegatedWorkArtifactRecord;
}

export async function getRemoteWorkerRuntimeAdmissionRecord(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  recordId: string,
  fetchImpl: typeof fetch = fetch
): Promise<OmegaWorkerRuntimeAdmissionRecord | undefined> {
  const pathname = `/worker-runtime-admissions/${encodeURIComponent(recordId)}`;
  const response = await tryGetServerJson(serverUrl, pathname, auth, fetchImpl);
  if (response === undefined) {
    return undefined;
  }
  return remoteWorkerRuntimeAdmissionRecordFromResponse(response, pathname);
}

export async function listRemoteWorkerRuntimeAdmissionRecords(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  filter: OmegaWorkerRuntimeAdmissionRecordFilter = {},
  fetchImpl: typeof fetch = fetch
): Promise<OmegaWorkerRuntimeAdmissionRecord[]> {
  const params = new URLSearchParams();
  params.set("full", "true");
  if (filter.runtimeId !== undefined) params.set("runtimeId", filter.runtimeId);
  if (filter.adapterId !== undefined) params.set("adapterId", filter.adapterId);
  if (filter.status !== undefined) params.set("status", filter.status);
  if (filter.ready !== undefined) params.set("ready", String(filter.ready));
  if (filter.controlReady !== undefined) params.set("controlReady", String(filter.controlReady));
  if (filter.minControlAnswers !== undefined) params.set("minControlAnswers", String(filter.minControlAnswers));
  if (filter.source !== undefined) params.set("source", filter.source);
  for (const role of uniqueStrings([
    ...(filter.roles ?? []),
    ...(filter.role !== undefined ? [filter.role] : [])
  ])) {
    params.append("role", role);
  }
  for (const capability of uniqueStrings([
    ...(filter.capabilities ?? []),
    ...(filter.capability !== undefined ? [filter.capability] : [])
  ])) {
    params.append("capability", capability);
  }
  for (const tag of uniqueStrings([
    ...(filter.tags ?? []),
    ...(filter.tag !== undefined ? [filter.tag] : [])
  ])) {
    params.append("tag", tag);
  }
  if (filter.limit !== undefined) params.set("limit", String(filter.limit));
  const pathname = `/worker-runtime-admissions?${params.toString()}`;
  const response = await getServerJson(serverUrl, pathname, auth, fetchImpl);
  const records = response.records;
  if (!Array.isArray(records)) {
    throw new Error("Omega server /worker-runtime-admissions returned a non-array records field.");
  }
  return records.map((record) => parseRemoteWorkerRuntimeAdmissionRecord(record, "/worker-runtime-admissions"));
}

export async function saveRemoteWorkerRuntimeAdmissionRecord(
  serverUrl: string,
  auth: OmegaCliServerAuth,
  body: JsonObject,
  fetchImpl: typeof fetch = fetch
): Promise<OmegaWorkerRuntimeAdmissionRecord> {
  const response = await postServerJson(serverUrl, "/worker-runtime-admissions", body, auth, fetchImpl);
  return remoteWorkerRuntimeAdmissionRecordFromResponse(response, "/worker-runtime-admissions");
}

export function remoteWorkerRuntimeAdmissionRecordFromResponse(
  response: JsonObject,
  pathname: string
): OmegaWorkerRuntimeAdmissionRecord {
  return parseRemoteWorkerRuntimeAdmissionRecord(readJsonObjectField(response, "record"), pathname);
}

export function parseRemoteWorkerRuntimeAdmissionRecord(
  value: unknown,
  pathname: string
): OmegaWorkerRuntimeAdmissionRecord {
  if (!isOmegaWorkerRuntimeAdmissionRecord(value)) {
    throw new Error(`Omega server ${pathname} returned an invalid worker-runtime admission record.`);
  }
  return value as unknown as OmegaWorkerRuntimeAdmissionRecord;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function parseDurableRunRecord(value: JsonValue | undefined): DurableRunRecord {
  if (!isJsonObject(value)) {
    throw new Error("Expected durable run record from Omega server.");
  }
  return {
    ...value,
    agent: parseAgentSpec(value.agent),
    input: value.input as unknown as DurableRunRecord["input"],
    checkpoints: Array.isArray(value.checkpoints) ? (value.checkpoints as unknown as DurableRunRecord["checkpoints"]) : []
  } as DurableRunRecord;
}

function parseRemoteWorkflowRun(value: unknown): AgentWorkflowRunOutput {
  if (!isJsonObject(value) || typeof value.id !== "string" || typeof value.status !== "string" || !Array.isArray(value.steps)) {
    throw new Error("Expected workflowRun object from Omega server.");
  }
  return value as unknown as AgentWorkflowRunOutput;
}

function isWorkflowStreamJson(value: JsonObject): boolean {
  return typeof value.kind === "string" && typeof value.workflowRunId === "string";
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * A record the CLI sends to an Omega server (including delegated-work, recovery and mailbox claim metadata),
 * protected at the shared POST sink rather than selected wrappers, with every credential value the process holds
 * replaced by `[redacted]` in each string leaf: the server keeps it in
 * records other members of the workspace read. Exact values only (credential-named environment values and the
 * keys saved in the connect store, read now), in every spelling text can carry (core secretValueSpellingsOf); ids,
 * counts, field names and the record's shape are unchanged. A workflow input or a prompt the user sends is not a
 * record and is not masked.
 */
function maskServerRecord(record: JsonObject, spellings: readonly string[]): JsonObject {
  if (spellings.length === 0) return record;
  return maskKnownSecretSpellingsInJson(record, spellings) as JsonObject;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { knownSecretValuesNow, maskKnownSecretSpellingsInJson, secretValueSpellings } from "@omega/core";

function maskServerPostBody(pathname: string, body: JsonObject, extraValues: readonly string[] = []): JsonObject {
  // Request-local credentials are known for this body only, never registered as global sources.
  if (pathname === "/workflows/run" || pathname === "/workflows/run/stream") return body;
  const spellings = secretValueSpellings([...knownSecretValuesNow(), ...extraValues]);
  if (regExpTest(/^\/realtime\/sessions\/[^/]+\/input$/, pathname) || regExpTest(/^\/workspace\/conversations(?:\/[^/]+\/messages)?$/, pathname)) return maskServerRecordExcept(body, "input", spellings);
  if (regExpTest(/^\/realtime\/sessions\/[^/]+\/media-frame-speech-input$/, pathname)) return maskServerMediaFrameBody(body, spellings);
  if (regExpTest(/^\/realtime\/sessions\/[^/]+\/signal$/, pathname) && isJsonObject(body.signal)) {
    const { signal, ...record } = body;
    return { ...maskServerRecord(record, spellings), signal: maskServerRecordExcept(signal as JsonObject, "text", spellings) };
  }
  return maskServerControlRecord(pathname, body, spellings);
}

function maskServerRecordExcept(record: JsonObject, userField: string, spellings: readonly string[]): JsonObject {
  const { [userField]: input, ...fields } = record;
  const masked = maskServerRecord(fields, spellings);
  return Object.prototype.hasOwnProperty.call(record, userField) ? { ...record, ...masked, [userField]: input! } : masked;
}

function maskServerControlRecord(pathname: string, body: JsonObject, spellings: readonly string[]): JsonObject {
  // Provisioning deliberately transfers a credential, not a copy in a readable record. Keep only
  // that field exact at its dedicated endpoint; neighbouring descriptions and other records are masked.
  if (regExpTest(/^\/os\/connectors\/[^/]+\/api-key\/(?:connect|rotate)$/, pathname)) return maskServerRecordExcept(body, "apiKey", spellings);
  if (regExpTest(/^\/os\/channels\/[^/]+\/subscriptions(?:\/[^/]+\/signing-secret)?$/, pathname)) return maskServerRecordExcept(body, "signingSecret", spellings);
  return maskServerRecord(body, spellings);
}

// Direct transports use the same field exemptions as postServerJson, rather than their own policy.
export { maskServerPostBody };

function maskServerMediaFrameBody(body: JsonObject, spellings: readonly string[]): JsonObject {
  const { transcribe, ...record } = body;
  if (!isJsonObject(transcribe)) return maskServerRecordExcept(body, "frames", spellings);
  // The transcription prompt is user input, just like the frames; its other options are not.
  return { ...body, ...maskServerRecordExcept(record, "frames", spellings), transcribe: maskServerRecordExcept(transcribe, "prompt", spellings) };
}

/** A header credential may come from argv or a neutrally named env var, not a registered source. */
export function serverAuthSecretValues(headers: Readonly<Record<string, string>>): string[] {
  return Object.entries(headers).flatMap(([name, value]) => {
    if (name.toLowerCase() !== "authorization") return [];
    const bearer = regExpExec(/^Bearer[ \t]+(.+)$/i, value)?.[1]?.trim();
    return bearer ? [bearer] : [];
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpExec, regExpTest } from "./own-fields.js";
