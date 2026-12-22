import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

const WORKFLOW_LOCAL_PROVIDER_VERSION: string = (() => {
  for (const rel of ["../package.json", "../../package.json", "./package.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as { name?: unknown; version?: unknown };
      if (typeof parsed.name === "string" && /^@(omega|future-agi)\//.test(parsed.name) && typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version;
      }
    } catch {
      // try next manifest path
    }
  }
  return "0.0.0-dev";
})();
import type { AddressInfo } from "node:net";
import {
  OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
  createId,
  omegaRuntimeAdapterManifestToJson
} from "@omega/core";
import type {
  ContentPart,
  JsonObject,
  OmegaRuntimeAdapterInvocationStatus,
  OmegaRuntimeAdapterManifest,
  OmegaRuntimeAdapterReadiness
} from "@omega/core";
import {
  createOmegaWorkflowRuntimeAdapterManifest,
  createOmegaWorkflowRuntimeAdapterReadiness,
  createOmegaWorkflowRuntimeProviderAdapter,
  runOmegaWorkflowRuntimeAdapterConformance,
  runOmegaWorkflowRuntimeProviderConformanceKit
} from "@omega/workflow-runtime-adapter";
import {
  ProviderRequestRefusedError,
  assertProviderBearer,
  assertProviderHost,
  assertProviderJsonContentType,
  assertProviderOrigin,
  providerCorsHeaders,
  readProviderRequestBody,
  resolveProviderRequestBoundary,
  type ProviderRequestBoundary
} from "./request-boundary.js";
import type {
  OmegaWorkflowRuntimeAdapterConfig,
  OmegaWorkflowRuntimeAdapterReadinessHelperOptions,
  OmegaWorkflowRuntimeProviderConformanceKitOptions,
  OmegaWorkflowRuntimeProviderConformanceKitResult,
  OmegaWorkflowRuntimeProviderAdapter
} from "@omega/workflow-runtime-adapter";

export interface OmegaLocalWorkflowRuntimeProviderConfig
  extends Omit<OmegaWorkflowRuntimeAdapterConfig, "id" | "endpoint" | "statusEndpoint" | "provider"> {
  readonly id?: string;
  readonly provider?: string;
  readonly port?: number;
  readonly handler?: OmegaLocalWorkflowRuntimeHandler;
  /**
   * The bearer token every `/invoke`, `/status` and `/approvals` request must send as
   * `Authorization: Bearer <token>`: at least 16 characters of A-Z, a-z, 0-9 and `-._~+/`, optionally
   * ending in `=`. Default: 32 random bytes (base64url) minted when the provider starts. Read it back from `provider.token`.
   */
  readonly token?: string;
  /**
   * Browser origins (`https://studio.example.com`: scheme, host and optional port) that may call the
   * provider. A request whose `Origin` header is not listed is refused with 403; a listed origin gets
   * CORS headers. Default: none, so every request from a web page is refused.
   */
  readonly allowedOrigins?: readonly string[];
  /** The largest request body, in bytes; a larger one is refused with 413 and not kept. Default 8 MiB (8388608). */
  readonly maxRequestBytes?: number;
  /**
   * Serves `POST /approvals`: called with each authenticated approval packet's `approval` object, and
   * its return value is the 200 answer; a throw answers 400 with the error's message. Without it the
   * route answers 404. The graph provider sets it to record approval decisions.
   */
  readonly approvalHandler?: OmegaLocalWorkflowRuntimeApprovalHandler;
}

/** What `approvalHandler` receives for an authenticated `POST /approvals`: the adapter id and the packet's `approval`. */
export interface OmegaLocalWorkflowRuntimeApprovalRequest {
  readonly adapterId: string;
  /** The packet's `approval` object, as sent. */
  readonly approval: JsonObject;
}

/** Serves `POST /approvals`: its return value is the 200 answer, and a throw is answered 400 with the error's message. */
export type OmegaLocalWorkflowRuntimeApprovalHandler = (
  request: OmegaLocalWorkflowRuntimeApprovalRequest
) => Promise<JsonObject> | JsonObject;

