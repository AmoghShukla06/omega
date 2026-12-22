// A typed client for a control plane that speaks `omega-deploy/1`: one concern, the calls under
// {base}/workspace/deployments and what they answer. `create` is the bundle upload `omega deploy --control-plane`
// already makes (deployToControlPlane); the other calls manage what it made.
//
//   GET    /workspace/deployments                               list, find   -> { deployments: [...] }
//   GET    /workspace/deployments/{id}                          get          -> the deployment, with its revisions
//   GET    /workspace/deployments/{id}/health                   health       -> { health, liveRevision }
//   GET    /workspace/deployments/{id}/logs?source=...          logs         -> text/event-stream: `log` and `end` events
//   POST   /workspace/deployments/{id}/revisions/{n}/rollback   rollback     { expectedRevision } -> the deployment
//   POST   /workspace/deployments/{id}/access-token             rotateToken  -> the deployment and, once, a new token
//   POST   /workspace/deployments/{id}/restart                  restart      { expectedRevision } -> 202, the deployment
//   POST   /workspace/deployments/{id}/redeploy                 redeploy     { revisionId, expectedRevision } -> 202, the deployment
//   POST   /workspace/deployments/{id}/revisions/{n}/env        changeEnv    { expectedRevision, set?, unset?, secretRefs? } -> the deployment
//   DELETE /workspace/deployments/{id}                          delete       -> { deployment, operation, deleted? }
//   PUT    /workspace/deployments/{id}/scaling                  changeScaling { min, max, expectedGeneration } -> the deployment
//   GET    /workspace/deployments/{id}/scaling-events           scalingEvents -> { deploymentId, events: [...] }
//   GET    /workspace/deployments/sizes                         sizes        -> { sizes: [...] }
//   POST   /workspace/deployments/{id}/revisions/{n}/size       changeSize   { size } -> the deployment, on a new revision
//   GET    /workspace/deployments/{id}/domains                  domains      -> { domains: [...] } (one page, by hostname)
//   POST   /workspace/deployments/{id}/domains                  addDomain    { hostname } -> the claim (201 new, 200 existing)
//   POST   /workspace/deployments/{id}/domains/{host}/verify    verifyDomain -> the claim (attached once its TXT proof is found)
//   DELETE /workspace/deployments/{id}/domains/{host}            removeDomain -> { hostname, deploymentId, removed: true }
//   GET    /workspace/deployments/{id}/revisions/{n}/sbom       revisionSbom -> CycloneDX 1.5 JSON (raw, up to 16 MiB)
//   GET    /workspace/deployments/{id}/revisions/{n}/vulnerabilities  revisionVulnerabilities -> omega-vulns/1
//   GET    /workspace/deployments/{id}/events                   events       -> { deploymentId, events: [...], integrity }
//   GET    /workspace/deployments/{id}/runs?limit=&cursor=      runs         -> { runs: [...], nextCursor } (one cursor page)
//
// The contract has no route that lists revisions on their own: `revisions` reads them from the deployment.
//
// Every change sends an Idempotency-Key: a fresh one per call, or the caller's own to retry the same change. The domain
// routes follow their contract instead: only addDomain takes a key (a fresh UUID, or the caller's own; the control plane
// keeps its replay in one process's memory, so a restart forgets it), and verifyDomain and removeDomain send none. No call
// follows a redirect, and each request is bounded by a timeout: a log stream only until it opens, and `create`'s upload
// and each of its polls one by one, under deployToControlPlane's own wait for live. An answer is read up to a size
// bound and only the fields typed below are kept, so a credential in an answer never reaches a result: a rotated token
// goes to the caller's callback and nowhere else. An error's message is a fixed sentence with the HTTP status and, when
// the control plane sent a plain identifier, its error code; never a response body, the token or a URL with credentials.
// With a region, the client asserts it on list and get and sends it with each create; a `wrong_region` refusal adds
// the requested region and, when it is safe to show, the endpoint said to serve it: reported, never followed.

import { randomUUID } from "node:crypto";
import { domainToASCII } from "node:url";
import { envProxyFetch } from "@omega/core/leaf-utilities";
import {
  ControlPlaneError,
  deployToControlPlane,
  regionReferral,
  type ControlPlaneDeployOptions,
  type DeployFetch,
} from "./control-plane.js";
import {
  controlPlaneBase,
  DEPLOYMENT_STATUSES,
  DEPLOYMENTS_PATH,
  DeployProtocolError,
  parseDeploymentView,
  type DeploymentDeletion,
  type DeploymentStatus,
  type DeploymentView,
} from "./protocol.js";
import { referralEndpoint, referralRegion, regionName, sentToken } from "./region.js";
import { parseDeploymentEvents, type DeploymentEvents } from "./deployment-events.js";
import {
  codePointLength,
  DEPLOYMENT_RUNS_CURSOR_MAX,
  DEPLOYMENT_RUNS_PAGE_MAX,
  parseDeploymentRuns,
  type DeploymentRuns,
  type DeploymentRunsOptions,
} from "./deployment-runs.js";

export { regionalBaseUrl } from "./region.js";

/** Connection and request-timeout settings for an `omega-deploy/1` client. */
export interface DeploymentClientOptions {
  /** The control plane's base URL: https, or plain http to this machine only; no credentials, query or fragment. */
  readonly baseUrl: string;
  /**
   * The region this control plane serves (2 to 8 lowercase letters), as `omega deploy --region` names it: asserted on
   * `list` and `get` with `?region=`, and sent with each `create`, in its body and its Idempotency-Key. A control plane
   * that serves another region refuses with `wrong_region`. `regionalBaseUrl(region)` gives the region's endpoint.
   */
  readonly region?: string;
  /** Opt-in decoder for bounded HTTP 400 bodies; its returned message must be safe for the caller to display. */
  readonly refusalMessage?: (body: unknown) => string | undefined;
  /** The control plane's bearer token. It is sent to `baseUrl`'s origin only and never appears in a result or an error. */
  readonly token: string;
  readonly fetch?: DeployFetch;
  /**
   * How long one request may take, answer included, in milliseconds (default 30 s). A log stream is bounded by it only
   * until it opens. `create` bounds its upload and each poll by it; raise it to upload a large bundle over a slow link.
   */
  readonly timeoutMs?: number;
}

/** What `create` takes: deployToControlPlane's options without the connection, which the client holds. */
export type DeploymentCreateInput = Omit<ControlPlaneDeployOptions, "baseUrl" | "token" | "fetch">;

