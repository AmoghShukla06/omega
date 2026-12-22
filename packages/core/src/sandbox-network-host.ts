/**
 * @module sandbox-network-host
 *
 * Whether this host lets a local sandbox hold `network: "none"` and, where it cannot, whether Docker
 * can: the fact `omega init` and chat's receipts state before the first command runs.
 *
 * ## Why this module exists
 *
 * The `omega init` project and the personal-agent templates (`createPersonalAgentKit`,
 * `createAgentSpecFromBuilderTemplate("personal-operator")`) ask for a local sandbox with
 * `network: "none"`. Where the host has no mechanism for it (Ubuntu 24.04 restricts unprivileged user
 * namespaces by default; Windows has none), that sandbox refuses every shell command
 * (`sandbox-network-confinement.ts`). Learning that at the first command is too late, and a silent
 * switch to full network would be worse. This module answers up front:
 *
 * - `local`: a local sandbox enforces `"none"` here (macOS seatbelt, or a Linux network namespace).
 * - `docker`: it cannot, and a Docker daemon answers that can run the sandbox, so a docker sandbox with
 *   `network: "none"` (Docker's `--network none`) holds it instead. {@link sandboxPolicyForNetworkNoneHost}
 *   makes that policy.
 * - `refused`: neither; a local sandbox with `"none"` refuses every command, and `fix` says what to change.
 *   A daemon with user-namespace remapping (`userns-remap`) counts as unusable: its container's user is
 *   another host user, which cannot write the sandbox's owner-only root. A rootless daemon counts as unusable
 *   too, as a precaution: whether its user mapping lets the container write that root is not measured yet.
 *
 * Nothing here changes a policy on its own: a caller decides, and says so. `omega init`, the two
 * templates and the builder's first-run proof are the callers that do.
 *
 * ## Cost
 *
 * On macOS the answer is one file check. On Linux it runs the namespace probe once per process
 * (`unshare … true`), and where that fails, `docker version` and then `docker info` once per process
 * (5 s at most each).
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import path from "node:path";
import {
  resolveSandboxNetworkConfinement,
  type SandboxNetworkConfinementInput,
  type SandboxNetworkMechanism
} from "./sandbox-network-confinement.js";
import {
  SANDBOX_DOCKER_ROOTLESS_REASON,
  SANDBOX_DOCKER_USERNS_REMAP_REASON,
  sandboxNetworkFix,
  sandboxNetworkFixParts,
  type SandboxNetworkFixInput,
  type SandboxNetworkFixParts,
  type SandboxUserNamespaceRestriction
} from "./sandbox-network-fix.js";
import type { SandboxPolicy } from "./types.js";

/** The protocol of {@link SandboxNetworkNoneHostReport}. */
export const SANDBOX_NETWORK_NONE_HOST_PROTOCOL = "omega-sandbox-network-none-host/v1" as const;

/**
 * The image {@link sandboxPolicyForNetworkNoneHost} uses when the caller names none: a public image
 * with `node`, `python3` and `git`, the commands the `omega init` scaffold allows. Pull it before the
 * first command (`docker pull node:22-bookworm`); otherwise that command's `docker create` pulls it
 * inside the command's start budget (its timeout, 60 seconds at most).
 */
export const SANDBOX_NETWORK_NONE_DOCKER_IMAGE = "node:22-bookworm";

/**
 * What Docker said: the server's version, or why Docker cannot run a sandbox here. A daemon that answers
 * `docker version` but remaps user namespaces is not usable: `reason` is
 * {@link SANDBOX_DOCKER_USERNS_REMAP_REASON}, with `serverVersion` and `userNamespaceRemap: true`. A rootless
 * daemon is not used either, until it is measured: `reason` is {@link SANDBOX_DOCKER_ROOTLESS_REASON}, with
 * `serverVersion` and `rootless: true`.
 */
export type SandboxDockerProbe =
  | { readonly usable: true; readonly serverVersion: string }
  | {
      readonly usable: false;
      readonly reason: string;
      /** The version the daemon answered with, where it answered but cannot run the sandbox. */
      readonly serverVersion?: string;
      /** True where `docker info`'s `SecurityOptions` lists `name=userns` (the daemon runs with `userns-remap`). */
      readonly userNamespaceRemap?: true;
      /** True where `docker info`'s `SecurityOptions` lists `name=rootless` (and not `name=userns`): a rootless daemon. */
      readonly rootless?: true;
    };

