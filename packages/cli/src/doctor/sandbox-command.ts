/**
 * `omega doctor sandbox [--json]`: this host's sandbox in full, the detail the chat launch's one `Sandbox:` line points
 * to (chat/sandbox-start-line.ts). It reads the receipt chat's `/sandbox` renders (`chatSandboxReceipt`) and prints
 * whether a local sandbox holds `network: "none"` here, the probe's answer, the kernel setting that restricts user
 * namespaces, Docker's answer, what is affected, the workspace project's sandbox, whether chat's own shell gets its
 * Linux mount namespace, each fix with what it gives up, and the line a chat launch here prints. It changes nothing:
 * no sysctl, no Docker setting, no file. Exit 0, or 2 for a bad argument.
 */
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  probeSandboxDocker,
  SANDBOX_MOUNT_NAMESPACE_UNAVAILABLE_WARNING, SANDBOX_UNIX_SOCKETS_OPEN_WARNING,
  resolveShell,
  shellResolutionDescription,
  shellResolutionErrorDescription,
  type SandboxDockerProbe,
  type SandboxMountNamespaceReport,
  type SandboxNetworkNoneHostReport
} from "@omega/core";
import { chatSandboxReceipt } from "../chat/sandbox-policy.js";
import {
  chatBenchmarkHardIsolationRequested,
  chatProjectNetworkSandbox,
  chatProjectSandboxOutcome,
  chatSandboxLineFor,
  CHAT_LANDLOCK_OFF_CAUSE,
  CHAT_PROJECT_SPEC_FILE,
  type ChatProjectNetworkSandbox
} from "../chat/sandbox-start-line.js";
import type { ChatCommandIo } from "../chat/types.js";
import { writeOut } from "../chat/utils.js";
import { maskEchoedSpan } from "../environment-variable-name.js";
import { ownField } from "../own-fields.js";

export const DOCTOR_SANDBOX_PROTOCOL = "omega-doctor-sandbox/v1";

export const DOCTOR_SANDBOX_USAGE = "usage: omega doctor sandbox [--json]\n";

export type DoctorSandboxShell =
  | { readonly available: true; readonly description: string }
  | { readonly available: false; readonly error: string };

/** `omega doctor sandbox --json`: one document. */
export interface DoctorSandboxReport {
  readonly protocol: typeof DOCTOR_SANDBOX_PROTOCOL;
  /** The POSIX executable used by chat shell, shell-syntax terminal_exec, and `!` quick shell. */
  readonly shell: DoctorSandboxShell;
  /** `describeSandboxNetworkNoneHost()` in chat's fix wording, as `/sandbox --json` carries it. */
  readonly networkNone: SandboxNetworkNoneHostReport;
  /** The workspace project's sandbox with network "none" (or a local one with "egress"), or null where `omega.agent.json` sets none. */
  readonly project: ChatProjectNetworkSandbox | null;
  /** Chat's own shell on Linux: its host mount-namespace support report (`/sandbox --json`'s `enforcement.shell.mountNamespace`), or null elsewhere. */
  readonly chatShellMountNamespace: SandboxMountNamespaceReport | null;
  /** Whether writes of chat's own shell are kept in the workspace on Linux (Landlock); left out elsewhere and for a simulated host. */
  readonly chatShellWrites?: "enforced" | "unenforced";
  /** Current runtime availability of chat's confined shell (distinct from static host support); null when not probed off Linux. */
  readonly chatShellAvailability?: {
    readonly available: boolean;
    readonly reason?: string;
    readonly hint?: string;
  } | null;
  /** The line a chat launch in this workspace prints, or null where it prints none. */
  readonly line: string | null;
  /**
   * Docker as a Docker-mode project with a named network or the host socket sees it. The host report skips
   * the Docker probe where it can confine a local sandbox, so this asks Docker directly there.
   */
  readonly projectDocker?: SandboxDockerProbe;
}

/**
 * The report for `workspaceRoot` on the host `io.sandboxNetworkHost` and `io.sandboxShellMountNamespace` simulate (unset:
 * this host). Its line counts chat's own shell as a chat launch with `io.env` does: on this host unless a benchmark's hard
 * isolation routes it to Docker.
 */