/** One deployment as the list answers it. */
export interface DeploymentSummary extends DeploymentView {
  /** The revision serving now, or null when none is. */
  readonly liveRevision: number | null;
  readonly revisionCount: number | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

/** Revision statuses this client recognizes: the deployment statuses plus `superseded`. */
export const DEPLOYMENT_REVISION_STATUSES = [...DEPLOYMENT_STATUSES, "superseded"] as const;
/** A revision's status; `unknown` for a value this client does not know. */
export type DeploymentRevisionStatus = (typeof DEPLOYMENT_REVISION_STATUSES)[number] | "unknown";

/** One revision. Its settings and secret names are left out: a listing never shows them. */
export interface DeploymentRevision {
  readonly revision: number;
  readonly status: DeploymentRevisionStatus;
  /** Whether this is the revision serving now. */
  readonly live: boolean;
  /** Why it failed, or what it is doing. */
  readonly message: string | null;
  /** What the deployer said this revision changes, when they said. */
  readonly changeMessage: string | null;
  readonly createdAt: string | null;
  readonly liveAt: string | null;
  readonly failedAt: string | null;
  readonly bundle: { readonly sha256: string; readonly files: number | null } | null;
}

/** The change acting on a deployment (or the last one); `unknown` for a value this client does not know. */
export interface DeploymentOperation {
  readonly action: "deploy" | "rollback" | "token_rotation" | "restart" | "unknown";
  readonly revision: number;
  readonly status: DeploymentStatus | "unknown";
  readonly message: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

/** One deployment as `get` answers it. */
export interface DeploymentDetail extends DeploymentSummary {
  /** Newest first (highest revision number first), whatever order the control plane sent; empty when it reports none. */
  readonly revisions: readonly DeploymentRevision[];
  readonly operation: DeploymentOperation | null;
  /** The configured replica range and its generation, when the control plane reports one (absent: never configured). */
  readonly scale?: DeploymentScale;
  /** The deployment's size class (CPU or GPU preset), when the control plane reports one. */
  readonly size?: string;
}

/** The CPU size classes, smallest first. */
export const DEPLOYMENT_CPU_SIZES = ["small", "medium", "large"] as const;
/** The GPU size classes, smallest first; GPU sizes require GPU host capacity and never fall back to CPU. */
export const DEPLOYMENT_GPU_SIZES = ["gpu-t4", "gpu-l4", "gpu-a10g", "gpu-a100"] as const;
/** All size classes a deployment or size change takes, smallest first. */
export const DEPLOYMENT_SIZES = [...DEPLOYMENT_CPU_SIZES, ...DEPLOYMENT_GPU_SIZES] as const;
/** A CPU size class. */
export type DeploymentCpuSizeName = (typeof DEPLOYMENT_CPU_SIZES)[number];
/** A GPU size class. */
export type DeploymentGpuSizeName = (typeof DEPLOYMENT_GPU_SIZES)[number];
/** A size class a deployment or size change takes. */
export type DeploymentSizeName = (typeof DEPLOYMENT_SIZES)[number];

/** Whether `size` names an explicit GPU preset. */
export function isGpuDeploymentSize(size: string): size is DeploymentGpuSizeName {
  return (DEPLOYMENT_GPU_SIZES as readonly string[]).includes(size);
}
/** The most replicas a scale range may name (the contract's bound; a control plane's own cap may be lower). */
export const DEPLOYMENT_MAX_REPLICAS = 16;

/** A deployment's replica range: 0 <= min <= max <= 16 and max >= 1, with the generation a change must name. */
export interface DeploymentScale {
  readonly min: number;
  readonly max: number;
  /** Advanced by each accepted change; zero before the first. A change names the one it read (`expectedGeneration`). */
  readonly generation: number;
}

/** A replica range to set, fenced on the generation the caller read, and an optional retry key. */
export interface DeploymentScaleOptions extends DeploymentChangeOptions {
  readonly min: number;
  readonly max: number;
  /** The scale generation the caller read (0 when the deployment reports none): the control plane refuses a stale one. */
  readonly expectedGeneration: number;
}

/** The deployment after an accepted scale change, and the range it now has. */
export interface DeploymentScaleChange {
  readonly deployment: DeploymentDetail;
  readonly scale: DeploymentScale | null;
}

/** One autoscaler decision, as the scaling events report it; `unknown` for a value this client does not know. */
export interface DeploymentScalingEvent {
  readonly at: string;
  readonly kind: "start" | "cold" | "stop" | "unknown";
  /** The replica it acted on. */
  readonly index: number;
  readonly outcome: "applied" | "retrying" | "unknown";
  readonly reason: {
    readonly trigger: "load_high" | "load_low" | "idle" | "unknown";
    readonly inFlightPerReplica: number;
    readonly target: number;
    readonly min: number;
    readonly max: number;
    /** The bound the decision was held at, if any. */
    readonly clamped: "min" | "max" | null;
  };
}

/** A deployment's last autoscaler decisions, newest first (at most 50; memory-only on the control plane). */
export interface DeploymentScalingEvents {
  readonly deploymentId: string;
  readonly events: readonly DeploymentScalingEvent[];
}

/** GPU hardware specification attached to a GPU deployment size class. */
export interface DeploymentSizeGpuSpec {
  readonly count: number;
  readonly model: string;
  readonly tier: string;
  readonly vramMiB: number;
}

/** One size class a control plane offers, and whether its pool has room for it. */
export interface DeploymentSizeOption {
  readonly id: string;
  readonly cpus: string;
  readonly memoryMiB: number;
  readonly available: boolean;
  readonly gpu?: DeploymentSizeGpuSpec;
  readonly unavailableReason?: string;
}

/** Options for listing deployment size classes from the control plane. */
export interface DeploymentSizesOptions {
  /** Include GPU presets (with availability and refusal reasons on CPU-only pools) via `?includeGpu=1`. */
  readonly includeGpu?: boolean;
}

/** Offline fallback size catalog matching the control plane's CPU and GPU presets. */
export const DEFAULT_DEPLOYMENT_SIZE_OPTIONS: readonly DeploymentSizeOption[] = [
  { id: "small", cpus: "0.5", memoryMiB: 512, available: true },
  { id: "medium", cpus: "1", memoryMiB: 1024, available: true },
  { id: "large", cpus: "2", memoryMiB: 2048, available: true },
  {
    id: "gpu-t4",
    cpus: "4",
    memoryMiB: 16384,
    available: false,
    gpu: { count: 1, model: "T4", tier: "t4", vramMiB: 16384 },
  },
  {
    id: "gpu-l4",
    cpus: "4",
    memoryMiB: 16384,
    available: false,
    gpu: { count: 1, model: "L4", tier: "l4", vramMiB: 24576 },
  },
  {
    id: "gpu-a10g",
    cpus: "8",
    memoryMiB: 32768,
    available: false,
    gpu: { count: 1, model: "A10G", tier: "a10g", vramMiB: 24576 },
  },
  {
    id: "gpu-a100",
    cpus: "12",
    memoryMiB: 65536,
    available: false,
    gpu: { count: 1, model: "A100", tier: "a100_80gb", vramMiB: 81920 },
  },
];

/** Read live deployment sizes from the control plane (`GET sizes?includeGpu=1`), falling back cleanly to the bundled catalog when offline or unavailable. */
export async function listDeploymentSizesWithFallback(
  client: Partial<Pick<DeploymentClient, "sizes">> | undefined,
  options: DeploymentSizesOptions = { includeGpu: true },
): Promise<{
  readonly sizes: readonly DeploymentSizeOption[];
  readonly source: "live" | "fallback";
}> {
  const includeGpu = options.includeGpu ?? true;
  if (client?.sizes !== undefined) {
    try {
      return { sizes: await client.sizes({ includeGpu }), source: "live" };
    } catch {
      // Fall through to the bundled offline catalog when the control plane cannot be reached.
    }
  }
  const fallback = includeGpu
    ? DEFAULT_DEPLOYMENT_SIZE_OPTIONS
    : DEFAULT_DEPLOYMENT_SIZE_OPTIONS.filter((item) => item.gpu === undefined);
  return { sizes: fallback, source: "fallback" };
}

/** The size to give the deployment on a new revision, and an optional retry key. */
export interface DeploymentSizeOptions extends DeploymentChangeOptions {
  readonly size: DeploymentSizeName;
}

/** The deployment after an accepted size change: a new revision on the live one's image, checked before it goes live. */
export interface DeploymentSizeChange {
  readonly deployment: DeploymentDetail;
}

/** A deployment's identity, live revision and revision history, ordered newest first. */
export interface DeploymentRevisions {
  readonly id: string;
  readonly name: string;
  readonly liveRevision: number | null;
  /** Newest first (highest revision number first). */
  readonly revisions: readonly DeploymentRevision[];
}

/** Health statuses this client recognizes in a control-plane health report. */
export const DEPLOYMENT_HEALTH_STATUSES = [
  "ok",
  "starting",
  "draining",
  "unavailable",
  "unreachable",
] as const;

/** A deployment health check reported by the control plane, including its status and checked revision. */
export interface DeploymentHealth {
  readonly status: (typeof DEPLOYMENT_HEALTH_STATUSES)[number] | "unknown";
  /** What the served project's /health answered, or null when it was not reached. */
  readonly httpStatus: number | null;
  readonly revision: number | null;
  readonly checkedAt: string | null;
}

/** A deployment's health check together with the revision the control plane reports as live. */
export interface DeploymentHealthReport {
  readonly health: DeploymentHealth;
  readonly liveRevision: number | null;
}

/** The deployment targeted for deletion, its deletion operation and any reported resource removals. */
export interface DeploymentDeleteReceipt {
  readonly deployment: { readonly id: string; readonly name: string };
  /** `deleting` until the control plane is done; read the deployment again to see it finish. */
  readonly operation: DeploymentDeletion;
  /** What was removed, once the control plane reports it. */
  readonly deleted: {
    readonly containers: number;
    readonly images: number;
    readonly volume: boolean;
  } | null;
}

/** The deployment after token rotation and whether a new token was delivered to the caller's callback. */
export interface DeploymentTokenRotation {
  readonly deployment: DeploymentDetail;
  /** False when the answer held no new token (a replay of an earlier key answers without one): nothing was handed over. */
  readonly issued: boolean;
}

/** Selects a revision's build and activation log or the serving container's runtime output. */
export type DeploymentLogSource = "build" | "runtime";

/** Source, starting position, cancellation and reconnect settings for a deployment log stream. */
export interface DeploymentLogOptions {
  /** `build`: a revision's build and activation log. `runtime`: what the serving container prints. */
  readonly source: DeploymentLogSource;
  /**
   * Keep reading (runtime: new output as it is printed), and reconnect when the stream drops. A reconnect that is refused
   * with 429, 502, 503 or 504 waits (at least the Retry-After, up to 60 s) and tries again within `maxReconnects`.
   */
  readonly follow?: boolean;
  /** build: this revision's log (default: the one the last change acted on, else the newest). */
  readonly revision?: number;
  /** runtime: how many earlier lines to start with (default: the control plane's). */
  readonly tail?: number;
  /** build: start after this log sequence number. */
  readonly after?: number;
  /** Stops the stream; the iteration then ends without an error. */
  readonly signal?: AbortSignal;
  /** How many reconnects in a row without a new line, refused ones included, before giving up (default 5). */
  readonly maxReconnects?: number;
  /** How long to wait before a reconnect, in milliseconds (default 1000). */
  readonly reconnectDelayMs?: number;
}

/** One deployment log line with its timestamp, source and available sequence and revision numbers. */
export interface DeploymentLogLine {
  readonly kind: "line";
  /** The build log's sequence number; null for runtime output, which has none. */
  readonly seq: number | null;
  readonly at: string;
  readonly line: string;
  readonly source: DeploymentLogSource;
  readonly revision: number | null;
}

/** The control plane's end-of-log event and its reason for ending the stream. */
export interface DeploymentLogEnd {
  readonly kind: "end";
  /** The control plane's reason, such as `complete`, `revision log closed` or `nothing is running`. */
  readonly reason: string;
}

/** A log line or end-of-log event yielded by `DeploymentClient.logs`. */
export type DeploymentLogEvent = DeploymentLogLine | DeploymentLogEnd;

/** An optional idempotency key for retrying the same deployment change. */
export interface DeploymentChangeOptions {
  /** Retry an earlier change by sending its key again (default: a fresh key for this call). */
  readonly idempotencyKey?: string;
}

/** The expected live revision, optional reason and retry key for a deployment rollback. */
export interface DeploymentRollbackOptions extends DeploymentChangeOptions {
  /** The revision the caller saw live: the control plane refuses the rollback when another one is live now. */
  readonly expectLive: number;
  readonly reason?: string;
}

/** The revision the caller saw live and an optional retry key for restarting it in place (no new revision). */
export interface DeploymentRestartOptions extends DeploymentChangeOptions {
  /** The revision the caller saw live: the control plane refuses the restart when another one is live now. */
  readonly expectLive: number;
}

/** The revision to serve again, the revision the caller saw live, and an optional retry key for a redeploy. */
export interface DeploymentRedeployOptions extends DeploymentChangeOptions {
  /** The revision to serve: the live one restarts it; an earlier one is a rollback to it. */
  readonly revision: number;
  /** The revision the caller saw live: the control plane refuses the redeploy when another one is live now. */
  readonly expectLive: number;
}

/** The callback that receives a rotated access token and an optional retry key for the rotation. */
export interface DeploymentRotateTokenOptions extends DeploymentChangeOptions {
  /** Receives the new token, once, before the call resolves; awaited, so a failure to keep it fails the call. */
  readonly onAccessToken: (token: string, id: string) => void | Promise<void>;
}

/** The setting and secret-reference names of a deployment's live revision; never a value. */
export interface DeploymentEnvNames {
  readonly id: string;
  readonly name: string;
  /** The revision serving now, whose names these are; null when none is (and the lists are empty). */
  readonly liveRevision: number | null;
  /** Setting names, sorted. */
  readonly env: readonly string[];
  /** Secret reference names (names in the workspace's vault), sorted. */
  readonly secretRefs: readonly string[];
}

/**
 * One settings change (changeWorkspaceDeploymentEnv's body without its fence): at least one setting to set, a name to
 * unset, or a secret reference to add or remove. Names are environment variable names; secret references are names only.
 */
export interface DeploymentEnvChange {
  /** Settings to add or replace on the new revision (NAME: value). */
  readonly set?: Readonly<Record<string, string>>;
  /** Settings of the revision to drop. */
  readonly unset?: readonly string[];
  readonly secretRefs?: { readonly add?: readonly string[]; readonly remove?: readonly string[] };
  /** What changed; kept on the new revision as its change message. */
  readonly message?: string;
}

/** The fence and retry key for a settings change. */
export interface DeploymentEnvChangeOptions extends DeploymentChangeOptions {
  /** The revision the caller saw live: the control plane refuses the change (revision_conflict) when another one is. */
  readonly expectLive: number;
}

/** The names and byte counts an `env_budget_exceeded` refusal reports; never a value. */
export interface DeploymentEnvBudget {
  readonly limitBytes: number | null;
  readonly totalBytes: number | null;
  /** The largest settings, or the one long name, with their sizes in bytes. */
  readonly names: readonly { readonly name: string; readonly bytes: number }[];
}

/** Certificate statuses a custom domain reports. */
export const DEPLOYMENT_DOMAIN_CERTIFICATE_STATUSES = [
  "none",
  "pending",
  "active",
  "failed",
] as const;

/** The DNS record that proves control of a pending domain: publish it, then verify the domain. */
export interface DeploymentDomainVerification {
  readonly type: "TXT";
  /** Where to publish it: _omega-challenge.<hostname>. */
  readonly name: string;
  /** The claim's exact omega-verify= challenge value. */
  readonly value: string;
}

/** One custom-domain claim on a deployment. */
export interface DeploymentDomain {
  /** Normalized lowercase ASCII (punycode) hostname, without a trailing dot. */
  readonly hostname: string;
  readonly deploymentId: string;
  /** `pending` until its TXT proof is verified; `attached` once verified and routed (its certificate may still be pending). */
  readonly state: "pending" | "attached";
  /** `unknown` for a value this client does not know. */
  readonly certificate: (typeof DEPLOYMENT_DOMAIN_CERTIFICATE_STATUSES)[number] | "unknown";
  readonly certificateExpiresAt: string | null;
  readonly certificateCheckedAt: string | null;
  /** The TXT record to publish while pending; null once attached. */
  readonly verification: DeploymentDomainVerification | null;
}

/** What `addDomain` answers: the claim, whether the control plane made it now (HTTP 201), and the key it was sent with. */
export interface DeploymentDomainAdded {
  readonly domain: DeploymentDomain;
  /** True for a new claim (or a replay of the add that made it); false for an existing pending or attached claim. */
  readonly created: boolean;
  /** Send it again (DeploymentChangeOptions.idempotencyKey) to replay this add's answer instead of adding again. */
  readonly idempotencyKey: string;
}

/** What `removeDomain` answers. */
export interface DeploymentDomainRemoval {
  readonly hostname: string;
  readonly deploymentId: string;
  readonly removed: true;
}

/**
 * What `rotateGithubSecret` answers: the contract's RotateWorkspaceDeploymentGithubSecretResponse fields as sent, and
 * whether this call rotated. The contract answers 200 both times, so `created` is whether the answer carries the secret:
 * a replay of an Idempotency-Key omits it (x-omega-idempotency replayOmits: ["secret"]).
 */
export interface DeploymentGithubSecretRotation {
  /** The webhook URL GitHub delivers to. */
  readonly url: string;
  /** The new webhook signing secret, shown once: present only on the call that rotated. */
  readonly secret?: string;
  readonly request_id?: string;
  readonly receipt?: Readonly<Record<string, unknown>>;
  /** True when this call rotated the secret (the answer carries it). */
  readonly created: boolean;
  /** True when the key was used before: the first rotation's answer, without its secret; nothing rotated now. */
  readonly replayed: boolean;
  /** The Idempotency-Key the POST was sent with. */
  readonly idempotencyKey: string;
}

/** The deployments a control plane that speaks omega-deploy/1 serves, as typed calls. `DeploymentClient` is the HTTP one. */
export interface DeploymentControlPlane {
  create(input: DeploymentCreateInput): Promise<DeploymentView>;
  list(): Promise<readonly DeploymentSummary[]>;
  /** The one deployment with this name; refuses `not_found` or `ambiguous`. */
  find(name: string): Promise<DeploymentSummary>;
  get(id: string): Promise<DeploymentDetail>;
  health(id: string): Promise<DeploymentHealthReport>;
  logs(id: string, options: DeploymentLogOptions): AsyncIterable<DeploymentLogEvent>;
  revisions(id: string): Promise<DeploymentRevisions>;
  /** Optional for older custom clients; the HTTP client always supports metrics. */
  metrics?(
    id: string,
    query: Partial<Record<"start" | "end" | "metrics", string>>,
  ): Promise<unknown>;
  /** Optional for older custom clients; the HTTP client always supports events. The deployment's audit events, one page. */
  events?(id: string): Promise<DeploymentEvents>;
  /** Optional for older custom clients; the HTTP client always supports it. One page of the deployment's indexed runs. */
  runs?(id: string, options?: DeploymentRunsOptions): Promise<DeploymentRuns>;
  github?(
    resource: "installations" | "repos" | "source" | "previews",
    options?: {
      id?: string;
      installation?: number;
      pr?: number;
      method?: "GET" | "PUT" | "DELETE";
      body?: unknown;
      cursor?: string;
      idempotencyKey?: string;
    },
  ): Promise<unknown>;
  /** Optional for older custom clients; the HTTP client always supports it. Replaces the GitHub webhook signing secret. */
  rotateGithubSecret?(
    id: string,
    options?: DeploymentChangeOptions,
  ): Promise<DeploymentGithubSecretRotation>;
  rollback(
    id: string,
    revision: number,
    options: DeploymentRollbackOptions,
  ): Promise<DeploymentDetail>;
  rotateToken(id: string, options: DeploymentRotateTokenOptions): Promise<DeploymentTokenRotation>;
  /** Optional for older custom clients; the HTTP client always supports restart and redeploy. */
  restart?(id: string, options: DeploymentRestartOptions): Promise<DeploymentDetail>;
  redeploy?(id: string, options: DeploymentRedeployOptions): Promise<DeploymentDetail>;
  delete(id: string, options?: DeploymentChangeOptions): Promise<DeploymentDeleteReceipt>;
  /** Optional for older custom clients; the HTTP client always supports it. The live revision's names, never values. */
  envNames?(id: string): Promise<DeploymentEnvNames>;
  /** Optional for older custom clients; the HTTP client always supports it. The same read as envNames, keeping the plain settings' values; a name listed in secretRefs is a secret and its value is never kept. */
  envSettings?(id: string): Promise<DeploymentEnvSettings>;
  /** Optional for older custom clients; the HTTP client always supports it. One fenced settings change: a new revision. */
  changeEnv?(
    id: string,
    revision: number,
    change: DeploymentEnvChange,
    options: DeploymentEnvChangeOptions,
  ): Promise<DeploymentDetail>;
  /** Optional for older custom clients; the HTTP client always supports them. */
  changeScaling?(id: string, options: DeploymentScaleOptions): Promise<DeploymentScaleChange>;
  scalingEvents?(id: string): Promise<DeploymentScalingEvents>;
  sizes?(options?: DeploymentSizesOptions): Promise<readonly DeploymentSizeOption[]>;
  /** `revision` is the live revision the caller read: the control plane refuses when another one is live. */
  changeSize?(
    id: string,
    revision: number,
    options: DeploymentSizeOptions,
  ): Promise<DeploymentSizeChange>;
  /** Optional for older custom clients; the HTTP client always supports custom domains. */
  domains?(id: string): Promise<readonly DeploymentDomain[]>;
  addDomain?(
    id: string,
    hostname: string,
    options?: DeploymentChangeOptions,
  ): Promise<DeploymentDomainAdded>;
  verifyDomain?(id: string, hostname: string): Promise<DeploymentDomain>;
  removeDomain?(id: string, hostname: string): Promise<DeploymentDomainRemoval>;
  /** Alert rules (optional for older custom clients; the HTTP client always supports them). */
  alerts?(id: string): Promise<readonly DeploymentAlert[]>;
  createAlert?(
    id: string,
    rule: DeploymentAlertRuleInput,
    options?: DeploymentChangeOptions,
  ): Promise<DeploymentAlertCreated>;
  deleteAlert?(id: string, alertId: string): Promise<string>;
  alertNotificationTargets?(id: string): Promise<readonly DeploymentAlertNotificationTarget[]>;
  /** Optional for older custom clients; the HTTP client always supports it. A revision's CycloneDX 1.5 SBOM. */
  revisionSbom?(id: string, revision: number): Promise<DeploymentRevisionSbom>;
  /** Optional for older custom clients; the HTTP client always supports it. A revision's omega-vulns/1 report. */
  revisionVulnerabilities?(
    id: string,
    revision: number,
  ): Promise<DeploymentRevisionVulnerabilities>;
  /** Run-admission limits (optional for older custom clients; the HTTP client always supports them). */
  runLimits?(id: string): Promise<DeploymentRunLimits | null>;
  changeRunLimits?(
    id: string,
    limits: DeploymentRunLimits | null,
    options?: DeploymentChangeOptions,
  ): Promise<DeploymentRunLimitsChange>;
}

/** What an alert rule watches: the request error rate, the request p95 latency, or recorded container restarts. */
export const DEPLOYMENT_ALERT_METRICS = ["error_rate", "p95_ms", "restarts"] as const;
/** One metric an alert rule can watch: `error_rate`, `p95_ms` or `restarts`. */ export type DeploymentAlertMetric =
  (typeof DEPLOYMENT_ALERT_METRICS)[number];
/** The windows, in minutes, an alert rule aggregates over. */
export const DEPLOYMENT_ALERT_WINDOWS = [5, 15, 60] as const;
/** One alert-rule window in minutes: 5, 15 or 60. */ export type DeploymentAlertWindow =
  (typeof DEPLOYMENT_ALERT_WINDOWS)[number];
/** An alert rule's evaluation state. */
export const DEPLOYMENT_ALERT_STATES = ["ok", "firing", "insufficient_data"] as const;

/**
 * A rule to create. `threshold`: error_rate a fraction above 0 up to 1; p95_ms whole milliseconds 1 to 600000; restarts a
 * whole count from 1. `minCalls` (1 to 100000, the control plane's default 20) does not apply to restarts.
 */
export interface DeploymentAlertRuleInput {
  readonly metric: DeploymentAlertMetric;
  readonly threshold: number;
  readonly windowMinutes: DeploymentAlertWindow;
  readonly minCalls?: number;
  /** A notification target id from `alertNotificationTargets`; without one, transitions go to the revision log only. */
  readonly notificationSubscriptionId?: string;
}

/** A persisted alert rule. */
export interface DeploymentAlertRule {
  readonly id: string;
  readonly metric: DeploymentAlertMetric;
  readonly threshold: number;
  readonly windowMinutes: DeploymentAlertWindow;
  readonly minCalls: number;
  readonly notificationSubscriptionId: string | null;
}

/** What `createAlert` answers: the rule, whether the control plane made it now (HTTP 201), and the key it was sent with. */
export interface DeploymentAlertCreated {
  readonly alert: DeploymentAlertRule;
  /**
   * True for a new rule (201); false for an Idempotency-Key replay (200), which returns the originally accepted rule and
   * never recreates it, so the rule may since have been deleted.
   */
  readonly created: boolean;
  /** Send it again (DeploymentChangeOptions.idempotencyKey) to replay this create's answer instead of creating again. */
  readonly idempotencyKey: string;
}

/** A persisted alert rule with its in-memory evaluation state. */
export interface DeploymentAlert extends DeploymentAlertRule {
  readonly state: (typeof DEPLOYMENT_ALERT_STATES)[number];
  readonly since: string;
  /** The last evaluated window aggregate; null before evaluation or when the metric is unavailable. */
  readonly value: number | null;
}

/** Where an alert can notify: only the id, a display name and the channel kind are exposed. */
export interface DeploymentAlertNotificationTarget {
  readonly id: string;
  readonly name: string;
  readonly channel: string;
}

/** One component of a revision's SBOM, as the summary shows it. */
export interface DeploymentSbomComponent {
  readonly type: string;
  readonly name: string;
  readonly version: string;
  readonly bomRef: string;
}

/** A revision's SBOM (getWorkspaceDeploymentRevisionSbom): CycloneDX 1.5 JSON, shape-checked. */
export interface DeploymentRevisionSbom {
  readonly format: "CycloneDX";
  readonly specVersion: "1.5";
  readonly serialNumber: string;
  /** The metadata property `omega:os-inventory` (collected, not-collected, mismatch or capped), or null when absent. */
  readonly osInventory: string | null;
  readonly components: readonly DeploymentSbomComponent[];
  /** The document as the control plane sent it (parsed JSON data only), for --json and --out. */
  readonly document: Readonly<Record<string, unknown>>;
}

/** The contract's severity scale, highest first. */
export const DEPLOYMENT_VULNERABILITY_SEVERITIES = [
  "CRITICAL",
  "HIGH",
  "MODERATE",
  "LOW",
  "UNKNOWN",
] as const;
/** One vulnerability severity on the contract scale, CRITICAL down to UNKNOWN. */ export type DeploymentVulnerabilitySeverity =
  (typeof DEPLOYMENT_VULNERABILITY_SEVERITIES)[number];

/** One npm finding of an omega-vulns/1 report. */
export interface DeploymentVulnerabilityFinding {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly package: string;
  readonly version: string;
  readonly layer: "runtime" | "project";
  readonly severity: DeploymentVulnerabilitySeverity;
  readonly fixed: string | null;
  readonly summary: string | null;
}

/** One base-image OS package finding of an omega-vulns/1 report. */
export interface DeploymentOsVulnerabilityFinding {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly ecosystem: string;
  readonly package: string;
  readonly version: string;
  readonly source: string | null;
  readonly matchedOn: "package" | "source";
  readonly sourceVersion: string | null;
  readonly severity: DeploymentVulnerabilitySeverity;
  readonly fixed: string | null;
  readonly summary: string | null;
}

/** One OS advisory mirror of an omega-vulns/1 report's OS section. */
export interface DeploymentOsVulnerabilityMirror {
  readonly ecosystem: "Debian" | "Alpine" | "Wolfi";
  readonly status: "loaded" | "not_collected" | "unusable";
  readonly source?: string;
  readonly date?: string;
  readonly sha256?: string;
  readonly reason?: string;
}

/** A revision's report-only vulnerability report (getWorkspaceDeploymentRevisionVulnerabilities), shape-checked. */
export interface DeploymentRevisionVulnerabilities {
  readonly format: "omega-vulns/1";
  readonly mirror: {
    readonly source: string;
    readonly date: string;
    readonly sha256: string;
    readonly ageDays: number;
    readonly stale: boolean;
  };
  readonly scanned: {
    readonly runtime: number;
    readonly project: number;
    readonly unparsed: number;
  };
  readonly findings: readonly DeploymentVulnerabilityFinding[];
  /** Null when no OS export is loaded or the base inventory was not ready, matching or buildable. */
  readonly os: {
    readonly os: { readonly id: string; readonly versionId: string } | null;
    readonly findings: readonly DeploymentOsVulnerabilityFinding[];
    readonly scanned: number;
    readonly skipped: number;
    readonly skippedBy: {
      readonly unknownEcosystem: number;
      readonly notCollected: number;
      readonly unparsedVersion: number;
    };
    readonly mirrors: readonly DeploymentOsVulnerabilityMirror[];
  } | null;
}

/**
 * A deployment's public-endpoint admission policy: `perReplica` (1 to 1000) calls admitted per ready replica, and up to
 * `queueDepth` (0 to 10000) more waiting in order. No policy (null) keeps the operator's cap with no queue.
 */
export interface DeploymentRunLimits {
  readonly perReplica: number;
  readonly queueDepth: number;
}

/** What a run-limits change answers: the deployment record and the limits it now carries (null: none). */
export interface DeploymentRunLimitsChange {
  readonly deployment: DeploymentDetail;
  readonly runLimits: DeploymentRunLimits | null;
}

/** Failure categories reported by `DeploymentClientError`. */
export type DeploymentClientErrorCode =
  | "invalid_request"
  | "network"
  | "timeout"
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "unavailable"
  | "server_error"
  | "refused"
  | "invalid_response"
  | "stream_closed"
  | "ambiguous";

/** Structured error metadata supplied when constructing a `DeploymentClientError`. */
export interface DeploymentClientErrorDetails {
  readonly code: DeploymentClientErrorCode;
  readonly httpStatus?: number | undefined;
  readonly serverCode?: string | null | undefined;
  readonly liveRevision?: number | null | undefined;
  readonly retryAfterSeconds?: number | null | undefined;
  readonly requestedRegion?: string | null | undefined;
  readonly endpoint?: string | null | undefined;
  readonly envBudget?: DeploymentEnvBudget | null | undefined;
}

/** An error carrying a deployment-client failure code and optional control-plane refusal details. */
export class DeploymentClientError extends ControlPlaneError {
  readonly code: DeploymentClientErrorCode;
  /** The control plane's own error code (`revision_conflict`, `deployment_busy`, ...) when it sent a plain identifier. */
  readonly serverCode: string | null;
  /** The revision the control plane says is live, when a refused change reports it. */
  readonly liveRevision: number | null;
  readonly retryAfterSeconds: number | null;
  /** A `wrong_region` refusal's requested region, when it is a region name. */
  readonly requestedRegion: string | null;
  /**
   * The endpoint a `wrong_region` refusal says serves the requested region, when it is safe to show: https (or http to
   * this machine), ASCII, at most 2048 characters, without the token. A referral to check and add to
   * OMEGA_DEPLOY_REGION_ENDPOINTS; the client never follows it.
   */
  readonly endpoint: string | null;
  /** An `env_budget_exceeded` refusal's names and byte counts, when it gave them; never a value. */
  readonly envBudget: DeploymentEnvBudget | null;