export interface OmegaLocalWorkflowRuntimeInvocationRequest {
  readonly id: string;
  readonly adapterId: string;
  readonly operation: string;
  readonly objective: string;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRefs?: readonly string[];
  readonly conversationId?: string;
  readonly input?: string | readonly ContentPart[];
  readonly expectedEvidence?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaLocalWorkflowRuntimeInvocationResponse {
  readonly status?: OmegaRuntimeAdapterInvocationStatus;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRefs?: readonly string[];
  readonly output?: string | readonly ContentPart[];
  readonly artifactRefs?: readonly string[];
  readonly traceRefs?: readonly string[];
  readonly expectedEvidence?: readonly string[];
  readonly metadata?: JsonObject;
}

export type OmegaLocalWorkflowRuntimeHandler = (
  request: OmegaLocalWorkflowRuntimeInvocationRequest
) => Promise<OmegaLocalWorkflowRuntimeInvocationResponse> | OmegaLocalWorkflowRuntimeInvocationResponse;

export interface OmegaLocalWorkflowRuntimeProvider {
  readonly server: Server;
  readonly adapter: OmegaWorkflowRuntimeProviderAdapter;
  readonly manifest: OmegaRuntimeAdapterManifest;
  readonly url: string;
  readonly statusUrl: string;
  readonly manifestUrl: string;
  /** The bearer token `/invoke`, `/status` and `/approvals` require: `config.token`, or the one minted at start. */
  readonly token: string;
  /**
   * `{ authorization: "Bearer <token>" }`: pass it as `headers` to `dispatchOmegaRuntimeAdapterBridge`,
   * `pollOmegaRuntimeAdapterInvocationStatus` and the conformance checks.
   */
  readonly headers: Readonly<Record<string, string>>;
  createReadiness(options?: OmegaWorkflowRuntimeAdapterReadinessHelperOptions): OmegaRuntimeAdapterReadiness;
  close(): Promise<void>;
}

export interface OmegaLocalWorkflowRuntimeSmokeResult {
  readonly manifest: unknown;
  readonly readiness: unknown;
  readonly lifecycle: unknown;
  readonly invocation: unknown;
  readonly poll: unknown;
  readonly registryPayloadValidated: true;
}

export interface OmegaLocalWorkflowRuntimeProviderKitOptions extends OmegaLocalWorkflowRuntimeProviderConfig {
  readonly checkedAt?: string;
  readonly input?: string | readonly ContentPart[];
  readonly conversationId?: string;
  readonly expectedEvidence?: readonly string[];
  readonly releaseEvidence?: OmegaWorkflowRuntimeProviderConformanceKitOptions["releaseEvidence"];
  readonly proofReceipt?: OmegaWorkflowRuntimeProviderConformanceKitOptions["proofReceipt"];
  readonly forbiddenSubstrings?: readonly string[];
}

interface StoredInvocation {
  readonly id: string;
  readonly status: OmegaRuntimeAdapterInvocationStatus;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRefs: readonly string[];
  readonly output?: string | readonly ContentPart[];
  readonly artifactRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly expectedEvidence: readonly string[];
  readonly completedAt?: string;
  readonly metadata: JsonObject;
}

const DEFAULT_PROVIDER_ID = "omega-local-workflow-provider";
const DEFAULT_PROVIDER_NAME = "Omega local workflow provider";
const DEFAULT_EVIDENCE_REF = "eval:omega-local-workflow-provider-smoke";
const DEFAULT_ROLLBACK_REF = "rollback:omega-local-workflow-provider";

export async function startOmegaLocalWorkflowRuntimeProvider(
  config: OmegaLocalWorkflowRuntimeProviderConfig = {}
): Promise<OmegaLocalWorkflowRuntimeProvider> {
  const adapterId = config.id ?? DEFAULT_PROVIDER_ID;
  const boundary = resolveProviderRequestBoundary(config);
  const invocations = new Map<string, StoredInvocation>();
  const handler = config.handler ?? defaultLocalWorkflowHandler;
  let manifestJson: JsonObject = {};
  let port = 0;
  const context: LocalProviderServerContext = {
    adapterId,
    boundary,
    invocations,
    handler,
    ...(config.approvalHandler !== undefined ? { approvalHandler: config.approvalHandler } : {}),
    port: () => port,
    manifestJson: () => manifestJson
  };
  const server = createServer((request, response) => {
    // Never leave a rejection unhandled: by default Node ends the process on one, so one bad request
    // would take the provider down. Answer 500 when nothing has been sent yet.
    handleRequest(context, request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        sendJson(response, 500, { status: "failed", output: `Workflow provider error: ${errorMessage(error)}` });
      } else {
        response.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: unknown) => {
      server.off("error", onError);
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    try {
      server.listen(config.port ?? 0, "127.0.0.1", onListening);
    } catch (error) {
      onError(error);
    }
  });

  const address = server.address() as AddressInfo;
  port = address.port;
  // The manifest names the address the server is bound to, never one taken from a request's Host header.
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const adapterConfig = createOmegaLocalWorkflowRuntimeAdapterConfig(config, baseUrl);
  const adapter = createOmegaWorkflowRuntimeProviderAdapter(adapterConfig);
  manifestJson = omegaRuntimeAdapterManifestToJson(adapter.manifest);
  return {
    server,
    adapter,
    manifest: adapter.manifest,
    url: `${baseUrl}/invoke`,
    statusUrl: `${baseUrl}/status/{invocationId}`,
    manifestUrl: `${baseUrl}/manifest`,
    token: boundary.token,
    headers: Object.freeze({ authorization: `Bearer ${boundary.token}` }),
    createReadiness(options) {
      return createOmegaWorkflowRuntimeAdapterReadiness(adapterConfig, options);
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => error === undefined ? resolve() : reject(error));
      });
    }
  };
}

