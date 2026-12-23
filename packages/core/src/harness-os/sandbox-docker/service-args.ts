/**
 * @module harness-os/sandbox-docker/service-args
 *
 * Pure builders for the persistent service-container invocation: the hardened `run -d`
 * argv (loopback-only port publish), the container name sanitizer, and the `docker port`
 * output parser. No process is spawned here, so these are cheap to unit-test and are the
 * security-sensitive surface (the publish spec must never be `0.0.0.0`).
 */
import { createHash } from "node:crypto";
import { SERVICE_LOOPBACK_HOST } from "../sandbox/service-support.js";
import type { ResolvedContainerPolicy } from "./run-args.js";
import { CONTAINER_WORKSPACE_MOUNT } from "./types.js";
import { containerRuntimeFromExecutable, containerVolumeMount } from "../../container-runtime.js";

/** Parameters for one service `run -d` argv. */
export interface ServiceRunArgsParams {
  readonly containerName: string;
  readonly workspaceId: string;
  readonly providerId: string;
  readonly ownershipNonce: string;
  /** Fresh per-launch nonce used to prove cleanup never selects a same-name replacement. */
  readonly launchNonce: string;
  readonly serviceId: string;
  readonly workspaceHostRoot: string;
  readonly workdir: string;
  readonly ports: readonly number[];
  readonly envArgs: readonly string[];
  readonly command: string;
  readonly commandArgs: readonly string[];
  /** Optional isolated Docker network (e.g., ICC-disabled service bridge). Refuses `host` and `container:*`. */
  readonly serviceNetwork?: string;
}

/**
 * Build the hardened `run -d` argv for a persistent service container. Same isolation as
 * the exec path, with three deliberate service differences: detached (`-d`), no `--rm`
 * (the manager owns removal so logs survive teardown), and a service bridge network with each
 * port published LOOPBACK-ONLY (`-p 127.0.0.1::<port>`) - publishing needs a network, and
 * a `127.0.0.1` publish keeps the host side off every non-loopback interface.
 */
export function buildServiceRunArgs(policy: ResolvedContainerPolicy, params: ServiceRunArgsParams): string[] {
  policy = ownContainerPolicy(policy); params = ownIsolationFields(params, SERVICE_RUN_ARGS_PARAMS_FIELDS, "buildServiceRunArgs's params"); const publish: string[] = [];
  const serviceNetwork = ownField(params, "serviceNetwork");
  if (serviceNetwork !== undefined) {
    if (serviceNetwork === "host" || serviceNetwork.startsWith("container:") || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(serviceNetwork)) {
      throw new ContainerSandboxError("invalid_config", "A service container cannot join host, container:*, or invalid Docker networks.");
    }
  }
  for (const port of params.ports) {
    publish.push("-p", `${SERVICE_LOOPBACK_HOST}::${port}`);
  }
  return [
    "run",
    "-d",
    "--name",
    params.containerName,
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
    "--label",
    `omega.sandbox.service=${params.serviceId}`,
    "--network",
    serviceNetwork ?? "bridge",
    "--memory",
    policy.memory,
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
    ...publish,
    "-v",
    containerVolumeMount(params.workspaceHostRoot, CONTAINER_WORKSPACE_MOUNT, ownField(policy, "runtime") ?? containerRuntimeFromExecutable(policy.binaryPath)),
    "-w",
    params.workdir,
    ...params.envArgs,
    policy.image,
    params.command,
    ...params.commandArgs
  ];
}

/** Docker-safe, collision-resistant name for a service container. */
export function serviceContainerName(workspaceId: string, serviceId: string): string {
  const raw = `omega-svc-${workspaceId}-${serviceId}`;
  const safe = raw.replace(/[^a-zA-Z0-9_.-]/g, "-");
  const prefixed = /^[a-zA-Z0-9]/.test(safe) ? safe : `o-${safe}`;
  const needsHash = prefixed !== raw || Buffer.byteLength(prefixed, "utf8") > 128;
  if (!needsHash) return prefixed;
  const suffix = containerNameHash(raw);
  return `${prefixed.slice(0, 111)}-${suffix}`;
}

/**
 * Parameters for one BROWSER take-over container `run -d` argv (VNC-BROWSER Phase 5). Deliberately a
 * DISTINCT shape from {@link ServiceRunArgsParams}: a take-over browser is not a workspace service — it has
 * no workspace bind mount, runs the image's own entrypoint (Xvfb + x11vnc + websockify + headful Chromium),
 * and publishes exactly its two loopback ports (noVNC + CDP). Every field the caller supplies; nothing is
 * request-derived on the network path.
 */