  constructor(message: string, details: DeploymentClientErrorDetails) {
    super(message, details.httpStatus, undefined, details.code === "timeout");
    this.name = "DeploymentClientError";
    this.code = details.code;
    this.serverCode = details.serverCode ?? null;
    this.liveRevision = details.liveRevision ?? null;
    this.retryAfterSeconds = details.retryAfterSeconds ?? null;
    this.requestedRegion = details.requestedRegion ?? null;
    this.endpoint = Object.hasOwn(details, "endpoint") ? (details.endpoint ?? null) : null;
    this.envBudget = Object.hasOwn(details, "envBudget") ? (details.envBudget ?? null) : null;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647;
const ANSWER_LIMIT = 1_048_576;
const REFUSAL_LIMIT = 65_536;
/**
 * A revision's SBOM only: the npm packages of the image plus, when collected, its base image's OS packages, which a
 * control plane caps (`omega:os-inventory` says `capped`). A few thousand components fit in a few MiB; 16 MiB bounds
 * what this client holds in memory for one answer while leaving room for large images. Every other answer keeps 1 MiB.
 */
const SBOM_LIMIT = 16 * 1_048_576;
/** One log event (a runtime line may be 256 KiB before the control plane cuts it). */
const EVENT_LIMIT = 1_048_576;
const DEFAULT_RECONNECTS = 5;
const DEFAULT_RECONNECT_DELAY_MS = 1_000;

/** An HTTP client for creating and managing project deployments through an `omega-deploy/1` control plane. */
export class DeploymentClient implements DeploymentControlPlane {
  readonly #base: string;
  readonly #origin: string;
  readonly #token: string;
  readonly #fetch: DeployFetch;
  readonly #refusalMessage: DeploymentClientOptions["refusalMessage"];
  readonly #timeoutMs: number;
  readonly #region: string | undefined;

  constructor(options: DeploymentClientOptions) {
    const base = controlPlaneBase(options.baseUrl);
    if (!headerText(options.token))
      throw new DeployProtocolError("The control plane token must be printable text on one line.");
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new DeployProtocolError("timeoutMs must be a positive number of milliseconds.");
    const region = Object.hasOwn(options, "region") ? options.region : undefined;
    if (region !== undefined && !regionName(region))
      throw new DeployProtocolError("region must be a lowercase region name.");
    this.#region = region;
    this.#base = base.href.replace(/\/+$/, "");
    this.#origin = base.origin;
    this.#token = options.token;
    this.#refusalMessage = options.refusalMessage;
    this.#fetch = options.fetch ?? ((input, init) => envProxyFetch(input, init));
    this.#timeoutMs = Math.min(timeoutMs, MAX_TIMER_MS);
  }

  create(input: DeploymentCreateInput): Promise<DeploymentView> {
    const region = this.#region;
    if (
      region !== undefined &&
      Object.hasOwn(input, "region") &&
      input.region !== undefined &&
      input.region !== region
    ) {
      return Promise.reject(request(`create's region must be the client's region, ${region}.`));
    }
    // deployToControlPlane's POST and every poll go through this transport: no redirect is followed, and each request,
    // its answer included, is bounded by the client's timeout.
    const doFetch = this.#fetch;
    const timeoutMs = this.#timeoutMs;
    const bounded: DeployFetch = (url, init) =>
      doFetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    return deployToControlPlane({
      ...(this.#refusalMessage === undefined ? {} : { refusalMessage: this.#refusalMessage }),
      ...input,
      ...(region === undefined ? {} : { region }),
      baseUrl: this.#base,
      token: this.#token,
      fetch: bounded,
    }).catch((error: unknown) => {
      // A wrong_region refusal of the upload or a poll reports the facts list and get report; any other error stands.
      const referral = regionReferral(error);
      if (referral === undefined) throw error;
      const what = referral.action === "deploy" ? "create the deployment" : "read the deployment";
      throw new DeploymentClientError(
        referral.decoded
          ? (error as Error).message
          : `The control plane refused to ${what} (HTTP 400, wrong_region)${servedElsewhere(referral)}`,
        {
          code: "bad_request",
          httpStatus: 400,
          serverCode: "wrong_region",
          requestedRegion: referral.requestedRegion,
          endpoint: referral.endpoint,
        },
      );
    });
  }

  async list(): Promise<readonly DeploymentSummary[]> {
    const body = record(
      await this.#json("list deployments", "GET", `${this.#url()}${this.#regionQuery()}`),
    );
    const items = body === undefined ? undefined : own(body, "deployments");
    if (!Array.isArray(items)) throw invalid("deployment list");
    return (items as unknown[]).map((item) => summaryOf(item, "deployment list"));
  }

  async find(name: string): Promise<DeploymentSummary> {
    if (!deploymentName(name))
      throw request(
        "A deployment name is lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
    const matches = (await this.list()).filter((item) => item.name === name);
    if (matches.length === 0)
      throw new DeploymentClientError(`No deployment named ${name}.`, { code: "not_found" });
    if (matches.length > 1)
      throw new DeploymentClientError(
        `More than one deployment named ${name}; refusing an ambiguous target.`,
        { code: "ambiguous" },
      );
    return matches[0]!;
  }

  async get(id: string): Promise<DeploymentDetail> {
    const detail = detailOf(
      await this.#json("read the deployment", "GET", `${this.#url(id)}${this.#regionQuery()}`),
    );
    if (detail.id !== id) throw invalid("deployment");
    return detail;
  }

  async health(id: string): Promise<DeploymentHealthReport> {
    return healthOf(
      await this.#json("read the deployment's health", "GET", this.#url(id, "health")),
    );
  }

  logs(id: string, options: DeploymentLogOptions): AsyncIterable<DeploymentLogEvent> {
    this.#url(id);
    if (options.source !== "build" && options.source !== "runtime")
      throw request("A log is build or runtime.");
    wholeNumber(options.revision, 1, "revision");
    wholeNumber(options.tail, 0, "tail");
    wholeNumber(options.after, 0, "after");
    wholeNumber(options.maxReconnects, 0, "maxReconnects");
    wholeNumber(options.reconnectDelayMs, 0, "reconnectDelayMs");
    return this.#logEvents(id, options);
  }

  async metrics(
    id: string,
    query: Partial<Record<"start" | "end" | "metrics", string>>,
  ): Promise<unknown> {
    const url = new URL(this.#url(id, "metrics"));
    for (const key of ["start", "end", "metrics"] as const) {
      const value = own(query, key);
      if (value !== undefined) {
        if (typeof value !== "string") throw request(`Invalid metrics ${key}.`);
        url.searchParams.set(key, value);
      }
    }
    return this.#json("read deployment metrics", "GET", url.href);
  }

  /** The deployment's audit events (oldest first, one page; the route takes no query), shape-checked field by field. */
  async events(id: string): Promise<DeploymentEvents> {
    const what = "read the deployment's events";
    const page = parseDeploymentEvents(await this.#json(what, "GET", this.#url(id, "events")), id);
    if (page === undefined) throw invalid(`response to the request to ${what}`);
    return page;
  }

  /**
   * One page of the deployment's indexed runs (listWorkspaceDeploymentRuns): newest updatedAt first, ended runs only.
   * `limit` (1 to 200; the control plane defaults to 50) and `cursor` (a previous page's nextCursor, 1 to 512 characters,
   * sent exactly as received) are checked before any request. One GET, never retried; shape-checked field by field.
   */
  async runs(id: string, options: DeploymentRunsOptions = {}): Promise<DeploymentRuns> {
    const what = "list the deployment's runs";
    const limit = own(options, "limit"),
      cursor = own(options, "cursor");
    if (
      limit !== undefined &&
      !(
        typeof limit === "number" &&
        Number.isSafeInteger(limit) &&
        limit >= 1 &&
        limit <= DEPLOYMENT_RUNS_PAGE_MAX
      )
    ) {
      throw request(`limit must be a whole number from 1 to ${DEPLOYMENT_RUNS_PAGE_MAX}.`);
    }
    if (
      cursor !== undefined &&
      !(
        typeof cursor === "string" &&
        cursor.length > 0 &&
        codePointLength(cursor) <= DEPLOYMENT_RUNS_CURSOR_MAX
      )
    ) {
      throw request(
        `cursor must be a previous page's nextCursor: 1 to ${DEPLOYMENT_RUNS_CURSOR_MAX} characters.`,
      );
    }
    const url = new URL(this.#url(id, "runs"));
    if (limit !== undefined) url.searchParams.set("limit", String(limit));
    if (cursor !== undefined) url.searchParams.set("cursor", cursor as string);
    const page = parseDeploymentRuns(
      await this.#json(what, "GET", url.href),
      typeof limit === "number" ? limit : DEPLOYMENT_RUNS_PAGE_MAX,
    );
    if (page === undefined) throw invalid(`response to the request to ${what}`);
    return page;
  }

  async github(
    resource: "installations" | "repos" | "source" | "previews",
    options: {
      id?: string;
      installation?: number;
      pr?: number;
      method?: "GET" | "PUT" | "DELETE";
      body?: unknown;
      cursor?: string;
      idempotencyKey?: string;
    } = {},
  ): Promise<unknown> {
    const method = own(options, "method") ?? "GET",
      id = own(options, "id"),
      installation = own(options, "installation"),
      pr = own(options, "pr"),
      cursor = own(options, "cursor"),
      body = own(options, "body");
    if (method !== "GET" && method !== "PUT" && method !== "DELETE")
      throw request("Invalid GitHub request method.");
    if ((resource === "installations" || resource === "repos") && method !== "GET")
      throw request("GitHub discovery is read-only.");
    if (resource === "repos" && positive(installation) === null)
      throw request("installation must be a positive integer.");
    if (pr !== undefined && positive(pr) === null) throw request("pr must be a positive integer.");
    const supplied = own(options, "idempotencyKey");
    if (supplied !== undefined && (method === "GET" || typeof supplied !== "string"))
      throw request(
        method === "GET"
          ? "A read takes no Idempotency-Key."
          : "An Idempotency-Key is 1 to 256 printable characters without spaces at either end.",
      );
    const key = method === "GET" ? undefined : changeKey("github", supplied);
    const url = new URL(
      resource === "installations" || resource === "repos"
        ? `${this.#base}/workspace/github/installations${resource === "repos" ? `/${encodeURIComponent(String(installation))}/repos` : ""}`
        : this.#url(
            typeof id === "string" ? id : "",
            ...(resource === "source"
              ? ["source", "github"]
              : ["previews", ...(pr === undefined ? [] : [String(pr)])]),
          ),
    );
    if (cursor !== undefined) {
      if (typeof cursor !== "string") throw request("Invalid repository cursor.");
      url.searchParams.set("cursor", cursor);
    }
    const deadline = startDeadline(this.#timeoutMs, undefined);
    try {
      const response = await this.#send(
        "manage GitHub sources and previews",
        url.href,
        {
          method,
          redirect: "error",
          signal: deadline.signal,
          headers: {
            ...this.#headers("application/json"),
            ...(key === undefined ? {} : { "idempotency-key": key }),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        deadline,
      );
      let answer: unknown;
      try {
        const text = await boundedText(response, response.ok ? ANSWER_LIMIT : REFUSAL_LIMIT);
        answer =
          text === "" && method === "DELETE" && (response.status === 202 || response.status === 204)
            ? null
            : (JSON.parse(text) as unknown);
      } catch {
        throw deadline.expired()
          ? this.#timeout("manage GitHub sources and previews")
          : invalid("GitHub response");
      }
      if (!response.ok) {
        const top = record(answer),
          nested = top === undefined ? undefined : record(own(top, "error")),
          code = nested === undefined ? undefined : own(nested, "code"),
          message = nested === undefined ? undefined : own(nested, "message");
        const sent = sentToken(this.#token),
          serverCode = errorCode(code) && !code.includes(sent) ? code : null;
        const scrub = (v: unknown): unknown => {
          if (typeof v === "string") return sent.length > 0 ? v.split(sent).join("[redacted]") : v;
          if (Array.isArray(v)) return v.map(scrub);
          if (v !== null && typeof v === "object") {
            const out: Record<string, unknown> = Object.create(null);
            for (const [k, val] of Object.entries(v)) out[k] = scrub(val);
            return out;
          }
          return v;
        };
        throw Object.assign(
          new DeploymentClientError(
            `HTTP ${response.status}${serverCode === null ? "" : ` ${serverCode}`}: ${typeof message === "string" ? printableText(message.split(sent).join("[redacted]")) : "GitHub request refused."}`,
            {
              code:
                response.status === 429
                  ? "rate_limited"
                  : response.status === 409
                    ? "conflict"
                    : "refused",
              httpStatus: response.status,
              serverCode,
            },
          ),
          { githubBody: scrub(answer) },
        );
      }
      return answer;
    } finally {
      deadline.clear();
    }
  }

  /**
   * POST {id}/source/github/webhook-secret (rotateWorkspaceDeploymentGithubSecret): replaces the GitHub webhook signing
   * secret; the old one stops working at once. ONE POST with an empty JSON body, never retried, with an Idempotency-Key
   * (a fresh UUID unless the caller passes one). The control plane keeps the key durably: sending it again answers with
   * the first rotation's URL and no secret, and rotates nothing.
   */
  async rotateGithubSecret(
    id: string,
    options: DeploymentChangeOptions = {},
  ): Promise<DeploymentGithubSecretRotation> {
    const url = this.#url(id, "source", "github", "webhook-secret");
    const supplied = own(options, "idempotencyKey");
    if (supplied !== undefined && typeof supplied !== "string")
      throw request(
        "An Idempotency-Key is 1 to 256 printable characters without spaces at either end.",
      );
    const key = supplied === undefined ? randomUUID() : changeKey("github-secret", supplied);
    const { answer } = await this.#exchange("rotate the GitHub webhook secret", "POST", url, {
      key,
      body: {},
    });
    return { ...githubSecretRotationOf(answer), idempotencyKey: key };
  }

  async revisions(id: string): Promise<DeploymentRevisions> {
    const detail = await this.get(id);
    return {
      id: detail.id,
      name: detail.name,
      liveRevision: detail.liveRevision,
      revisions: detail.revisions,
    };
  }

  async rollback(
    id: string,
    revision: number,
    options: DeploymentRollbackOptions,
  ): Promise<DeploymentDetail> {
    wholeNumber(revision, 1, "revision");
    wholeNumber(options.expectLive, 1, "expectLive");
    const url = this.#url(id, "revisions", String(revision), "rollback");
    const body = {
      expectedRevision: options.expectLive,
      ...(options.reason === undefined ? {} : { reason: options.reason }),
    };
    const detail = detailOf(
      await this.#json("roll back", "POST", url, {
        key: changeKey("rollback", options.idempotencyKey),
        body,
      }),
    );
    if (detail.id !== id) throw invalid("deployment");
    return detail;
  }

  async rotateToken(
    id: string,
    options: DeploymentRotateTokenOptions,
  ): Promise<DeploymentTokenRotation> {
    const url = this.#url(id, "access-token");
    const answer = await this.#json("rotate the access token", "POST", url, {
      key: changeKey("rotate-token", options.idempotencyKey),
    });
    // The new token is shown once: hand it over before reading the rest, which may evolve independently of it.
    const fields = record(answer);
    const issued = fields === undefined ? undefined : own(fields, "accessToken");
    let handed = false;
    if (typeof issued === "string" && issued.trim() !== "") {
      if (!headerText(issued)) throw invalid("access token");
      await options.onAccessToken(issued, id);
      handed = true;
    }
    const deployment = detailOf(answer);
    if (deployment.id !== id) throw invalid("deployment");
    return { deployment, issued: handed };
  }

  async delete(
    id: string,
    options: DeploymentChangeOptions = {},
  ): Promise<DeploymentDeleteReceipt> {
    const url = this.#url(id);
    const key = changeKey("delete", options.idempotencyKey);
    return deleteReceiptOf(
      await this.#json("delete the deployment", "DELETE", url, { key }),
      id,
      key,
    );
  }

  /** Start the live revision again on its own image and settings, fenced by the revision the caller saw live: one POST, never retried. */
  async restart(id: string, options: DeploymentRestartOptions): Promise<DeploymentDetail> {
    requiredWholeNumber(options.expectLive, "expectLive");
    const url = this.#url(id, "restart");
    const key = changeKey("restart", options.idempotencyKey);
    const detail = detailOf(
      await this.#json("restart the deployment", "POST", url, {
        key,
        body: { expectedRevision: options.expectLive },
      }),
    );
    if (detail.id !== id) throw invalid("deployment");
    return detail;
  }

  /** Serve an existing revision again: the live one restarts, an earlier one is a rollback. One POST, never retried. */
  async redeploy(id: string, options: DeploymentRedeployOptions): Promise<DeploymentDetail> {
    requiredWholeNumber(options.revision, "revision");
    requiredWholeNumber(options.expectLive, "expectLive");
    const url = this.#url(id, "redeploy");
    const key = changeKey("redeploy", options.idempotencyKey);
    const body = { revisionId: options.revision, expectedRevision: options.expectLive };
    const detail = detailOf(
      await this.#json("redeploy the deployment", "POST", url, { key, body }),
    );
    if (detail.id !== id) throw invalid("deployment");
    return detail;
  }

  async envNames(id: string): Promise<DeploymentEnvNames> {
    const answer = await this.#json(
      "read the deployment",
      "GET",
      `${this.#url(id)}${this.#regionQuery()}`,
    );
    const detail = detailOf(answer);
    if (detail.id !== id) throw invalid("deployment");
    return envNamesOf(answer, detail);
  }
  async envSettings(id: string): Promise<DeploymentEnvSettings> {
    return envSettingsOf(
      await this.#json("read the deployment", "GET", `${this.#url(id)}${this.#regionQuery()}`),
      id,
    );
  }

