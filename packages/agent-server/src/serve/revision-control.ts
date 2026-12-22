import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { studioTokenFromAuthorization } from "@omega/studio-protocol";
import type { AdmissionTicketIssue, AdmissionTicketIssued, AdmissionTicketKey, FloorAnchor, RevisionBarrierClose, RevisionBarrierClosed, RevisionCoreStore,
  RevisionEligibility } from "@omega/studio";
import type { FrontServer } from "./front-server.js";

export function createDeploymentTokenCheck(tokenDigest: string): (header: string | undefined) => boolean {
  const digest = Buffer.from(tokenDigest.replace(/^sha256:/i, ""), "hex");
  if (digest.length !== 32) throw new Error("The front server needs the token's digest as sha256:<64 hex digits>.");
  return (header) => {
    const presented = studioTokenFromAuthorization(header);
    return presented !== undefined && timingSafeEqual(createHash("sha256").update(presented, "utf8").digest(), digest);
  };
}

/** The exact identity of one managed revision boot: its deployment, revision number, runtime id and process incarnation.
 * Every control request names it, so a request meant for an earlier or replaced boot is refused. */
export interface RevisionControlRuntime {
  readonly deploymentId: string; readonly revision: number; readonly runtimeId: string; readonly incarnation: string;
}
/** An authenticated request to open a prepared revision to traffic. `operationId` makes a retry return the same receipt;
 * `expectedAdmissionGeneration` must equal the deployment's current admission generation, so a stale controller cannot activate. */
export interface RevisionActivationRequest {
  readonly operationId: string;
  readonly runtime: RevisionControlRuntime;
  readonly expectedAdmissionGeneration: number;
  /** The owner the request expects at its generation (null: absent admission). Omitted: the generation-only CAS. */
  readonly expectedOwner?: RevisionControlRuntime | null;
  /** The installed attempt ticket; a marked floor elects only with it (marker.ticket === ticket). */
  readonly ticket?: string;
  /** The floor's immutable epoch anchor, matched exactly by a marked floor's election. */
  readonly anchor?: FloorAnchor;
  /** The host's launch/container binding, recorded on the ledger edge; it must equal a boot's configured binding (never overrides it). */
  readonly binding?: string;
}
export type StopState = { readonly at: string; readonly by: string; readonly reason?: string; readonly cancelInFlight: boolean } | null;
export interface DeploymentStopControl {
  stop(request: { by: string; reason?: string; cancelInFlight?: boolean }): Promise<StopState>;
  resume(request: { by: string }): Promise<StopState>;
  /** The deployment's current stop state, read only (GET /revision/stop-state). */
  state?(): Promise<StopState>;
}
/** A fenced stop or resume. On the control endpoint `by` (recorded as `revision-control:` + by) and `reason` must also pass
 * Studio's deployment-stop rule, else a fixed 400 invalid_stop_request before any opSeq is consumed. */
export interface RevisionStopRequest extends Omit<RevisionActivationRequest, "operationId"> {
  readonly opSeq: number;
  readonly by: string; readonly reason?: string; readonly cancelInFlight?: boolean;
}
/** What the revision control endpoint reports about this boot: its lifecycle phase (prepared, activating, active, draining,
 * ownership-lost or failed), its identity and, once activation committed, the operation and admission generation it committed. */
export interface RevisionControlState {
  readonly protocol: 1;
  readonly phase: "prepared" | "activating" | "active" | "draining" | "ownership-lost" | "failed";
  readonly runtime: RevisionControlRuntime;
  readonly operationId?: string;
  readonly committedAdmissionGeneration?: number;
}
/** The answer to a successful activation: the revision is active under the committed admission generation, recorded under
 * the request's `operationId` (a repeated request with the same id gets this receipt again). */
export interface RevisionActivationReceipt extends RevisionControlState {
  readonly phase: "active"; readonly operationId: string; readonly committedAdmissionGeneration: number;
}
/** runtime is the retained boot; generation and candidate identify the admission being replaced. */
export interface RevisionCompensationRequest extends RevisionActivationRequest {
  readonly candidate: RevisionControlRuntime;
}
/**
 * The host's fresh per-boot writer-exclusion grant (never a credential): the store main file's exact dev/ino as decimal strings
 * (64-bit inodes), bound to THIS boot by its runtime `incarnation`, which GET /revision/state reports before preparation.
 */