export interface BrowserContainerRunArgsParams {
  readonly containerName: string;
  /** Private host cidfile used to recover the runtime-issued immutable ID. */
  readonly containerIdFile: string;
  /** The session this container belongs to (label, so the destroy reaper + `docker ps` filter can find it). */
  readonly sessionId: string;
  /** Provider instance which owns this browser launch. */
  readonly providerId: string;
  /** Fresh ownership token retained by the browser handle. */
  readonly ownershipNonce: string;
  /** Fresh nonce unique to this launch attempt. */
  readonly launchNonce: string;
  /** The take-over image (e.g. `omega-browser-takeover:dev`). Parameterized — never hard-coded here. */
  readonly image: string;
  /** The container's noVNC/websockify port (6080) — published loopback-only for the human's RFB-over-WS view. */
  readonly novncPort: number;
  /** The container's CDP port (9222) — published loopback-only for the agent's `connectOverCDP`. */
  readonly cdpPort: number;
  /** `--memory` cap (raised vs the alpine exec sandbox; headful Chromium is heavy). */
  readonly memory: string;
  /** `--pids-limit` (raised: Xvfb + x11vnc + websockify + Chromium spawn many threads/processes). */
  readonly pidsLimit: number;
  /** `--shm-size` (Chromium needs a real `/dev/shm`; the entrypoint also passes `--disable-dev-shm-usage`). */
  readonly shmSize: string;
  /** Extra `--env KEY[=VALUE]` flags (already projected by the caller); never a blanket host-env spread. */
  readonly envArgs?: readonly string[];
  /** `--security-opt no-new-privileges`. Default true (kept even in the relaxed browser posture). */
  readonly noNewPrivileges?: boolean;
  /** The provider's `--security-opt seccomp=<profile>`, applied to the take-over container as to its other containers. */
  readonly seccompProfile?: string;
  /** The provider's `--security-opt apparmor=<profile>`, applied to the take-over container as to its other containers. */
  readonly apparmorProfile?: string;
  /**
   * The dedicated per-launch take-over network (CORE-TAKEOVER-NET-R1 T1) the provider created for this container. Only a
   * reserved {@link browserTakeoverNetworkName} is accepted; any other value is refused. Absent keeps the legacy `bridge`
   * for direct callers of this pure builder; {@link ContainerSandboxProvider.startBrowserSession} always supplies one.
   */
  readonly takeoverNetwork?: string;
}

/**
 * Build the hardened `run -d` argv for a per-session BROWSER TAKE-OVER container (VNC-BROWSER §6/§7). This is
 * a SEPARATE, opt-in profile from the alpine exec/service paths ({@link buildRunArgs}/{@link buildServiceRunArgs}
 * are UNTOUCHED). It deliberately trades the exec sandbox's flagship `--network none` + read-only rootfs for
 * the minimum a real browsing desktop needs, while keeping every publish LOOPBACK-ONLY:
 *   - `--network <takeoverNetwork>` — the launch's own user-defined bridge (CORE-TAKEOVER-NET-R1 T1): egress is REQUIRED to
 *     browse the real web, and no sandbox or other container shares it. Legacy direct callers without one get `bridge`.
 *   - `--tmpfs /run/omega-cdp` — the private write-once mount the image's accept executable stores the CDP credential in
 *     (contract C2; root:root, mode 0700, noexec, nosuid, nodev, 64k).
 *   - NO `--read-only` — headful Chromium + Xvfb + x11vnc write scratch/profile state at runtime.
 *   - `--cap-drop ALL` with only SETUID and SETGID added back — the entrypoint needs those two to drop Xvfb, x11vnc,
 *     websockify and Chromium (`--no-sandbox`) to its unprivileged user, as the compose service does; nothing else.
 *   - The provider's seccomp and AppArmor profiles, when it has them, as on its exec and service containers.
 *   - `--shm-size` raised + `--memory`/`--pids-limit` raised for a real browser.
 *   - BOTH ports published `127.0.0.1::<port>` (loopback-only, ephemeral host port) — NEVER `0.0.0.0`; the
 *     mapped host ports are read back with {@link parseHostPort}.
 * No `--rm` (the registry owns removal so a crashed container's logs survive teardown), detached (`-d`).
 */
