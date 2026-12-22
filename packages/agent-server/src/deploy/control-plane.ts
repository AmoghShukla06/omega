// Deploying a bundle through a control plane (`omega deploy --control-plane`): one concern. POST the
// bundle to {base}/workspace/deployments with the token and an Idempotency-Key derived from what is
// deployed (a retried deploy of the same thing creates nothing new), then poll the deployment until it is
// `live` or `failed`, reporting each status change. Secrets travel as names (secretRefs), or by value in the create
// request's top-level `secrets` when the caller hands some (never part of the Idempotency-Key, never read back).

import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { canonicalJson, envProxyFetch } from "@omega/core/leaf-utilities";
import { isPinnedBridgeImage } from "@omega/studio-protocol";
import type { ProjectBundle } from "./bundle.js";
import {
  controlPlaneBase,
  deployEnvNameProblem,
  DEPLOYMENT_NAME_PATTERN,
  DEPLOYMENTS_PATH,
  DeployProtocolError,
  isVariableName,
  OMEGA_DEPLOY_PROTOCOL,
  parseDeploymentView,
  type DeploymentCreateRequest,
  type DeploymentView,
} from "./protocol.js";
import { referralEndpoint, referralRegion } from "./region.js";

export type DeployFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface ControlPlaneDeployOptions {
  readonly baseUrl: string;
  readonly region?: string;
  /** Resource size class (`small`, `medium`, `large`, `gpu-t4`, `gpu-l4`, `gpu-a10g`, `gpu-a100`). */
  readonly size?: string;
  /** Opt-in decoder for bounded HTTP 400 bodies; its returned message must be safe for the caller to display. */
  readonly refusalMessage?: (body: unknown) => string | undefined;
  readonly token: string;
  readonly name: string;
  readonly bundle: ProjectBundle;
  readonly image?: string;
  /** Stored registry credential name, never its value. */
  readonly imageCredential?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly secretRefs?: readonly string[];
  /** Secret values sent in the create request's top-level `secrets` (only when nonempty). */
  readonly secrets?: Readonly<Record<string, string>>;
  readonly studio?: boolean;
  /** Total time for creation and waiting for `live` or `failed` (default 10 minutes). */
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly fetch?: DeployFetch;
  /** Consume a nonempty create-only credential and raw deployment id before strict view parsing or polling.
   * The id is undefined for malformed replies. Awaited so persistence failures stop the deploy. Never included in views. */
  readonly onAccessToken?: (token: string, id?: string) => void | Promise<void>;
  /** Told about the deployment each time its status changes. */
  readonly onStatus?: (view: DeploymentView) => void;
}

export class ControlPlaneError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly deployment?: DeploymentView,
    readonly timedOut = false,
  ) {
    super(message);
    this.name = "ControlPlaneError";
  }
}

const TERMINAL = new Set(["live", "failed"]);

/** What a `wrong_region` refusal of a create or a poll said, as far as it is safe to show. */
export interface RegionReferral {
  readonly action: "deploy" | "status";
  /** The requested region, when it is a region name. */
  readonly requestedRegion: string | null;
  /** The endpoint said to serve it, when `referralEndpoint` accepts it. */
  readonly endpoint: string | null;
  /** Whether the caller's `refusalMessage` decoder wrote the error's message. */
  readonly decoded: boolean;
}

// Kept beside the error rather than on it, so the errors deployToControlPlane throws look as they did.
const referrals = new WeakMap<ControlPlaneError, RegionReferral>();

/** A typed size refusal returned by the control plane during deploy creation. */
export interface DeploymentSizeRefusal {
  readonly code: "gpu_unsupported" | "size_exceeds_pool" | "sizes_off";
  readonly size?: string;
}

const sizeRefusals = new WeakMap<ControlPlaneError, DeploymentSizeRefusal>();
const VALID_DEPLOY_SIZES: readonly string[] = [
  "small",
  "medium",
  "large",
  "gpu-t4",
  "gpu-l4",
  "gpu-a10g",
  "gpu-a100",
];

