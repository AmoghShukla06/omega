// The wire contract between `omega deploy --control-plane` and a control plane that deploys project
// bundles (`omega-deploy/1`): one concern, types and validation only. Any control plane may implement it.
//
//   POST {base}/workspace/deployments          Authorization: Bearer <token>, Idempotency-Key, JSON body below
//     -> 200, 201 or 202 with a DeploymentView (a replay with the same key returns the same deployment)
//   GET  {base}/workspace/deployments/{id}     -> DeploymentView; polled until `live` or `failed`
//
// The bundle travels as base64 inside the JSON body. `env` values are plain settings; `secretRefs` are names
// the control plane resolves from its own secret store. A secret value never leaves this machine.

export const OMEGA_DEPLOY_PROTOCOL = "omega-deploy/1" as const;
export const DEPLOYMENTS_PATH = "/workspace/deployments" as const;
export const DEPLOYMENT_STATUSES = ["queued", "building", "deploying", "live", "failed"] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export interface DeploymentBundle {
  readonly format: "tar+gzip";
  /** sha256 (hex) of the gzip bytes in `data`. */
  readonly sha256: string;
  /** sha256 (hex) of the uncompressed tar: stable for the same tree. */
  readonly contentSha256: string;
  readonly size: number;
  /** The tar.gz, base64. */
  readonly data: string;
}

export type DeploymentCreateRequest = {
  readonly protocol: typeof OMEGA_DEPLOY_PROTOCOL;
  readonly name: string;
  readonly region?: string;
  readonly size?: string;
  readonly bundle: DeploymentBundle;
  readonly env: Readonly<Record<string, string>>;
  readonly secretRefs: readonly string[];
  /** Secret values for this deployment, by name; present only when there are some. Never part of the idempotency key. */
  readonly secrets?: Readonly<Record<string, string>>;
  readonly serve: { readonly studio: boolean };
} & (
  | { readonly kind: "project"; readonly image?: never; readonly imageCredential?: never }
  | { readonly kind: "image"; readonly image: string; readonly imageCredential?: string }
);

export interface DeploymentView extends DeploymentViewMetadata {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly status: DeploymentStatus;
  /** The served project's base URL once it is live. */
  readonly url: string | null;
  /** A link that opens Studio on this deployment, when the control plane offers one. */
  readonly studioUrl: string | null;
  /** Why it failed, or what it is doing. */
  readonly message: string | null;
  /** Absent on legacy servers, null before deletion, otherwise the last reported delete operation. */
  readonly deletion?: DeploymentDeletion | null;
  /**
   * The secret names the control plane stored from a create request's `secrets`, sorted; only on the create answer (201/202),
   * never on a replay or a status read. Names only; an entry that is not a variable name is left out.
   */
  readonly secretsStored?: readonly string[];
  /**
   * How many earlier deploy-time secret credentials the control plane is still revoking (it retries on its own); a count
   * only, on every deployment view, absent when none are pending.
   */
  readonly pendingSecretRevokes?: number;
}

/** Public delete-operation facts only; never a raw diagnostic, actor or result object. */
export interface DeploymentDeletion {
  readonly id: string;
  readonly kind: "delete";
  readonly status: "deleting" | "failed" | "completed";
  readonly idempotencyKey: string;
  readonly error?: string | null;
  readonly errorCode?: string | null;
}

export class DeployProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeployProtocolError";
  }
}

/** A deployment name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters. */
export const DEPLOYMENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
/** Whether `name` is a deployment name (the shape of DEPLOYMENT_NAME_PATTERN), checked with a literal pattern. */
export function isDeploymentName(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,39}$/.test(name);
}
/** A local environment selector, with the shape used by deployment run-event stamps. */
export function isDeploymentEnvironment(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(name);
}

/** An environment variable name. */
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * ENV_NAME_PATTERN's rule (or, with `upperOnly`, upper-case letters, digits and _) up to `maxLength`, read by character
 * code: it calls no RegExp method, which code in the process could replace to choose the answer (no-proto-reads
 * regexp-decision, R57-1). Used where the answer decides a secret's name.
 */
export function isVariableName(
  name: string,
  upperOnly = false,
  maxLength = Number.POSITIVE_INFINITY,
): boolean {
  if (name.length === 0 || name.length > maxLength) return false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    const upper = code >= 65 && code <= 90,
      lower = code >= 97 && code <= 122,
      digit = code >= 48 && code <= 57;
    if (!(upper || code === 95 || (!upperOnly && lower) || (index > 0 && digit))) return false;
  }
  return true;
}
/** Variables a deployment sets itself (the server token, the deployment stamp, the platform and revision control digests): never a setting or a secret. */
export const RESERVED_ENV_NAMES: readonly string[] = [
  "OMEGA_SERVE_TOKEN",
  "OMEGA_DEPLOY_NAME",
  "OMEGA_DEPLOY_REVISION",
  "OMEGA_DEPLOY_PUBLIC_ORIGIN",
  "OMEGA_RUN_EVENTS_URL",
  "OMEGA_RUN_EVENTS_KEY_ID",
  "OMEGA_RUN_EVENTS_SECRET_FILE",
  "OMEGA_RUN_EVENTS_SECRET",
  "OMEGA_PLATFORM_CREDENTIAL_DIGEST",
  "OMEGA_REVISION_CONTROL_DIGEST",
];