export function buildBrowserContainerRunArgs(params: BrowserContainerRunArgsParams): string[] {
  params = ownIsolationFields(params, BROWSER_CONTAINER_RUN_ARGS_PARAMS_FIELDS, "buildBrowserContainerRunArgs's params"); const noNewPrivileges = params.noNewPrivileges ?? true;
  const takeoverNetwork = params.takeoverNetwork;
  if (takeoverNetwork !== undefined && !isBrowserTakeoverNetworkName(takeoverNetwork)) {
    throw new ContainerSandboxError(
      "invalid_config",
      "A browser take-over container joins only its own reserved take-over network (omega-bt-net- and 64 lowercase hex)."
    );
  }
  return [
    "run",
    "-d",
    "--cidfile",
    params.containerIdFile,
    "--name",
    params.containerName,
    "--label",
    "omega.sandbox=1",
    "--label",
    "omega.sandbox.takeover=1",
    "--label",
    `omega.sandbox.takeover.session=${params.sessionId}`,
    "--label",
    `omega.sandbox.provider=${params.providerId}`,
    "--label",
    `omega.sandbox.ownership=${params.ownershipNonce}`,
    "--label",
    `omega.sandbox.launch=${params.launchNonce}`,
    // Egress REQUIRED to browse — this is the deliberate departure from the exec sandbox's `--network none`. The network is
    // the launch's own (T1): only this container and the daemon's loopback publish reach it; no sandbox is ever attached.
    "--network",
    takeoverNetwork ?? "bridge",
    "--shm-size",
    params.shmSize,
    "--memory",
    params.memory,
    // Pin swap to memory so the container cannot spill past its RAM cap onto host swap.
    "--memory-swap",
    params.memory,
    "--pids-limit",
    String(params.pidsLimit),
    ...(noNewPrivileges ? ["--security-opt", "no-new-privileges"] : []),
    // Every capability dropped but the two the entrypoint's privilege drop (setpriv) needs, as in the compose service.
    "--cap-drop",
    "ALL",
    "--cap-add",
    "SETUID",
    "--cap-add",
    "SETGID",
    ...(params.seccompProfile !== undefined ? ["--security-opt", `seccomp=${validateSeccompProfile(params.seccompProfile)}`] : []),
    ...(params.apparmorProfile !== undefined ? ["--security-opt", `apparmor=${validateAppArmorProfile(params.apparmorProfile)}`] : []),
    // The CDP credential's private write-once tmpfs (contract C2, CU-IMAGE-INTERFACE-r1): root:root 0700, never on disk.
    "--tmpfs",
    BROWSER_CDP_TOKEN_TMPFS,
    // Both ports loopback-only: the human view (noVNC) + the agent CDP. Never a non-loopback interface.
    "-p",
    `${SERVICE_LOOPBACK_HOST}::${params.novncPort}`,
    "-p",
    `${SERVICE_LOOPBACK_HOST}::${params.cdpPort}`,
    ...(params.envArgs ?? []),
    params.image
  ];
}

/** Docker-safe name for a per-session take-over container (`omega-bt-<sessionId>`). */
export function browserContainerName(sessionId: string): string {
  const raw = `omega-bt-${sessionId}`;
  const safe = raw.replace(/[^a-zA-Z0-9_.-]/g, "-");
  const prefixed = /^[a-zA-Z0-9]/.test(safe) ? safe : `o-${safe}`;
  const needsHash = prefixed !== raw || Buffer.byteLength(prefixed, "utf8") > 128;
  if (!needsHash) return prefixed;
  const suffix = containerNameHash(raw);
  return `${prefixed.slice(0, 111)}-${suffix}`;
}

/** Preserve legacy UTF-8 hashes for valid IDs while losslessly distinguishing malformed UTF-16 code units. */
function containerNameHash(raw: string): string {
  const encoded = hasUnpairedSurrogate(raw)
    ? Buffer.from(raw, "utf16le")
    : Buffer.from(raw, "utf8");
  return createHash("sha256").update(encoded).digest("hex").slice(0, 16);
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Parse `docker port` output (e.g. `127.0.0.1:32769`) into the host port. */
export function parseHostPort(stdout: string): number | undefined {
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/:(\d+)\s*$/);
    if (match) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0) {
        return port;
      }
    }
  }
  return undefined;
}

// PPOLL-SANDBOX: a policy's optional `user` counts only as the policy holds it, never one only Object.prototype holds (an
// inherited `user` would run the service container as that user). Imports are hoisted; this one sits here so the change
// leaves every earlier line where it was.
import { ownField } from "../../own-fields.js";

// PPOLL-DOCKER-DEFAULTS: the service and browser builders read their policy and parameters as
// buildRunArgs does (run-args.ts `ownContainerPolicy` and `ownIsolationFields`), so an inherited `noNewPrivileges: false`
// never drops `--security-opt no-new-privileges` from a browser container, and an inherited `envArgs` list never adds
// flags. Imports are hoisted; they sit here so the change leaves every earlier line where it was.
import { ownContainerPolicy, ownIsolationFields } from "./run-args.js";
import type { EveryField } from "../../sandbox-request.js";

/** Every field of {@link ServiceRunArgsParams}. */
const SERVICE_RUN_ARGS_PARAMS_FIELDS = [
  "serviceNetwork", "envArgs", "ports", "containerName", "workspaceId", "providerId", "ownershipNonce", "launchNonce", "serviceId",
  "workspaceHostRoot", "workdir", "command", "commandArgs"
] as const satisfies readonly (keyof ServiceRunArgsParams)[];
const serviceRunArgsParamsFieldsComplete: EveryField<ServiceRunArgsParams, typeof SERVICE_RUN_ARGS_PARAMS_FIELDS> = true;
void serviceRunArgsParamsFieldsComplete;