export function buildDoctorSandboxReport(
  workspaceRoot: string,
  io: Pick<ChatCommandIo, "sandboxNetworkHost" | "sandboxShellMountNamespace" | "env"> = {}
): DoctorSandboxReport {
  // The receipt `/sandbox` renders: the network-"none" report in chat's wording and chat's own shell plan, from one build.
  const receipt = chatSandboxReceipt(workspaceRoot, [], io.sandboxNetworkHost === undefined ? {} : { networkHost: io.sandboxNetworkHost });
  const networkNone = receipt.networkNone;
  const project = chatProjectNetworkSandbox(workspaceRoot);
  const shell: DoctorSandboxShell = (() => {
    try {
      return { available: true, description: shellResolutionDescription(resolveShell({ env: io.env ?? process.env })) };
    } catch (error) {
      return { available: false, error: shellResolutionErrorDescription(error) };
    }
  })();
  const projectDocker = project !== undefined && projectNeedsDocker(project)
    ? networkNone.docker ?? (io.sandboxNetworkHost?.probeDocker ?? probeSandboxDocker)()
    : undefined;
  const mountNamespace = io.sandboxShellMountNamespace !== undefined ? io.sandboxShellMountNamespace() : receipt.enforcement.shell.mountNamespace;
  const shellOnHost = !chatBenchmarkHardIsolationRequested(io.env ?? process.env);
  let chatShellAvailability: DoctorSandboxReport["chatShellAvailability"] = null;
  if (mountNamespace !== undefined) {
    if (!mountNamespace.enforced) {
      chatShellAvailability = {
        available: false,
        ...(mountNamespace.reason !== undefined ? { reason: mountNamespace.reason } : {})
      };
    } else if (process.platform === "linux" && io.sandboxShellMountNamespace === undefined) {
      const censusRefusal = probeLinuxSocketCensusReadiness(workspaceRoot);
      if (censusRefusal !== undefined) {
        chatShellAvailability = {
          available: false,
          reason: censusRefusal,
          hint: "Clean stale files under /tmp, /run, or /var/run so the Linux mount namespace socket census finishes under its 100,000-entry limit."
        };
      } else {
        chatShellAvailability = { available: true };
      }
    } else {
      chatShellAvailability = { available: true };
    }
  }
  const chatShellWrites = mountNamespace !== undefined && io.sandboxShellMountNamespace === undefined ? receipt.enforcement.shell.writeConfinement : undefined;
  return {
    protocol: DOCTOR_SANDBOX_PROTOCOL,
    networkNone,
    project: project ?? null,
    chatShellMountNamespace: mountNamespace ?? null,
    chatShellAvailability,
    ...(chatShellWrites !== undefined ? { chatShellWrites } : {}),
    shell,
    line: chatSandboxLineFor(project, networkNone, shellOnHost ? mountNamespace : undefined, undefined, shellOnHost && chatShellWrites === "unenforced") ?? null,
    ...(projectDocker !== undefined ? { projectDocker } : {})
  };
}

function projectNeedsDocker(project: ChatProjectNetworkSandbox): boolean {
  return project.mode === "docker" && (project.dockerNetwork !== undefined || project.dockerSocket === "host");
}

function dockerRow(report: SandboxNetworkNoneHostReport): string | undefined {
  const docker = report.docker;
  if (docker === undefined) return undefined;
  if (docker.usable) return `Docker: ${docker.serverVersion} answers; omega init writes a docker sandbox here`;
  return `Docker: not usable (${docker.reason})`;
}

function projectRow(
  workspaceRoot: string,
  project: ChatProjectNetworkSandbox | undefined,
  report: SandboxNetworkNoneHostReport,
  docker: SandboxDockerProbe | undefined = report.docker
): string {
  if (project === undefined) return `this project: no ${CHAT_PROJECT_SPEC_FILE} sandbox with network "none" or "egress" in ${workspaceRoot}`;
  const sets = `${project.file} sets a ${project.mode} sandbox with network "${project.network}"`;
  if (projectNeedsDocker(project)) {
    const connectivity = [
      ...(project.dockerNetwork !== undefined ? [`named Docker network "${project.dockerNetwork}"`] : []),
      ...(project.dockerSocket === "host" ? ["the host Docker socket (every command requires approval)"] : [])
    ].join(" and ");
    return `this project: ${sets} with ${connectivity}; Docker ${docker?.usable === true ? "is usable" : "is not usable here"}`;
  }
  if (report.enforceable) return `this project: ${sets}: this host confines it`;
  return `this project: ${sets}: ${chatProjectSandboxOutcome(project, report).replace(/^this project's /u, "its ")}`;
}

/** The executable shared by all shell-evaluating chat surfaces. */
function resolvedShellRow(shell: DoctorSandboxShell): string {
  return shell.available
    ? `resolved shell: ${shell.description}`
    : `resolved shell: unavailable (${shell.error})`;
}

/** Chat's own shell and its Linux mount namespace; undefined off Linux. */
function chatShellRow(
  mountNamespace: SandboxMountNamespaceReport | null,
  availability?: DoctorSandboxReport["chatShellAvailability"]
): string | undefined {
  if (mountNamespace === null) return undefined;
  if (!mountNamespace.enforced) {
    return `chat's shell: ${SANDBOX_MOUNT_NAMESPACE_UNAVAILABLE_WARNING}${mountNamespace.reason === undefined ? "" : ` (${mountNamespace.reason})`} ${SANDBOX_UNIX_SOCKETS_OPEN_WARNING}`;
  }
  if (availability !== undefined && availability !== null && !availability.available) {
    const reason = availability.reason ?? "confinement refused at runtime";
    const hint = availability.hint !== undefined ? ` — ${availability.hint}` : "";
    return `chat's shell: host supports Linux mount namespace, but runtime availability is degraded (${reason})${hint}`;
  }
  return "chat's shell: runs in its Linux mount namespace (protected paths read-only, home credential stores hidden)";
}

