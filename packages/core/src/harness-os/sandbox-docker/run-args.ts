/**
 * @module harness-os/sandbox-docker/run-args
 *
 * Pure builders for the container runtime invocation: the hardened `run` argv, the
 * env-allowlist projection into `--env` flags, the scrubbed CLI environment, and
 * the isolation summary recorded in evidence. No process is spawned here, so these
 * are cheap to unit-test and are the security-sensitive surface to review.
 */
import {
  CONTAINER_WORKSPACE_MOUNT,
  type ContainerIsolationSummary,
  type ContainerNetworkMode,
  type SandboxExecInput
} from "./types.js"; import { types as utilTypes } from "node:util";
import type { ValidatedSensitiveEnvironment } from "../sandbox/sensitive-environment.js";
import { validateAppArmorProfile, validateSeccompProfile } from "./seccomp.js";
import { containerRuntimeFromExecutable, containerVolumeMount } from "../../container-runtime.js";

/** Host env keys forwarded to the CLI process itself so the runtime can find its socket/config. */
const MINIMAL_CLI_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_API_VERSION"
] as const;

/** The sandbox's own engine: a Docker context, or a local socket. Either replaces the host's Docker client settings. */
const ENGINE_CONTEXT_ENV = "OMEGA_CONTAINER_SANDBOX_DOCKER_CONTEXT";
const ENGINE_HOST_ENV = "OMEGA_CONTAINER_SANDBOX_DOCKER_HOST";
/** Host settings that would point the CLI at, or authenticate it to, another engine (a deploy host's privileged one). */
const HOST_ENGINE_KEYS: ReadonlySet<string> = new Set(["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_API_VERSION"]);

/**
 * The engine set for container sandboxes alone, or undefined to keep using the host's Docker client settings.
 * A remote engine is named by a Docker context (it carries its own TLS material); a host value must be a unix:// socket.
 */
export function containerSandboxEngine(): { readonly key: "DOCKER_CONTEXT" | "DOCKER_HOST"; readonly value: string } | undefined {
  const context = hostVariable(ENGINE_CONTEXT_ENV)?.trim() || undefined;
  const host = hostVariable(ENGINE_HOST_ENV)?.trim() || undefined;
  if (context !== undefined && host !== undefined) {
    throw new ContainerSandboxError("invalid_config", `Set one of ${ENGINE_CONTEXT_ENV} or ${ENGINE_HOST_ENV}, not both.`);
  }
  if (context !== undefined) return { key: "DOCKER_CONTEXT", value: context };
  if (host === undefined) return undefined;
  if (!/^unix:\/\/\/\S+$/u.test(host)) {
    throw new ContainerSandboxError("invalid_config", `${ENGINE_HOST_ENV} must be a unix:// socket; name a remote engine with a Docker context in ${ENGINE_CONTEXT_ENV}.`);
  }
  return { key: "DOCKER_HOST", value: host };
}

/** A fully-resolved isolation policy (config defaults applied), consumed by {@link buildRunArgs}. */
export interface ResolvedContainerPolicy {
  /** The container CLI to run, such as `docker` or `podman`. */
  readonly binaryPath: string;
  /** Selected Docker-compatible runtime, used for Podman bind compatibility. */
  readonly runtime?: "docker" | "podman";
  /** The image the container starts from. */
  readonly image: string;
  /** The container's network mode (`--network`). */
  readonly network: ContainerNetworkMode;
  /** The memory limit (`--memory`, also used as `--memory-swap` so the container cannot swap past it). */
  readonly memory: string;
  /** The CPU limit (`--cpus`). */
  readonly cpus: string;
  /** The most processes the container may run (`--pids-limit`). */
  readonly pidsLimit: number;
  /** Mounts the root filesystem read-only, with a writable `/tmp` tmpfs (`--read-only`). */
  readonly readOnlyRootfs: boolean;
  /** The size of the `/tmp` tmpfs when the root filesystem is read-only. */
  readonly tmpfsSize: string;
  /** Drops every Linux capability (`--cap-drop ALL`). */
  readonly capDropAll: boolean;
  /** Stops processes from gaining privileges (`--security-opt no-new-privileges`). */
  readonly noNewPrivileges: boolean;
  /** Explicit `--security-opt seccomp=<profile>` path or `"default"`. `"unconfined"` is refused. */
  readonly seccompProfile?: string;
  /** Explicit `--security-opt apparmor=<profile>` profile name. `"unconfined"` is refused. */
  readonly apparmorProfile?: string;
  /** The user the container runs as (`--user`). When absent, the image's default user. */
  readonly user?: string;
  /**
   * `"host"`: the container runs in the host's user namespace (`--userns=host`). The provider sets it only on a
   * userns-remap daemon whose config asks for it ({@link ContainerSandboxProviderConfig.userNamespace}).
   */
  readonly userNamespace?: "host";
}