/**
 * Names the host reads its own configuration from: the platform's proxy names in any case, every OMEGA_BRIDGE_* name (the child uid and gid, the
 * Postgres provisioning paths and the platform marker) and the layout child-identity marker. A project cannot set them as a setting, a secret
 * or an image ENV line, so a tenant image cannot carry host configuration into serve's environment. @omega/sdk copies this file as a leaf
 * with no package imports, so the rule stays here; host-reserved-env-agreement.test.ts holds it equal to @omega/studio-adapter-bridge's
 * isBridgeHostReservedEnvName and its BRIDGE_HOST_RESERVED_ENV_NAMES.
 */
const HOST_CONFIGURATION_PROXY_NAMES: readonly string[] = [
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "all_proxy",
];
function isHostConfigurationName(name: string): boolean {
  return (
    HOST_CONFIGURATION_PROXY_NAMES.includes(name.toLowerCase()) ||
    name.startsWith("OMEGA_BRIDGE_") ||
    name === "OMEGA_LAYOUT_H_CHILD_IDENTITY"
  );
}

/** The reason a setting or secret name cannot be used, or undefined when it can. */
export function deployEnvNameProblem(name: string): string | undefined {
  if (!ENV_NAME_PATTERN.test(name))
    return `${JSON.stringify(name)} is not an environment variable name.`;
  if (RESERVED_ENV_NAMES.includes(name) || isHostConfigurationName(name))
    return `${name} is set by the deployment itself; it cannot be a setting or a secret.`;
  return undefined;
}

export function parseDeploymentView(value: unknown): DeploymentView {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new DeployProtocolError("The control plane did not answer with a deployment object.");
  const body = value as Record<string, unknown>;
  const text = (field: string): string => {
    const item = ownValue(body, field);
    if (typeof item !== "string" || item === "")
      throw new DeployProtocolError(`The control plane's deployment has no ${field}.`);
    return item;
  };
  const optional = (field: string): string | null => {
    const item = ownValue(body, field);
    if (item === undefined || item === null) return null;
    if (typeof item !== "string")
      throw new DeployProtocolError(`The control plane's deployment ${field} is not a string.`);
    return item;
  };
  const status = text("status");
  if (!(DEPLOYMENT_STATUSES as readonly string[]).includes(status)) {
    throw new DeployProtocolError(
      `The control plane answered status ${JSON.stringify(status)}; ${OMEGA_DEPLOY_PROTOCOL} has ${DEPLOYMENT_STATUSES.join(", ")}.`,
    );
  }
  const revision = ownValue(body, "revision");
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
    throw new DeployProtocolError("The control plane's deployment has no revision.");
  const id = text("id");
  if (id === "." || id === "..")
    throw new DeployProtocolError("The control plane's deployment id is not a usable id.");
  const deletion = ownValue(body, "deletion");
  return {
    id,
    name: text("name"),
    revision,
    status: status as DeploymentStatus,
    url: optional("url"),
    studioUrl: optional("studioUrl"),
    message: optional("message"),
    ...deploymentViewMetadata(body),
    ...(deletion === undefined
      ? {}
      : { deletion: deletion === null ? null : deploymentDeletion(deletion) }),
    ...secretsStoredField(ownValue(body, "secretsStored")),
    ...pendingSecretRevokesField(ownValue(body, "pendingSecretRevokes")),
  };
}

/** The view's count of earlier secrets pending revocation: a whole number of at least one, else left out. */
function pendingSecretRevokesField(value: unknown): { pendingSecretRevokes?: number } {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? { pendingSecretRevokes: value }
    : {};
}

/** The create answer's stored secret names: variable names only, at most 64; absent when the answer has no list. */
function secretsStoredField(value: unknown): { secretsStored?: readonly string[] } {
  if (!Array.isArray(value)) return {};
  const names = value
    .filter((name): name is string => typeof name === "string" && isVariableName(name))
    .filter((_, index) => index < 64);
  return { secretsStored: [...new Set(names)].sort() };
}

