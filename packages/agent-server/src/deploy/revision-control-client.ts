import type { DockerRunner } from "./docker-runner.js";
import { ADMISSION_REFUSAL, copyRevisionStopRequest, type RevisionStopRequest, type StopState } from "../serve/revision-control.js";

export interface ControlRuntime {
  readonly deploymentId: string;
  readonly revision: number;
  readonly runtimeId: string;
  readonly incarnation: string;
}
export interface ActivationRequest {
  readonly operationId: string;
  readonly runtime: ControlRuntime;
  readonly expectedAdmissionGeneration: number;
}
export interface ActivationReceipt extends Omit<ActivationRequest, "expectedAdmissionGeneration"> {
  readonly phase: "active";
  readonly committedAdmissionGeneration: number;
}
export type ControlReply = ActivationReceipt | { readonly phase: "prepared"; readonly protocol: 1; readonly runtime: ControlRuntime }
  | { readonly phase: "activating" | "ownership-lost"; readonly operationId: string; readonly runtime: ControlRuntime };
export type StopReply = { readonly stopped: StopState };
type ControlRequest = ActivationRequest | RevisionStopRequest;
export class RevisionControlError extends Error {
  /** the admission CAS's own fixed refusal a failed activate answered with (its `cause`), so the deploy can say why; never other text. */
  readonly refusal?: string;
  constructor(readonly outcome: "rejected" | "unknown", readonly authorityMoved = false, refusal?: unknown) {
    super(`Revision control ${outcome}; reconcile pending activation before cleanup.`);
    this.name = "RevisionControlError";
    if (typeof refusal === "string" && ADMISSION_REFUSAL.test(refusal)) this.refusal = refusal;
  }
}
/** The fixed admission refusal a failed activate reply carries, or undefined. */
function activationRefusal(action: string, status: unknown, body: unknown): string | undefined {
  const cause = action === "activate" && status === 409 && controlField(body, "error") === "activation_conflict" ? controlField(body, "cause") : undefined;
  return typeof cause === "string" && ADMISSION_REFUSAL.test(cause) ? cause : undefined;
}
class ActivationRefused extends Error { constructor(readonly refusal: string) { super("Revision exec HTTP failure."); } }
export function controlField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}
function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid revision control text.");
  return value;
}
function integer(value: unknown, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value >= Number.MAX_SAFE_INTEGER) throw new Error("Invalid revision control generation.");
  return value;
}
function runtime(value: unknown): ControlRuntime {
  return { deploymentId: text(controlField(value, "deploymentId")), revision: integer(controlField(value, "revision"), 1),
    runtimeId: text(controlField(value, "runtimeId")), incarnation: text(controlField(value, "incarnation")) };
}
export function copyActivationRequest(value: unknown): ActivationRequest {
  return { operationId: text(controlField(value, "operationId")), runtime: runtime(controlField(value, "runtime")),
    expectedAdmissionGeneration: integer(controlField(value, "expectedAdmissionGeneration")) };
}
export function copyActivationReceipt(value: unknown, request: ActivationRequest): ActivationReceipt {
  const receipt = { phase: controlField(value, "phase"), operationId: text(controlField(value, "operationId")),
    runtime: runtime(controlField(value, "runtime")), committedAdmissionGeneration: integer(controlField(value, "committedAdmissionGeneration"), 1) };
  const expected = copyActivationRequest(request);
  if (receipt.phase !== "active" || receipt.operationId !== expected.operationId || JSON.stringify(receipt.runtime) !== JSON.stringify(expected.runtime) ||
      receipt.committedAdmissionGeneration !== expected.expectedAdmissionGeneration + 1) throw new Error("Invalid activation receipt.");
  return { ...receipt, phase: "active" };
}
export function controlEndpoint(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("Invalid local control endpoint.");
  return url.origin;
}
const CONTROL_ACTIONS = ["ready", "activate", "state", "compensate", "stop", "resume", "stop-state", "overlap/barrier/close", "overlap/barrier/release"] as const;
const MUTATING_CONTROL_ACTIONS: readonly string[] = ["activate", "compensate", "stop", "resume", "overlap/barrier/close", "overlap/barrier/release"];
type ControlAction = Exclude<(typeof CONTROL_ACTIONS)[number], "compensate" | "overlap/barrier/close" | "overlap/barrier/release">;
function mutates(action: ControlAction): boolean { return ["activate", "stop", "resume"].includes(action); }
function validateControlReply(body: unknown, deploymentId: string, revision: number, action: ControlAction, ack?: ControlRequest): ControlReply | StopReply {
  if (action === "stop" || action === "resume") {
    const stopped = controlField(body, "stopped");
    if (stopped === null) return { stopped: null };
    const at = text(controlField(stopped, "at")), cancelInFlight = controlField(stopped, "cancelInFlight");
    const copied = copyRevisionStopRequest({ ...ack, by: controlField(stopped, "by"), reason: controlField(stopped, "reason"), cancelInFlight });
    if (typeof cancelInFlight !== "boolean") throw new Error("Invalid stop state.");
    return { stopped: { at, by: copied.by, ...(Object.hasOwn(copied, "reason") ? { reason: copied.reason! } : {}), cancelInFlight } };
  }
  const identity = runtime(controlField(body, "runtime")), phase = controlField(body, "phase");
  if (identity.deploymentId !== deploymentId || identity.revision !== revision ||
      (ack && JSON.stringify(identity) !== JSON.stringify(ack.runtime))) throw new Error("Invalid control identity.");
  if (phase === "active" && action !== "ready" && ack) return copyActivationReceipt(body, ack as ActivationRequest);
  if (phase === "prepared" && action !== "activate" && controlField(body, "protocol") === 1) return { phase, protocol: 1, runtime: identity };
  if ((phase === "activating" || (phase === "ownership-lost" && action === "state")) && action !== "ready" && ack && controlField(body, "operationId") === controlField(ack, "operationId")) {
    return { phase, operationId: text(controlField(ack, "operationId")), runtime: identity };
  }
  throw new Error("Invalid revision control reply.");
}