const LINUX_SOCKET_CENSUS_ROOTS = ["/run", "/var/run", "/tmp"] as const;
const LINUX_SOCKET_CENSUS_ENTRY_LIMIT = 100_000;

/**
 * Lightweight readiness check mirroring the Linux mount namespace socket census entry limit
 * so `omega doctor sandbox` separates static host support from live runtime availability.
 */
function probeLinuxSocketCensusReadiness(workspaceRoot: string): string | undefined {
  const skipRoot = path.resolve(workspaceRoot);
  let entries = 0;
  const visitedDirs = new Set<string>();
  const stack: string[] = [...LINUX_SOCKET_CENSUS_ROOTS];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let stat;
    try {
      stat = lstatSync(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const key = `${stat.dev}:${stat.ino}`;
    if (visitedDirs.has(key)) continue;
    visitedDirs.add(key);
    let children: string[];
    try {
      children = readdirSync(dir);
    } catch {
      continue;
    }
    for (const child of children) {
      entries += 1;
      if (entries > LINUX_SOCKET_CENSUS_ENTRY_LIMIT) {
        return `the Linux mount namespace socket census of ${LINUX_SOCKET_CENSUS_ROOTS.join(", ")} reached its ${LINUX_SOCKET_CENSUS_ENTRY_LIMIT.toLocaleString("en-US")}-entry limit (${dir})`;
      }
      const full = path.join(dir, child);
      if (full === skipRoot) continue;
      try {
        const childStat = lstatSync(full);
        if (childStat.isDirectory()) stack.push(full);
      } catch {
        // Ignore transient entries during census probe.
      }
    }
  }
  return undefined;
}

const CHAT_SHELL_WRITES_ROW = `chat's shell writes: not kept in the workspace (${CHAT_LANDLOCK_OFF_CAUSE})`;
/** The human report, one fact per row. */
export function formatDoctorSandboxReport(workspaceRoot: string, report: DoctorSandboxReport): string {
  const host = report.networkNone;
  const project = report.project ?? undefined;
  const rows: string[] = ["omega doctor sandbox: this host's sandbox", ""];
  if (host.enforceable) {
    rows.push(`  ✓ Local sandbox, network "none": enforced on this host (${host.mechanism})`);
    rows.push(`    ${projectRow(workspaceRoot, project, host, report.projectDocker ?? host.docker)}`);
    rows.push(`    ${resolvedShellRow(report.shell)}`);
    const shell = chatShellRow(report.chatShellMountNamespace, report.chatShellAvailability);
    if (shell !== undefined) rows.push(`    ${shell}`);
    if (report.chatShellWrites === "unenforced") rows.push(`    ${CHAT_SHELL_WRITES_ROW}`);
    rows.push(`    chat notice: ${report.line ?? "no sandbox line (this host confines the local sandbox)"}`);
    return `${rows.join("\n")}\n`;
  }
  rows.push('  ▲ Local sandbox, network "none": not enforceable on this host');
  rows.push(`    probe: ${host.reason ?? host.shortReason ?? "no mechanism"}`);
  const restriction = ownField(host, "restriction");
  if (restriction !== undefined) {
    rows.push(`    kernel setting: ${restriction.sysctl}=${restriction.value} restricts unprivileged user namespaces (${restriction.allow} allows them)`);
  }
  const docker = dockerRow(host);
  if (docker !== undefined) rows.push(`    ${docker}`);
  rows.push(
    `    affected: shell commands of a local sandbox that sets network "none" or "egress", such as the omega init project's, are refused; chat's own commands run with full network`
  );
  rows.push(`    ${projectRow(workspaceRoot, project, host, report.projectDocker ?? host.docker)}`);
  rows.push(`    ${resolvedShellRow(report.shell)}`);
  const shell = chatShellRow(report.chatShellMountNamespace, report.chatShellAvailability);
  if (shell !== undefined) rows.push(`    ${shell}`);
  if (report.chatShellWrites === "unenforced") rows.push(`    ${CHAT_SHELL_WRITES_ROW}`);
  const options = host.fixParts?.options ?? [];
  if (options.length > 0) {
    rows.push("    fix, any one of:");
    for (const option of options) {
      const risk = ownField(option, "risk");
      rows.push(`    - ${option.text}${risk !== undefined ? ` ${risk}` : ""}`);
    }
  } else if (host.fix !== undefined) {
    rows.push(`    fix: ${host.fix}`);
  }
  rows.push(`    chat notice: ${report.line ?? 'no sandbox line (nothing here asks for a network "none" or "egress" sandbox)'}`);
  return `${rows.join("\n")}\n`;
}

/** The first argument `omega doctor sandbox` does not take, named; undefined when every argument is one it reads. */
function doctorSandboxArgumentProblem(args: readonly string[]): string | undefined {
  const unknown = args.find((arg) => arg !== "--json" && arg !== "--help" && arg !== "-h");
  if (unknown === undefined) return undefined;
  return unknown.startsWith("-") ? `unknown flag ${unknown}.` : `unexpected argument ${unknown}.`;
}

/** `omega doctor sandbox`: the arguments after `sandbox`. */
export async function runDoctorSandboxCommand(
  args: readonly string[],
  io: ChatCommandIo & { readonly stderr?: { write(value: string): boolean } } = {}
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    writeOut(io, DOCTOR_SANDBOX_USAGE);
    return 0;
  }
  const problem = doctorSandboxArgumentProblem(args);
  if (problem !== undefined) {
    (io.stderr ?? process.stderr).write(`omega doctor sandbox: ${maskEchoedSpan(problem)}\n${DOCTOR_SANDBOX_USAGE}`);
    return 2;
  }
  const workspaceRoot = io.workspace ?? process.cwd();
  const report = buildDoctorSandboxReport(workspaceRoot, io);
  writeOut(io, args.includes("--json") ? `${JSON.stringify(report)}\n` : formatDoctorSandboxReport(workspaceRoot, report));
  return 0;
}