  async changeEnv(
    id: string,
    revision: number,
    change: DeploymentEnvChange,
    options: DeploymentEnvChangeOptions,
  ): Promise<DeploymentDetail> {
    wholeNumber(revision, 1, "revision");
    if (options.expectLive === undefined)
      throw request("expectLive must be a whole number from 1.");
    wholeNumber(options.expectLive, 1, "expectLive");
    const url = this.#url(id, "revisions", String(revision), "env");
    const body = { expectedRevision: options.expectLive, ...envChangeBody(change) };
    const detail = detailOf(
      await this.#json("change the settings", "POST", url, {
        key: changeKey("env", options.idempotencyKey),
        body,
      }),
    );
    if (detail.id !== id) throw invalid("deployment");
    return detail;
  }

  async changeScaling(id: string, options: DeploymentScaleOptions): Promise<DeploymentScaleChange> {
    const url = this.#url(id, "scaling");
    const min = own(options, "min"),
      max = own(options, "max"),
      expectedGeneration = own(options, "expectedGeneration");
    if (!replicas(min, 0) || !replicas(max, 1) || min > max) {
      throw request(
        `A scale range is whole numbers with 0 <= min <= max <= ${DEPLOYMENT_MAX_REPLICAS} and max >= 1.`,
      );
    }
    if (count(expectedGeneration) === null)
      throw request("expectedGeneration must be a whole number from 0.");
    const key = changeKey("scale", options.idempotencyKey);
    const deployment = detailOf(
      await this.#json("change the scale", "PUT", url, {
        key,
        body: { min, max, expectedGeneration },
      }),
    );
    if (deployment.id !== id) throw invalid("deployment");
    return { deployment, scale: deployment.scale ?? null };
  }

  async scalingEvents(id: string): Promise<DeploymentScalingEvents> {
    return scalingEventsOf(
      await this.#json("read the scaling events", "GET", this.#url(id, "scaling-events")),
      id,
    );
  }

  async sizes(options?: DeploymentSizesOptions): Promise<readonly DeploymentSizeOption[]> {
    const query = options?.includeGpu === true ? "?includeGpu=1" : "";
    return sizesOf(
      await this.#json("list the deployment sizes", "GET", `${this.#url()}/sizes${query}`),
    );
  }

  async changeSize(
    id: string,
    revision: number,
    options: DeploymentSizeOptions,
  ): Promise<DeploymentSizeChange> {
    const url = this.#url(id, "revisions", String(revision), "size");
    if (positive(revision) === null) throw request("revision must be a whole number from 1.");
    const size = own(options, "size");
    if (!(DEPLOYMENT_SIZES as readonly unknown[]).includes(size))
      throw request(`A size is ${DEPLOYMENT_SIZES.join(", ")}.`);
    const key = changeKey("size", options.idempotencyKey);
    const deployment = detailOf(
      await this.#json("change the size", "POST", url, { key, body: { size } }),
    );
    if (deployment.id !== id) throw invalid("deployment");
    return { deployment };
  }

  /** The deployment's custom domains, sorted by hostname (one page). */
  async domains(id: string): Promise<readonly DeploymentDomain[]> {
    const body = record(
      await this.#json("list the deployment's domains", "GET", this.#url(id, "domains")),
    );
    const items = body === undefined ? undefined : own(body, "domains");
    if (!Array.isArray(items)) throw invalid("domain list");
    return (items as unknown[]).map((item) => domainOf(item, id, "domain list"));
  }

  /**
   * Claims a hostname for the deployment: one POST, never retried, with an Idempotency-Key (a fresh UUID unless the
   * caller passes one). Sending the same key and hostname again replays the first answer while the control plane
   * process that took it keeps it (24 hours, the deployment's 200 most recent keys; a restart forgets it).
   */
  async addDomain(
    id: string,
    hostname: string,
    options: DeploymentChangeOptions = {},
  ): Promise<DeploymentDomainAdded> {
    const url = this.#url(id, "domains");
    const name = normalizeDeploymentHostname(hostname);
    const key =
      options.idempotencyKey === undefined
        ? randomUUID()
        : changeKey("add-domain", options.idempotencyKey);
    const { status, answer } = await this.#exchange("add the domain", "POST", url, {
      key,
      body: { hostname: name },
    });
    const domain = domainOf(answer, id, "domain");
    if (domain.hostname !== name) throw invalid("domain");
    return { domain, created: status === 201, idempotencyKey: key };
  }

  /** Checks the pending claim's TXT proof and attaches the hostname: one POST, without an Idempotency-Key. */
  async verifyDomain(id: string, hostname: string): Promise<DeploymentDomain> {
    this.#url(id);
    const name = normalizeDeploymentHostname(hostname);
    const domain = domainOf(
      await this.#json("verify the domain", "POST", this.#url(id, "domains", name, "verify")),
      id,
      "domain",
    );
    if (domain.hostname !== name) throw invalid("domain");
    return domain;
  }

  /** Removes the claim, detaching an attached hostname first: one DELETE, without an Idempotency-Key. */
  async removeDomain(id: string, hostname: string): Promise<DeploymentDomainRemoval> {
    this.#url(id);
    const name = normalizeDeploymentHostname(hostname);
    const body = record(
      await this.#json("remove the domain", "DELETE", this.#url(id, "domains", name)),
    );
    const removed = body === undefined ? undefined : own(body, "hostname");
    if (
      body === undefined ||
      typeof removed !== "string" ||
      removed === "" ||
      own(body, "deploymentId") !== id ||
      own(body, "removed") !== true
    ) {
      throw invalid("domain removal");
    }
    return { hostname: removed, deploymentId: id, removed: true };
  }

  /** GET {id}/alerts: the deployment's alert rules (at most ten) and their current state. */
  async alerts(id: string): Promise<readonly DeploymentAlert[]> {
    const body = workspaceAnswer(
      await this.#json("read the deployment's alerts", "GET", this.#url(id, "alerts")),
      "alert list",
    );
    const items = own(body, "alerts");
    if (!Array.isArray(items) || items.length > 10) throw invalid("alert list");
    return (items as unknown[]).map((item) => alertOf(item));
  }

  /** POST {id}/alerts: one rule, validated before the request, with an Idempotency-Key (fresh, or the caller's to retry). */
  async createAlert(
    id: string,
    rule: DeploymentAlertRuleInput,
    options: DeploymentChangeOptions = {},
  ): Promise<DeploymentAlertCreated> {
    const url = this.#url(id, "alerts");
    const body = alertRuleInput(rule);
    const key = changeKey("alert-create", own(options, "idempotencyKey") as string | undefined);
    const { status, answer } = await this.#exchange("create the alert", "POST", url, { key, body });
    const alert = alertRuleOf(workspaceAnswer(answer, "alert"), "alert");
    return { alert, created: status === 201, idempotencyKey: key };
  }

  /** DELETE {id}/alerts/{alertId}; the route keeps no Idempotency-Key, and a repeat answers not_found. */
  async deleteAlert(id: string, alertId: string): Promise<string> {
    if (!alertIdShape(alertId))
      throw request("An alert id is alert- and 36 lowercase hex digits or dashes.");
    const body = workspaceAnswer(
      await this.#json("delete the alert", "DELETE", this.#url(id, "alerts", alertId)),
      "alert deletion",
    );
    if (own(body, "deleted") !== alertId) throw invalid("alert deletion");
    return alertId;
  }

  /** GET {id}/alerts/notification-targets: at most 100; only id, name and channel are kept. */
  async alertNotificationTargets(
    id: string,
  ): Promise<readonly DeploymentAlertNotificationTarget[]> {
    const what = "notification target list";
    const body = workspaceAnswer(
      await this.#json(
        "read the alert notification targets",
        "GET",
        this.#url(id, "alerts", "notification-targets"),
      ),
      what,
    );
    const items = own(body, "targets");
    if (!Array.isArray(items) || items.length > 100) throw invalid(what);
    return (items as unknown[]).map((item) => {
      const fields = record(item);
      const targetId = fields === undefined ? undefined : own(fields, "id"),
        name = fields === undefined ? undefined : own(fields, "name");
      const channel = fields === undefined ? undefined : own(fields, "channel");
      if (
        typeof targetId !== "string" ||
        targetId.length > 256 ||
        typeof name !== "string" ||
        typeof channel !== "string"
      )
        throw invalid(what);
      return { id: targetId, name, channel };
    });
  }

  /** GET .../revisions/{revision}/sbom: the raw CycloneDX 1.5 document (no envelope), read up to SBOM_LIMIT. */
  async revisionSbom(id: string, revision: number): Promise<DeploymentRevisionSbom> {
    const url = this.#url(id, "revisions", String(requiredRevision(revision)), "sbom");
    // The contract's 404 here also covers a revision with no SBOM and an image that is gone or unreadable.
    const reason = (status: number) =>
      status === 404
        ? ": no such deployment or revision in this workspace, or the revision has no SBOM, its image is no longer on this control plane, or its SBOM cannot be read."
        : undefined;
    return sbomOf(
      await this.#read(
        "read the revision's SBOM",
        url,
        "application/vnd.cyclonedx+json, application/json",
        SBOM_LIMIT,
        reason,
      ),
    );
  }

  /** GET .../revisions/{revision}/vulnerabilities: the report-only omega-vulns/1 report. */
  async revisionVulnerabilities(
    id: string,
    revision: number,
  ): Promise<DeploymentRevisionVulnerabilities> {
    const url = this.#url(id, "revisions", String(requiredRevision(revision)), "vulnerabilities");
    // The contract's only 409 on this read (validation): no vulnerability data on the control plane, not a busy deployment.
    const reason = (status: number) =>
      status === 409
        ? ": vulnerability data is not configured on this control plane; ask its operator to configure it. Nothing about the deployment needs to change."
        : status === 404
          ? ": no such deployment or revision in this workspace, or the revision has no vulnerability report (no SBOM to scan), or its image is no longer on this control plane."
          : undefined;
    return vulnerabilitiesOf(
      await this.#read(
        "read the revision's vulnerability report",
        url,
        "application/json",
        ANSWER_LIMIT,
        reason,
      ),
    );
  }

  /**
   * One GET, sent once, with its own Accept and answer bound; an answer over the bound is refused by size, never cut.
   * `reason` may give this route its own wording for a refusal status; otherwise the shared wording is used.
   */
  async #read(
    what: string,
    url: string,
    accept: string,
    limit: number,
    reason: (status: number) => string | undefined,
  ): Promise<unknown> {
    const deadline = startDeadline(this.#timeoutMs, undefined);
    try {
      const response = await this.#send(
        what,
        url,
        {
          method: "GET",
          redirect: "error",
          signal: deadline.signal,
          headers: this.#headers(accept),
        },
        deadline,
      );
      if (!response.ok) throw await this.#refusal(what, response, reason(response.status));
      let text: string;
      try {
        text = await boundedText(response, limit);
      } catch (error) {
        if (deadline.expired()) throw this.#timeout(what);
        if (error instanceof RangeError) {
          throw new DeploymentClientError(
            `The control plane's answer to the request to ${what} is larger than ${limit / 1_048_576} MiB, more than this client reads.`,
            { code: "invalid_response" },
          );
        }
        throw invalid(`answer to the request to ${what}`);
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw invalid(`answer to the request to ${what}`);
      }
    } finally {
      deadline.clear();
    }
  }

  /** GET {id}: the run-admission limits the deployment record carries; null when it carries none. */
  async runLimits(id: string): Promise<DeploymentRunLimits | null> {
    const answer = await this.#json(
      "read the deployment's run limits",
      "GET",
      `${this.#url(id)}${this.#regionQuery()}`,
    );
    if (detailOf(answer).id !== id) throw invalid("deployment");
    return runLimitsOf(own(answer as object, "runLimits"), "deployment");
  }

  /** PUT {id}/run-limits: set (or, with null, clear) the limits, checked before the request, with an Idempotency-Key. */
  async changeRunLimits(
    id: string,
    limits: DeploymentRunLimits | null,
    options: DeploymentChangeOptions = {},
  ): Promise<DeploymentRunLimitsChange> {
    const url = this.#url(id, "run-limits");
    const body = { runLimits: runLimitsInput(limits) };
    const key = changeKey("run-limits", own(options, "idempotencyKey") as string | undefined);
    const answer = await this.#json("change the run limits", "PUT", url, { key, body });
    const fields = record(answer);
    if (fields === undefined || own(fields, "schemaVersion") !== RUN_LIMITS_SCHEMA)
      throw invalid("run limits change");
    const deployment = detailOf(answer);
    if (deployment.id !== id) throw invalid("deployment");
    return { deployment, runLimits: runLimitsOf(own(fields, "runLimits"), "run limits change") };
  }

  /** {base}/workspace/deployments[/{id}[/...]]; an id that is not one safe path segment is refused before any request. */
  #url(id?: string, ...rest: readonly string[]): string {
    if (id === undefined) return `${this.#base}${DEPLOYMENTS_PATH}`;
    if (!deploymentId(id))
      throw request("A deployment id is 1 to 128 letters, digits, dashes or underscores.");
    return `${this.#base}${DEPLOYMENTS_PATH}/${[id, ...rest].map((segment) => encodeURIComponent(segment)).join("/")}`;
  }

  /** `?region=` on the collection and detail reads only: health, logs and changes keep their URLs. */
  #regionQuery(): string {
    return this.#region === undefined ? "" : `?region=${encodeURIComponent(this.#region)}`;
  }

  #headers(accept: string): Record<string, string> {
    return { authorization: `Bearer ${this.#token}`, accept };
  }

  async #json(
    what: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    change?: { readonly key: string; readonly body?: unknown },
  ): Promise<unknown> {
    return (await this.#exchange(what, method, url, change)).answer;
  }

  /** One bounded request and its parsed JSON answer, with the HTTP status that answered it. */
  async #exchange(
    what: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    change?: { readonly key: string; readonly body?: unknown },
  ): Promise<{ readonly status: number; readonly answer: unknown }> {
    const deadline = startDeadline(this.#timeoutMs, undefined);
    try {
      const payload = change?.body;
      const response = await this.#send(
        what,
        url,
        {
          method,
          redirect: "error",
          signal: deadline.signal,
          headers: {
            ...this.#headers("application/json"),
            ...(change === undefined ? {} : { "idempotency-key": change.key }),
            ...(payload === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        },
        deadline,
      );
      if (!response.ok) throw await this.#refusal(what, response);
      try {
        return {
          status: response.status,
          answer: JSON.parse(await boundedText(response, ANSWER_LIMIT)) as unknown,
        };
      } catch {
        throw deadline.expired()
          ? this.#timeout(what)
          : invalid(`answer to the request to ${what}`);
      }
    } finally {
      deadline.clear();
    }
  }

  async #send(what: string, url: string, init: RequestInit, deadline: Deadline): Promise<Response> {
    try {
      return await this.#fetch(url, init);
    } catch {
      // A transport error can carry request headers; it is replaced, never wrapped.
      throw deadline.expired()
        ? this.#timeout(what)
        : new DeploymentClientError(
            `The control plane at ${this.#origin} did not answer the request to ${what} (network error, redirect or abort).`,
            { code: "network" },
          );
    }
  }

  #timeout(what: string): DeploymentClientError {
    return new DeploymentClientError(
      `The control plane at ${this.#origin} did not answer the request to ${what} within ${Math.ceil(this.#timeoutMs / 1000)} s.`,
      { code: "timeout" },
    );
  }

  /** `routeReason`, when a route gives one, replaces the shared reason for this status; the code and facts stay. */
  async #refusal(
    what: string,
    response: Response,
    routeReason?: string,
  ): Promise<DeploymentClientError> {
    const facts = await refusalFacts(response, this.#token, this.#refusalMessage);
    const httpStatus = response.status;
    const [code, why] = refusalReason(httpStatus, facts);
    const label = `HTTP ${httpStatus}${facts.serverCode === null ? "" : `, ${facts.serverCode}`}`;
    const referral = httpStatus === 400 && facts.wrongRegion;
    const reason = referral ? servedElsewhere(facts) : (routeReason ?? why);
    const budget =
      httpStatus === 400 && facts.serverCode === "env_budget_exceeded" ? facts.envBudget : null;
    return new DeploymentClientError(
      facts.message ??
        `The control plane refused to ${what} (${label})${budget === null ? reason : budgetReason(budget)}`,
      {
        code,
        httpStatus,
        serverCode: facts.serverCode,
        liveRevision: facts.liveRevision,
        retryAfterSeconds: facts.retryAfterSeconds,
        requestedRegion: referral ? facts.requestedRegion : null,
        endpoint: referral ? facts.endpoint : null,
        envBudget: budget,
      },
    );
  }

  #logUrl(
    id: string,
    options: DeploymentLogOptions,
    first: boolean,
    resumeAfter: number | null,
  ): string {
    const query = new URLSearchParams({ source: options.source });
    if (options.source === "runtime") {
      query.set("follow", options.follow === true ? "true" : "false");
      // A reconnect asks for no earlier lines: runtime output has no ids to resume from, so nothing is repeated.
      const tail = first ? options.tail : 0;
      if (tail !== undefined) query.set("tail", String(tail));
    } else {
      if (options.revision !== undefined) query.set("revision", String(options.revision));
      if (resumeAfter === null && options.after !== undefined)
        query.set("after", String(options.after));
    }
    return `${this.#url(id, "logs")}?${query.toString()}`;
  }

  async *#logEvents(
    id: string,
    options: DeploymentLogOptions,
  ): AsyncGenerator<DeploymentLogEvent, void, undefined> {
    const follow = options.follow === true;
    const signal = options.signal;
    const limit = options.maxReconnects ?? DEFAULT_RECONNECTS;
    const delay = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    let resumeAfter: number | null = null;
    let reconnects = 0;
    for (let first = true; ; first = false) {
      if (isAborted(signal)) return;
      const deadline = startDeadline(this.#timeoutMs, signal);
      let response: Response;
      try {
        response = await this.#send(
          "read the log",
          this.#logUrl(id, options, first, resumeAfter),
          {
            method: "GET",
            redirect: "error",
            signal: deadline.signal,
            headers: {
              ...this.#headers("text/event-stream"),
              ...(options.source === "build" && resumeAfter !== null
                ? { "last-event-id": String(resumeAfter) }
                : {}),
            },
          },
          deadline,
        );
      } catch (error) {
        deadline.clear();
        if (isAborted(signal)) return;
        if (!follow || first || reconnects >= limit) throw error;
        reconnects += 1;
        await pause(delay, signal);
        continue;
      }
      let wait = delay;
      try {
        if (!response.ok) {
          const refusal = await this.#refusal("read the log", response);
          // A reconnect can find the dropped stream's slot still held (429), or a proxy while the control plane restarts
          // (502, 503, 504): wait and try again within the reconnect budget. The first request, and any other refusal,
          // ends the stream.
          if (
            !follow ||
            first ||
            !RETRYABLE_LOG_STATUSES.includes(response.status) ||
            reconnects >= limit
          )
            throw refusal;
          wait = Math.max(
            delay,
            Math.min((refusal.retryAfterSeconds ?? 0) * 1000, MAX_RETRY_AFTER_MS),
          );
        } else {
          if (!eventStream(response)) {
            void response.body?.cancel().catch(() => undefined);
            throw invalid("log stream");
          }
          // Open: from here only the caller's signal stops it.
          deadline.stopTimer();
          for await (const event of serverSentEvents(response)) {
            if (event.event === "log") {
              const line = logLineOf(event.data);
              const seq = sequenceOf(event.id) ?? line.seq;
              if (seq !== null) resumeAfter = seq;
              reconnects = 0;
              yield line;
            } else if (event.event === "end") {
              yield { kind: "end", reason: endReasonOf(event.data) };
              return;
            }
          }
        }
      } catch (error) {
        if (isAborted(signal)) return;
        if (error instanceof DeploymentClientError) throw error;
        // The connection dropped mid-stream: reconnect below when following.
      } finally {
        deadline.clear();
      }
      if (!follow) {
        throw new DeploymentClientError(
          "The log stream closed before the control plane ended it. Read it again, or follow it to reconnect.",
          { code: "stream_closed" },
        );
      }
      if (reconnects >= limit) {
        throw new DeploymentClientError(
          `The log stream closed ${limit + 1} times in a row without a new line; stopped reconnecting.`,
          { code: "stream_closed" },
        );
      }
      reconnects += 1;
      await pause(wait, signal);
    }
  }
}

