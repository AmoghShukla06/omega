/**
 * The one `Sandbox:` line a chat launch prints about this host's sandbox, and only when it matters (Ready bar, RL: "one
 * line when the missing capability matters for what the user turned on"). It has up to two clauses:
 *
 * - chat's own shell: the session's tool runtime offers chat's shell tools (`shell`, `terminal_exec`) and runs them on
 *   this host ({@link chatOwnShellOnHost}), AND this host gives that shell no Linux mount namespace (the answer
 *   `omega doctor sandbox` prints as its `chat's shell` row: restricted unprivileged user namespaces, as on Ubuntu 24.04
 *   by default). Its commands then run without filesystem isolation: protected paths are put back after a command, not
 *   made read-only before it, and the home credential stores stay readable.
 * - the workspace's project: the host cannot confine a local sandbox with `network: "none"`
 *   (`describeSandboxNetworkNoneHost`: restricted unprivileged user namespaces, no mechanism on Windows), AND the
 *   workspace's agent spec (`omega.agent.json`, which `omega init` and the personal-agent templates write) sets a sandbox
 *   with `network: "none"`, or a local one with `network: "egress"`, which needs the same network namespace and more. On
 *   such a host those shell commands are refused (or, for a docker sandbox, need Docker).
 *
 * Where both apply the line joins them; where neither does the launch prints nothing about the sandbox. Chat's own
 * commands run with full network, so none of them is refused for this. Code scripts get a clause only beside the shell's:
 * where code scripts are on for the session and the launcher choice (the probes a script's first run makes) picks Docker,
 * the line adds `code scripts run in Docker`. `omega doctor sandbox` (doctor/sandbox-command.ts) prints the full detail: the
 * probe, what is affected, Docker's answer and each fix. Only what is printed depends on this; which sandbox runs a
 * command, and where, is decided elsewhere and does not read it.
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { SandboxMountNamespaceReport, SandboxNetworkNoneHostReport } from "@omega/core";
import { ownField } from "../own-fields.js";

/** Chat's own shell tools: the built-in tools that run a command line on the session's sandbox. */
export const CHAT_OWN_SHELL_TOOL_NAMES: readonly string[] = Object.freeze(["shell", "terminal_exec"]);

/** The switch that routes chat's own shell tools to a benchmark's Docker sandbox; `createChatToolRuntime` reads it. */
export const CHAT_BENCHMARK_HARD_ISOLATION_ENV = "OMEGA_TUI_SIM_HARD_ISOLATION";

/** Whether `env` asks for a benchmark's hard isolation, which runs chat's own shell tools in Docker, off this host. */
export function chatBenchmarkHardIsolationRequested(env: NodeJS.ProcessEnv): boolean {
  return env[CHAT_BENCHMARK_HARD_ISOLATION_ENV] === "1";
}

/**
 * Whether the session's tool runtime offers chat's own shell tools and runs them on this host: its tool list names one,
 * and no benchmark hard isolation routes them to Docker (`ChatToolRuntime.hardIsolationProven`).
 */
export function chatOwnShellOnHost(runtime: { readonly tools: readonly { readonly name: string }[]; readonly hardIsolationProven: boolean }): boolean {
  return !runtime.hardIsolationProven && runtime.tools.some((tool) => CHAT_OWN_SHELL_TOOL_NAMES.includes(tool.name));
}

/** Chat's own shell for the launch line: whether the session runs it on this host, and its mount namespace, asked only then. */
export interface ChatOwnShell {
  readonly onHost: boolean;
  /** The report `omega doctor sandbox` prints as its `chat's shell` row; undefined off Linux or with confinement off. */
  readonly mountNamespace: () => SandboxMountNamespaceReport | undefined;
  /** The same live report used by the shell runtime, including non-Linux write confinement availability. */
  readonly confinement?: () => { readonly shell: { readonly writeConfinement: "enforced" | "unenforced"; readonly mountNamespace?: SandboxMountNamespaceReport } };
}

/**
 * The line's clause for chat's own shell where this host gives it no mount namespace. the approval gate then
 * lets no command run unasked, so the clause says why nothing auto-runs.
 */
export const CHAT_SHELL_UNCONFINED_CLAUSE = "the shell tool runs without filesystem isolation, so every command asks first";

/** The cause and the clause where the mount namespace is there and only Landlock is missing: stores are hidden, writes are not confined. */
export const CHAT_LANDLOCK_OFF_CAUSE = "Landlock is off: it needs python3 and a kernel that has it";
export const CHAT_SHELL_WRITES_UNCONFINED_CLAUSE = "shell commands can change files outside the workspace, so every command asks first";
/** The clause for code scripts, said only where the host has no user namespaces (so no bubblewrap) and Docker answers. */
export const CHAT_CODE_SCRIPTS_DOCKER_CLAUSE = "code scripts run in Docker";

/** Where the launch line sends the reader for the detail. */
export const CHAT_SANDBOX_DETAILS_COMMAND = "omega doctor sandbox";

/** The agent spec file a chat workspace's project keeps its sandbox in (`omega init` writes it). */
export const CHAT_PROJECT_SPEC_FILE = "omega.agent.json";