export const REVISION_CONTROL_PORT_IN_CONTAINER = 8791;
const CLIENT_TIMEOUT_MS = 2_000;
const CLIENT_SCRIPT = `
(async () => {
  const [action, port] = process.argv.slice(1);
  const mutating = ${JSON.stringify(MUTATING_CONTROL_ACTIONS)}.includes(action);
  let reply = { status: 0, body: null };
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error("Control input too large");
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const credential = Object.hasOwn(input, "credential") ? input.credential : undefined;
    const request = Object.hasOwn(input, "request") ? input.request : undefined;
    if (typeof credential !== "string" || credential.length === 0) throw new Error("Invalid control credential");
    const response = await fetch("http://127.0.0.1:" + port + "/revision/" + action, {
      method: mutating ? "POST" : "GET", redirect: "error",
      headers: { authorization: "Bearer " + credential, "content-type": "application/json" },
      signal: AbortSignal.timeout(${CLIENT_TIMEOUT_MS}),
      ...(mutating ? { body: JSON.stringify(request) } : {})
    });
    reply = { status: response.status, body: await response.json().catch(() => null) };
  } catch { /* Transport failures carry no diagnostics or credentials. */ }
  process.stdout.write(JSON.stringify(reply) + "\\n", () => process.exit(0));
})();`;

function staleOperation(action: string, status: unknown, body: unknown): boolean {
  return (action === "stop" || action === "resume") && status === 409 && controlField(body, "error") === "stale_operation";
}

/** The fixed 2s in-container deadline requires an exec timeout of at least 2,001ms. */
async function execControl(docker: DockerRunner, containerId: string, controlPort: number, credential: string,
  verb: (typeof CONTROL_ACTIONS)[number], request: unknown, timeoutMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (typeof containerId !== "string" || containerId.length !== 64 || !/^[0-9a-f]{64}$/.test(containerId) ||
        !Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535 || typeof credential !== "string" || credential.length === 0 ||
        !CONTROL_ACTIONS.includes(verb) || integer(timeoutMs, CLIENT_TIMEOUT_MS + 1) > 2_147_483_647) throw new Error("Invalid revision exec request.");
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Revision exec deadline exceeded.")), timeoutMs);
    });
    const result = await Promise.race([docker(["exec", "-i", "-u", "0", containerId, "node", "-e", CLIENT_SCRIPT, verb, String(controlPort)], {
      input: JSON.stringify({ credential, request }) + "\n", timeoutMs
    }), deadline]);
    const stdout = controlField(result, "stdout");
    if (controlField(result, "code") !== 0 || typeof stdout !== "string" || Buffer.byteLength(stdout, "utf8") > 64 * 1024) throw new Error("Invalid revision exec output.");
    const reply: unknown = JSON.parse(stdout);
    if (staleOperation(verb, controlField(reply, "status"), controlField(reply, "body"))) throw new RevisionControlError("rejected");
    const refusal = activationRefusal(verb, controlField(reply, "status"), controlField(reply, "body"));
    if (refusal !== undefined) throw new ActivationRefused(refusal);
    if (integer(controlField(reply, "status"), 200) >= 300) throw new Error("Revision exec HTTP failure.");
    return controlField(reply, "body");
  } finally { clearTimeout(timer); }
}