/** Whether a local sandbox holds `network: "none"` on this host, and what holds it where one cannot. */
export interface SandboxNetworkNoneHostReport {
  /** Always {@link SANDBOX_NETWORK_NONE_HOST_PROTOCOL}. */
  readonly protocol: typeof SANDBOX_NETWORK_NONE_HOST_PROTOCOL;
  /** True when a local sandbox enforces `network: "none"` here. */
  readonly enforceable: boolean;
  /** What enforces it for a local sandbox: `macos-seatbelt`, `linux-network-namespace`, or `none`. */
  readonly mechanism: SandboxNetworkMechanism;
  /**
   * - `local`: a local sandbox holds it.
   * - `docker`: a local one cannot; Docker answers without remapping user namespaces and not rootless, and a
   *   docker sandbox with `network: "none"` holds it.
   * - `refused`: neither; a local sandbox with `"none"` refuses every shell command.
   */
  readonly backend: "local" | "docker" | "refused";
  /** Why a local sandbox cannot hold it. Present exactly when `enforceable` is false. */
  readonly reason?: string;
  /** A few words of `reason` for a one-line message, such as the measured sysctl. Present with `reason`. */
  readonly shortReason?: string;
  /** On Linux, the kernel setting measured as the cause, when one is. */
  readonly restriction?: SandboxUserNamespaceRestriction;
  /** Docker's answer. Asked only when `enforceable` is false. */
  readonly docker?: SandboxDockerProbe;
  /** One line: what makes a local `"none"` work here, or what to use instead. Present exactly when `enforceable` is false. */
  readonly fix?: string;
  /**
   * `fix` as its ordered options, each with its risk where it has one ({@link sandboxNetworkFixParts}), for a surface
   * that lists them one per line. Present exactly when `fix` is; `fix` is these joined.
   */
  readonly fixParts?: SandboxNetworkFixParts;
  /** One line a terminal can print verbatim. */
  readonly summary: string;
}

/**
 * What {@link describeSandboxNetworkNoneHost} takes: the confinement probe's test seams, Docker's, and
 * the words a surface uses in `fix` for its own way to switch to Docker or opt in to full network.
 */
export interface SandboxNetworkNoneHostInput
  extends Pick<SandboxNetworkConfinementInput, "platform" | "hasExecutable" | "probeNamespace" | "probeEgressNamespace"> {
  /** Test seam: Docker's answer. Defaults to {@link probeSandboxDocker}. */
  readonly probeDocker?: () => SandboxDockerProbe;
  /** `fix` wording: how the reader switches to Docker (see `SandboxNetworkFixInput.dockerSwitch`). */
  readonly dockerSwitch?: string;
  /** `fix` wording: how the reader opts in to full network (see `SandboxNetworkFixInput.fullOptIn`). */
  readonly fullOptIn?: string;
}

let cachedDockerProbe: SandboxDockerProbe | undefined;

/** {@link probeSandboxDocker}'s reason when no `docker` executable is on `PATH`. */
const NO_DOCKER_EXECUTABLE = "no docker executable on PATH";