export function createOmegaLocalWorkflowRuntimeAdapterConfig(
  config: OmegaLocalWorkflowRuntimeProviderConfig = {},
  baseUrl = "http://127.0.0.1"
): OmegaWorkflowRuntimeAdapterConfig {
  return compact({
    id: config.id ?? DEFAULT_PROVIDER_ID,
    name: config.name ?? DEFAULT_PROVIDER_NAME,
    provider: config.provider ?? "workflow-local-provider",
    version: config.version ?? WORKFLOW_LOCAL_PROVIDER_VERSION,
    endpoint: `${baseUrl}/invoke`,
    statusEndpoint: `${baseUrl}/status/{invocationId}`,
    runtimeProtocols: config.runtimeProtocols,
    modalities: config.modalities,
    capabilities: config.capabilities,
    credentials: config.credentials,
    credentialLeasePolicy: config.credentialLeasePolicy,
    policyRefs: config.policyRefs ?? ["policy:workflow-runtime-adapter-promotion"],
    evidenceRefs: config.evidenceRefs ?? [DEFAULT_EVIDENCE_REF],
    tags: ["local-workflow-provider", ...(config.tags ?? [])],
    rollbackRef: config.rollbackRef ?? DEFAULT_ROLLBACK_REF,
    metadata: compact({
      concreteProviderPackage: "@omega/workflow-local-provider",
      packageBoundary: "local workflow execution maps into neutral Omega runtime-adapter receipts",
      ...(config.metadata ?? {})
    } as Record<string, unknown>) as JsonObject
  } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConfig;
}

export function createOmegaLocalWorkflowRuntimeManifest(
  config: OmegaLocalWorkflowRuntimeProviderConfig = {},
  baseUrl?: string
): OmegaRuntimeAdapterManifest {
  return createOmegaWorkflowRuntimeAdapterManifest(createOmegaLocalWorkflowRuntimeAdapterConfig(config, baseUrl));
}

export async function runOmegaLocalWorkflowRuntimeSmoke(
  config: OmegaLocalWorkflowRuntimeProviderConfig = {}
): Promise<OmegaLocalWorkflowRuntimeSmokeResult> {
  const provider = await startOmegaLocalWorkflowRuntimeProvider(config);
  try {
    const readiness = provider.createReadiness({
      requiredEvidenceRefs: [DEFAULT_EVIDENCE_REF],
      resolvedEvidenceRefs: [DEFAULT_EVIDENCE_REF],
      rollbackRef: DEFAULT_ROLLBACK_REF,
      metadata: {
        smoke: "workflow-local-provider"
      }
    });
    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest: provider.manifest,
      source: "workflow-local-provider",
      tags: ["workflow-local-provider", "provider-package"],
      readiness,
      lifecycleStatus: "promoted",
      reviewerId: "workflow-local-provider-smoke",
      reason: "Local workflow provider package passed manifest, readiness, dispatch, and polling checks.",
      evidenceRefs: [DEFAULT_EVIDENCE_REF],
      policyRefs: ["policy:workflow-runtime-adapter-promotion"],
      rollbackRef: DEFAULT_ROLLBACK_REF,
      headers: provider.headers,
      requestBoundary: config.maxRequestBytes !== undefined ? { maxRequestBytes: config.maxRequestBytes } : true,
      forbiddenSubstrings: [provider.token],
      dispatch: {
        operation: "workflow_run",
        objective: "Run local workflow provider package smoke.",
        expectedEvidence: [DEFAULT_EVIDENCE_REF],
        metadata: {
          smoke: "workflow-local-provider"
        }
      },
      metadata: {
        smoke: "workflow-local-provider"
      }
    });
    if (!report.registryPayloadValidated || report.status === "failed") {
      throw new Error(`Local workflow runtime conformance failed: ${report.summary}`);
    }

    return {
      manifest: report.manifest,
      readiness: report.readiness,
      lifecycle: report.lifecycle,
      invocation: report.invocation?.record,
      poll: report.poll?.record,
      registryPayloadValidated: true
    };
  } finally {
    await provider.close();
  }
}