/** Refusals a followed log's reconnect waits out: a stream cap still held by the dropped stream, or a restarting control plane. */
const RETRYABLE_LOG_STATUSES: readonly number[] = [429, 502, 503, 504];
/** The longest Retry-After a reconnect honours; the caller's signal can stop the wait sooner. */
const MAX_RETRY_AFTER_MS = 60_000;

/** Reads the signal at call time; a function call keeps TypeScript from narrowing `aborted` to its earlier value. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function request(message: string): DeploymentClientError {
  return new DeploymentClientError(message, { code: "invalid_request" });
}

function invalid(what: string): DeploymentClientError {
  return new DeploymentClientError(`The control plane returned an invalid ${what}.`, {
    code: "invalid_response",
  });
}

function wholeNumber(value: number | undefined, least: number, label: string): void {
  if (value !== undefined && !(Number.isSafeInteger(value) && value >= least))
    throw request(`${label} must be a whole number from ${least}.`);
}

/** A whole number from 1 that the caller must give (a JavaScript caller may leave it out). */
function requiredWholeNumber(value: number | undefined, label: string): void {
  wholeNumber(value ?? Number.NaN, 1, label);
}

/** A fresh key per change unless the caller passes one to retry: 1 to 256 printable characters, no spaces at either end. */
function changeKey(action: string, supplied: string | undefined): string {
  if (supplied === undefined) return `omega-${action}-${randomUUID()}`;
  if (!headerText(supplied) || supplied.length > 256 || supplied.trim() !== supplied)
    throw request(
      "An Idempotency-Key is 1 to 256 printable characters without spaces at either end.",
    );
  return supplied;
}

// ---- answers --------------------------------------------------------------------------------------------------------

function record(value: unknown): object | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/** An own property only: a value a polluted Object.prototype holds never answers. */
function own(value: object, field: string): unknown {
  return Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function summaryOf(value: unknown, what: string): DeploymentSummary {
  const body = record(value);
  if (body === undefined) throw invalid(what);
  let view: DeploymentView;
  // The protocol parser's messages can quote what the control plane sent: replace them with a fixed one.
  try {
    view = parseDeploymentView(body);
  } catch {
    throw invalid(what);
  }
  if (!deploymentId(view.id)) throw invalid(what);
  const live = own(body, "liveRevision");
  if (live !== undefined && live !== null && positive(live) === null) throw invalid(what);
  return {
    ...view,
    liveRevision: positive(live),
    revisionCount: count(own(body, "revisionCount")),
    createdAt: text(own(body, "createdAt")),
    updatedAt: text(own(body, "updatedAt")),
  };
}

function detailOf(value: unknown): DeploymentDetail {
  const summary = summaryOf(value, "deployment");
  const listed = own(value as object, "revisions");
  const revisions: DeploymentRevision[] = [];
  if (listed !== undefined) {
    if (!Array.isArray(listed)) throw invalid("deployment");
    for (const item of listed as unknown[]) revisions.push(revisionOf(item, summary.liveRevision));
  }
  // One documented order, whatever the control plane sends (a control plane may list them either way).
  revisions.sort((left, right) => right.revision - left.revision);
  const scale = scaleOf(own(value as object, "scale"));
  const size = own(value as object, "size");
  if (size !== undefined && !sizeId(size)) throw invalid("deployment");
  return {
    ...summary,
    revisions,
    operation: operationOf(own(value as object, "operation")),
    ...(scale === undefined ? {} : { scale }),
    ...(size === undefined ? {} : { size }),
  };
}

/** A replica bound: a whole number from `least` to the contract's maximum. */
function replicas(value: unknown, least: number): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= least &&
    value <= DEPLOYMENT_MAX_REPLICAS
  );
}

/** The deployment's scale range; undefined when absent, refused when it breaks the contract's bounds. */
function scaleOf(value: unknown): DeploymentScale | undefined {
  if (value === undefined) return undefined;
  const fields = record(value);
  const min = fields === undefined ? undefined : own(fields, "min");
  const max = fields === undefined ? undefined : own(fields, "max");
  const generation = fields === undefined ? null : count(own(fields, "generation"));
  if (!replicas(min, 0) || !replicas(max, 1) || min > max || generation === null)
    throw invalid("deployment");
  return { min, max, generation };
}

/** The contract's bounds: at most 50 events, each `at` a date-time; at most one entry per size class. */
const MAX_SCALING_EVENTS = 50;
const MAX_TIMESTAMP_LENGTH = 40;
const SCALING_KINDS: readonly string[] = ["start", "cold", "stop"];
const SCALING_OUTCOMES: readonly string[] = ["applied", "retrying"];
const SCALING_TRIGGERS: readonly string[] = ["load_high", "load_low", "idle"];

function scalingEventsOf(value: unknown, id: string): DeploymentScalingEvents {
  const body = record(value);
  const listed = body === undefined ? undefined : own(body, "events");
  if (
    body === undefined ||
    own(body, "deploymentId") !== id ||
    !Array.isArray(listed) ||
    listed.length > MAX_SCALING_EVENTS
  )
    throw invalid("scaling events");
  return { deploymentId: id, events: (listed as unknown[]).map(scalingEventOf) };
}

function scalingEventOf(value: unknown): DeploymentScalingEvent {
  const fields = record(value);
  const reason = fields === undefined ? undefined : record(own(fields, "reason"));
  if (fields === undefined || reason === undefined) throw invalid("scaling event");
  const at = own(fields, "at"),
    kind = own(fields, "kind"),
    index = count(own(fields, "index")),
    outcome = own(fields, "outcome");
  const trigger = own(reason, "trigger"),
    load = own(reason, "inFlightPerReplica"),
    target = own(reason, "target");
  const min = count(own(reason, "min")),
    max = positive(own(reason, "max")),
    clamped = own(reason, "clamped");
  if (
    typeof at !== "string" ||
    at.length < 20 ||
    at.length > MAX_TIMESTAMP_LENGTH ||
    at.charCodeAt(10) !== 84 ||
    !Number.isFinite(Date.parse(at)) ||
    index === null ||
    typeof kind !== "string" ||
    typeof outcome !== "string" ||
    typeof trigger !== "string" ||
    typeof load !== "number" ||
    !Number.isFinite(load) ||
    load < 0 ||
    typeof target !== "number" ||
    !Number.isFinite(target) ||
    target < 1 ||
    min === null ||
    max === null ||
    !(clamped === null || clamped === undefined || clamped === "min" || clamped === "max")
  )
    throw invalid("scaling event");
  return {
    at,
    kind: SCALING_KINDS.includes(kind) ? (kind as DeploymentScalingEvent["kind"]) : "unknown",
    index,
    outcome: SCALING_OUTCOMES.includes(outcome)
      ? (outcome as DeploymentScalingEvent["outcome"])
      : "unknown",
    reason: {
      trigger: SCALING_TRIGGERS.includes(trigger)
        ? (trigger as DeploymentScalingEvent["reason"]["trigger"])
        : "unknown",
      inFlightPerReplica: load,
      target,
      min,
      max,
      clamped: clamped ?? null,
    },
  };
}