/** The `wrong_region` facts recorded for an error deployToControlPlane threw, if it was one. */
export function regionReferral(error: unknown): RegionReferral | undefined {
  return error instanceof ControlPlaneError ? referrals.get(error) : undefined;
}

/** The typed size refusal recorded for an error deployToControlPlane threw, if it was one. */
export function deploySizeRefusal(error: unknown): DeploymentSizeRefusal | undefined {
  return error instanceof ControlPlaneError ? sizeRefusals.get(error) : undefined;
}

export function deploymentRequest(
  options: Pick<
    ControlPlaneDeployOptions,
    | "name"
    | "bundle"
    | "env"
    | "secretRefs"
    | "secrets"
    | "studio"
    | "image"
    | "imageCredential"
    | "region"
    | "size"
  >,
): DeploymentCreateRequest {
  const image = Object.hasOwn(options, "image") ? options.image : undefined;
  const imageCredential = Object.hasOwn(options, "imageCredential")
    ? options.imageCredential
    : undefined;
  if (imageCredential !== undefined && image === undefined)
    throw new DeployProtocolError("imageCredential requires an image-source deployment.");
  if (image !== undefined && !isPinnedBridgeImage(image)) {
    throw new DeployProtocolError(
      "image must be pinned by @sha256:<64 lowercase hex digest>. Tags are refused because they can move.",
    );
  }
  if (!DEPLOYMENT_NAME_PATTERN.test(options.name))
    throw new DeployProtocolError(
      `Deployment name ${JSON.stringify(options.name)} must match ${DEPLOYMENT_NAME_PATTERN}.`,
    );
  const secrets = Object.hasOwn(options, "secrets") ? options.secrets : undefined;
  const secretNames = Object.keys(secrets ?? {});
  for (const name of [
    ...Object.keys(options.env ?? {}),
    ...(options.secretRefs ?? []),
    ...secretNames,
  ]) {
    const problem = deployEnvNameProblem(name);
    if (problem !== undefined) throw new DeployProtocolError(problem);
  }
  // One name, one kind; and a bounded number of secret names. Only names are ever put in these messages.
  const settingNames = new Set(Object.keys(options.env ?? {}));
  const clash = secretNames.find((name) => settingNames.has(name));
  if (clash !== undefined)
    throw new DeployProtocolError(
      `${clash} is both a setting (env) and a secret; a name is one kind.`,
    );
  if (new Set([...secretNames, ...(options.secretRefs ?? [])]).size > MAX_SECRET_NAMES) {
    throw new DeployProtocolError(
      `A deployment takes at most ${MAX_SECRET_NAMES} secrets (values and references together).`,
    );
  }
  // The control plane's own rules for a secret it injects (its deploy-secrets wire doc), checked here so nothing is sent
  // that it would refuse. Every message names the key only; no value is ever put in one.
  let totalBytes = 0;
  for (const name of secretNames) {
    // A secret the control plane injects: an upper-case environment name of at most 128 characters, read by character code.
    if (
      !isVariableName(name, true, 128) ||
      SECRET_NAMES_REFUSED.includes(name) ||
      SECRET_NAME_PREFIXES_REFUSED.some((prefix) => name.startsWith(prefix))
    ) {
      throw new DeployProtocolError(
        `Secret ${name} cannot be sent to a control plane: a secret name is upper-case letters, digits and _ (at most 128), and not one that makes the deployment load other code (such as PATH, NODE_OPTIONS or an OMEGA_, LD_ or DYLD_ name).`,
      );
    }
    const value = secrets![name];
    if (typeof value !== "string")
      throw new DeployProtocolError(`The value of secret ${name} must be a string.`);
    if (value === "")
      throw new DeployProtocolError(
        `The value of secret ${name} is empty; a control plane takes no empty secret.`,
      );
    if (value.includes("\u0000"))
      throw new DeployProtocolError(`The value of secret ${name} holds a NUL character.`);
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > MAX_SECRET_VALUE_BYTES)
      throw new DeployProtocolError(
        `The value of secret ${name} is larger than ${MAX_SECRET_VALUE_BYTES} bytes.`,
      );
    totalBytes += bytes;
  }
  if (totalBytes > MAX_SECRET_TOTAL_BYTES)
    throw new DeployProtocolError(
      `The secrets' values are larger than ${MAX_SECRET_TOTAL_BYTES} bytes together.`,
    );
  // A credential is named, never given by value: a refused name is never echoed (a pasted value would leak into the error).
  if (
    imageCredential !== undefined &&
    (typeof imageCredential !== "string" || deployEnvNameProblem(imageCredential) !== undefined)
  ) {
    throw new DeployProtocolError(
      "imageCredential must name a registry credential (letters, digits and underscores, not a reserved Omega name), never its value.",
    );
  }
  const size = Object.hasOwn(options, "size") ? options.size : undefined;
  if (size !== undefined && !VALID_DEPLOY_SIZES.includes(size)) {
    throw new DeployProtocolError(
      `Deployment size must be one of ${VALID_DEPLOY_SIZES.join(", ")}.`,
    );
  }
  return {
    protocol: OMEGA_DEPLOY_PROTOCOL,
    name: options.name,
    ...(Object.hasOwn(options, "region") && options.region !== undefined
      ? { region: options.region }
      : {}),
    ...(size === undefined ? {} : { size }),
    ...(image === undefined
      ? { kind: "project" as const }
      : {
          kind: "image" as const,
          image,
          ...(imageCredential === undefined ? {} : { imageCredential }),
        }),
    bundle: {
      format: "tar+gzip",
      sha256: options.bundle.sha256,
      contentSha256: options.bundle.contentSha256,
      size: options.bundle.archive.length,
      data: options.bundle.archive.toString("base64"),
    },
    // A deployment with studio explicitly false states it in the environment, never as a --no-studio argument (an older runtime refuses that flag).
    env: {
      ...(options.env ?? {}),
      ...(options.studio === false ? { OMEGA_SERVE_NO_STUDIO: "1" } : {}),
    },
    secretRefs: [...new Set(options.secretRefs ?? [])].sort(),
    ...(secretNames.length === 0 ? {} : { secrets: { ...secrets } }),
    serve: { studio: options.studio === true },
  };
}