export async function runOmegaLocalWorkflowRuntimeProviderKit(
  config: OmegaLocalWorkflowRuntimeProviderKitOptions = {}
): Promise<OmegaWorkflowRuntimeProviderConformanceKitResult> {
  const provider = await startOmegaLocalWorkflowRuntimeProvider(config);
  try {
    const expectedEvidence = localWorkflowEvidenceRefs(config.expectedEvidence ?? config.evidenceRefs);
    const rollbackRef = config.rollbackRef ?? DEFAULT_ROLLBACK_REF;
    return await runOmegaWorkflowRuntimeProviderConformanceKit(compact({
      provider: provider.adapter,
      checkedAt: config.checkedAt,
      source: "workflow-local-provider-kit",
      tags: ["workflow-local-provider", "provider-package", "provider-kit", ...(config.tags ?? [])],
      readinessOptions: {
        requiredEvidenceRefs: expectedEvidence,
        resolvedEvidenceRefs: expectedEvidence,
        rollbackRef,
        metadata: {
          providerKit: "workflow-local-provider"
        }
      },
      lifecycleStatus: "promoted",
      reviewerId: "workflow-local-provider-kit",
      reason: "Local workflow provider package passed executable provider-kit admission.",
      evidenceRefs: expectedEvidence,
      policyRefs: config.policyRefs ?? ["policy:workflow-runtime-adapter-promotion"],
      rollbackRef,
      headers: provider.headers,
      requestBoundary: config.maxRequestBytes !== undefined ? { maxRequestBytes: config.maxRequestBytes } : true,
      dispatch: compact({
        operation: "workflow_run",
        objective: "Run local workflow provider package admission kit.",
        input: config.input,
        conversationId: config.conversationId,
        expectedEvidence,
        metadata: {
          providerKit: "workflow-local-provider"
        }
      } as Record<string, unknown>),
      packageId: "@omega/workflow-local-provider",
      adapterFamily: "workflow-local-provider",
      releaseEvidence: config.releaseEvidence,
      proofReceipt: config.proofReceipt,
      forbiddenSubstrings: [...(config.forbiddenSubstrings ?? []), provider.token],
      metadata: {
        providerKit: "workflow-local-provider",
        concreteProviderPackage: "@omega/workflow-local-provider",
        adapterFamily: "workflow-local-provider"
      }
    } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeProviderConformanceKitOptions);
  } finally {
    await provider.close();
  }
}

interface LocalProviderServerContext {
  readonly adapterId: string;
  readonly boundary: ProviderRequestBoundary;
  readonly invocations: Map<string, StoredInvocation>;
  readonly handler: OmegaLocalWorkflowRuntimeHandler;
  readonly approvalHandler?: OmegaLocalWorkflowRuntimeApprovalHandler;
  port(): number;
  manifestJson(): JsonObject;
}

async function handleRequest(
  context: LocalProviderServerContext,
  request: IncomingMessage,
  response: ServerResponse
): Promise<void> {
  let cors: Record<string, string> = {};
  try {
    // The boundary first, before any route reads or runs anything (see request-boundary.ts).
    assertProviderHost(request, context.port());
    cors = providerCorsHeaders(assertProviderOrigin(request, context.boundary));
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "OPTIONS") {
      // A CORS preflight; only an allowlisted origin gets this far.
      response.writeHead(204, cors);
      response.end();
      return;
    }
    if (request.method === "GET" && url.pathname === "/manifest") {
      // The provider's configured manifest (name, version, tags, credentials) at its bound address.
      sendJson(response, 200, context.manifestJson(), cors);
      return;
    }
    const route = localProviderRoute(request.method, url.pathname, context.approvalHandler !== undefined);
    if (route === undefined) {
      sendJson(response, 404, { error: "not_found" }, cors);
      return;
    }
    assertProviderBearer(request, context.boundary);
    if (request.method === "POST") {
      assertProviderJsonContentType(request);
    }
    if (route === "status") {
      const id = decodeURIComponent(url.pathname.slice("/status/".length));
      const stored = context.invocations.get(id);
      if (stored === undefined) {
        sendJson(response, 404, { status: "failed", output: `Invocation not found: ${id}` }, cors);
        return;
      }
      sendJson(response, 200, storedToResponse(stored), cors);
      return;
    }
    const body = parseJsonBody(await readProviderRequestBody(request, context.boundary));
    if (route === "approvals") {
      await answerApproval(context, body, response, cors);
      return;
    }
    await answerInvocation(context, body, response, cors);
  } catch (error) {
    if (!(error instanceof ProviderRequestRefusedError)) {
      throw error;
    }
    // Answer the refusal; whatever is left of the body is read and dropped, not stored.
    sendJson(response, error.statusCode, { status: "failed", code: error.code, output: error.message }, { ...cors, ...error.headers });
  }
}