function sizeGpuOf(value: unknown): DeploymentSizeGpuSpec | undefined {
  if (value === undefined) return undefined;
  const fields = record(value);
  if (fields === undefined) throw invalid("size list");
  const countValue = positive(own(fields, "count"));
  const model = own(fields, "model");
  const tier = own(fields, "tier");
  const vramMiB = positive(own(fields, "vramMiB"));
  if (
    countValue === null ||
    typeof model !== "string" ||
    model === "" ||
    model.length > 32 ||
    !sizeId(tier) ||
    vramMiB === null
  ) {
    throw invalid("size list");
  }
  return { count: countValue, model, tier, vramMiB };
}

function sizesOf(value: unknown): DeploymentSizeOption[] {
  const body = record(value);
  const listed = body === undefined ? undefined : own(body, "sizes");
  if (!Array.isArray(listed) || listed.length > DEPLOYMENT_SIZES.length) throw invalid("size list");
  const seen = new Set<string>();
  return (listed as unknown[]).map((item) => {
    const fields = record(item);
    const id = fields === undefined ? undefined : own(fields, "id"),
      cpus = fields === undefined ? undefined : own(fields, "cpus");
    const memoryMiB = fields === undefined ? null : positive(own(fields, "memoryMiB")),
      available = fields === undefined ? undefined : own(fields, "available");
    if (
      !sizeId(id) ||
      seen.has(id) ||
      typeof cpus !== "string" ||
      cpus === "" ||
      cpus.length > 16 ||
      memoryMiB === null ||
      typeof available !== "boolean"
    )
      throw invalid("size list");
    seen.add(id);
    const gpu = sizeGpuOf(own(fields!, "gpu"));
    const reason = own(fields!, "unavailableReason");
    if (reason !== undefined && (typeof reason !== "string" || reason.length > 512))
      throw invalid("size list");
    return {
      id,
      cpus,
      memoryMiB,
      available,
      ...(gpu === undefined ? {} : { gpu }),
      ...(reason === undefined || reason === "" ? {} : { unavailableReason: reason }),
    };
  });
}

function revisionOf(value: unknown, live: number | null): DeploymentRevision {
  const fields = record(value);
  const number = fields === undefined ? null : positive(own(fields, "revision"));
  if (fields === undefined || number === null) throw invalid("deployment");
  const state = own(fields, "status");
  const bundle = record(own(fields, "bundle"));
  const sha256 = bundle === undefined ? null : text(own(bundle, "sha256"));
  return {
    revision: number,
    status:
      typeof state === "string" &&
      (DEPLOYMENT_REVISION_STATUSES as readonly string[]).includes(state)
        ? (state as DeploymentRevisionStatus)
        : "unknown",
    live: number === live,
    message: text(own(fields, "message")),
    changeMessage: text(own(fields, "changeMessage")),
    createdAt: text(own(fields, "createdAt")),
    liveAt: text(own(fields, "liveAt")),
    failedAt: text(own(fields, "failedAt")),
    bundle:
      bundle === undefined || sha256 === null
        ? null
        : { sha256, files: count(own(bundle, "files")) },
  };
}

function operationOf(value: unknown): DeploymentOperation | null {
  const fields = record(value);
  const revision = fields === undefined ? null : positive(own(fields, "revision"));
  if (fields === undefined || revision === null) return null;
  const action = own(fields, "action");
  const state = own(fields, "status");
  return {
    action:
      action === "deploy" ||
      action === "rollback" ||
      action === "token_rotation" ||
      action === "restart"
        ? (action as DeploymentOperation["action"])
        : "unknown",
    revision,
    status:
      typeof state === "string" && (DEPLOYMENT_STATUSES as readonly string[]).includes(state)
        ? (state as DeploymentStatus)
        : "unknown",
    message: text(own(fields, "message")),
    startedAt: text(own(fields, "startedAt")),
    endedAt: text(own(fields, "endedAt")),
  };
}

function healthOf(value: unknown): DeploymentHealthReport {
  const body = record(value);
  const item = body === undefined ? undefined : record(own(body, "health"));
  if (body === undefined || item === undefined) throw invalid("health report");
  const state = own(item, "status");
  const answered = own(item, "httpStatus");
  const live = own(body, "liveRevision");
  if (
    answered !== undefined &&
    answered !== null &&
    !(
      typeof answered === "number" &&
      Number.isInteger(answered) &&
      answered >= 100 &&
      answered <= 599
    )
  ) {
    throw invalid("health report");
  }
  if (live !== undefined && live !== null && positive(live) === null)
    throw invalid("health report");
  return {
    health: {
      status:
        typeof state === "string" &&
        (DEPLOYMENT_HEALTH_STATUSES as readonly string[]).includes(state)
          ? (state as DeploymentHealth["status"])
          : "unknown",
      httpStatus: typeof answered === "number" ? answered : null,
      revision: positive(own(item, "revision")),
      checkedAt: text(own(item, "checkedAt")),
    },
    liveRevision: positive(live),
  };
}

function deleteReceiptOf(value: unknown, id: string, key: string): DeploymentDeleteReceipt {
  const body = record(value);
  const target = body === undefined ? undefined : record(own(body, "deployment"));
  const operation = body === undefined ? undefined : record(own(body, "operation"));
  if (body === undefined || target === undefined || operation === undefined)
    throw invalid("delete receipt");
  const name = own(target, "name");
  if (own(target, "id") !== id || typeof name !== "string" || name === "")
    throw invalid("delete receipt");
  const operationId = own(operation, "id"),
    state = own(operation, "status");
  const reason = own(operation, "error"),
    reasonCode = own(operation, "errorCode");
  // Only an operation for this deployment AND this call's key answers this call.
  if (
    typeof operationId !== "string" ||
    operationId === "" ||
    own(operation, "kind") !== "delete" ||
    own(operation, "idempotencyKey") !== key ||
    !DELETION_STATUSES.includes(state as DeploymentDeletion["status"]) ||
    !optionalText(reason) ||
    !optionalText(reasonCode)
  )
    throw invalid("delete receipt");
  const removed = record(own(body, "deleted"));
  const containers = removed === undefined ? null : count(own(removed, "containers"));
  const images = removed === undefined ? null : count(own(removed, "images"));
  const volume = removed === undefined ? undefined : own(removed, "volume");
  return {
    deployment: { id, name },
    operation: {
      id: operationId,
      kind: "delete",
      status: state as DeploymentDeletion["status"],
      idempotencyKey: key,
      ...(reason === undefined ? {} : { error: reason as string | null }),
      ...(reasonCode === undefined ? {} : { errorCode: reasonCode as string | null }),
    },
    deleted:
      containers === null || images === null || typeof volume !== "boolean"
        ? null
        : { containers, images, volume },
  };
}

const DELETION_STATUSES: readonly DeploymentDeletion["status"][] = [
  "deleting",
  "completed",
  "failed",
];

/** One claim for deployment `id`; a pending claim must carry its TXT record. Unknown fields are left out. */
function domainOf(value: unknown, id: string, what: string): DeploymentDomain {
  const fields = record(value);
  if (fields === undefined) throw invalid(what);
  const hostname = own(fields, "hostname"),
    state = own(fields, "state"),
    certificate = own(fields, "certificate");
  const expires = own(fields, "certificateExpiresAt"),
    checked = own(fields, "certificateCheckedAt");
  if (
    typeof hostname !== "string" ||
    hostname === "" ||
    hostname.length > 253 ||
    own(fields, "deploymentId") !== id ||
    (state !== "pending" && state !== "attached") ||
    !optionalText(expires) ||
    !optionalText(checked)
  )
    throw invalid(what);
  let verification: DeploymentDomainVerification | null = null;
  if (state === "pending") {
    const proof = record(own(fields, "verification"));
    const name = proof === undefined ? undefined : own(proof, "name"),
      challenge = proof === undefined ? undefined : own(proof, "value");
    if (
      proof === undefined ||
      own(proof, "type") !== "TXT" ||
      typeof name !== "string" ||
      name === "" ||
      typeof challenge !== "string" ||
      challenge === ""
    ) {
      throw invalid(what);
    }
    verification = { type: "TXT", name, value: challenge };
  }
  return {
    hostname,
    deploymentId: id,
    state,
    certificate:
      typeof certificate === "string" &&
      (DEPLOYMENT_DOMAIN_CERTIFICATE_STATUSES as readonly string[]).includes(certificate)
        ? (certificate as DeploymentDomain["certificate"])
        : "unknown",
    certificateExpiresAt: text(expires),
    certificateCheckedAt: text(checked),
    verification,
  };
}

/**
 * The hostname a domain route takes, normalized as the control plane does (trimmed, lowercased, one trailing dot
 * removed, an internationalized name in its ASCII form), or a refusal before any request: a public DNS name of at least
 * two labels, without a scheme, user name, path, query, port or wildcard, and not an IP address.
 */