export interface RevisionReadyGrant { readonly kind: "writer-excluded"; readonly volume: { readonly dev: string; readonly ino: string }; readonly incarnation: string }
/**
 * Revision overlap (the EE CoreOverlapTransport contract): the shared-store operations a host drives around a zero-downtime switch.
 * Behind the same control credential as activation. Absent, every /revision/overlap route answers 404, as before.
 */
export interface RevisionOverlapControl {
  capability(): Promise<{ readonly present: boolean; readonly store?: RevisionCoreStore }>;
  eligibility(deploymentId: string): Promise<RevisionEligibility>;
  issueTicket(request: AdmissionTicketIssue): Promise<AdmissionTicketIssued>;
  cancelTicket(request: AdmissionTicketKey): Promise<boolean>;
  closeBarrier(request: RevisionBarrierClose): Promise<RevisionBarrierClosed>;
  releaseBarrier(request: { readonly deploymentId: string; readonly switchId: string }): Promise<boolean>;
  admission(deploymentId: string): Promise<{ readonly generation: number; readonly identity: string | null }>;
  drained(deploymentId: string, runtime: RevisionControlRuntime): Promise<boolean>;
}
export interface RevisionControlOptions {
  readonly host: string; readonly port: number; readonly tokenDigest: string;
  /** GET /revision/ready: never takes a grant. */
  ready(): Promise<RevisionControlState & { readonly phase: "prepared" }>;
  /**
   * POST /revision/ready (opt-in): only a boot configured for per-boot closed preparation wires it; absent, the route answers
   * 405 exactly as before. R05 hand-off (managed-revision-server.ts): for a per-boot boot, open this control server BEFORE
   * preparing, without serving; answer GET state with the boot's runtime (its incarnation binds the grant); route POST ready's
   * grant to prepare(grant) -> candidate.ready(grant); keep "never serve before prepared".
   */
  prepare?(grant: RevisionReadyGrant): Promise<RevisionControlState & { readonly phase: "prepared" }>;
  /** The controller owns exact-identity fencing, concurrent activation and current-authority replay checks. */
  activate(request: RevisionActivationRequest): Promise<RevisionActivationReceipt>;
  state(): Promise<RevisionControlState>;
  /** Current-authority recheck before a mutating stop/resume; defaults to state(). GET state never uses it. */
  authority?(): Promise<RevisionControlState>;
  stop?(request: RevisionStopRequest): Promise<StopState>;
  resume?(request: RevisionStopRequest): Promise<StopState>;
  /** GET /revision/stop-state: the deployment's stop state, read only, so the host's CLI can read it when a project auth policy
   * refuses a bearer-only serve request. Absent: 404. */
  stopState?(): Promise<StopState>;
  compensate?(request: RevisionCompensationRequest): Promise<RevisionActivationReceipt>;
  /** Revision overlap routes (GET /revision/overlap, POST /revision/overlap/...); commit goes through activate(). */
  overlap?: RevisionOverlapControl;
}

function own(value: unknown, field: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined;
}
const label = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;
const whole = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
const has = (value: unknown, field: string) => value !== null && typeof value === "object" && Object.hasOwn(value, field);
function runtimeOf(given: unknown): RevisionControlRuntime {
  const runtime = { deploymentId: own(given, "deploymentId"), revision: own(given, "revision"), runtimeId: own(given, "runtimeId"), incarnation: own(given, "incarnation") };
  if (![runtime.deploymentId, runtime.runtimeId, runtime.incarnation].every(label) || !whole(runtime.revision, 1)) throw new Error("Invalid activation request");
  return runtime as RevisionControlRuntime;
}
function activation(value: unknown): RevisionActivationRequest {
  const operationId = own(value, "operationId"), generation = own(value, "expectedAdmissionGeneration");
  const runtime = runtimeOf(own(value, "runtime"));
  if (!label(operationId) || !whole(generation, 0) || generation >= Number.MAX_SAFE_INTEGER) throw new Error("Invalid activation request");
  // R03c election facts: copied only when present, so a legacy request stays exactly operationId/runtime/generation.
  const owner = own(value, "expectedOwner"), ticket = own(value, "ticket"), binding = own(value, "binding"), given = own(value, "anchor");
  let anchor: FloorAnchor | undefined;
  if (has(value, "anchor")) {
    const fields = { deploymentId: own(given, "deploymentId"), root: own(given, "root"), allocation: own(given, "allocation"),
      incarnation: own(given, "incarnation"), epoch: own(given, "epoch"), floor: own(given, "floor") };
    if (![fields.deploymentId, fields.root, fields.allocation, fields.incarnation].every(label) || !whole(fields.epoch, 1) || !whole(fields.floor, 0)) {
      throw new Error("Invalid activation request");
    }
    anchor = fields as FloorAnchor;
  }
  if ((has(value, "ticket") && !label(ticket)) || (has(value, "binding") && !label(binding))) throw new Error("Invalid activation request");
  return { operationId, expectedAdmissionGeneration: generation, runtime,
    ...(has(value, "expectedOwner") ? { expectedOwner: owner === null ? null : runtimeOf(owner) } : {}),
    ...(has(value, "ticket") ? { ticket: ticket as string } : {}), ...(anchor === undefined ? {} : { anchor }),
    ...(has(value, "binding") ? { binding: binding as string } : {}) };
}
/** A canonical unsigned 64-bit decimal: digits only, no leading zero, below 2^64. */
const decimal64 = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 20 &&
  Array.from(value).every((c) => c >= "0" && c <= "9") && (value === "0" || value[0] !== "0") && BigInt(value) < 2n ** 64n;