/**
 * The deployment's stop state read on its revision control endpoint (GET /revision/stop-state), with the control-only
 * credential on stdin to a root exec, as stop and resume are sent: never the serve token, so a project auth policy that refuses a
 * bearer-only serve request does not hide it. Only at, by, reason and cancelInFlight are kept, each of the type the stop has; any
 * other reply (an older boot answers 404, a transport failure, a malformed body) throws.
 */
export async function readRevisionStopState(docker: DockerRunner, containerId: string, controlPort: number, credential: string, timeoutMs = CLIENT_TIMEOUT_MS + 1_000):
  Promise<{ readonly at: string; readonly by: string; readonly reason?: string; readonly cancelInFlight: boolean } | null> {
  const body = await execControl(docker, containerId, controlPort, credential, "stop-state", undefined, timeoutMs);
  if (body === null || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(body, "stopped")) throw new Error("Invalid stop state.");
  const stopped = controlField(body, "stopped");
  if (stopped === null) return null;
  const at = controlField(stopped, "at"), by = controlField(stopped, "by"), reason = controlField(stopped, "reason"), cancelInFlight = controlField(stopped, "cancelInFlight");
  if (typeof at !== "string" || typeof by !== "string" || typeof cancelInFlight !== "boolean" || (reason !== undefined && typeof reason !== "string")) throw new Error("Invalid stop state.");
  return { at, by, ...(reason === undefined ? {} : { reason }), cancelInFlight };
}

/** Uses a control-only credential, delivered on stdin to a root exec; never the serve token. */
export function revisionControlExec(docker: DockerRunner, containerId: string, controlPort: number, credential: string,
  expected: Pick<ControlRuntime, "deploymentId" | "revision">, action?: "ready" | "activate" | "state", request?: ActivationRequest, timeoutMs?: number): Promise<ControlReply>;
export function revisionControlExec(docker: DockerRunner, containerId: string, controlPort: number, credential: string,
  expected: Pick<ControlRuntime, "deploymentId" | "revision">, action: "stop" | "resume", request?: RevisionStopRequest, timeoutMs?: number): Promise<StopReply>;
export async function revisionControlExec(docker: DockerRunner, containerId: string, controlPort: number, credential: string,
  expected: Pick<ControlRuntime, "deploymentId" | "revision">, action: ControlAction = "ready", request?: ControlRequest, timeoutMs = 3_000): Promise<ControlReply | StopReply> {
  let authorityMoved = false;
  try {
    const deploymentId = text(controlField(expected, "deploymentId")), revision = integer(controlField(expected, "revision"), 1);
    const ack = request === undefined ? undefined : action === "stop" || action === "resume" ? copyRevisionStopRequest(request, action === "resume") : copyActivationRequest(request);
    if (!CONTROL_ACTIONS.includes(action) || (!mutates(action) && MUTATING_CONTROL_ACTIONS.includes(action)) ||
        (mutates(action) && ack === undefined) ||
        (ack && (ack.runtime.deploymentId !== deploymentId || ack.runtime.revision !== revision))) throw new Error("Invalid revision control request.");
    const body = await execControl(docker, containerId, controlPort, credential, action, ack, timeoutMs);
    if (action === "state" && ack && controlField(body, "phase") === "active") {
      const identity = runtime(controlField(body, "runtime")), generation = integer(controlField(body, "committedAdmissionGeneration"), 1);
      authorityMoved = identity.deploymentId === deploymentId && identity.revision === revision &&
        (JSON.stringify(identity) !== JSON.stringify(ack.runtime) || generation !== (ack as ActivationRequest).expectedAdmissionGeneration + 1);
    }
    return validateControlReply(body, deploymentId, revision, action, ack);
  } catch (error) {
    if (error instanceof RevisionControlError && error.outcome === "rejected") throw error;
    throw new RevisionControlError(mutates(action) ? "unknown" : "rejected", authorityMoved, error instanceof ActivationRefused ? error.refusal : undefined);
  }
}