/** Every field of {@link BrowserContainerRunArgsParams}, isolation fields first. */
const BROWSER_CONTAINER_RUN_ARGS_PARAMS_FIELDS = [
  "noNewPrivileges", "seccompProfile", "apparmorProfile", "takeoverNetwork", "image", "memory", "pidsLimit", "shmSize", "envArgs", "novncPort", "cdpPort", "containerName",
  "containerIdFile", "sessionId", "providerId", "ownershipNonce", "launchNonce"
] as const satisfies readonly (keyof BrowserContainerRunArgsParams)[];
const browserContainerRunArgsParamsFieldsComplete: EveryField<BrowserContainerRunArgsParams, typeof BROWSER_CONTAINER_RUN_ARGS_PARAMS_FIELDS> = true;
void browserContainerRunArgsParamsFieldsComplete;

// Browser take-over: its per-launch network and its CDP credential.
// The take-over container
// joins one dedicated per-launch network and receives its CDP credential only from the image's accept executable, which
// reads it on exec stdin. Imports are hoisted; this one sits here with the other late imports.
import { ContainerSandboxError } from "./types.js";
import { validateAppArmorProfile, validateSeccompProfile } from "./seccomp.js";

/** Name prefix reserved for browser take-over networks. No sandbox or other container ever joins one (T1). */
export const BROWSER_TAKEOVER_NETWORK_PREFIX = "omega-bt-net-";
/** The private write-once tmpfs that holds the CDP credential: explicit root:root ownership, mode 0700 (contract C2). */
export const BROWSER_CDP_TOKEN_TMPFS = "/run/omega-cdp:rw,noexec,nosuid,nodev,size=64k,mode=0700,uid=0,gid=0";
/** The image's accept executable (root:root 0700) and the one user that may run it (CU-IMAGE-INTERFACE-r1, E1). */
export const BROWSER_CDP_ACCEPT_EXECUTABLE = "/usr/local/lib/omega-browser-takeover/accept-cdp-token";
export const BROWSER_CDP_ACCEPT_USER = "root";
/** The request header the image's CDP bridge authenticates (CU-IMAGE-INTERFACE-r1). */
export const BROWSER_CDP_TOKEN_HEADER = "x-omega-cdp-token";

/** Whether `value` is a reserved take-over network name: `omega-bt-net-` and 64 lowercase hex. */
export function isBrowserTakeoverNetworkName(value: unknown): value is string {
  return typeof value === "string" && /^omega-bt-net-[a-f0-9]{64}$/u.test(value);
}

/** The reserved take-over network of one launch, named by that launch's fresh 64-hex nonce. */
export function browserTakeoverNetworkName(launchNonce: string): string {
  const name = `${BROWSER_TAKEOVER_NETWORK_PREFIX}${launchNonce}`;
  if (!isBrowserTakeoverNetworkName(name)) {
    throw new ContainerSandboxError("invalid_config", "A browser take-over network is named by a 64-hex launch nonce.");
  }
  return name;
}

/** The identity of one launch's take-over network: its reserved name and the provider and launch that own it. */
export interface BrowserTakeoverNetworkParams {
  readonly name: string;
  readonly providerId: string;
  readonly launchNonce: string;
}

/**
 * `network create` for one take-over launch: a user-defined bridge (egress stays available to browse, so NOT `--internal`)
 * labelled with its provider and launch nonce, so that removal can prove it deletes exactly the network it created.
 */
export function buildBrowserTakeoverNetworkCreateArgs(params: BrowserTakeoverNetworkParams): string[] {
  if (!isBrowserTakeoverNetworkName(params.name)) {
    throw new ContainerSandboxError("invalid_config", "A browser take-over network is named by a 64-hex launch nonce.");
  }
  return [
    "network",
    "create",
    "--driver",
    "bridge",
    "--label",
    "omega.sandbox=1",
    "--label",
    "omega.sandbox.takeover.network=1",
    "--label",
    `omega.sandbox.provider=${params.providerId}`,
    "--label",
    `omega.sandbox.launch=${params.launchNonce}`,
    params.name
  ];
}

/**
 * `exec` that runs the image's accept executable as its explicit user with stdin attached (`-i`). The credential is
 * written only to that stdin by the caller; it is never an argument, an environment variable, a label or a URL (E1, E5).
 */
export function buildBrowserCdpAcceptExecArgs(containerId: string): string[] {
  return ["exec", "-i", "-u", BROWSER_CDP_ACCEPT_USER, containerId, BROWSER_CDP_ACCEPT_EXECUTABLE];
}