/** Parameters for one container `run` argv. */
export interface BuildRunArgsParams {
  /** The container's name (`--name`). */
  readonly containerName: string;
  /** Private host path where the runtime writes its immutable full container ID as soon as creation succeeds. */
  readonly containerIdFile?: string;
  /** The workspace id, recorded as the `omega.sandbox.workspace` label. */
  readonly workspaceId: string;
  /** The provider id, recorded as the `omega.sandbox.provider` label. */
  readonly providerId: string;
  /** The ownership nonce, recorded as the `omega.sandbox.ownership` label so the provider can find its own containers. */
  readonly ownershipNonce: string;
  /** Fresh per-launch nonce. It distinguishes this launch from a same-name replacement. */
  readonly launchNonce: string;
  /** The host directory mounted into the container as the workspace. */
  readonly workspaceHostRoot: string;
  /** The working directory inside the container (`-w`). */
  readonly containerWorkdir: string;
  /** The container's network mode for this run (`--network`). */
  readonly network: ContainerNetworkMode;
  /** The `--env` arguments for the command's environment. */
  readonly envArgs: readonly string[];
  /** More `run` arguments, placed after the environment and before the image. */
  readonly extraRunArgs?: readonly string[];
  /** Remove the container automatically on exit. Exec lifecycle observation disables this and reaps explicitly. */
  readonly removeOnExit?: boolean;
  /**
   * Attaches the container's stdin to the CLI child (`-i`). Required whenever the exec input carries
   * `stdin`: without it the container runtime discards the CLI's stdin and the process inside reads
   * end-of-file at once, silently losing the input.
   */
  readonly interactive?: boolean;
  /** The program to run inside the container. */
  readonly command: string;
  /** The program's arguments. */
  readonly commandArgs: readonly string[];
}

/**
 * Build the hardened `run` argv. Secure defaults (network none, memory/cpu/pids caps, read-only root fs + `/tmp` tmpfs,
 * cap-drop all, no-new-privileges, optional non-root user, labels, and (by default) `--rm` are applied here; the workspace
 * is bind-mounted rw at {@link CONTAINER_WORKSPACE_MOUNT}. Each `policy` and `params` field is read as the object holds it:
 * an absent one takes its secure default, and one only a Proxy's traps answer is refused (`invalid_config`).
 */