/** Refreshes a captured boot after re-election; never weakens request-bound activation validation. */
export async function readActiveStateForRefresh(docker: DockerRunner, containerId: string, controlPort: number, credential: string,
  expected: Pick<ControlRuntime, "deploymentId" | "revision"> & { readonly minAdmissionGeneration: number }, timeoutMs = 3_000): Promise<ActivationReceipt> {
  try {
    const deploymentId = text(controlField(expected, "deploymentId")), revision = integer(controlField(expected, "revision"), 1);
    const minimum = integer(controlField(expected, "minAdmissionGeneration"), 1);
    const body = await execControl(docker, containerId, controlPort, credential, "state", undefined, timeoutMs);
    const identity = runtime(controlField(body, "runtime")), generation = integer(controlField(body, "committedAdmissionGeneration"), 1);
    const operationId = text(controlField(body, "operationId"));
    if (controlField(body, "phase") !== "active" ||
        (operationId !== `bootstrap-${identity.incarnation}` && operationId !== `restart-${identity.incarnation}`) ||
        identity.deploymentId !== deploymentId || identity.revision !== revision || generation < minimum) throw new Error("Invalid refreshed authority.");
    return copyActivationReceipt(body, { operationId, runtime: identity,
      expectedAdmissionGeneration: generation - 1 });
  } catch { throw new RevisionControlError("rejected"); }
}

/** State read anchored at one exact issued request: only its own receipt (same operation, full identity, G+1) is accepted.
 * A competing same-revision incarnation or any other generation is authority moved, never substituted as fresh evidence. */
export async function readAnchoredState(docker: DockerRunner, containerId: string, controlPort: number, credential: string,
  anchor: ActivationRequest, timeoutMs = 3_000): Promise<ActivationReceipt> {
  let authorityMoved = false;
  try {
    const request = copyActivationRequest(anchor);
    const body = await execControl(docker, containerId, controlPort, credential, "state", undefined, timeoutMs);
    const identity = runtime(controlField(body, "runtime"));
    authorityMoved = identity.deploymentId === request.runtime.deploymentId && (JSON.stringify(identity) !== JSON.stringify(request.runtime) ||
      (controlField(body, "phase") === "active" && controlField(body, "committedAdmissionGeneration") !== request.expectedAdmissionGeneration + 1));
    return copyActivationReceipt(body, request);
  } catch { throw new RevisionControlError("rejected", authorityMoved); }
}

/** Reads the bootstrap receipt with the control-only credential, not the serve token. */
export async function readBootstrapReceipt(docker: DockerRunner, containerId: string, controlPort: number, credential: string,
  expected: Pick<ControlRuntime, "deploymentId" | "revision">, expectedAdmissionGeneration: number, timeoutMs = 3_000, reconcile = false): Promise<ActivationReceipt> {
  try {
    const deploymentId = text(controlField(expected, "deploymentId")), revision = integer(controlField(expected, "revision"), 1);
    const generation = integer(expectedAdmissionGeneration);
    const body = await execControl(docker, containerId, controlPort, credential, "state", undefined, timeoutMs);
    const identity = runtime(controlField(body, "runtime"));
    if (identity.deploymentId !== deploymentId || identity.revision !== revision) throw new Error("Invalid bootstrap identity.");
    const restart = reconcile && controlField(body, "operationId") === `restart-${identity.incarnation}`;
    const committed = integer(controlField(body, "committedAdmissionGeneration"), 1);
    if (restart && committed <= generation + 1) throw new Error("Stale restart receipt.");
    return copyActivationReceipt(body, { operationId: `${restart ? "restart" : "bootstrap"}-${identity.incarnation}`, runtime: identity,
      expectedAdmissionGeneration: restart ? committed - 1 : generation });
  } catch { throw new RevisionControlError("rejected"); }
}

/** Compensates with the previous container's control-only credential, not the serve token. */
export async function revisionCompensateExec(docker: DockerRunner, previousContainerId: string, controlPort: number, credential: string,
  compensation: ActivationRequest, candidate: ControlRuntime, timeoutMs = 3_000): Promise<ActivationReceipt> {
  try {
    const request = copyActivationRequest(compensation), body = { ...request, candidate: runtime(candidate) };
    return copyActivationReceipt(await execControl(docker, previousContainerId, controlPort, credential, "compensate", body, timeoutMs), request);
  } catch { throw new RevisionControlError("unknown"); }
}