function localProviderRoute(method: string | undefined, pathname: string, approvals: boolean): "invoke" | "status" | "approvals" | undefined {
  if (method === "POST" && pathname === "/invoke") return "invoke";
  if ((method === "GET" || method === "POST") && pathname.startsWith("/status/")) return "status";
  if (method === "POST" && pathname === "/approvals" && approvals) return "approvals";
  return undefined;
}

async function answerInvocation(
  context: LocalProviderServerContext,
  body: JsonObject,
  response: ServerResponse,
  cors: Record<string, string>
): Promise<void> {
  const { adapterId, invocations, handler } = context;
  if (body.protocol !== OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL || body.adapterId !== adapterId || !isJsonObject(body.invocation)) {
    sendJson(response, 400, { status: "failed", output: "Invalid Omega workflow runtime packet." }, cors);
    return;
  }

  const invocation = body.invocation;
  if (isJsonObject(invocation.metadata) && Object.hasOwn(invocation.metadata, "workflowApprovals")) {
    // An approval decision is not data a caller can put in a job: it must name its approver, through
    // the approval call, so a request carrying one is refused whatever its operation.
    sendJson(response, 400, {
      status: "failed", code: "workflow_approvals_not_accepted",
      output: context.approvalHandler !== undefined
        ? "Request refused: invocation metadata.workflowApprovals is not accepted. Record each decision with its approver through POST /approvals (provider.approve in process), then send workflow_resume."
        : "Request refused: invocation metadata.workflowApprovals is not accepted; this provider takes no approval decision from a request."
    }, cors);
    return;
  }
  const id = typeof invocation.id === "string" ? invocation.id : createId("workflow_invocation");
  const expectedEvidence = stringArray(invocation.expectedEvidence);
  const childInvocationRefs = stringArray(invocation.childInvocationRefs);
  const localRequest: OmegaLocalWorkflowRuntimeInvocationRequest = {
    id,
    adapterId,
    operation: typeof invocation.operation === "string" ? invocation.operation : "workflow_run",
    objective: typeof invocation.objective === "string" ? invocation.objective : "unknown objective",
    ...(typeof invocation.parentInvocationId === "string" ? { parentInvocationId: invocation.parentInvocationId } : {}),
    ...(typeof invocation.rootInvocationId === "string" ? { rootInvocationId: invocation.rootInvocationId } : {}),
    ...(childInvocationRefs !== undefined ? { childInvocationRefs } : {}),
    ...(typeof invocation.conversationId === "string" ? { conversationId: invocation.conversationId } : {}),
    ...(isRuntimeInvocationContent(invocation.input) && invocation.input !== undefined ? { input: invocation.input } : {}),
    ...(expectedEvidence !== undefined ? { expectedEvidence } : {}),
    ...(isJsonObject(invocation.metadata) ? { metadata: invocation.metadata } : {})
  };
  let result: OmegaLocalWorkflowRuntimeInvocationResponse;
  try {
    result = await handler(localRequest);
  } catch (error) {
    // A throwing handler fails this invocation only: record it so `/status` reports it, answer 500,
    // and keep serving.
    const failed = normalizeStoredInvocation(localRequest, {
      status: "failed",
      output: `Workflow handler failed: ${errorMessage(error)}`
    });
    invocations.set(id, failed);
    sendJson(response, 500, storedToResponse(failed), cors);
    return;
  }
  const stored = normalizeStoredInvocation(localRequest, result);
  invocations.set(id, stored);
  sendJson(response, 200, storedToResponse(stored), cors);
}