/** Names in `secrets` and `secretRefs` together. */
const MAX_SECRET_NAMES = 64;
/**
 * Names a control plane never injects as a secret: each makes a process in the deployment load or run other code, or
 * is part of the process's own environment. The same list as fixtures/deploy-secret-names-refused.v1.json, which the
 * control plane's own refusal reads too.
 */
export const SECRET_NAMES_REFUSED: readonly string[] = [
  "BASH_ENV",
  "CDPATH",
  "ENV",
  "HOME",
  "IFS",
  "JAVA_TOOL_OPTIONS",
  "LANG",
  "NODE_OPTIONS",
  "NODE_PATH",
  "OLDPWD",
  "PATH",
  "PERL5LIB",
  "PERL5OPT",
  "PS4",
  "PWD",
  "PYTHONHOME",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYLIB",
  "RUBYOPT",
  "SHELL",
  "SHLVL",
  "SYSTEMROOT",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "WINDIR",
  "_JAVA_OPTIONS",
];
export const SECRET_NAME_PREFIXES_REFUSED: readonly string[] = ["OMEGA_", "LD_", "DYLD_"];
const MAX_SECRET_VALUE_BYTES = 16_384;
const MAX_SECRET_TOTAL_BYTES = 262_144;

/**
 * The key a retry of the same deploy reuses: the name, the bundle's content, the env, the secret names and whether it serves Studio.
 * A request with `secrets` never derives any byte of the key from their values or names: it adds a nonce instead (a random one
 * unless the caller passes the one its retries share). Without `secrets` the key is what it always was and the nonce is unused.
 */