export function buildRunArgs(policy: ResolvedContainerPolicy, params: BuildRunArgsParams): string[] {
  policy = ownContainerPolicy(policy); params = ownIsolationFields(params, BUILD_RUN_ARGS_PARAMS_FIELDS, "buildRunArgs's params"); return [
    "run",
    ...(params.removeOnExit !== false ? ["--rm"] : []),
    "--name",
    params.containerName,
    ...(params.containerIdFile !== undefined ? ["--cidfile", params.containerIdFile] : []),
    "--label",
    "omega.sandbox=1",
    "--label",
    `omega.sandbox.workspace=${params.workspaceId}`,
    "--label",
    `omega.sandbox.provider=${params.providerId}`,
    "--label",
    `omega.sandbox.ownership=${params.ownershipNonce}`,
    "--label",
    `omega.sandbox.launch=${params.launchNonce}`,
    "--network",
    params.network ?? "none",
    "--memory",
    policy.memory,
    // Pin swap to memory so a container cannot spill to host swap past its RAM cap.
    "--memory-swap",
    policy.memory,
    "--cpus",
    policy.cpus,
    "--pids-limit",
    String(policy.pidsLimit),
    ...(policy.readOnlyRootfs ? ["--read-only", "--tmpfs", `/tmp:rw,size=${policy.tmpfsSize}`] : []),
    ...(policy.capDropAll ? ["--cap-drop", "ALL"] : []),
    ...(policy.noNewPrivileges ? ["--security-opt", "no-new-privileges"] : []),
    ...(ownField(policy, "seccompProfile") !== undefined ? ["--security-opt", `seccomp=${ownField(policy, "seccompProfile")!}`] : []),
    ...(ownField(policy, "apparmorProfile") !== undefined ? ["--security-opt", `apparmor=${ownField(policy, "apparmorProfile")!}`] : []),
    ...(ownField(policy, "userNamespace") === "host" ? ["--userns=host"] : []),
    ...(ownField(policy, "user") !== undefined ? ["--user", ownField(policy, "user")!] : []),
    ...(params.interactive === true ? ["-i"] : []),
    "-v",
    containerVolumeMount(params.workspaceHostRoot, CONTAINER_WORKSPACE_MOUNT, ownField(policy, "runtime") ?? containerRuntimeFromExecutable(policy.binaryPath)),
    "-w",
    params.containerWorkdir,
    ...params.envArgs,
    ...(params.extraRunArgs ?? []),
    policy.image,
    params.command,
    ...params.commandArgs
  ];
}

/**
 * Project the env allowlist into `--env` flags plus the host keys the CLI process must carry so `--env KEY` can read
 * them. NEVER a blanket host-env spread into the container: nonsecret `input.env` becomes `--env KEY=VALUE` (value is a
 * caller literal), and `input.envPassthrough` names host keys forwarded as `--env KEY` (value read from the scrubbed CLI
 * env, so it stays off the host process argv). Both are read as the caller set them: what only `Object.prototype` holds
 * never reaches the container, and a Proxy that only its traps make answer either is refused (`invalid_command`).
 */
export function projectEnvArgs(input: Pick<SandboxExecInput, "env" | "envPassthrough">): {
  readonly args: string[];
  readonly cliEnvKeys: string[];
} {
  const args: string[] = [], request = restrictingEnvironmentRequest(input, "projectEnvArgs's input", (message) => new ContainerSandboxError("invalid_command", message));
  for (const [key, value] of Object.entries(request.env ?? {})) {
    args.push("--env", `${key}=${value}`);
  }
  const cliEnvKeys: string[] = [];
  const engine = containerSandboxEngine();
  for (const key of request.envPassthrough ?? []) {
    // The sandbox's own engine replaces the host's client settings, so none of them is passed into the container either.
    if (engine !== undefined && namesHostEngine(key)) continue;
    // Explicit command values win over host passthrough, including empty strings.
    if (!capturedHasOwn(request.env ?? {}, key) && hostVariable(key) !== undefined) {
      args.push("--env", key);
      cliEnvKeys.push(key);
    }
  }
  return { args, cliEnvKeys };
}

/** Project only sensitive variable names into argv; values are supplied through the CLI process environment. */
export function projectSensitiveEnvArgs(sensitive: ValidatedSensitiveEnvironment): string[] {
  return sensitive.names.flatMap((name) => ["--env", name]);
}

/**
 * Build the scrubbed environment the runtime CLI process runs with. Sensitive
 * values are copied only into this launch-local object and never into argv. The object has no prototype, so `spawn` copies exactly these variables.
 */