function deploymentDeletion(value: unknown): DeploymentDeletion {
  const invalid = () =>
    new DeployProtocolError("The control plane returned invalid deployment deletion metadata.");
  const item = plainObject(value);
  if (item === undefined) throw invalid();
  const id = ownValue(item, "id"),
    kind = ownValue(item, "kind"),
    status = ownValue(item, "status");
  const idempotencyKey = ownValue(item, "idempotencyKey");
  const error = ownValue(item, "error"),
    errorCode = ownValue(item, "errorCode");
  if (
    typeof id !== "string" ||
    id === "" ||
    kind !== "delete" ||
    (status !== "deleting" && status !== "failed" && status !== "completed") ||
    typeof idempotencyKey !== "string" ||
    idempotencyKey === "" ||
    (error !== undefined && error !== null && typeof error !== "string") ||
    (errorCode !== undefined && errorCode !== null && typeof errorCode !== "string")
  )
    throw invalid();
  // Reject unknown/malformed operation state rather than treating it as no deletion and hence healthy.
  return {
    id,
    kind,
    status,
    idempotencyKey,
    ...(error === undefined ? {} : { error }),
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

/** Who can reach a deployment's `url`, as a control plane reports it; `unknown` for a value this client does not know. */
export type DeploymentUrlReach = "deployment-host" | "network" | "unknown";
/** Whether the deployment's traces reach its Observe project now; `unknown` for a value this client does not know. */
export type DeploymentObserveLink = "linked" | "pending" | "failing" | "off" | "unknown";

/** Where a deployment's traces land. Each field is null when the control plane sent none (or one of the wrong type). */
export interface DeploymentObserve {
  readonly projectName: string | null;
  readonly captureContent: boolean | null;
  readonly projectId: string | null;
  /** Only `linked` means traces are forwarded to `projectId`. */
  readonly link: DeploymentObserveLink;
  readonly linkError: { readonly code: string; readonly message: string } | null;
  readonly alertsDeferred: { readonly reason: string } | null;
}

/**
 * Optional display metadata a control plane may add to a view (Omega EE does): absent unless it sends the field, so a
 * view without it reads as before. It never fails a deploy: an unrecognized value reads as `unknown`, a malformed one as
 * null, and only own properties of the answer are read.
 */
export interface DeploymentViewMetadata {
  /** Who can reach `url`: `deployment-host` (only from the machine it runs on), `network`, or null while nothing is live. */
  readonly urlReach?: DeploymentUrlReach | null;
  /** The control plane's note about `urlReach` (for example why there is no public URL), to show as it is. */
  readonly urlNote?: string | null;
  /** Where its traces land; null when the control plane has no Observe relay. */
  readonly observe?: DeploymentObserve | null;
}

const URL_REACHES: readonly string[] = ["deployment-host", "network"];
const OBSERVE_LINKS: readonly string[] = ["linked", "pending", "failing", "off"];

function ownValue(value: object, field: string): unknown {
  return Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined;
}

function plainObject(value: unknown): object | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function deploymentViewMetadata(body: object): DeploymentViewMetadata {
  const reach = ownValue(body, "urlReach");
  const note = ownValue(body, "urlNote");
  const observe = ownValue(body, "observe");
  return {
    ...(reach === undefined ? {} : { urlReach: urlReachOf(reach) }),
    ...(note === undefined ? {} : { urlNote: textOrNull(note) }),
    ...(observe === undefined
      ? {}
      : { observe: observe === null ? null : observeMetadata(plainObject(observe) ?? {}) }),
  };
}

function urlReachOf(value: unknown): DeploymentUrlReach | null {
  if (value === null) return null;
  return typeof value === "string" && URL_REACHES.includes(value)
    ? (value as DeploymentUrlReach)
    : "unknown";
}

function observeMetadata(value: object): DeploymentObserve {
  const link = ownValue(value, "link");
  const captureContent = ownValue(value, "captureContent");
  const error = plainObject(ownValue(value, "linkError"));
  const code = error === undefined ? undefined : ownValue(error, "code");
  const message = error === undefined ? undefined : ownValue(error, "message");
  const deferred = plainObject(ownValue(value, "alertsDeferred"));
  const reason = deferred === undefined ? undefined : ownValue(deferred, "reason");
  return {
    projectName: textOrNull(ownValue(value, "projectName")),
    captureContent: typeof captureContent === "boolean" ? captureContent : null,
    projectId: textOrNull(ownValue(value, "projectId")),
    link:
      typeof link === "string" && OBSERVE_LINKS.includes(link)
        ? (link as DeploymentObserveLink)
        : "unknown",
    linkError: typeof code === "string" && typeof message === "string" ? { code, message } : null,
    alertsDeferred: typeof reason === "string" ? { reason } : null,
  };
}

/**
 * The control plane's base URL: https, or plain http only to this machine (a local control plane). No
 * credentials, query or fragment; a path prefix is kept.
 */
export function controlPlaneBase(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DeployProtocolError(`--control-plane ${JSON.stringify(value)} is not a URL.`);
  }
  // Loopback is localhost, [::1] or a dotted-quad 127 address; the URL parser has already lowercased the name and
  // normalized short IPv4 forms such as 127.1.
  const loopback =
    ["localhost", "[::1]"].includes(url.hostname) ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new DeployProtocolError(
      `--control-plane must use https (plain http only to this machine), got ${url.origin}.`,
    );
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new DeployProtocolError(
      "--control-plane takes a base URL without credentials, query or fragment.",
    );
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}