export function deploymentIdempotencyKey(request: DeploymentCreateRequest, nonce?: string): string {
  const withSecrets =
    Object.hasOwn(request, "secrets") &&
    request.secrets !== undefined &&
    Object.keys(request.secrets).length > 0;
  // This schema has only the studio serve key; canonical encoding keeps its bytes without inherited toJSON hooks.
  const material = canonicalJson([
    request.name,
    request.bundle.contentSha256,
    Object.entries(request.env).sort(),
    request.secretRefs,
    request.serve,
    ...(request.kind === "image"
      ? [
          request.image,
          ...(Object.hasOwn(request, "imageCredential") && request.imageCredential !== undefined
            ? [request.imageCredential]
            : []),
        ]
      : []),
    ...(Object.hasOwn(request, "region") && request.region !== undefined
      ? [{ region: request.region }]
      : []),
    ...(Object.hasOwn(request, "size") && request.size !== undefined
      ? [{ size: request.size }]
      : []),
    ...(withSecrets ? [{ secretsNonce: nonce ?? randomUUID() }] : []),
  ]);
  return `omega-deploy-${createHash("sha256").update(material).digest("hex").slice(0, 40)}`;
}

/** setTimeout runs a longer delay after 1 ms, so the deadline timer re-arms in steps of at most this. */
const MAX_TIMER_MS = 2_147_483_647;