export function buildCliEnv(
  cliEnvKeys: readonly string[],
  sensitive?: ValidatedSensitiveEnvironment
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = childEnvironment();
  const engine = containerSandboxEngine();
  for (const key of [...MINIMAL_CLI_ENV_KEYS, ...cliEnvKeys]) {
    if (engine !== undefined && namesHostEngine(key)) continue;
    const value = hostVariable(key);
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (engine !== undefined) env[engine.key] = engine.value;
  for (const entry of sensitive?.entries ?? []) {
    env[entry.name] = entry.value;
  }
  return env;
}

/** The isolation summary recorded in exec evidence for a given policy + effective network (the policy read as {@link buildRunArgs} reads it). */
export function isolationSummary(policy: ResolvedContainerPolicy, network: ContainerNetworkMode, daemonUserMode?: "rootless" | "userns-remap" | "default"): ContainerIsolationSummary {
  policy = ownContainerPolicy(policy); return {
    provider: "container",
    image: policy.image,
    network,
    memory: policy.memory,
    cpus: policy.cpus,
    pidsLimit: policy.pidsLimit,
    readOnlyRootfs: policy.readOnlyRootfs,
    capDrop: policy.capDropAll ? "all" : "none",
    noNewPrivileges: policy.noNewPrivileges,
    ...(ownField(policy, "seccompProfile") !== undefined ? { seccompProfile: ownField(policy, "seccompProfile")! } : {}),
    ...(ownField(policy, "apparmorProfile") !== undefined ? { apparmorProfile: ownField(policy, "apparmorProfile")! } : {}),
    workspaceMount: CONTAINER_WORKSPACE_MOUNT,
    ...(ownField(policy, "user") !== undefined ? { user: ownField(policy, "user")! } : {}),
    ...(ownField(policy, "userNamespace") === "host" ? { userNamespace: "host" as const } : {}),
    ...(daemonUserMode !== undefined ? { daemonUserMode } : {})
  };
}

// PPOLL-SANDBOX: the CLI's environment has no prototype, so `spawn` passes exactly the variables put into it, a host
// variable counts only when the host sets it, and a policy's optional `user` counts only as the policy holds it (the
// provider's resolved policy is a plain object, so an absent `user` must not be answered by Object.prototype). Imports
// are hoisted; they sit here so earlier lines stay where they were.
import { ownField } from "../../own-fields.js";
import { childEnvironment, hostVariable } from "../../sandbox-request.js";
// PPOLL-SANDBOX-c: `env` and `envPassthrough` by rule R, so a polluted Object.prototype never passes a
// host variable or an entry of its own into a container.
import { restrictingEnvironmentRequest } from "../../sandbox-request.js";
import { ContainerSandboxError } from "./types.js";

// ---------------------------------------------------------------------------------------------------------------------
// PPOLL-DOCKER-DEFAULTS: the isolation a container gets is what its policy and parameters hold
// ---------------------------------------------------------------------------------------------------------------------
// `policy.readOnlyRootfs` asks Object.prototype when the policy has no `readOnlyRootfs` of its own, and
// `params.extraRunArgs ?? []` takes a flag list only Object.prototype holds (`--privileged`, `--network host`). The run,
// service and browser builders and the evidence summary therefore read each field by rule R (`restrictingRequestField`,
// sandbox-request.ts: lead rulings 192 and 249), the sandbox family's existing helper, and an absent isolation field takes
// the secure default the provider documents (types.ts). Plain objects, class instances and transparent Proxies read as
// before; the provider's own resolved policy holds every field itself, so its argv is unchanged on a clean prototype.

/** Every field of {@link ResolvedContainerPolicy}, isolation fields first (a refusal names the first undetermined one). */
const RESOLVED_CONTAINER_POLICY_FIELDS = [
  "readOnlyRootfs", "capDropAll", "noNewPrivileges", "seccompProfile", "apparmorProfile", "user", "userNamespace", "image", "memory", "cpus", "pidsLimit", "tmpfsSize", "network",
  "binaryPath", "runtime"
] as const satisfies readonly (keyof ResolvedContainerPolicy)[];
const resolvedContainerPolicyFieldsComplete: EveryField<ResolvedContainerPolicy, typeof RESOLVED_CONTAINER_POLICY_FIELDS> = true;
void resolvedContainerPolicyFieldsComplete;

/** Every field of {@link BuildRunArgsParams}. */
const BUILD_RUN_ARGS_PARAMS_FIELDS = [
  "network", "extraRunArgs", "envArgs", "containerName", "containerIdFile", "workspaceId", "providerId", "ownershipNonce",
  "launchNonce", "workspaceHostRoot", "containerWorkdir", "removeOnExit", "interactive", "command", "commandArgs"
] as const satisfies readonly (keyof BuildRunArgsParams)[];
const buildRunArgsParamsFieldsComplete: EveryField<BuildRunArgsParams, typeof BUILD_RUN_ARGS_PARAMS_FIELDS> = true;
void buildRunArgsParamsFieldsComplete;

/**
 * `policy` as the builders read it, in an object with no prototype: each field by rule R ({@link ownIsolationFields}),
 * and an absent one at its secure default: read-only root filesystem, every capability dropped, no-new-privileges, image
 * `alpine:latest`, `--memory 512m`, `--cpus 1`, `--pids-limit 256`, a `64m` `/tmp`, network `none`, binary `docker`, and
 * no `--user` (the image's user). The provider's resolved policy holds every field but `user` itself, so it reads as it is.
 *
 * @throws ContainerSandboxError `invalid_config` when only a Proxy's traps answer a field, naming it.
 */
export function ownContainerPolicy(policy: ResolvedContainerPolicy): ResolvedContainerPolicy {
  const own = ownIsolationFields(policy, RESOLVED_CONTAINER_POLICY_FIELDS, "The container isolation policy");
  const resolved = Object.create(null) as { -readonly [K in keyof ResolvedContainerPolicy]: ResolvedContainerPolicy[K] };
  resolved.binaryPath = own.binaryPath ?? DEFAULT_CONTAINER_BINARY;
  resolved.runtime = own.runtime ?? containerRuntimeFromExecutable(resolved.binaryPath);
  resolved.image = own.image ?? DEFAULT_CONTAINER_IMAGE;
  resolved.network = own.network ?? "none";
  resolved.memory = own.memory ?? DEFAULT_CONTAINER_MEMORY;
  resolved.cpus = own.cpus ?? DEFAULT_CONTAINER_CPUS;
  resolved.pidsLimit = own.pidsLimit ?? DEFAULT_CONTAINER_PIDS_LIMIT;
  resolved.readOnlyRootfs = own.readOnlyRootfs ?? true;
  resolved.tmpfsSize = own.tmpfsSize ?? DEFAULT_CONTAINER_TMPFS_SIZE;
  resolved.capDropAll = own.capDropAll ?? true;
  resolved.noNewPrivileges = own.noNewPrivileges ?? true;
  if (own.seccompProfile !== undefined) resolved.seccompProfile = validateSeccompProfile(own.seccompProfile);
  if (own.apparmorProfile !== undefined) resolved.apparmorProfile = validateAppArmorProfile(own.apparmorProfile);
  if (own.user !== undefined) resolved.user = own.user;
  if (own.userNamespace === "host") resolved.userNamespace = "host";
  return resolved;
}

/**
 * A copy of `value` with no prototype that holds each of `keys` by rule R (`restrictingRequestField`): as `value` holds it
 * itself or through its own class or base object, never one only `Object.prototype` holds (that key is left out, so a
 * later read of it is `undefined`). A key whose value is `undefined` is left out too. Refused with a
 * `ContainerSandboxError` (`invalid_config`) that names `holder` and the field: a field only a Proxy's traps answer, and a
 * Proxy whose own property descriptor holds one primitive value for the field while its `get` trap answers another (lead
 * ruling 381: the isolation is what the object holds, so a Proxy that reports two answers is not read as either).
 */
export function ownIsolationFields<T extends object, K extends keyof T>(value: T, keys: readonly K[], holder: string): Pick<T, K> {
  const copy = Object.create(null) as Record<PropertyKey, unknown>;
  for (const key of keys) {
    const field = restrictingRequestField(value, key, holder, refuseIsolationField);
    if (proxyDescriptorDisagrees(value, key)) {
      throw refuseIsolationField(`${holder} is a Proxy, or has one on its prototype chain, whose property descriptor for "${String(key)}" holds one value while its get trap answers another. Omega refuses it rather than choose between them: a container's isolation is what its configuration holds. Pass a plain object, or a Proxy whose get trap answers what its target holds.`);
    }
    if (field !== undefined) copy[key as PropertyKey] = field;
  }
  return copy as Pick<T, K>;
}

function refuseIsolationField(message: string): ContainerSandboxError {
  return new ContainerSandboxError("invalid_config", message);
}

/**
 * Whether a Proxy is `value` or one of its prototypes below this realm's `Object.prototype`, the first holder from there
 * with a property descriptor for `key` has a data descriptor whose value is a primitive, and the get trap answers
 * another value. The caller already rejected inherited trap names and undetermined fields through restrictingRequestField.
 * That reader returns the descriptor value, not the get-trap answer: compare against one actual [[Get]] here instead.
 * A chain with no Proxy before that holder never disagrees, and neither does an accessor or an object value (a reactive
 * Proxy hands back a wrapper of the object it holds).
 */
function proxyDescriptorDisagrees(value: object, key: PropertyKey): boolean {
  let proxied = false;
  for (let holder: object | null = value; holder !== null && holder !== realmObjectPrototype; holder = capturedPrototypeOf(holder) as object | null) {
    if (capturedIsProxy(holder)) proxied = true;
    if (!proxied) {
      if (capturedHasOwn(holder, key)) return false; // read where an ordinary holder holds it: one answer
      continue;
    }
    const reported = capturedDescriptor(holder, key);
    if (reported === undefined) continue;
    if (!capturedHasOwn(reported, "value")) return false;
    const held: unknown = reported.value;
    return (held === null || (typeof held !== "object" && typeof held !== "function")) && !Object.is(held, Reflect.get(value, key));
  }
  return false;
}

const capturedHasOwn = Object.hasOwn;
const capturedPrototypeOf = Object.getPrototypeOf;
const capturedDescriptor = Object.getOwnPropertyDescriptor;
const capturedIsProxy = utilTypes.isProxy;
const realmObjectPrototype = Object.prototype;



import { restrictingRequestField, type EveryField } from "../../sandbox-request.js";
import {
  DEFAULT_CONTAINER_BINARY,
  DEFAULT_CONTAINER_CPUS,
  DEFAULT_CONTAINER_IMAGE,
  DEFAULT_CONTAINER_MEMORY,
  DEFAULT_CONTAINER_PIDS_LIMIT,
  DEFAULT_CONTAINER_TMPFS_SIZE
} from "./types.js";

import { regExpTest } from "../../own-fields.js";
import { containerCliHome, PODMAN_STEERING_ENVIRONMENT, refusePodmanHomeInside } from "../../container-runtime-trust.js";
import type { ContainerRuntimeAnswer } from "../../container-runtime-answer.js";

/** Whether a host variable could point the CLI at another engine than the sandbox's own: Docker's names and Podman's. */
function namesHostEngine(key: string): boolean {
  return HOST_ENGINE_KEYS.has(key) || regExpTest(PODMAN_STEERING_ENVIRONMENT, key);
}

/** Podman does not read the sandbox's own engine, so it would run the containers locally instead: refused, as is a CLI that may be Podman. */
export function refusePodmanForOwnEngine({ runtime, unsure }: ContainerRuntimeAnswer): void {
  const engine = containerSandboxEngine();
  if (engine === undefined || (runtime === "docker" && unsure === undefined)) return;
  const name = engine.key === "DOCKER_HOST" ? ENGINE_HOST_ENV : ENGINE_CONTEXT_ENV;
  throw new ContainerSandboxError(
    "invalid_config",
    `${name} names a Docker engine for container sandboxes, but the container CLI here ${unsure === undefined ? "is Podman" : `may be Podman, as ${unsure}`}, which does not use it. ` +
      `Install the Docker CLI, or unset ${name} to run the containers with Podman on this host.`
  );
}

/** Refuses Podman when a sandboxed command could change the files it takes its settings, programs and images from. */
export function refusePodmanHome(answer: ContainerRuntimeAnswer, baseDir: string): void {
  try {
    refusePodmanHomeInside(baseDir, containerCliHome(hostVariable("HOME")), answer);
  } catch (error) {
    throw new ContainerSandboxError("invalid_config", error instanceof Error ? error.message : String(error));
  }
}