/** The largest spec file the launch reads; a bigger one is not an agent spec `omega init` wrote. */
const CHAT_PROJECT_SPEC_MAX_BYTES = 1024 * 1024;

/** A project sandbox whose network setting needs a network namespace on Linux: the spec file, the mode and the setting. */
export interface ChatProjectNetworkSandbox {
  readonly file: string;
  readonly mode: "local" | "docker";
  readonly network: "none" | "egress" | "full";
  /** The allowlist required to enforce a local `network: "egress"` sandbox. */
  readonly egressAllowlist?: readonly string[];
  readonly dockerNetwork?: string;
  readonly dockerSocket?: "host";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The spec file's text when it is a regular file of a sane size; undefined otherwise (a FIFO or device is not read). */
function readSpecFile(file: string): string | undefined {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > CHAT_PROJECT_SPEC_MAX_BYTES) return undefined;
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The workspace project's sandbox when it is a local or docker sandbox with `network: "none"`, or a local one with
 * `network: "egress"`, read from `<workspaceRoot>/omega.agent.json`; undefined when the file is absent, not a regular
 * file, over 1 MiB, not a JSON object, or its sandbox asks for anything else. It does not throw.
 */
export function chatProjectNetworkSandbox(workspaceRoot: string): ChatProjectNetworkSandbox | undefined {
  const file = path.join(path.resolve(workspaceRoot), CHAT_PROJECT_SPEC_FILE);
  const text = readSpecFile(file);
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const sandbox = ownField(parsed, "sandbox");
  if (!isRecord(sandbox)) return undefined;
  const mode = ownField(sandbox, "mode");
  const network = ownField(sandbox, "network");
  const rawEgressAllowlist = ownField(sandbox, "egressAllowlist");
  // Keep malformed egress policies as an empty list so setup can fail closed instead of
  // treating a missing or non-array allowlist as an enforceable policy.
  const egressAllowlist = network === "egress"
    ? Array.isArray(rawEgressAllowlist) && rawEgressAllowlist.every((entry): entry is string => typeof entry === "string")
      ? rawEgressAllowlist
      : []
    : undefined;
  const dockerNetwork = ownField(sandbox, "dockerNetwork");
  const dockerSocket = ownField(sandbox, "dockerSocket");
  const namedDockerNetwork = typeof dockerNetwork === "string" ? dockerNetwork : undefined;
  if (mode === "docker" && (network === "none" || namedDockerNetwork !== undefined || dockerSocket === "host")) {
    return { file, mode, network: network === "none" ? network : "full", ...(namedDockerNetwork !== undefined ? { dockerNetwork: namedDockerNetwork } : {}), ...(dockerSocket === "host" ? { dockerSocket } : {}) };
  }
  if (network === "none" && mode === "local") return { file, mode, network };
  if (network === "egress" && mode === "local") return { file, mode, network, egressAllowlist: egressAllowlist! };
  return undefined;
}

/** Why chat's shell gets no mount namespace, in a few words: `no user namespaces` where the probe could not make one. */
function chatShellHostCause(mountNamespace: SandboxMountNamespaceReport): string {
  return /user and mount namespace could not be made|restricts unprivileged user namespaces/u.test(mountNamespace.reason ?? "") ? "no user namespaces" : "no mount namespace";
}

/** Why the host cannot confine it, in a few words: `no user namespaces` where a kernel setting restricts them. */
function chatSandboxHostCause(report: SandboxNetworkNoneHostReport): string {
  if (ownField(report, "restriction") !== undefined) return "no user namespaces";
  return report.shortReason ?? "no mechanism";
}

/** What happens to the project's shell commands on this host, as the line's middle clause. */
export function chatProjectSandboxOutcome(project: ChatProjectNetworkSandbox, report: SandboxNetworkNoneHostReport): string {
  if (project.mode === "docker") {
    return report.docker?.usable === true
      ? "this project's agent shell commands run in Docker (chat's own shell runs on the host)"
      : "this project's shell commands need Docker, which is not usable here";
  }
  return project.network === "none" && report.backend === "docker"
    ? "this project's shell commands are refused; a docker sandbox works here"
    : "this project's shell commands are refused";
}

/**
 * The launch's one line, without indent or newline, or undefined when nothing is printed. `host` is asked only when
 * the workspace's project sets such a sandbox, and `shell.mountNamespace` only when the session runs chat's own shell on
 * this host, so a launch with neither runs no probe for this.
 */
export type ChatSandboxNetworkHost = (project?: ChatProjectNetworkSandbox) => SandboxNetworkNoneHostReport;

export function chatSandboxStartLine(workspaceRoot: string, host: ChatSandboxNetworkHost, shell?: ChatOwnShell, scriptsLauncher?: ChatCodeScriptsLauncher): string | undefined {
  const project = chatProjectNetworkSandbox(workspaceRoot);
  const shellOnHost = shell?.onHost === true;
  if (project === undefined && !shellOnHost) return undefined;
  const confinement = shellOnHost ? shell.confinement?.() : undefined;
  const mountNamespace = confinement?.shell.mountNamespace ?? (shellOnHost ? shell.mountNamespace() : undefined);
  return chatSandboxLineFor(project, project === undefined ? undefined : host(project), mountNamespace, scriptsLauncher, confinement?.shell.writeConfinement === "unenforced");
}

/**
 * The line for a known project sandbox, host report and chat shell mount namespace (pass it only where the session runs
 * chat's own shell on this host); undefined where neither clause applies. The cause is the host report's where the
 * project's clause applies, the mount namespace probe's otherwise. `scriptsLauncher` is the launcher this session's code
 * scripts would really use ({@link chatCodeScriptsLauncher}); the code scripts clause is said only where it is `docker`.
 * Left out (code scripts off, or a caller that does not know), the line says nothing about scripts.
 */
export function chatSandboxLineFor(
  project: ChatProjectNetworkSandbox | undefined,
  report: SandboxNetworkNoneHostReport | undefined,
  chatShellMountNamespace?: SandboxMountNamespaceReport,
  scriptsLauncher?: ChatCodeScriptsLauncher,
  shellWriteUnconfined = false
): string | undefined {
  const projectClause = project !== undefined && report !== undefined && !report.enforceable ? chatProjectSandboxOutcome(project, report) : undefined;
  const shellUnconfined = shellWriteUnconfined || (chatShellMountNamespace !== undefined && !chatShellMountNamespace.enforced);
  if (projectClause === undefined && !shellUnconfined) return undefined;
  const cause = projectClause !== undefined && report !== undefined
    ? chatSandboxHostCause(report)
    : chatShellMountNamespace !== undefined
      ? chatShellMountNamespace.enforced ? CHAT_LANDLOCK_OFF_CAUSE : chatShellHostCause(chatShellMountNamespace)
      : "no filesystem confinement";
  // Code scripts run in Docker only where they are switched on for the session and the launcher choice picked Docker.
  const scriptsInDocker = shellUnconfined && scriptsLauncher === "docker";
  const clauses = [...(shellUnconfined ? [chatShellMountNamespace?.enforced === true ? CHAT_SHELL_WRITES_UNCONFINED_CLAUSE : CHAT_SHELL_UNCONFINED_CLAUSE] : []), ...(scriptsInDocker ? [CHAT_CODE_SCRIPTS_DOCKER_CLAUSE] : []), ...(projectClause !== undefined ? [projectClause] : [])];
  return `Sandbox: restricted on this host (${cause}): ${clauses.join("; ")}. Details: ${CHAT_SANDBOX_DETAILS_COMMAND}`;
}

/**
 * The launcher code scripts would use in this session: `docker` or `bwrap` as {@link resolveOrchestrationLauncher} picks
 * it (the same probes a script's first run makes), `none` where no launcher passes, and undefined where code scripts are
 * off for this session (nothing is probed then).
 */
export type ChatCodeScriptsLauncher = "docker" | "bwrap" | "sandbox-exec" | "none";

export async function chatCodeScriptsLauncher(scriptsOn: boolean, workspaceRoot?: string): Promise<ChatCodeScriptsLauncher | undefined> {
  if (!scriptsOn) return undefined;
  try {
    const choice = await (await import("./orchestration-script-launcher.js")).resolveOrchestrationLauncher(workspaceRoot !== undefined ? { workspaceRoot } : {});
    return choice.ok ? choice.launcher.kind : "none";
  } catch {
    return "none";
  }
}

/**
 * The launch line for a session: {@link chatSandboxStartLine}, with the launcher choice asked only where code scripts are on
 * and the line names the unconfined shell (the one place the code scripts clause can appear), so other launches probe
 * nothing more. The shell's mount namespace is asked once.
 */
export async function chatSessionSandboxStartLine(
  workspaceRoot: string, host: ChatSandboxNetworkHost, shell: ChatOwnShell | undefined, scriptsOn: boolean
): Promise<string | undefined> {
  let asked: { readonly report: SandboxMountNamespaceReport | undefined } | undefined;
  let confinementAsked: { readonly report: ReturnType<NonNullable<ChatOwnShell["confinement"]>> } | undefined;
  const getConfinement = shell?.confinement;
  const once: ChatOwnShell | undefined = shell === undefined ? undefined : {
    onHost: shell.onHost,
    mountNamespace: () => (asked ??= { report: shell.mountNamespace() }).report,
    ...(getConfinement === undefined ? {} : { confinement: () => (confinementAsked ??= { report: getConfinement() }).report })
  };
  const confinement = once?.onHost === true ? once.confinement?.() : undefined;
  const mountNamespace = confinement?.shell.mountNamespace ?? (once?.onHost === true ? once.mountNamespace() : undefined);
  const shellUnconfined = confinement?.shell.writeConfinement === "unenforced" || (mountNamespace !== undefined && !mountNamespace.enforced);
  return chatSandboxStartLine(workspaceRoot, host, once, shellUnconfined ? await chatCodeScriptsLauncher(scriptsOn, workspaceRoot) : undefined);
}