/** The per-boot grant on POST /revision/ready: exactly {kind:'writer-excluded', volume:{dev,ino}, incarnation}; any other key is refused. */
export function copyRevisionReadyGrant(value: unknown): RevisionReadyGrant {
  const volume = own(value, "volume"), dev = own(volume, "dev"), ino = own(volume, "ino"), incarnation = own(value, "incarnation");
  const keys = (item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item) ? Object.keys(item).sort().join() : "";
  if (keys(value) !== "incarnation,kind,volume" || own(value, "kind") !== "writer-excluded" || keys(volume) !== "dev,ino" ||
      !decimal64(dev) || !decimal64(ino) || !label(incarnation)) {
    throw new Error("Invalid preparation grant");
  }
  return { kind: "writer-excluded", volume: { dev, ino }, incarnation };
}

export function copyRevisionStopRequest(value: unknown, resume = false): RevisionStopRequest {
  const opSeq = own(value, "opSeq");
  if (typeof opSeq !== "number" || !Number.isSafeInteger(opSeq) || opSeq < 1) throw new Error("Invalid stop operation sequence");
  return { ...copyRevisionStopIntent(value, resume), opSeq };
}
/** Preflight only; a wire request additionally requires an allocated operation sequence. */
export function copyRevisionStopIntent(value: unknown, resume = false): Omit<RevisionStopRequest, "opSeq"> {
  const { runtime, expectedAdmissionGeneration } = activation({ operationId: "deployment-control",
    runtime: own(value, "runtime"), expectedAdmissionGeneration: own(value, "expectedAdmissionGeneration") });
  const by = own(value, "by"), reason = resume ? undefined : own(value, "reason"), cancelInFlight = resume ? undefined : own(value, "cancelInFlight");
  if (typeof by !== "string" || by.length === 0 || by.length > 256 ||
      (reason !== undefined && (typeof reason !== "string" || reason.length > 280 || /[\x00-\x1f\x7f-\x9f]/u.test(reason))) ||
      (cancelInFlight !== undefined && typeof cancelInFlight !== "boolean")) throw new Error("Invalid stop control request");
  return { runtime, expectedAdmissionGeneration, by, ...(reason === undefined ? {} : { reason }),
    ...(cancelInFlight === undefined ? {} : { cancelInFlight }) };
}

/** The actor recorded for a stop or resume that arrives through the revision control path: `revision-control:` + its `by`. */
export const revisionControlActor = (by: string): string => `revision-control:${by}`;
/**
 * Studio's deployment-stop text rule (packages/studio/src/deployment-stop.ts, not exported): at most `max` characters, non-blank
 * unless `empty`, and no Cc/Cf/Cs/Zl/Zp character. Kept equal to it so the control refuses before its opSeq what Studio would refuse after.
 */
const studioStopText = (value: string, max: number, empty = false): boolean =>
  (empty || value.trim() !== "") && value.length <= max && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
/** A non-blank actor that, as recorded (prefixed), is at most Studio's 205 characters, and a reason of at most 280, under Studio's rule. */
const studioStopRequest = (request: Omit<RevisionStopRequest, "opSeq">): boolean =>
  studioStopText(request.by, 205 - revisionControlActor("").length) && (request.reason === undefined || studioStopText(request.reason, 280, true));

export function copyRevisionCompensation(value: unknown): RevisionCompensationRequest {
  // Compensation restores the retained boot with its own launch binding; election fields would be ignored, so they are refused.
  if (["binding", "ticket", "anchor", "expectedOwner"].some((field) => has(value, field))) throw new Error("Invalid activation request");
  const request = activation(value);
  return { ...request, candidate: activation({ ...request, runtime: own(value, "candidate") }).runtime };
}