/** Best-effort barrier close on the live predecessor so steady traffic pauses briefly and pending tickets drain for activation. */
export async function revisionCloseBarrierExec(
  docker: DockerRunner,
  previousContainerId: string,
  controlPort: number,
  credential: string,
  request: { readonly deploymentId: string; readonly switchId: string; readonly expectedGeneration: number; readonly oldRuntime: ControlRuntime },
  timeoutMs = 3_000
): Promise<boolean> {
  try {
    const body = {
      deploymentId: text(controlField(request, "deploymentId")),
      switchId: text(controlField(request, "switchId")),
      expectedGeneration: integer(controlField(request, "expectedGeneration"), 1),
      oldRuntime: runtime(controlField(request, "oldRuntime"))
    };
    const reply = await execControl(docker, previousContainerId, controlPort, credential, "overlap/barrier/close", body, timeoutMs);
    return controlField(reply, "closed") === true;
  } catch {
    return false;
  }
}

/** Best-effort barrier release on the live predecessor if an activation attempt finishes without committing. */
export async function revisionReleaseBarrierExec(
  docker: DockerRunner,
  previousContainerId: string,
  controlPort: number,
  credential: string,
  request: { readonly deploymentId: string; readonly switchId: string },
  timeoutMs = 3_000
): Promise<boolean> {
  try {
    const body = {
      deploymentId: text(controlField(request, "deploymentId")),
      switchId: text(controlField(request, "switchId"))
    };
    const reply = await execControl(docker, previousContainerId, controlPort, credential, "overlap/barrier/release", body, timeoutMs);
    return controlField(reply, "released") === true;
  } catch {
    return false;
  }
}

/** Uses the control-only credential. Failed POSTs do not prove admission stayed unchanged; never retry automatically. */
export function revisionControl(endpoint: string, credential: string, expected: Pick<ControlRuntime, "deploymentId" | "revision">,
  action?: "ready" | "activate" | "state", request?: ActivationRequest, timeoutMs?: number): Promise<ControlReply>;
export function revisionControl(endpoint: string, credential: string, expected: Pick<ControlRuntime, "deploymentId" | "revision">,
  action: "stop" | "resume", request?: RevisionStopRequest, timeoutMs?: number): Promise<StopReply>;
export async function revisionControl(endpoint: string, credential: string, expected: Pick<ControlRuntime, "deploymentId" | "revision">,
  action: ControlAction = "ready", request?: ControlRequest, timeoutMs = 3_000): Promise<ControlReply | StopReply> {
  const base = controlEndpoint(endpoint);
  const deploymentId = text(controlField(expected, "deploymentId")), revision = integer(controlField(expected, "revision"), 1);
  const ack = request === undefined ? undefined : action === "stop" || action === "resume" ? copyRevisionStopRequest(request, action === "resume") : copyActivationRequest(request);
  if (!CONTROL_ACTIONS.includes(action) || (!mutates(action) && MUTATING_CONTROL_ACTIONS.includes(action)) || (mutates(action) && ack === undefined) ||
      (ack && (ack.runtime.deploymentId !== deploymentId || ack.runtime.revision !== revision)) || integer(timeoutMs, 1) > 2_147_483_647) throw new Error("Invalid revision control request.");
  const controller = new AbortController();
  let response: Response | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new RevisionControlError("unknown")); }, timeoutMs);
  });
  const call = async (): Promise<ControlReply | StopReply> => {
    response = await fetch(`${base}/revision/${action}`, { method: mutates(action) ? "POST" : "GET", redirect: "error",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, signal: controller.signal,
      ...(mutates(action) ? { body: JSON.stringify(ack) } : {}) });
    if (controller.signal.aborted) { void response.body?.cancel().catch(() => undefined); throw new RevisionControlError("unknown"); }
    const body: unknown = await response.json();
    if (!response.ok) throw new RevisionControlError(staleOperation(action, response.status, body) ? "rejected" : "unknown", false, activationRefusal(action, response.status, body));
    return validateControlReply(body, deploymentId, revision, action, ack);
  };
  try { return await Promise.race([call(), deadline]); }
  catch (error) {
    if (error instanceof RevisionControlError && error.outcome === "rejected") throw error;
    throw new RevisionControlError(mutates(action) ? "unknown" : "rejected", false, error instanceof RevisionControlError ? error.refusal : undefined);
  }
  finally { clearTimeout(timer); controller.abort(); void response?.body?.cancel().catch(() => undefined); }
}