export async function deployToControlPlane(
  options: ControlPlaneDeployOptions,
): Promise<DeploymentView> {
  const base = controlPlaneBase(options.baseUrl);
  const doFetch = options.fetch ?? ((input, init) => envProxyFetch(input, init));
  const request = deploymentRequest(options);
  // One nonce per call: this call's requests share a key, another call's never do (the key holds nothing derived from a secret).
  const nonce = randomUUID();
  const headers = { authorization: `Bearer ${options.token}`, accept: "application/json" };
  const timeoutMs = options.timeoutMs ?? 600_000;
  // Between polls, the deadline keeps its wall-clock check. Stalled requests and body reads are cut off
  // on the monotonic clock instead: a wall-clock jump never aborts a reply that is still arriving.
  const deadline = Date.now() + timeoutMs;
  const started = performance.now();
  const controller = new AbortController(),
    signal = controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expireAtDeadline = () => {
    const left = timeoutMs - (performance.now() - started);
    if (!(left > 0)) controller.abort();
    else timer = setTimeout(expireAtDeadline, Math.min(Math.ceil(left), MAX_TIMER_MS));
  };
  let view: DeploymentView | undefined;
  try {
    expireAtDeadline();
    signal.throwIfAborted();
    view = await call(
      doFetch,
      `${base.href.replace(/\/+$/, "")}${DEPLOYMENTS_PATH}`,
      {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          "idempotency-key": deploymentIdempotencyKey(request, nonce),
        },
        body: JSON.stringify(request),
      },
      signal,
      options.token,
      options.onAccessToken,
      options.refusalMessage,
      request,
    );
    // Only the create answer names the secrets it stored; status reads do not, so carry the list to the result.
    const stored = view.secretsStored;
    options.onStatus?.(view);
    const statusUrl = `${base.href.replace(/\/+$/, "")}${DEPLOYMENTS_PATH}/${encodeURIComponent(view.id)}${Object.hasOwn(options, "region") && options.region !== undefined ? `?region=${encodeURIComponent(options.region)}` : ""}`;
    while (!TERMINAL.has(view.status)) {
      if (Date.now() > deadline)
        throw new ControlPlaneError(
          `Deployment ${view.id} is still ${view.status} after the timeout.`,
          undefined,
          view,
          true,
        );
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await untilAborted(
          new Promise<void>((resolve) => {
            pollTimer = setTimeout(resolve, Math.min(options.pollMs ?? 1_000, MAX_TIMER_MS));
          }),
          signal,
        );
      } finally {
        clearTimeout(pollTimer);
      }
      const next = await call(
        doFetch,
        statusUrl,
        { method: "GET", headers },
        signal,
        options.token,
        undefined,
        options.refusalMessage,
      );
      const previous = view;
      view = next;
      if (next.status !== previous.status || next.revision !== previous.revision)
        options.onStatus?.(next);
    }
    if (view.status === "failed")
      throw new ControlPlaneError(
        `Deployment ${view.id} revision ${view.revision} failed${view.message === null ? "" : `: ${view.message}`}`,
        undefined,
        view,
      );
    return stored === undefined ? view : { ...view, secretsStored: stored };
  } catch (error) {
    // A received 400 is authoritative even when its optional diagnostics race the deadline.
    if (error instanceof ControlPlaneError && own(error, "status") === 400) throw error;
    if (signal.aborted) {
      const message =
        view === undefined
          ? "The control plane did not confirm deployment before the timeout."
          : `Deployment ${view.id} was last reported as ${view.status} before the timeout.`;
      throw new ControlPlaneError(
        `${message} Check deployment status before retrying.`,
        undefined,
        view,
        true,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** A wrong_region refusal's facts, read from the error object's own fields only. */
function wrongRegion(
  body: unknown,
  token: string,
): Pick<RegionReferral, "requestedRegion" | "endpoint"> | undefined {
  const error = own(body, "error");
  if (own(error, "code") !== "wrong_region") return undefined;
  const detail = own(error, "detail"),
    requested = own(detail, "requestedRegion");
  return {
    requestedRegion: referralRegion(requested, token),
    endpoint: referralEndpoint(own(detail, "endpoint"), token),
  };
}

/** An own property of a plain object only: a value a polluted Object.prototype holds never answers. */
function own(holder: unknown, field: string): unknown {
  return holder !== null &&
    typeof holder === "object" &&
    !Array.isArray(holder) &&
    Object.hasOwn(holder, field)
    ? (holder as Record<string, unknown>)[field]
    : undefined;
}

/** Also bound custom transports and streams that do not honor the request signal. */
function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function call(
  doFetch: DeployFetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  token: string,
  onAccessToken?: ControlPlaneDeployOptions["onAccessToken"],
  refusalMessage?: ControlPlaneDeployOptions["refusalMessage"],
  request?: DeploymentCreateRequest,
): Promise<DeploymentView> {
  signal.throwIfAborted();
  let response: Response;
  const action = init.method === "POST" ? "deploy" : "status";
  const unanswered = () =>
    new ControlPlaneError(
      `The control plane at ${new URL(url).origin} did not answer the ${action} request (network error, redirect or timeout).`,
    );
  try {
    response = await untilAborted(
      doFetch(url, { ...init, signal }).then((reply) => {
        if (signal.aborted) {
          void reply.body?.cancel().catch(() => undefined);
          signal.throwIfAborted();
        }
        return reply;
      }),
      signal,
    );
  } catch {
    throw unanswered();
  }
  if (!response.ok) {
    // Refusal bodies and transport exceptions can carry private diagnostics or echoed credentials. Only a 400's bounded
    // body is read: for Core's fixed text for coded image refusals, the caller's opt-in decoder and a wrong_region
    // referral's checked facts. Otherwise the message is a fixed category.
    let refusal: unknown,
      read = false,
      message: string | undefined;
    if (response.status === 400) {
      // Every refusal body read is bounded (1 s, 16 KiB): a received 400 never waits on a stalled or oversized body.
      const image = request !== undefined && request.kind === "image" ? request : undefined;
      const refusalController = new AbortController();
      const refusalTimer = setTimeout(() => refusalController.abort(), 1_000);
      try {
        refusal = await deploymentJson(
          response,
          AbortSignal.any([signal, refusalController.signal]),
          unanswered,
          16_384,
        );
        read = true;
      } catch {
        /* A malformed, oversized, late or unread body adds nothing; the received refusal stands. */
      } finally {
        clearTimeout(refusalTimer);
      }
      const errorCode = read ? own(own(refusal, "error"), "code") : undefined;
      const requestedSize =
        request !== undefined && Object.hasOwn(request, "size") && typeof request.size === "string"
          ? request.size
          : undefined;
      if (errorCode === "gpu_unsupported") {
        const sizeLabel =
          requestedSize === undefined ? "The requested GPU size" : `Size ${requestedSize}`;
        const error = new ControlPlaneError(
          `The control plane refused the ${action} (400, gpu_unsupported): ${sizeLabel} requires GPU capacity that this host does not provide; GPU deployments never fall back to CPU. Run omega deploy sizes to inspect available sizes.`,
          response.status,
        );
        sizeRefusals.set(error, {
          code: "gpu_unsupported",
          ...(requestedSize === undefined ? {} : { size: requestedSize }),
        });
        throw error;
      }
      if (errorCode === "size_exceeds_pool") {
        const sizeLabel =
          requestedSize === undefined ? "The requested size" : `Size ${requestedSize}`;
        const error = new ControlPlaneError(
          `The control plane refused the ${action} (400, size_exceeds_pool): ${sizeLabel} needs more CPU or memory than this control plane's pool has; see omega deploy sizes.`,
          response.status,
        );
        sizeRefusals.set(error, {
          code: "size_exceeds_pool",
          ...(requestedSize === undefined ? {} : { size: requestedSize }),
        });
        throw error;
      }
      const code = image !== undefined ? errorCode : undefined;
      const fixed =
        code === "image_ref_not_pinned"
          ? "image must be pinned by @sha256:<64 lowercase hex digest>. Tags are refused because they can move."
          : code === "unknown_registry_credential" &&
              image !== undefined &&
              Object.hasOwn(image, "imageCredential") &&
              image.imageCredential !== undefined
            ? `No registry credential named ${image.imageCredential} is configured on this control plane.`
            : undefined;
      if (fixed !== undefined)
        throw new ControlPlaneError(
          `The control plane refused the ${action} (400, ${code}): ${fixed}`,
          response.status,
        );
      if (read && refusalMessage !== undefined) {
        try {
          message = refusalMessage(refusal);
        } catch {
          /* Keep the fixed refusal. */
        }
      }
    } else void response.body?.cancel().catch(() => undefined);
    const why =
      action === "status" ? ": status unavailable" : response.status === 401 ? ": bad token" : "";
    const hint =
      response.status === 401 || response.status === 403 ? " Check the token in --token-file." : "";
    const error = new ControlPlaneError(
      message ?? `The control plane refused the ${action} (${response.status})${why}.${hint}`,
      response.status,
    );
    const facts = read ? wrongRegion(refusal, token) : undefined;
    if (facts !== undefined)
      referrals.set(error, { action, ...facts, decoded: message !== undefined });
    throw error;
  }
  const body = await deploymentJson(response, signal, unanswered);
  signal.throwIfAborted();
  // Consume the create credential before validating fields that may evolve independently of it.
  // GETs have no consumer, so they can never replace a create-only token.
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    const raw = body as Record<string, unknown>;
    const accessToken = raw.accessToken;
    if (typeof accessToken === "string" && accessToken.trim() !== "") {
      await untilAborted(
        Promise.resolve(
          onAccessToken?.(accessToken, typeof raw.id === "string" ? raw.id : undefined),
        ),
        signal,
      );
    }
  }
  signal.throwIfAborted();
  return parseDeploymentView(body);
}

/**
 * Bound response allocation before JSON parsing, including optional coded 400 diagnostics. For successful responses,
 * an aborted read leaves the request unanswered, not invalid: a transport's per-request timeout
 * (DeploymentClient's AbortSignal.timeout) also covers the body. That signal is added inside the transport, below
 * call(), so the read's failure is what shows it. A read the deploy's own deadline (`signal`) cuts off fails the same
 * way, and deployToControlPlane then reports the deadline instead.
 */
async function deploymentJson(
  response: Response,
  signal: AbortSignal,
  unanswered: () => ControlPlaneError,
  maxBytes = 1_048_576,
): Promise<unknown> {
  const invalid = () =>
    new DeployProtocolError("The control plane returned an invalid deployment response.");
  if (response.body === null) throw invalid();
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let bytes = 0,
    body = "";
  try {
    while (true) {
      const chunk = await untilAborted(reader.read(), signal);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw invalid();
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode()) as unknown;
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw abortedRead(error) ? unanswered() : invalid();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Whether a body read failed because its request's signal fired. fetch fails the body with the signal's reason: an
 * AbortError, or a TimeoutError when the signal is AbortSignal.timeout.
 */
function abortedRead(error: unknown): boolean {
  const name: unknown =
    typeof error === "object" && error !== null
      ? (error as { readonly name?: unknown }).name
      : undefined;
  return name === "AbortError" || name === "TimeoutError";
}