// The host sandbox row plain `omega doctor` shows, after the code above so the lines the docs cite stay where they are.

/** The id of the host sandbox row in `omega doctor` and its `--json` report. */
export const DOCTOR_HOST_SANDBOX_ID = "host-sandbox";

/** Where every fix and its trade-off is listed: a command that reports, not one that repairs, so it is a `fixHint`. */
const DOCTOR_HOST_SANDBOX_DETAILS = "omega doctor sandbox";

/**
 * Plain `omega doctor`'s row for this host's sandbox: a warning exactly where `omega doctor sandbox` reports something
 * not enforced (a local network-"none" sandbox it cannot hold, or chat's shell without its Linux mount namespace or Landlock),
 * naming the cause, what is exposed and the host-wide fix where a kernel setting is the cause. Undefined where the host
 * confines both, so a host that confines adds no row. The remedy has no single command, so the row carries a `fixHint`.
 */
export function checkHostSandbox(report: DoctorSandboxReport): (DoctorCheckResult & { readonly fixHint: string }) | undefined {
  const host = report.networkNone;
  const mount = report.chatShellMountNamespace;
  const shellUnconfined = mount !== null && !mount.enforced;
  const writesUnconfined = report.chatShellWrites === "unenforced" && !shellUnconfined;
  if (host.enforceable && !shellUnconfined && !writesUnconfined) return undefined;
  const restriction = ownField(host, "restriction");
  const userNamespacesRestricted = restriction !== undefined || /restricts unprivileged user namespaces/u.test(mount?.reason ?? "");
  const findings: string[] = [];
  if (shellUnconfined) {
    // The cause in a few words, as chat's launch line names it; a missing tool is named, since installing it is the fix.
    const cause = userNamespacesRestricted ? "no user namespaces" : mount.reason?.startsWith("missing ") === true ? mount.reason : "no mount namespace";
    findings.push(`chat's shell runs without filesystem isolation (${cause}), so the home directory's credential stores stay readable`);
  }
  if (writesUnconfined) findings.push(`chat's shell can change files outside the workspace (${CHAT_LANDLOCK_OFF_CAUSE})`);
  if (!host.enforceable) {
    findings.push(`a local sandbox with network "none" is not enforceable here (${host.shortReason ?? host.reason ?? "no mechanism"})`);
  }
  const sysctl = host.fixParts?.options.find((option) => option.text.includes("sysctl -w"));
  const risk = sysctl === undefined ? undefined : ownField(sysctl, "risk");
  const fixHint = sysctl !== undefined
    ? `${sysctl.text}${risk !== undefined ? ` ${risk}` : ""}; ${DOCTOR_HOST_SANDBOX_DETAILS} lists every fix`
    : `${DOCTOR_HOST_SANDBOX_DETAILS} lists every fix`;
  return {
    id: DOCTOR_HOST_SANDBOX_ID,
    group: "core",
    label: "shell sandbox",
    status: "warn",
    measured: findings.join("; "),
    expected: "chat's shell gets its Linux mount namespace and a local sandbox holds network \"none\" on this host",
    fixHint
  };
}

import type { DoctorCheckResult } from "./checks.js";