export function normalizeDeploymentHostname(value: string): string {
  const refuse = (why: string) =>
    request(`A custom domain is a public DNS hostname such as app.example.com: ${why}.`);
  if (typeof value !== "string") throw refuse("give the hostname as text");
  let name = value.trim().toLowerCase();
  if (name === "") throw refuse("the hostname is empty");
  if (name.includes("://"))
    throw refuse("give the hostname alone, without a scheme such as https://");
  if (name.includes("/") || name.includes("?") || name.includes("#"))
    throw refuse("give the hostname alone, without a path or query");
  if (name.includes("@")) throw refuse("give the hostname alone, without a user name");
  if (name.includes("[") || name.includes(":"))
    throw refuse("give the hostname alone, without a port; an IP address is not a domain");
  if (name.includes("*")) throw refuse("a wildcard is not taken; add each hostname");
  if (name.endsWith(".")) name = name.substring(0, name.length - 1);
  let ascii = true;
  for (let index = 0; index < name.length; index += 1)
    if (name.charCodeAt(index) > 126) ascii = false;
  if (!ascii) name = domainToASCII(name);
  if (name === "" || name.length > 253) throw refuse("a hostname is 1 to 253 characters");
  const labels = name.split(".");
  if (labels.length < 2)
    throw refuse("a public hostname has at least two labels, such as example.com");
  for (const label of labels) {
    if (label.length === 0 || label.length > 63)
      throw refuse("each label between dots is 1 to 63 characters");
    if (label.charCodeAt(0) === 45 || label.charCodeAt(label.length - 1) === 45)
      throw refuse("a label does not start or end with a dash");
    for (let index = 0; index < label.length; index += 1) {
      const code = label.charCodeAt(index);
      if (!((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45))
        throw refuse("a label is letters, digits and dashes");
    }
  }
  let numeric = true;
  const last = labels[labels.length - 1]!;
  for (let index = 0; index < last.length; index += 1) {
    const code = last.charCodeAt(index);
    if (code < 48 || code > 57) numeric = false;
  }
  if (numeric) throw refuse("an IP address is not a domain");
  return name;
}

function optionalText(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

// ---- settings -------------------------------------------------------------------------------------------------------

/** Most settings, references and unset names one change may carry (ChangeWorkspaceDeploymentEnvRequest). */
const MAX_ENV_SETTINGS = 128;
const MAX_SECRET_REFS = 64;
const MAX_CHANGE_MESSAGE = 2000;

/** The live revision's setting keys and secret reference names; a value is never read into the result. */
function envNamesOf(answer: unknown, detail: DeploymentDetail): DeploymentEnvNames {
  const base = { id: detail.id, name: detail.name, liveRevision: detail.liveRevision };
  if (detail.liveRevision === null) return { ...base, env: [], secretRefs: [] };
  const listed = own(answer as object, "revisions");
  const live = Array.isArray(listed)
    ? (listed as unknown[])
        .map(record)
        .find((item) => item !== undefined && own(item, "revision") === detail.liveRevision)
    : undefined;
  if (live === undefined) throw invalid("deployment");
  const settings = own(live, "env"),
    refs = own(live, "secretRefs");
  const settingRecord = settings === undefined || settings === null ? {} : record(settings);
  if (settingRecord === undefined || (refs !== undefined && refs !== null && !Array.isArray(refs)))
    throw invalid("deployment");
  const env = Object.keys(settingRecord);
  const secretRefs = Array.isArray(refs) ? (refs as unknown[]) : [];
  // A name that is not an environment variable name may be a value in the wrong place: refused, never repeated.
  if (!env.every(envVariableName) || !secretRefs.every(envVariableName))
    throw invalid("deployment");
  return { ...base, env: [...env].sort(), secretRefs: [...new Set(secretRefs as string[])].sort() };
}

/** The change body without its fence, checked before any request; a refusal names the problem, never a value. */
function envChangeBody(change: DeploymentEnvChange): Record<string, unknown> {
  const fields = record(change);
  if (fields === undefined) throw request("A settings change is an object.");
  const body: Record<string, unknown> = {};
  const set = own(fields, "set");
  if (set !== undefined) {
    const settings = record(set);
    if (settings === undefined) throw request("set is an object of NAME: value settings.");
    const names = Object.keys(settings);
    if (names.length > MAX_ENV_SETTINGS)
      throw request(`A change sets at most ${MAX_ENV_SETTINGS} settings.`);
    const copy: Record<string, string> = {};
    for (const name of names) {
      const value = own(settings, name);
      if (!envVariableName(name))
        throw request(
          "A setting name is letters, digits and underscores, not starting with a digit.",
        );
      if (typeof value !== "string") throw request(`The value of setting ${name} must be text.`);
      copy[name] = value;
    }
    if (names.length > 0) body.set = copy;
  }
  const unset = nameList(own(fields, "unset"), "unset", MAX_ENV_SETTINGS);
  if (unset.length > 0) body.unset = unset;
  const refs = own(fields, "secretRefs");
  if (refs !== undefined) {
    const holder = record(refs);
    if (holder === undefined)
      throw request("secretRefs is an object with add and remove name lists.");
    const add = nameList(own(holder, "add"), "secretRefs.add", MAX_SECRET_REFS),
      remove = nameList(own(holder, "remove"), "secretRefs.remove", MAX_SECRET_REFS);
    if (add.some((name) => remove.includes(name)))
      throw request("A secret reference cannot be both added and removed.");
    if (add.length > 0 || remove.length > 0)
      body.secretRefs = {
        ...(add.length > 0 ? { add } : {}),
        ...(remove.length > 0 ? { remove } : {}),
      };
  }
  if (Object.hasOwn(body, "set") && unset.some((name) => Object.hasOwn(body.set as object, name)))
    throw request("A setting cannot be both set and unset.");
  if (body.set === undefined && body.unset === undefined && body.secretRefs === undefined) {
    throw request(
      "A settings change needs a setting to set, a name to unset, or a secret reference to add or remove.",
    );
  }
  const message = own(fields, "message");
  if (message !== undefined) {
    if (typeof message !== "string" || message.length > MAX_CHANGE_MESSAGE)
      throw request(`message is text of at most ${MAX_CHANGE_MESSAGE} characters.`);
    body.message = message;
  }
  return body;
}

function nameList(value: unknown, label: string, max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw request(`${label} is a list of names.`);
  const names = value as unknown[];
  if (names.length > max) throw request(`${label} holds at most ${max} names.`);
  if (!names.every(envVariableName))
    throw request(
      `${label} holds names: letters, digits and underscores, not starting with a digit.`,
    );
  return [...new Set(names as string[])];
}

/**
 * The names and byte counts an env_budget_exceeded detail gives. The contract says only "names and byte counts (largest,
 * or the one long name)", so this reads the plain shapes: `{name, bytes}` at the top or in lists, and whole-number
 * `*Bytes` totals. Only names shaped as environment variable names and whole numbers are kept; no other field is.
 */
function envBudgetOf(detail: object | undefined): DeploymentEnvBudget {
  const names: { name: string; bytes: number }[] = [];
  const entry = (value: unknown): void => {
    const item = record(value);
    if (item === undefined) return;
    const name = own(item, "name");
    const bytes = count(own(item, "bytes") ?? own(item, "byteCount") ?? own(item, "size"));
    if (envVariableName(name) && bytes !== null && !names.some((known) => known.name === name))
      names.push({ name, bytes });
  };
  if (detail === undefined) return { limitBytes: null, totalBytes: null, names };
  entry(detail);
  for (const key of Object.keys(detail)) {
    const value = own(detail, key);
    if (Array.isArray(value)) for (const item of (value as unknown[]).slice(0, 32)) entry(item);
    else if (record(value) !== undefined) entry(value);
  }
  const limit = count(
    own(detail, "limitBytes") ?? own(detail, "limit") ?? own(detail, "budgetBytes"),
  );
  const total = count(
    own(detail, "totalBytes") ?? own(detail, "measuredBytes") ?? own(detail, "usedBytes"),
  );
  return { limitBytes: limit, totalBytes: total, names };
}

function budgetReason(budget: DeploymentEnvBudget): string {
  const sizes = [
    ...(budget.totalBytes === null ? [] : [`${budget.totalBytes} bytes in all`]),
    ...(budget.limitBytes === null ? [] : [`the limit is ${budget.limitBytes} bytes`]),
  ];
  const named = budget.names.map((item) => `${item.name} (${item.bytes} bytes)`).join(", ");
  return `: the environment is larger than the control plane allows${sizes.length === 0 ? "" : ` (${sizes.join("; ")})`}${named === "" ? "." : `. Largest: ${named}.`}`;
}

// ---- alerts (customer contract omega-workspace-deployments/v1) ------------------------------------------------------

const WORKSPACE_SCHEMA = "omega-workspace-deployments/v1";

/**
 * RotateWorkspaceDeploymentGithubSecretResponse: an object whose `secret` (when present) is a non-empty string, kept
 * whatever else the answer carries; without a secret (a replay) its `url` must be a string of at most 512 characters.
 * `request_id` (at most 64) and `receipt` (an object) are kept when well formed. A present but empty secret is invalid.
 */
function githubSecretRotationOf(
  value: unknown,
): Omit<DeploymentGithubSecretRotation, "idempotencyKey"> {
  const body = record(value);
  if (body === undefined) throw invalid("GitHub webhook secret rotation");
  const url = own(body, "url"),
    secret = own(body, "secret"),
    requestId = own(body, "request_id"),
    receipt = own(body, "receipt");
  const hasSecret = Object.hasOwn(body, "secret");
  if (hasSecret && !(typeof secret === "string" && secret !== ""))
    throw invalid("GitHub webhook secret rotation");
  const urlValid = typeof url === "string" && [...url].length <= 512;
  // The rotation has happened once a secret is answered: the old secret is dead and a replay omits the new one. So a
  // secret is always kept, whatever else the answer carries (unknown fields are ignored, a malformed url, request_id or
  // receipt is left out); only an answer without one is held to the contract's url.
  if (!hasSecret && !urlValid) throw invalid("GitHub webhook secret rotation");
  return {
    url: urlValid ? url : "",
    ...(hasSecret ? { secret: secret as string } : {}),
    ...(typeof requestId === "string" && [...requestId].length <= 64
      ? { request_id: requestId }
      : {}),
    ...(record(receipt) !== undefined
      ? { receipt: receipt as Readonly<Record<string, unknown>> }
      : {}),
    created: hasSecret,
    replayed: !hasSecret,
  };
}

/** An answer object of the workspace deployments contract: its schemaVersion is required. */
function workspaceAnswer(value: unknown, what: string): object {
  const body = record(value);
  if (body === undefined || own(body, "schemaVersion") !== WORKSPACE_SCHEMA) throw invalid(what);
  return body;
}

/** The threshold's bound for the metric: error_rate in (0, 1]; p95_ms a whole 1 to 600000; restarts a safe whole from 1. */
function alertThreshold(metric: unknown, value: unknown): boolean {
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (metric === "error_rate") return value > 0 && value <= 1;
  if (metric === "p95_ms") return Number.isInteger(value) && value >= 1 && value <= 600_000;
  return metric === "restarts" && Number.isSafeInteger(value) && value >= 1;
}

function alertMinCalls(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100_000;
}

function alertWindow(value: unknown): value is DeploymentAlertWindow {
  return (DEPLOYMENT_ALERT_WINDOWS as readonly unknown[]).includes(value);
}

/** The body of one create: every field checked against the contract, optional ones sent only when given. */
function alertRuleInput(rule: DeploymentAlertRuleInput): Record<string, unknown> {
  const fields = record(rule);
  if (fields === undefined) throw request("An alert rule is an object.");
  const metric = own(fields, "metric"),
    threshold = own(fields, "threshold"),
    windowMinutes = own(fields, "windowMinutes");
  const minCalls = own(fields, "minCalls"),
    subscription = own(fields, "notificationSubscriptionId");
  if (!(DEPLOYMENT_ALERT_METRICS as readonly unknown[]).includes(metric))
    throw request("An alert metric is error_rate, p95_ms or restarts.");
  if (!alertThreshold(metric, threshold)) {
    throw request(
      metric === "error_rate"
        ? "An error_rate threshold is a fraction above 0, at most 1."
        : metric === "p95_ms"
          ? "A p95_ms threshold is whole milliseconds from 1 to 600000."
          : "A restarts threshold is a whole count from 1.",
    );
  }
  if (!alertWindow(windowMinutes)) throw request("An alert window is 5, 15 or 60 minutes.");
  if (minCalls !== undefined && !alertMinCalls(minCalls))
    throw request("minCalls is a whole number from 1 to 100000.");
  if (subscription !== undefined && !subscriptionId(subscription))
    throw request(
      "A notification target id is 1 to 256 letters, digits and ._:@/- starting with a letter or digit.",
    );
  return {
    metric,
    threshold,
    windowMinutes,
    ...(minCalls === undefined ? {} : { minCalls }),
    ...(subscription === undefined ? {} : { notificationSubscriptionId: subscription }),
  };
}

/** A persisted rule's fields; anything else the control plane sends is dropped. */
function alertRuleOf(value: unknown, what: string): DeploymentAlertRule {
  const fields = record(value);
  if (fields === undefined) throw invalid(what);
  const id = own(fields, "id"),
    metric = own(fields, "metric"),
    threshold = own(fields, "threshold"),
    windowMinutes = own(fields, "windowMinutes");
  const minCalls = own(fields, "minCalls"),
    subscription = own(fields, "notificationSubscriptionId");
  if (
    !alertIdShape(id) ||
    !(DEPLOYMENT_ALERT_METRICS as readonly unknown[]).includes(metric) ||
    !alertThreshold(metric, threshold) ||
    !alertWindow(windowMinutes) ||
    !alertMinCalls(minCalls) ||
    (subscription !== undefined && !subscriptionId(subscription))
  )
    throw invalid(what);
  return {
    id,
    metric: metric as DeploymentAlertMetric,
    threshold: threshold as number,
    windowMinutes,
    minCalls,
    notificationSubscriptionId: subscription === undefined ? null : subscription,
  };
}

function alertOf(value: unknown): DeploymentAlert {
  const rule = alertRuleOf(value, "alert list");
  const fields = value as object;
  const state = own(fields, "state"),
    since = own(fields, "since"),
    current = own(fields, "value");
  if (
    !(DEPLOYMENT_ALERT_STATES as readonly unknown[]).includes(state) ||
    typeof since !== "string" ||
    !Number.isFinite(Date.parse(since)) ||
    !(current === null || (typeof current === "number" && Number.isFinite(current) && current >= 0))
  )
    throw invalid("alert list");
  return { ...rule, state: state as DeploymentAlert["state"], since, value: current };
}

// ---- revision SBOM and vulnerability answers --------------------------------------------------------------------------

/** A revision number the path takes: a safe whole number from 1; anything else is refused before any request. */
function requiredRevision(value: unknown): number {
  if (positive(value) === null) throw request("revision must be a whole number from 1.");
  return value as number;
}

function sbomOf(value: unknown): DeploymentRevisionSbom {
  const what = "SBOM";
  const body = record(value);
  if (
    body === undefined ||
    own(body, "bomFormat") !== "CycloneDX" ||
    own(body, "specVersion") !== "1.5" ||
    own(body, "version") !== 1
  )
    throw invalid(what);
  const serialNumber = own(body, "serialNumber");
  const metadata = record(own(body, "metadata"));
  const listed = own(body, "components");
  if (!sbomSerialNumber(serialNumber) || metadata === undefined || !Array.isArray(listed))
    throw invalid(what);
  const components: DeploymentSbomComponent[] = [];
  for (const item of listed as unknown[]) {
    const fields = record(item);
    const type = fields === undefined ? undefined : own(fields, "type"),
      name = fields === undefined ? undefined : own(fields, "name");
    const version = fields === undefined ? undefined : own(fields, "version"),
      bomRef = fields === undefined ? undefined : own(fields, "bom-ref");
    if (
      typeof type !== "string" ||
      typeof name !== "string" ||
      typeof version !== "string" ||
      typeof bomRef !== "string"
    )
      throw invalid(what);
    components.push({ type, name, version, bomRef });
  }
  let osInventory: string | null = null;
  const properties = own(metadata, "properties");
  if (Array.isArray(properties)) {
    for (const item of properties as unknown[]) {
      const fields = record(item);
      const inventory =
        fields !== undefined && own(fields, "name") === "omega:os-inventory"
          ? own(fields, "value")
          : undefined;
      if (typeof inventory === "string") {
        osInventory = inventory;
        break;
      }
    }
  }
  return {
    format: "CycloneDX",
    specVersion: "1.5",
    serialNumber,
    osInventory,
    components,
    document: body as Record<string, unknown>,
  };
}

function vulnerabilitiesOf(value: unknown): DeploymentRevisionVulnerabilities {
  const bad = () => invalid("vulnerability report");
  const body = record(value);
  if (
    body === undefined ||
    own(body, "schemaVersion") !== "omega-workspace-deployments/v1" ||
    own(body, "format") !== "omega-vulns/1"
  )
    throw bad();
  const mirror = record(own(body, "mirror")),
    scanned = record(own(body, "scanned")),
    findings = own(body, "findings");
  if (
    mirror === undefined ||
    scanned === undefined ||
    !Array.isArray(findings) ||
    !Object.hasOwn(body, "os")
  )
    throw bad();
  const source = own(mirror, "source"),
    date = own(mirror, "date"),
    sha256 = own(mirror, "sha256"),
    ageDays = count(own(mirror, "ageDays")),
    stale = own(mirror, "stale");
  if (
    source !== "osv.dev npm export" ||
    !isoDate(date) ||
    typeof sha256 !== "string" ||
    sha256.length > VULN_SHA256_MAX ||
    ageDays === null ||
    typeof stale !== "boolean"
  )
    throw bad();
  const runtime = count(own(scanned, "runtime")),
    project = count(own(scanned, "project")),
    unparsed = count(own(scanned, "unparsed"));
  if (runtime === null || project === null || unparsed === null) throw bad();
  const npm = (findings as unknown[]).map((item): DeploymentVulnerabilityFinding => {
    const fields = record(item);
    const common = fields === undefined ? undefined : findingCommon(fields);
    const layer = fields === undefined ? undefined : own(fields, "layer");
    if (
      fields === undefined ||
      common === undefined ||
      (layer !== "runtime" && layer !== "project")
    )
      throw bad();
    return {
      id: common.id,
      aliases: common.aliases,
      package: common.package,
      version: common.version,
      layer,
      severity: common.severity,
      fixed: common.fixed,
      summary: common.summary,
    };
  });
  return {
    format: "omega-vulns/1",
    mirror: { source, date, sha256, ageDays, stale },
    scanned: { runtime, project, unparsed },
    findings: npm,
    os: osSectionOf(own(body, "os"), bad),
  };
}

// Client caps on the report's unbounded strings, pending the EE contract (customer-openapi.v1.json is not in this repo):
// the same style of cap as the npm mirror sha256 (128) and the 100-item list cap used for notification targets.
const VULN_ID_MAX = 256,
  VULN_ALIASES_MAX = 100,
  VULN_ECOSYSTEM_MAX = 64,
  VULN_MIRROR_SOURCE_MAX = 64,
  VULN_SHA256_MAX = 128;

type FindingCommon = Pick<
  DeploymentVulnerabilityFinding,
  "id" | "aliases" | "package" | "version" | "severity" | "fixed" | "summary"
>;

/** The fields npm and OS findings share, or undefined when one is missing or of the wrong type. */
function findingCommon(fields: object): FindingCommon | undefined {
  const id = own(fields, "id"),
    aliases = own(fields, "aliases"),
    name = own(fields, "package"),
    version = own(fields, "version");
  const severity = own(fields, "severity"),
    fixed = own(fields, "fixed"),
    summary = own(fields, "summary");
  if (
    typeof id !== "string" ||
    id.length > VULN_ID_MAX ||
    typeof name !== "string" ||
    typeof version !== "string" ||
    !Array.isArray(aliases) ||
    aliases.length > VULN_ALIASES_MAX ||
    !(aliases as unknown[]).every(
      (alias) => typeof alias === "string" && alias.length <= VULN_ID_MAX,
    ) ||
    !(DEPLOYMENT_VULNERABILITY_SEVERITIES as readonly unknown[]).includes(severity) ||
    !(fixed === null || typeof fixed === "string") ||
    !(summary === null || typeof summary === "string")
  )
    return undefined;
  return {
    id,
    aliases: [...(aliases as string[])],
    package: name,
    version,
    severity: severity as DeploymentVulnerabilitySeverity,
    fixed,
    summary,
  };
}

function osSectionOf(
  value: unknown,
  bad: () => DeploymentClientError,
): DeploymentRevisionVulnerabilities["os"] {
  if (value === null) return null;
  const section = record(value);
  if (section === undefined || !Object.hasOwn(section, "os")) throw bad();
  const system = own(section, "os"),
    findings = own(section, "findings"),
    mirrors = own(section, "mirrors"),
    skippedBy = record(own(section, "skippedBy"));
  const scanned = count(own(section, "scanned")),
    skipped = count(own(section, "skipped"));
  if (
    !Array.isArray(findings) ||
    !Array.isArray(mirrors) ||
    mirrors.length > 3 ||
    skippedBy === undefined ||
    scanned === null ||
    skipped === null
  )
    throw bad();
  let os: { id: string; versionId: string } | null = null;
  if (system !== null) {
    const fields = record(system);
    const id = fields === undefined ? undefined : own(fields, "id"),
      versionId = fields === undefined ? undefined : own(fields, "versionId");
    if (typeof id !== "string" || typeof versionId !== "string") throw bad();
    os = { id, versionId };
  }
  const unknownEcosystem = count(own(skippedBy, "unknownEcosystem")),
    notCollected = count(own(skippedBy, "notCollected")),
    unparsedVersion = count(own(skippedBy, "unparsedVersion"));
  if (unknownEcosystem === null || notCollected === null || unparsedVersion === null) throw bad();
  return {
    os,
    scanned,
    skipped,
    skippedBy: { unknownEcosystem, notCollected, unparsedVersion },
    findings: (findings as unknown[]).map((item): DeploymentOsVulnerabilityFinding => {
      const fields = record(item);
      const common = fields === undefined ? undefined : findingCommon(fields);
      if (fields === undefined || common === undefined) throw bad();
      const ecosystem = own(fields, "ecosystem"),
        source = own(fields, "source"),
        matchedOn = own(fields, "matchedOn"),
        sourceVersion = own(fields, "sourceVersion");
      if (
        typeof ecosystem !== "string" ||
        ecosystem.length > VULN_ECOSYSTEM_MAX ||
        !(source === null || typeof source === "string") ||
        (matchedOn !== "package" && matchedOn !== "source") ||
        !(sourceVersion === undefined || typeof sourceVersion === "string")
      )
        throw bad();
      return { ...common, ecosystem, source, matchedOn, sourceVersion: sourceVersion ?? null };
    }),
    mirrors: (mirrors as unknown[]).map((item): DeploymentOsVulnerabilityMirror => {
      const fields = record(item);
      const ecosystem = fields === undefined ? undefined : own(fields, "ecosystem"),
        status = fields === undefined ? undefined : own(fields, "status");
      if (
        fields === undefined ||
        (ecosystem !== "Debian" && ecosystem !== "Alpine" && ecosystem !== "Wolfi")
      )
        throw bad();
      if (status === "not_collected") return { ecosystem, status };
      if (status === "unusable") {
        const reason = own(fields, "reason");
        if (typeof reason !== "string") throw bad();
        return { ecosystem, status, reason };
      }
      const source = own(fields, "source"),
        date = own(fields, "date"),
        sha256 = own(fields, "sha256");
      if (
        status !== "loaded" ||
        typeof source !== "string" ||
        source.length > VULN_MIRROR_SOURCE_MAX ||
        !isoDate(date) ||
        typeof sha256 !== "string" ||
        sha256.length > VULN_SHA256_MAX
      )
        throw bad();
      return { ecosystem, status, source, date, sha256 };
    }),
  };
}

// ---- run limits (customer contract omega-workspace-deployments/v1) --------------------------------------------------

const RUN_LIMITS_SCHEMA = "omega-workspace-deployments/v1";

/** The contract's bounds: perReplica a whole 1 to 1000, queueDepth a whole 0 to 10000, and no other field. */
function runLimitsShape(value: unknown): value is DeploymentRunLimits {
  const fields = record(value);
  if (
    fields === undefined ||
    Object.keys(fields).some((key) => key !== "perReplica" && key !== "queueDepth")
  )
    return false;
  const perReplica = own(fields, "perReplica"),
    queueDepth = own(fields, "queueDepth");
  return (
    typeof perReplica === "number" &&
    Number.isInteger(perReplica) &&
    perReplica >= 1 &&
    perReplica <= 1000 &&
    typeof queueDepth === "number" &&
    Number.isInteger(queueDepth) &&
    queueDepth >= 0 &&
    queueDepth <= 10_000
  );
}

function runLimitsInput(limits: unknown): DeploymentRunLimits | null {
  if (limits === null) return null;
  if (!runLimitsShape(limits))
    throw request(
      "Run limits are perReplica, a whole number from 1 to 1000, and queueDepth, a whole number from 0 to 10000 (or null for none).",
    );
  return { perReplica: limits.perReplica, queueDepth: limits.queueDepth };
}

/** The limits an answer carries: null or absent is none; anything else must match the contract. */
function runLimitsOf(value: unknown, what: string): DeploymentRunLimits | null {
  if (value === undefined || value === null) return null;
  if (!runLimitsShape(value)) throw invalid(what);
  return { perReplica: value.perReplica, queueDepth: value.queueDepth };
}

// ---- refusals -------------------------------------------------------------------------------------------------------

interface RefusalFacts {
  readonly message?: string | undefined;
  readonly serverCode: string | null;
  readonly liveRevision: number | null;
  readonly retryAfterSeconds: number | null;
  /** The error object's own code is `wrong_region`. */
  readonly wrongRegion: boolean;
  readonly requestedRegion: string | null;
  readonly endpoint: string | null;
  /** An env_budget_exceeded detail's names and byte counts. */
  readonly envBudget: DeploymentEnvBudget;
}

/**
 * The few facts a refusal may add, read from a bounded body: a plain error code (never one holding the token), the live
 * revision a refused change reports, and when to retry; only an explicit decoder may add a message.
 */
async function refusalFacts(
  response: Response,
  token: string,
  refusalMessage?: DeploymentClientOptions["refusalMessage"],
): Promise<RefusalFacts> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await boundedText(response, REFUSAL_LIMIT));
  } catch {
    parsed = undefined;
  }
  const top = record(parsed);
  const nested = top === undefined ? undefined : record(own(top, "error"));
  const detail =
    (nested === undefined ? undefined : record(own(nested, "detail"))) ??
    (top === undefined ? undefined : record(own(top, "detail")));
  let serverCode: string | null = null;
  for (const holder of [nested, top]) {
    const value = holder === undefined ? undefined : own(holder, "code");
    if (errorCode(value) && !value.includes(sentToken(token))) {
      serverCode = value;
      break;
    }
  }
  let retryAfterSeconds = headerSeconds(response.headers.get("retry-after"));
  for (const holder of [top, nested, detail]) {
    const value = holder === undefined ? null : count(own(holder, "retryAfterSeconds"));
    if (value !== null) {
      retryAfterSeconds = value;
      break;
    }
  }
  // A wrong_region referral is read from the error object's own detail only, and its endpoint kept only when safe to show.
  const wrongRegion = nested !== undefined && own(nested, "code") === "wrong_region";
  const referral = nested !== undefined && wrongRegion ? record(own(nested, "detail")) : undefined;
  const requested = referral === undefined ? undefined : own(referral, "requestedRegion");
  return {
    message: response.status === 400 ? refusalMessage?.(parsed) : undefined,
    serverCode,
    liveRevision: detail === undefined ? null : positive(own(detail, "liveRevision")),
    retryAfterSeconds,
    wrongRegion,
    requestedRegion: referralRegion(requested, token),
    endpoint: referral === undefined ? null : referralEndpoint(own(referral, "endpoint"), token),
    envBudget: envBudgetOf(detail),
  };
}