/** The overlap operations by route (after /revision/overlap/); a Map, so no inherited name is ever a route. */
const OVERLAP_ROUTES = new Map([["eligibility", "eligibility"], ["tickets", "issueTicket"], ["tickets/cancel", "cancelTicket"], ["barrier/close", "closeBarrier"],
  ["barrier/release", "releaseBarrier"], ["commit", "commit"], ["admission", "admission"], ["drained", "drained"]] as const);
type OverlapOperation = "capability" | (typeof OVERLAP_ROUTES extends Map<string, infer V> ? V : never);
/** Exactly these own keys, no more and no fewer (an object, not an array). */
function exactKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) {
    throw new Error("Invalid overlap request");
  }
  return value as Record<string, unknown>;
}
function overlapRuntime(value: unknown, deploymentId: string): RevisionControlRuntime {
  const runtime = runtimeOf(exactKeys(value, ["deploymentId", "revision", "runtimeId", "incarnation"]));
  if (runtime.deploymentId !== deploymentId) throw new Error("Invalid overlap request");
  return runtime;
}
const generationOk = (value: unknown): value is number => whole(value, 0) && value < Number.MAX_SAFE_INTEGER;
/** The typed own fields of one overlap request body; anything else is refused (400) before the controller runs. */
function overlapRequest(operation: Exclude<OverlapOperation, "capability">, value: unknown): Record<string, unknown> {
  const keys: Record<typeof operation, readonly string[]> = {
    eligibility: ["deploymentId"], admission: ["deploymentId"], cancelTicket: ["deploymentId", "requestId"], releaseBarrier: ["deploymentId", "switchId"],
    issueTicket: ["deploymentId", "requestId", "runtime", "bodyTimeoutMs"], closeBarrier: ["deploymentId", "switchId", "expectedGeneration", "oldRuntime"],
    commit: ["deploymentId", "switchId", "expectedGeneration", "oldRuntime", "candidate"], drained: ["deploymentId", "runtime"],
  };
  const body = exactKeys(value, keys[operation]);
  const deploymentId = body.deploymentId;
  if (!label(deploymentId)) throw new Error("Invalid overlap request");
  const out: Record<string, unknown> = { deploymentId };
  for (const field of ["requestId", "switchId"] as const) {
    if (Object.hasOwn(body, field)) { if (!label(body[field])) throw new Error("Invalid overlap request"); out[field] = body[field]; }
  }
  if (Object.hasOwn(body, "bodyTimeoutMs")) {
    if (!whole(body.bodyTimeoutMs, 1) || body.bodyTimeoutMs > 3_600_000) throw new Error("Invalid overlap request");
    out.bodyTimeoutMs = body.bodyTimeoutMs;
  }
  if (Object.hasOwn(body, "expectedGeneration")) {
    if (!generationOk(body.expectedGeneration)) throw new Error("Invalid overlap request");
    out.expectedGeneration = body.expectedGeneration;
  }
  for (const field of ["runtime", "oldRuntime", "candidate"] as const) if (Object.hasOwn(body, field)) out[field] = overlapRuntime(body[field], deploymentId);
  return out;
}

/**
 * The admission CAS's own fixed refusals (packages/studio revision-eligibility and the ownership gate). a failed activation whose
 * cause is exactly one of these answers it as `cause`, so a deploy can say why the candidate did not take over; any other text never leaves.
 */
export const ADMISSION_REFUSAL = /^(?:Revision admission refused: (?:stopped|generation|tickets)|Revision ownership lost)$/;
/** The fixed admission refusal an activation failure carries as its `cause`, or undefined. */
export function admissionRefusal(error: unknown): string | undefined {
  const cause = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "cause")?.value : undefined;
  return cause instanceof Error && typeof cause.message === "string" && ADMISSION_REFUSAL.test(cause.message) ? cause.message : undefined;
}

