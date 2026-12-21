// Remote management of an existing deployment. Never inspect/bundle a local project or probe its
// advertised URL: credentials go only to the explicitly selected control plane, without redirects.
import { randomUUID } from "node:crypto";
import { createDeployOutputRedactor, managementStatusCommand, PROFILE_REGISTRY_NOTE, profileAuthAdvice, readControlPlaneToken, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { controlPlaneBase, DEPLOYMENTS_PATH, parseDeploymentView, type DeploymentView } from "@omega/agent-server";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { requireDeployConfirmation } from "./deploy-confirmation.js";
import { deploymentEndpointLines, deploymentUrlText, terminalText } from "./deploy-endpoint-output.js";
import { ownCopy, ownField, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";
import { regionalReadUrl, wrongRegionMessage } from "./deploy-region.js";
import { platformSession } from "./deploy-platform.js";

export const DEPLOY_PREVIEW_DISCLOSURE = "Run self-hosted Deployments only on a dedicated deploy-engine host you own, not shared with other workloads or tenants. Until a separate control daemon ships, the server and its deploy engine are root-equivalent on that host. Each deployment's outbound network is isolated in its own network namespace, which is on by default.";

const invalid = () => new Error("The control plane returned an invalid deployment management response.");
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid();
  // Wire objects may supply only their own fields, never values from any prototype.
  return ownCopy(value as Record<string, unknown>);
}
function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw invalid();
  return value;
}
function revision(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw invalid();
  return value;
}
function identity(value: unknown): { id: string; name: string } {
  const item = object(value);
  const id = text(ownField(item, "id"));
  // Avoid dot-segment normalization and ambiguous encoded path separators, even on hostile replies.
  if (!regExpTest(/^[A-Za-z0-9_-]+$/, id)) throw invalid();
  return { id, name: text(ownField(item, "name")) };
}
function matchingIdentity(value: unknown, expected: { id: string; name: string }) {
  const found = identity(value);
  if (found.id !== expected.id || found.name !== expected.name) throw invalid();
  return found;
}
function detail(value: unknown, expected: { id: string; name: string }): DeploymentView & { readonly liveRevision: number | null } {
  const item = object(value);
  matchingIdentity(item, expected);
  // The protocol parser allowlists fields; don't forward accessToken, env, history or revisions.
  let view;
  try { view = parseDeploymentView(item); } catch { throw invalid(); }
  const liveRevision = revision(ownField(item, "liveRevision"));
  const urlReach = ownField(item, "urlReach"), urlNote = ownField(item, "urlNote");
  if (urlReach !== null && urlReach !== "deployment-host" && urlReach !== "network") throw invalid();
  if (urlNote !== null && typeof urlNote !== "string") throw invalid();
  return { ...view, liveRevision, urlReach, urlNote };
}
function health(value: unknown) {
  const body = object(value), item = object(ownField(body, "health"));
  const status = text(ownField(item, "status"));
  if (!["ok", "starting", "draining", "unavailable", "unreachable"].includes(status)) throw invalid();
  const httpStatus = ownField(item, "httpStatus");
  if (httpStatus !== null && (typeof httpStatus !== "number" || !Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)) throw invalid();
  const checkedAt = text(ownField(item, "checkedAt"));
  if (!Number.isFinite(Date.parse(checkedAt))) throw invalid();
  return { health: { status, httpStatus, revision: revision(ownField(item, "revision")), checkedAt }, liveRevision: revision(ownField(body, "liveRevision")) };
}
interface DeleteReceipt {
  readonly deployment: { id: string; name: string };
  readonly operation: NonNullable<DeploymentView["deletion"]>;
  readonly deleted?: { id: string; name: string; containers: number; images: number; volume: boolean };
}
function removalCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}
function deletion(value: unknown, expected: { id: string; name: string }, key: string): DeleteReceipt {
  const body = object(value), operation = object(ownField(body, "operation"));
  const deployment = matchingIdentity(ownField(body, "deployment"), expected);
  const opStatus = ownField(operation, "status"), deleted = ownField(body, "deleted");
  if (ownField(operation, "kind") !== "delete" ||
    (opStatus !== "deleting" && opStatus !== "completed" && opStatus !== "failed") ||
    ownField(operation, "idempotencyKey") !== key) throw invalid();
  const receipt: DeleteReceipt = { deployment, operation: { id: text(ownField(operation, "id")), kind: "delete", status: opStatus, idempotencyKey: key } };
  if (opStatus === "completed") {
    const facts = object(deleted), target = matchingIdentity(facts, expected);
    const containers = removalCount(ownField(facts, "containers")), images = removalCount(ownField(facts, "images"));
    const volume = ownField(facts, "volume");
    if (typeof volume !== "boolean") throw invalid();
    return { ...receipt, deleted: { ...target, containers, images, volume } };
  }
  if (deleted !== undefined) throw invalid();
  return receipt;
}

class ManagementRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** Bound successful JSON too: a follow-up must not turn an unread DELETE body into an unlimited GET. */
async function managementJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.body === null) throw invalid();
  const reader = response.body.getReader(), decoder = new TextDecoder();
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  let bytes = 0, body = "";
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 1_048_576) throw invalid();
      body += decoder.decode(chunk.value, { stream: true });
    }
    signal.throwIfAborted();
    return JSON.parse(body + decoder.decode()) as unknown;
  } catch {
    void reader.cancel().catch(() => undefined);
    throw invalid();
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

/** Called before any local project inspection; --yes is remote-only destructive consent. */
export async function deployRemoteCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), abortSignal?: AbortSignal): Promise<number> {
  const action = ownField(parsed, "action"), name = ownField(parsed, "name");
  const watch = action === "status" && ownField(parsed, "watch") === true;
  if (watch && ownField(parsed, "target") !== "control-plane") throw new Error("status --watch requires a remote control plane, not --local-docker.");
  requireDeployConfirmation(parsed);
  const base = regExpReplace(controlPlaneBase(ownField(parsed, "controlPlane")!).href, /\/$/, "");
  const platform = platformSession(parsed, io, output);
  const token = platform?.token ?? readControlPlaneToken(ownField(parsed, "tokenFile"), io.env); output.remember(token);
  // Never print a response/error wholesale. Share received credentials with the invocation's catch
  // sink, retaining the existing literal bearer fallback even below the shared redactor's minimum.
  const redact = (line: string) => splitLiteral(output.text(line), token).join("[redacted]");
  const safe = (line: string) => redact(terminalText(redact(line)));
  const emit = (value: unknown, lines: string[]) => {
    if (ownField(parsed, "json")) {
      const json = JSON.stringify(output.value(value), (_key, item: unknown) => typeof item === "string" ? safe(item) : item, watch ? undefined : 2);
      io.print(json);
    } else lines.forEach((line) => io.print(safe(line)));
  };
  const timeoutMs = Math.min((ownField(parsed, "timeoutSeconds") ?? (watch ? 600 : 30)) * 1000, 2_147_483_647);
  const controller = watch ? new AbortController() : undefined;
  const signal = controller === undefined ? AbortSignal.timeout(timeoutMs) : controller.signal;
  let timedOut = false;
  const interrupt = () => controller?.abort();
  const deadline = watch ? setTimeout(() => { timedOut = true; controller!.abort(); }, timeoutMs) : undefined;
  if (watch) {
    process.on("SIGINT", interrupt);
    abortSignal?.addEventListener("abort", interrupt, { once: true });
    if (abortSignal?.aborted) interrupt();
  }
  try {
  if (watch) signal.throwIfAborted();
  const collection = `${base}${DEPLOYMENTS_PATH}`;
  async function request(url: string, method: "GET" | "DELETE", key?: string): Promise<unknown> {
    let response: Response;
    try {
      response = await (platform?.fetch ?? fetch)(regionalReadUrl(url, method, ownField(parsed, "region")), {
        method, headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(key === undefined ? {} : { "idempotency-key": key }) },
        redirect: "error", signal
      });
    } catch { throw new Error(`The control plane did not answer the ${action === "teardown" ? "teardown" : "status"} request (network error, redirect or timeout).`); }
    if (!response.ok) {
      if (response.status === 400) {
        let message: string | undefined;
        try { message = wrongRegionMessage(await managementJson(response, signal), token); } catch { /* Keep the fixed refusal when decoding fails. */ }
        if (message !== undefined) throw new ManagementRequestError(safe(message), response.status);
      }
      // Other refusals keep fixed diagnostics; cancellation never extends the original deadline.
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) {
        const advice = profileAuthAdvice(parsed);
        if (advice !== undefined) throw new ManagementRequestError(`The control plane refused the ${action === "teardown" ? "teardown" : "status"} request (${response.status}). ${advice}`, response.status);
      }
      const auth = response.status === 401 || response.status === 403 ? " Check --token-file or OMEGA_CONTROL_PLANE_TOKEN and workspace permissions." : "";
      throw new ManagementRequestError(`The control plane refused the ${action === "teardown" ? "teardown" : "status"} request (${response.status}).${auth}`, response.status);
    }
    const body = await managementJson(response, signal);
    // Register before validation drops credential fields. The bounded JSON may contain nested
    // deployment/operation envelopes; iterate its own fields without recursion or prototype reads.
    const pending: unknown[] = [body];
    while (pending.length > 0) {
      const item = pending.pop();
      if (item === null || typeof item !== "object") continue;
      const fields = ownCopy(item as Record<string, unknown>);
      output.remember(ownField(fields, "accessToken"));
      for (const field of Object.keys(fields)) {
        const child = ownField(fields, field);
        if (child !== null && typeof child === "object") pending.push(child);
      }
    }
    return body;
  }
  const listing = object(await request(collection, "GET"));
  const deployments = ownField(listing, "deployments");
  if (!Array.isArray(deployments)) throw invalid();
  const matches = deployments.map(identity).filter((item) => item.name === name);
  if (matches.length !== 1) throw new Error(safe(matches.length === 0 ? `No deployment named ${name}.` : `More than one deployment named ${name}; refusing an ambiguous target.`));
  const selected = matches[0]!;
  const endpoint = `${collection}/${encodeURIComponent(selected.id)}`;
  if (watch) {
    let previous: string | undefined, delay = 2000;
    while (true) {
      signal.throwIfAborted();
      const deployment = detail(await request(endpoint, "GET"), selected);
      signal.throwIfAborted();
      const state = `${deployment.status}:${deployment.revision}:${deployment.liveRevision}`;
      if (state !== previous) {
        emit({ deployment }, [`${deployment.name}: revision ${deployment.revision} ${deployment.status}`]);
        previous = state;
      }
      if (deployment.status === "live") return 0;
      if (deployment.status === "failed") return 1;
      await new Promise<void>((resolve, reject) => {
        const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); resolve(); };
        const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new Error("Status watch interrupted.")); };
        const timer = setTimeout(finish, delay);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
      delay = Math.min(delay * 2, 10000);
    }
  }
  if (action === "teardown") {
    const key = `omega-teardown-${randomUUID()}`;
    let receipt: DeleteReceipt;
    try {
      receipt = deletion(await request(endpoint, "DELETE", key), selected, key);
    } catch (error) {
      if (!(error instanceof ManagementRequestError) || error.status !== 503) throw error;
      // Exactly one selected-id GET, never a DELETE retry or another name lookup. Only a failed
      // operation for this identity AND this invocation's key can explain the refused DELETE.
      let operation: DeploymentView["deletion"];
      try { operation = ownField(detail(await request(endpoint, "GET"), selected), "deletion"); }
      catch { throw error; }
      if (operation == null || operation.kind !== "delete" || operation.status !== "failed" || operation.idempotencyKey !== key) throw error;
      const reason = ownField(operation, "error"), code = ownField(operation, "errorCode");
      receipt = { deployment: selected, operation: {
        id: operation.id, kind: "delete", status: "failed", idempotencyKey: key,
        // The remembered credentials (redact) on the RAW text first, so one holding a tab, LF or CR is found as it is (r8 P2-1); then NORMALISE, mask whole (registered values and the token, then safe's remembered credentials) and cut (display-cut.ts displayText; r5 R1).
        ...(reason === undefined ? {} : { error: reason === null ? null : displayText(safe(displayText(redact(reason), { remembered: [token] })), { max: 512, remembered: [token] }) }),
        ...(code === undefined ? {} : { errorCode: code === null ? null : displayText(safe(displayText(redact(code), { remembered: [token] })), { max: 128, remembered: [token] }) })
      } };
    }
    const check = managementStatusCommand(parsed, selected.name);
    const suggest = check !== undefined && safe(check) === check;
    const failed = receipt.operation.status === "failed" || (receipt.operation.status === "completed" && receipt.deleted?.volume !== true);
    const reason = ownField(receipt.operation, "error"), code = ownField(receipt.operation, "errorCode");
    const failure = `Teardown failed for ${selected.name}${code ? ` (${code})` : ""}.${reason ? ` ${reason}` : ""}${suggest ? ` Check its status with: ${check}` : check === undefined ? ` ${PROFILE_REGISTRY_NOTE}` : ""}`;
    const line = failed ? failure : receipt.operation.status === "completed" ? `Removed ${selected.name}.`
      : `Teardown accepted for ${selected.name}; deletion is in progress. 'No deployment named ${selected.name}.' means the control plane no longer lists that name in this workspace.`;
    if (!ownField(parsed, "json") && failed) io.printError(safe(line));
    else emit(receipt, receipt.operation.status === "deleting" && (suggest || check === undefined) ? [line, check ?? PROFILE_REGISTRY_NOTE] : [line]);
    return failed ? 1 : 0;
  }
  const deployment = detail(await request(endpoint, "GET"), selected);
  const probe = health(await request(`${endpoint}/health`, "GET"));
  const failures: string[] = [];
  const operation = ownField(deployment, "deletion");
  if (operation != null) {
    failures.push(operation.status === "deleting" ? "Status check failed: deletion is in progress."
      : operation.status === "failed" ? "Status check failed: the last deletion failed."
        : "Status check failed: deletion is reported completed, but the deployment is still listed.");
  }
  if (deployment.status !== "live") failures.push(`Status check failed: the deployment is ${deployment.status}, not live.`);
  if (probe.health.status !== "ok" || probe.health.httpStatus !== 200) {
    failures.push(`Status check failed: health is ${probe.health.status} (HTTP ${probe.health.httpStatus ?? "none"}).`);
  }
  if (probe.liveRevision === null || probe.liveRevision !== deployment.liveRevision || probe.liveRevision !== deployment.revision || probe.health.revision !== probe.liveRevision) {
    failures.push(`Status check failed: revision mismatch (deployment ${deployment.revision}, detail live ${deployment.liveRevision ?? "none"}, health live ${probe.liveRevision ?? "none"}, probe ${probe.health.revision ?? "none"}).`);
  }
  emit({ deployment, ...probe }, [
    `${deployment.name}: revision ${deployment.revision} ${deployment.status}, health ${probe.health.status}`,
    `  Live revision  ${probe.liveRevision ?? "none"}`,
    `  URL             ${deploymentUrlText(deployment)}`,
    ...deploymentEndpointLines(output.value(deployment))
  ]);
  if (!ownField(parsed, "json")) failures.forEach((line) => io.printError(safe(line)));
  return failures.length === 0 ? 0 : 1;
  } catch (error) {
    if (watch && signal.aborted) return timedOut ? 124 : 130;
    throw error;
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    if (watch) {
      process.removeListener("SIGINT", interrupt);
      abortSignal?.removeEventListener("abort", interrupt);
    }
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { displayText } from "./display-cut.js";