/** Where a wrong_region refusal says the requested region is served: its endpoint, when that is safe to show. */
function servedElsewhere(facts: {
  readonly requestedRegion: string | null;
  readonly endpoint: string | null;
}): string {
  const region =
    facts.requestedRegion === null ? "the requested region" : `region ${facts.requestedRegion}`;
  return facts.endpoint === null
    ? `: ${region} is served elsewhere.`
    : `: this control plane serves another region. Set the endpoint for ${region} to ${facts.endpoint} in OMEGA_DEPLOY_REGION_ENDPOINTS.`;
}

function refusalReason(
  status: number,
  facts: RefusalFacts,
): readonly [DeploymentClientErrorCode, string] {
  switch (status) {
    case 400:
      if (facts.serverCode === "gpu_unsupported") {
        return [
          "bad_request",
          ": this control plane host does not support the requested GPU size (gpu_unsupported); GPU deployments never fall back to CPU.",
        ];
      }
      return ["bad_request", ": it did not accept the request."];
    case 401:
      return ["unauthorized", ": the token was not accepted."];
    case 403:
      return ["forbidden", ": this token may not do that."];
    case 404:
      return ["not_found", ": no such deployment or revision."];
    case 409:
      return ["conflict", conflictReason(facts)];
    case 429:
      return [
        "rate_limited",
        `: too many requests; try again ${facts.retryAfterSeconds === null ? "later" : `in ${facts.retryAfterSeconds} s`}.`,
      ];
    case 503:
      return ["unavailable", ": deployments are not available on this control plane right now."];
    default:
      return status >= 500
        ? ["server_error", ": the control plane failed to answer it."]
        : ["refused", "."];
  }
}

function conflictReason(facts: RefusalFacts): string {
  if (facts.serverCode === "revision_conflict") {
    return facts.liveRevision === null
      ? ": nothing is live to roll back from, or that revision never went live; only a revision that served before can be rolled back to."
      : `: revision ${facts.liveRevision} is live now; read the deployment again and decide again.`;
  }
  if (facts.serverCode === "deployment_busy")
    return ": another change to this deployment is running; try again shortly.";
  if (facts.serverCode === "scale_conflict")
    return ": the scale changed since it was read; read the deployment again and decide again.";
  if (facts.serverCode === "domain_taken") return ": another deployment holds that hostname.";
  // Every change route can answer this (restart, rollback, env, scale, size, domains add), so the wording names no route:
  // the key belongs to an earlier, different request whose change may already have happened.
  if (facts.serverCode === "idempotency_conflict") {
    return ": that Idempotency-Key was already used for a different request, so the earlier change may already be applied; read the deployment, then send a new key only for a new change.";
  }
  if (facts.serverCode === "limit_reached")
    return ": the deployment already holds its most custom domains (pending and attached); remove one first.";
  if (facts.serverCode === "run_events_required")
    return ": run events are off on this control plane, so it keeps no run index.";
  if (facts.serverCode === "domain_unverified")
    return ": its TXT proof is missing or the claim changed; publish the TXT record and verify again.";
  return ": the deployment changed or is busy; read it again and retry.";
}

function headerSeconds(value: string | null): number | null {
  if (value === null || value.length === 0 || value.length > 6) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return null;
  }
  return Number(value);
}

// ---- transport ------------------------------------------------------------------------------------------------------

interface Deadline {
  readonly signal: AbortSignal;
  expired(): boolean;
  /** Keep the signal (the caller's abort still reaches it) but drop the timeout. */
  stopTimer(): void;
  clear(): void;
}

function startDeadline(timeoutMs: number, outer: AbortSignal | undefined): Deadline {
  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
  }, timeoutMs);
  const forward = () => {
    controller.abort();
  };
  if (outer !== undefined) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener("abort", forward, { once: true });
  }
  return {
    signal: controller.signal,
    expired: () => expired,
    stopTimer: () => {
      clearTimeout(timer);
    },
    clear: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", forward);
    },
  };
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** The body as text, refusing more than `limit` bytes; the rest is never read. */
async function boundedText(response: Response, limit: number): Promise<string> {
  const body = response.body;
  if (body === null) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let out = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return out + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new RangeError("The answer is larger than this client reads.");
      out += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function eventStream(response: Response): boolean {
  const type = response.headers.get("content-type");
  return type !== null && type.trim().toLowerCase().startsWith("text/event-stream");
}

interface ServerSentEvent {
  readonly event: string;
  readonly data: string;
  readonly id: string | null;
}

/** Server-Sent Events from a response body: LF, CRLF or CR line ends, comments skipped, each event bounded. */
async function* serverSentEvents(
  response: Response,
): AsyncGenerator<ServerSentEvent, void, undefined> {
  const body = response.body;
  if (body === null) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let event = "";
  let data: string[] = [];
  let size = 0;
  let id: string | null = null;
  let finished = false;
  try {
    while (!finished) {
      const chunk = await reader.read();
      if (chunk.done) {
        finished = true;
        pending += decoder.decode();
      } else pending += decoder.decode(chunk.value, { stream: true });
      const taken = completeLines(pending, finished);
      pending = taken.rest;
      if (pending.length > EVENT_LIMIT) throw invalid("log event");
      for (const line of taken.lines) {
        if (line === "") {
          if (data.length > 0)
            yield { event: event === "" ? "message" : event, data: data.join("\n"), id };
          event = "";
          data = [];
          size = 0;
          id = null;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        else if (field === "id") id = value;
        else if (field === "data") {
          size += value.length + 1;
          if (size > EVENT_LIMIT) throw invalid("log event");
          data.push(value);
        }
      }
    }
  } finally {
    if (!finished) void reader.cancel().catch(() => undefined);
  }
}

/** The complete lines at the start of `buffer`, and what is left. A CR at the very end waits for a possible LF. */
function completeLines(
  buffer: string,
  final: boolean,
): { readonly lines: string[]; readonly rest: string } {
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    const code = buffer.charCodeAt(index);
    if (code === 10) {
      lines.push(buffer.slice(start, index));
      start = index + 1;
    } else if (code === 13) {
      if (index + 1 === buffer.length && !final) break;
      lines.push(buffer.slice(start, index));
      if (buffer.charCodeAt(index + 1) === 10) index += 1;
      start = index + 1;
    }
  }
  return { lines, rest: buffer.slice(start) };
}

function logLineOf(data: string): DeploymentLogLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw invalid("log event");
  }
  const fields = record(parsed);
  const line = fields === undefined ? undefined : own(fields, "line");
  const at = fields === undefined ? undefined : own(fields, "at");
  const source = fields === undefined ? undefined : own(fields, "source");
  if (
    fields === undefined ||
    typeof line !== "string" ||
    typeof at !== "string" ||
    (source !== "build" && source !== "runtime")
  )
    throw invalid("log event");
  return {
    kind: "line",
    seq: positive(own(fields, "seq")),
    at,
    line,
    source: source as DeploymentLogSource,
    revision: positive(own(fields, "revision")),
  };
}

function endReasonOf(data: string): string {
  try {
    const fields = record(JSON.parse(data));
    const reason = fields === undefined ? undefined : own(fields, "reason");
    return typeof reason === "string" ? reason : "";
  } catch {
    return "";
  }
}

/** An event id that is a log sequence number (decimal digits), else null. */
function sequenceOf(value: string | null): number | null {
  if (value === null || value.length === 0 || value.length > 15) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return null;
  }
  return Number(value);
}

// ---- character checks (no regular expressions: their methods can be replaced at run time) -------------------------

/** One path segment a deployment id may be: 1 to 128 of A-Z, a-z, 0-9, `-` and `_`. */
function deploymentId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      !(
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 45 ||
        code === 95
      )
    )
      return false;
  }
  return true;
}

/** DEPLOYMENT_NAME_PATTERN's shape: a lowercase letter, then lowercase letters, digits and dashes, at most 40 in all. */
function deploymentName(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 40) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const lower = code >= 97 && code <= 122;
    if (index === 0 ? !lower : !(lower || (code >= 48 && code <= 57) || code === 45)) return false;
  }
  return true;
}

/** An environment variable name: a letter or `_`, then letters, digits and `_` (at most 256). */
function envVariableName(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (index === 0 ? !letter : !(letter || (code >= 48 && code <= 57))) return false;
  }
  return true;
}

/** The contract's SBOM serialNumber: `urn:uuid:` and a lowercase version-5 UUID (variant 8, 9, a or b). */
function sbomSerialNumber(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 45 || !value.startsWith("urn:uuid:"))
    return false;
  for (let index = 9; index < 45; index += 1) {
    const at = index - 9,
      code = value.charCodeAt(index);
    if (at === 8 || at === 13 || at === 18 || at === 23) {
      if (code !== 45) return false;
      continue;
    }
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return value.charCodeAt(23) === 53 && "89ab".includes(value.charAt(28));
}

/** A YYYY-MM-DD date as the contract's pattern `^\d{4}-\d{2}-\d{2}$` gives it. */
function isoDate(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 10) return false;
  for (let index = 0; index < 10; index += 1) {
    const code = value.charCodeAt(index);
    if (index === 4 || index === 7 ? code !== 45 : !(code >= 48 && code <= 57)) return false;
  }
  return true;
}

/** A control plane's error code worth repeating: a lowercase letter, then lowercase letters, digits and `_`, at most 64. */
function errorCode(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const lower = code >= 97 && code <= 122;
    if (index === 0 ? !lower : !(lower || (code >= 48 && code <= 57) || code === 95)) return false;
  }
  return true;
}

/** A size class identifier: a lowercase letter, then lowercase letters, digits, `_` and `-`, at most 64. */
function sizeId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const lower = code >= 97 && code <= 122;
    if (index === 0 ? !lower : !(lower || (code >= 48 && code <= 57) || code === 95 || code === 45))
      return false;
  }
  return true;
}

/** Text a header can carry as it is: printable ASCII (spaces allowed), at least one character. */
function headerText(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() === "") return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code > 126) return false;
  }
  return true;
}

/** Server text for a terminal: control characters (C0, DEL, C1) become spaces, so no escape sequence reaches the screen. */
function printableText(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || (code >= 0x7f && code < 0xa0) ? " " : ch;
  }
  return out.trim();
}

/** The contract's alert id: `alert-` and 36 of 0-9, a-f and `-`. */
function alertIdShape(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 42 || !value.startsWith("alert-")) return false;
  for (let index = 6; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102) || code === 45)) return false;
  }
  return true;
}

/** The contract's notification subscription id: a letter or digit, then up to 255 of letters, digits and `._:@/-`. */
function subscriptionId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const alphanumeric =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (
      !(
        alphanumeric ||
        (index > 0 &&
          (code === 46 || code === 95 || code === 58 || code === 64 || code === 47 || code === 45))
      )
    )
      return false;
  }
  return true;
}

// ---- the same read, keeping the values (omega deploy env pull) ---------------------------------------------------------

/**
 * The live revision's plain settings with their values, and its secret reference names. A secret's value is not part of the
 * answer and is never read: only `env` and `secretRefs` of the live revision are taken from it.
 */
export interface DeploymentEnvSettings {
  readonly id: string;
  readonly name: string;
  /** The revision serving now, whose settings these are; null when none is (and both are empty). */
  readonly liveRevision: number | null;
  /**
   * Plain settings, NAME to value. Values are for the caller's own file: never for a log, an error or a result. A name
   * listed in `secretRefs` is a secret and is never here, even when the revision's settings hold a value for it.
   */
  readonly env: Readonly<Record<string, string>>;
  /** Secret reference names (names in the workspace's vault), sorted. */
  readonly secretRefs: readonly string[];
}

/** The live revision's plain settings and secret reference names; nothing else of the revision is read into the result. */
function envSettingsOf(answer: unknown, id: string): DeploymentEnvSettings {
  const detail = detailOf(answer);
  if (detail.id !== id) throw invalid("deployment");
  const names = envNamesOf(answer, detail);
  const base = { id: names.id, name: names.name, liveRevision: names.liveRevision };
  if (names.liveRevision === null) return { ...base, env: {}, secretRefs: [] };
  const listed = own(answer as object, "revisions");
  const live = (listed as unknown[])
    .map(record)
    .find((item) => item !== undefined && own(item, "revision") === detail.liveRevision)!;
  const settings = own(live, "env");
  const settingRecord = settings === undefined || settings === null ? {} : record(settings)!;
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of names.env) {
    // A name listed in secretRefs is a secret: a value the settings hold for it is never read.
    if (names.secretRefs.includes(key)) continue;
    const value = own(settingRecord, key);
    if (typeof value !== "string") throw invalid("deployment");
    env[key] = value;
  }
  return { ...base, env, secretRefs: names.secretRefs };
}