async function answerApproval(
  context: LocalProviderServerContext,
  body: JsonObject,
  response: ServerResponse,
  cors: Record<string, string>
): Promise<void> {
  if (body.protocol !== OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL || body.adapterId !== context.adapterId || !isJsonObject(body.approval)) {
    sendJson(response, 400, { status: "refused", output: "Invalid Omega workflow approval packet: send { protocol, adapterId, approval }." }, cors);
    return;
  }
  let answer: JsonObject;
  try {
    answer = await context.approvalHandler!({ adapterId: context.adapterId, approval: body.approval });
  } catch (error) {
    sendJson(response, 400, { status: "refused", output: errorMessage(error) }, cors);
    return;
  }
  sendJson(response, 200, answer, cors);
}

function defaultLocalWorkflowHandler(
  request: OmegaLocalWorkflowRuntimeInvocationRequest
): OmegaLocalWorkflowRuntimeInvocationResponse {
  return compact({
    status: "succeeded",
    output: `local workflow completed: ${request.objective}`,
    artifactRefs: [`artifact:${request.id}:summary`],
    traceRefs: [`trace:${request.id}`],
    expectedEvidence: request.expectedEvidence,
    metadata: {
      providerPackage: "@omega/workflow-local-provider",
      resolvedValuesPersisted: false
    }
  } as Record<string, unknown>) as unknown as OmegaLocalWorkflowRuntimeInvocationResponse;
}

function normalizeStoredInvocation(
  request: OmegaLocalWorkflowRuntimeInvocationRequest,
  response: OmegaLocalWorkflowRuntimeInvocationResponse
): StoredInvocation {
  return compact({
    id: request.id,
    status: response.status ?? "succeeded",
    parentInvocationId: response.parentInvocationId ?? request.parentInvocationId,
    rootInvocationId: response.rootInvocationId ?? request.rootInvocationId,
    childInvocationRefs: uniqueStrings([...(request.childInvocationRefs ?? []), ...(response.childInvocationRefs ?? [])]),
    output: response.output,
    artifactRefs: response.artifactRefs ?? [`artifact:${request.id}:summary`],
    traceRefs: response.traceRefs ?? [`trace:${request.id}`],
    expectedEvidence: response.expectedEvidence ?? request.expectedEvidence ?? [],
    completedAt: new Date().toISOString(),
    metadata: compact({
      adapterId: request.adapterId,
      operation: request.operation,
      objective: request.objective,
      providerPackage: "@omega/workflow-local-provider",
      resolvedValuesPersisted: false,
      ...(response.metadata ?? {})
    })
  }) as StoredInvocation;
}

function storedToResponse(stored: StoredInvocation): JsonObject {
  return compact({
    id: stored.id,
    status: stored.status,
    parentInvocationId: stored.parentInvocationId,
    rootInvocationId: stored.rootInvocationId,
    childInvocationRefs: stored.childInvocationRefs.length > 0 ? [...stored.childInvocationRefs] : undefined,
    output: stored.output,
    artifactRefs: [...stored.artifactRefs],
    traceRefs: [...stored.traceRefs],
    expectedEvidence: [...stored.expectedEvidence],
    completedAt: stored.completedAt,
    metadata: stored.metadata
  } as Record<string, unknown>) as JsonObject;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The body as a JSON object; anything else is refused with 400. */
function parseJsonBody(raw: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProviderRequestRefusedError(400, "body_not_json", "Request refused: the body is not valid JSON.");
  }
  if (!isJsonObject(parsed)) {
    throw new ProviderRequestRefusedError(400, "body_not_object", "Request refused: the body must be a JSON object.");
  }
  return parsed;
}

function sendJson(response: ServerResponse, statusCode: number, body: JsonObject, headers: Record<string, string> = {}): void {
  response.writeHead(statusCode, { ...headers, "content-type": "application/json" });
  response.end(`${JSON.stringify(body, null, 2)}\n`);
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
}

function isRuntimeInvocationContent(value: unknown): value is string | readonly ContentPart[] {
  return value === undefined || typeof value === "string" || Array.isArray(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

function localWorkflowEvidenceRefs(values: readonly string[] | undefined): string[] {
  return uniqueStrings(values !== undefined && values.length > 0 ? values : [DEFAULT_EVIDENCE_REF]);
}