/** Transport only: no worker, mounts, store, or activation starts until the authenticated POST. */
export async function startRevisionControlServer(options: RevisionControlOptions): Promise<FrontServer> {
  const config = Object.assign(Object.create(null), options) as RevisionControlOptions;
  if (config.host !== "127.0.0.1") throw new Error("Control listener binds 127.0.0.1 only");
  if (typeof config.host !== "string" || !Number.isInteger(config.port) || config.port < 0 || config.port > 65535 ||
      typeof config.tokenDigest !== "string" || ![config.ready, config.activate, config.state].every(fn => typeof fn === "function")) {
    throw new Error("Control listener requires own host, port, digest and controller callbacks");
  }
  const accepted = createDeploymentTokenCheck(config.tokenDigest);
  let highestOpSeq = 0, controlTail = Promise.resolve();
  const server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000, maxHeaderSize: 8_192, connectionsCheckingInterval: 1_000 }, (req, res) => {
    const send = (status: number, body: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff",
        ...(status >= 400 ? { connection: "close" } : {}) });
      res.end(JSON.stringify(body));
    };
    const refuse = (status: number, error: string) => { req.resume(); send(status, { error }); };
    // Timeout/close never cancels a committed activation; reconcile its outcome through state.
    let expire!: () => void;
    const expired = new Promise<void>(resolve => { expire = resolve; });
    const timer = setTimeout(() => { refuse(408, "request_timeout"); expire(); }, 5_000);
    timer.unref();
    res.once("close", () => { clearTimeout(timer); expire(); });
    void (async () => {
      if (Object.hasOwn(req.headers, "origin")) return refuse(403, "origin_forbidden");
      const authorization = own(req.headers, "authorization");
      if (!accepted(typeof authorization === "string" ? authorization : undefined)) {
        res.setHeader("www-authenticate", "Bearer");
        return refuse(401, "unauthorized");
      }
      const route = Object.hasOwn(req, "url") ? req.url : undefined;
      if (route === "/revision/overlap" || (typeof route === "string" && route.startsWith("/revision/overlap/"))) {
        const overlap = config.overlap;
        const operation: OverlapOperation | undefined = route === "/revision/overlap" ? "capability" : OVERLAP_ROUTES.get(route.slice("/revision/overlap/".length) as never);
        if (overlap === undefined || operation === undefined) return refuse(404, "not_found");
        if (req.method !== (operation === "capability" ? "GET" : "POST")) return refuse(405, "method_not_allowed");
        if (operation === "capability") {
          req.resume();
          try { send(200, { protocol: "b8a-revision-overlap", version: 1, ...(await overlap.capability()) }); } catch { refuse(409, "overlap_refused"); }
          return;
        }
        const overlapType = own(req.headers, "content-type");
        if (typeof overlapType !== "string" || overlapType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return refuse(415, "unsupported_media_type");
        const parts: Buffer[] = [];
        let total = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          total += Buffer.byteLength(chunk);
          if (total > 8_192) return refuse(413, "body_too_large");
          parts.push(Buffer.from(chunk));
        }
        if (res.writableEnded || res.destroyed) return;
        let given: Record<string, unknown>;
        try { given = overlapRequest(operation, JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch { return refuse(400, "invalid_overlap"); }
        const id = given.deploymentId as string;
        try {
          switch (operation) {
            case "eligibility": return send(200, await overlap.eligibility(id));
            case "admission": return send(200, await overlap.admission(id));
            case "issueTicket": return send(200, await overlap.issueTicket(given as unknown as AdmissionTicketIssue));
            case "cancelTicket": return send(200, { cancelled: await overlap.cancelTicket(given as unknown as AdmissionTicketKey) });
            case "closeBarrier": return send(200, await overlap.closeBarrier(given as unknown as RevisionBarrierClose));
            case "releaseBarrier": return send(200, { released: await overlap.releaseBarrier(given as { deploymentId: string; switchId: string }) });
            case "drained": return send(200, { drained: await overlap.drained(id, given.runtime as RevisionControlRuntime) });
            case "commit": {
              // The admission CAS is activation itself: the old runtime is the expected owner, the switch its operation.
              let receipt: RevisionActivationReceipt;
              try {
                receipt = await config.activate({ operationId: given.switchId as string, runtime: given.candidate as RevisionControlRuntime,
                  expectedAdmissionGeneration: given.expectedGeneration as number, expectedOwner: given.oldRuntime as RevisionControlRuntime });
              } catch { return send(200, { committed: false, reason: "conflict" }); }
              return send(200, { committed: true, generation: receipt.committedAdmissionGeneration });
            }
          }
        } catch { return refuse(409, "overlap_refused"); }
        return;
      }
      if (route === "/revision/stop-state") {
        const read = Object.hasOwn(config, "stopState") ? config.stopState : undefined;
        if (typeof read !== "function") return refuse(404, "not_found");
        if (req.method !== "GET") return refuse(405, "method_not_allowed");
        req.resume();
        try { return send(200, { stopped: await read() }); } catch { return refuse(503, "stop_state_unavailable"); }
      }
      const compensate = route === "/revision/compensate" && typeof config.compensate === "function";
      const stop = route === "/revision/stop" ? config.stop : route === "/revision/resume" ? config.resume : undefined;
      const stopping = typeof stop === "function";
      if (!stopping && !compensate && !["/revision/ready", "/revision/state", "/revision/activate"].includes(route ?? "")) return refuse(404, "not_found");
      const granting = route === "/revision/ready" && req.method === "POST";
      if (granting && typeof config.prepare !== "function") return refuse(405, "method_not_allowed");
      if (req.method !== (route === "/revision/activate" || compensate || stopping || granting ? "POST" : "GET")) return refuse(405, "method_not_allowed");
      if (route !== "/revision/activate" && !compensate && !stopping && !granting) {
        req.resume();
        send(200, await (route === "/revision/ready" ? config.ready() : config.state()));
        return;
      }
      const contentType = own(req.headers, "content-type");
      if (typeof contentType !== "string" || contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return refuse(415, "unsupported_media_type");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += Buffer.byteLength(chunk);
        if (size > 8_192) return refuse(413, "body_too_large");
        chunks.push(Buffer.from(chunk));
      }
      if (res.writableEnded || res.destroyed) return;
      if (granting) {
        let grant: RevisionReadyGrant;
        try { grant = copyRevisionReadyGrant(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { return refuse(400, "invalid_grant"); }
        // A stale, foreign-boot or mismatched grant leaves the boot unprepared (unknown), never in live mode.
        try { send(200, await config.prepare!(grant)); } catch { refuse(409, "preparation_unknown"); }
        return;
      }
      let request: RevisionActivationRequest | RevisionStopRequest;
      try {
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        request = stopping ? copyRevisionStopRequest(body, route === "/revision/resume") : compensate ? copyRevisionCompensation(body) : activation(body);
      } catch { return refuse(400, "invalid_activation"); }
      // A fixed refusal that never echoes the value, before the authority read and before any opSeq is consumed.
      if (stopping && !studioStopRequest(request as RevisionStopRequest)) {
        req.resume();
        return send(400, { error: "invalid_stop_request", message: "The stop actor and reason must be bounded printable text" });
      }
      try {
        if (stopping) {
          const previous = controlTail;
          let release!: () => void;
          controlTail = new Promise<void>(resolve => { release = resolve; });
          try {
            await previous; // An older callback must finish before a newer operation can apply.
            if (res.writableEnded || res.destroyed) return;
            const current = await Promise.race([typeof config.authority === "function" ? config.authority() : config.state(), expired]); // Abandon only pre-mutation reads on expiry.
            if (res.writableEnded || res.destroyed) return;
            if (own(current, "phase") !== "active" || own(current, "committedAdmissionGeneration") !== request.expectedAdmissionGeneration ||
                !Object.entries(request.runtime).every(([key, value]) => own(own(current, "runtime"), key) === value)) return refuse(409, "activation_conflict");
            const mutation = request as RevisionStopRequest;
            if (mutation.opSeq <= highestOpSeq) return refuse(409, "stale_operation");
            highestOpSeq = mutation.opSeq; // Consume before awaiting, including an uncertain callback failure.
            send(200, { stopped: await stop(mutation) });
          } finally { release(); }
        } else send(200, await (compensate ? config.compensate!(request as RevisionCompensationRequest) : config.activate(request as RevisionActivationRequest)));
      }
      catch (error) {
        const cause = stopping || compensate ? undefined : admissionRefusal(error);
        if (cause === undefined) refuse(409, "activation_conflict");
        else { req.resume(); send(409, { error: "activation_conflict", cause }); }
      }
    })().catch(() => refuse(500, "control_error"));
  });
  server.setTimeout(5_000, socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => { server.off("error", reject); resolve(); });
  });
  let closing: Promise<void> | undefined;
  return {
    server, host: config.host, port: (server.address() as AddressInfo).port, publicOrigin: undefined, publicOriginSource: undefined,
    close: (timeoutMs) => closing ??= new Promise<void>((resolve) => {
      const timer = setTimeout(() => server.closeAllConnections(), Number.isFinite(timeoutMs) ? Math.max(0, Math.min(timeoutMs, 5_000)) : 5_000);
      timer.unref();
      server.close(() => { clearTimeout(timer); resolve(); });
      server.closeIdleConnections();
    })
  };
}