function dockerExecutableOnPath(): string | undefined {
  const names = process.platform === "win32" ? ["docker.exe", "docker.cmd", "docker.bat", "docker"] : ["docker"];
  for (const entry of (process.env["PATH"] ?? "").split(path.delimiter)) {
    if (entry.trim() === "") continue;
    for (const name of names) {
      const candidate = path.join(path.resolve(entry), name);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

/** `docker info`'s `SecurityOptions` (5 s at most), or `undefined` where it does not answer with a JSON list. */
function dockerSecurityOptions(executable: string): readonly string[] | undefined {
  const result = spawnSync(executable, ["info", "--format", "{{json .SecurityOptions}}"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true
  });
  if (result.status !== 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(`${result.stdout ?? ""}`.trim());
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Asks Docker once per process: the `docker` on `PATH` runs `docker version --format '{{.Server.Version}}'`
 * and, where that answers, `docker info --format '{{json .SecurityOptions}}'` (5 s at most each), with this
 * process's environment, so `DOCKER_HOST` and contexts apply. Usable means the daemon answered with its
 * version and its security options list neither `name=userns` nor `name=rootless`: a daemon with `userns-remap`
 * maps the container's user to another host user, which cannot write the sandbox's owner-only root, so it is not
 * usable ({@link SANDBOX_DOCKER_USERNS_REMAP_REASON}); a rootless daemon is not used until its user mapping is
 * measured to write that root ({@link SANDBOX_DOCKER_ROOTLESS_REASON}), a precaution. Where `docker info` does
 * not answer with a list, the daemon counts as usable, as before. A daemon that answers but cannot start a
 * container is found by the first command, which says so.
 */
export function probeSandboxDocker(): SandboxDockerProbe {
  if (cachedDockerProbe !== undefined) return cachedDockerProbe;
  const executable = dockerExecutableOnPath();
  if (executable === undefined) {
    cachedDockerProbe = { usable: false, reason: NO_DOCKER_EXECUTABLE };
    return cachedDockerProbe;
  }
  const result = spawnSync(executable, ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true
  });
  const version = `${result.stdout ?? ""}`.trim();
  if (result.status === 0 && version !== "") {
    const options = dockerSecurityOptions(executable) ?? [];
    const lists = (name: string): boolean => options.some((option) => option.split(",").includes(`name=${name}`));
    cachedDockerProbe = lists("userns")
      ? { usable: false, reason: SANDBOX_DOCKER_USERNS_REMAP_REASON, serverVersion: version, userNamespaceRemap: true }
      : lists("rootless")
        ? { usable: false, reason: SANDBOX_DOCKER_ROOTLESS_REASON, serverVersion: version, rootless: true }
        : { usable: true, serverVersion: version };
    return cachedDockerProbe;
  }
  const said = `${result.stderr ?? ""}`.trim().split("\n").find((line) => line.trim() !== "")
    ?? result.error?.message
    ?? `exit ${String(result.status)}`;
  cachedDockerProbe = { usable: false, reason: `docker version did not answer: ${said}` };
  return cachedDockerProbe;
}

/** Test seam: forget Docker's answer. */
export function resetSandboxDockerProbeForTests(): void {
  cachedDockerProbe = undefined;
}

function shortReasonFor(
  platform: NodeJS.Platform,
  restriction: SandboxUserNamespaceRestriction | undefined,
  reason: string
): string {
  if (restriction !== undefined) return `${restriction.sysctl}=${restriction.value} restricts unprivileged user namespaces`;
  if (platform === "linux") {
    return reason.startsWith("no unshare executable") ? "no unshare executable (util-linux)" : "an unprivileged network namespace could not be created";
  }
  if (platform === "darwin") return "the macOS seatbelt driver is missing";
  return `no network confinement mechanism on ${platform === "win32" ? "Windows" : platform}`;
}

/**
 * Whether a local sandbox holds `network: "none"` on this host and, where it cannot, whether Docker
 * answers and can run the sandbox (not with `userns-remap`, and not rootless). The local plan is the one
 * `LocalSandbox` itself resolves, from the same probe.
 */
export function describeSandboxNetworkNoneHost(input: SandboxNetworkNoneHostInput = {}): SandboxNetworkNoneHostReport {
  const platform = input.platform ?? process.platform;
  const plan = resolveSandboxNetworkConfinement({
    network: "none",
    platform,
    ...(input.hasExecutable !== undefined ? { hasExecutable: input.hasExecutable } : {}),
    ...(input.probeNamespace !== undefined ? { probeNamespace: input.probeNamespace } : {})
  });
  if (plan.enforcement === "enforced") {
    return {
      protocol: SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
      enforceable: true,
      mechanism: plan.mechanism,
      backend: "local",
      summary: `network "none": a local sandbox enforces it on this host (${plan.mechanism})`
    };
  }
  const reason = plan.reason ?? "no mechanism available";
  const shortReason = shortReasonFor(platform, plan.restriction, reason);
  const docker = (input.probeDocker ?? probeSandboxDocker)();
  const fixInput: SandboxNetworkFixInput = {
    requested: "none",
    platform,
    ...(plan.restriction !== undefined ? { restriction: plan.restriction } : {}),
    ...(reason.startsWith("no unshare executable") ? { missingUnshare: true } : {}),
    dockerUsable: docker.usable,
    ...(!docker.usable && docker.reason !== NO_DOCKER_EXECUTABLE ? { dockerInstalled: true } : {}),
    ...(!docker.usable && docker.userNamespaceRemap === true ? { dockerRemapsUserNamespaces: true } : {}),
    ...(!docker.usable && docker.rootless === true ? { dockerRootless: true } : {}),
    ...(input.dockerSwitch !== undefined ? { dockerSwitch: input.dockerSwitch } : {}),
    ...(input.fullOptIn !== undefined ? { fullOptIn: input.fullOptIn } : {})
  };
  const fix = sandboxNetworkFix(fixInput);
  const fixParts = sandboxNetworkFixParts(fixInput);
  const summary = docker.usable
    ? `network "none": a local sandbox cannot enforce it on this host (${shortReason}) and refuses every shell command; ` +
      `Docker ${docker.serverVersion} answers here, and a docker sandbox with network "none" enforces it`
    : `network "none": a local sandbox cannot enforce it on this host (${shortReason}), so its shell commands will be refused. Fix: ${fix}`;
  return {
    protocol: SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
    enforceable: false,
    mechanism: plan.mechanism,
    backend: docker.usable ? "docker" : "refused",
    reason,
    shortReason,
    ...(plan.restriction !== undefined ? { restriction: plan.restriction } : {}),
    docker,
    fix,
    fixParts,
    summary
  };
}

/**
 * The docker policy that holds a local policy's `network: "none"` on a host whose report says
 * `backend: "docker"`: the same root (mounted at `/workspace`), timeout, environment rules and command
 * lists, with `image` ({@link SANDBOX_NETWORK_NONE_DOCKER_IMAGE} unless given) and Docker's
 * `--network none`. Any other policy, or any other report, is returned unchanged; nothing turns the
 * network on.
 */
export function sandboxPolicyForNetworkNoneHost(
  policy: SandboxPolicy,
  host: SandboxNetworkNoneHostReport,
  options: { readonly image?: string } = {}
): SandboxPolicy {
  if (policy.mode !== "local" || policy.network !== "none" || host.backend !== "docker") return policy;
  const { mode: _mode, egressAllowlist: _egressAllowlist, provider: _provider, image: _image, ...rest } = policy;
  // A named root, not `root: policy.root ?? "."`: the options generator reads that shape as SandboxPolicy.root's default, and docker mode has none.
  const mountedRoot = policy.root ?? ".";
  return { mode: "docker", image: options.image ?? SANDBOX_NETWORK_NONE_DOCKER_IMAGE, ...rest, root: mountedRoot, network: "none" };
}
