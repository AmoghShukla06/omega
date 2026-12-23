import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelResponse,
  type ModelStreamEvent,
  type SandboxDockerProbe,
  type SandboxMountNamespaceReport,
  type SandboxNetworkNoneHostInput
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { runDoctorCli } from "../doctor/doctor-command.js";
import { chatNetworkNoneHost, chatSandboxNetworkHost } from "./sandbox-policy.js";
import * as startLine from "./sandbox-start-line.js";

// The launcher choice (bubblewrap, else Docker, each by its probe) is seamed: a launch test sets what it picks, and by
// default it follows the simulated host's Docker answer. The real host is not probed.
const launcherSeam = vi.hoisted(() => ({ kind: undefined as "docker" | "bwrap" | "none" | undefined, calls: 0 }));
vi.mock("./orchestration-script-launcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./orchestration-script-launcher.js")>();
  return {
    ...actual,
    resolveOrchestrationLauncher: async () => {
      launcherSeam.calls += 1;
      const kind = launcherSeam.kind;
      return kind === "docker" || kind === "bwrap"
        ? { ok: true, launcher: { kind } as never, tried: [] }
        : { ok: false, message: "no launcher passed its probe", tried: [] };
    }
  };
});
type LauncherPick = "docker" | "bwrap" | "none";
/** What the seamed launcher choice picks for a launch on `host`: the given pick, else Docker where the host's Docker answers. */
function pickLauncher(host: SandboxNetworkNoneHostInput, pick?: LauncherPick): void {
  if (pick !== undefined) {
    launcherSeam.kind = pick;
    return;
  }
  try {
    launcherSeam.kind = host.probeDocker?.().usable === true ? "docker" : "none";
  } catch {
    launcherSeam.kind = "none";
  }
}
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";

// Cross-area contract: "When the host cannot confine the local sandbox (no unprivileged user namespaces /
// apparmor restriction) AND what the user turned on needs it, print exactly ONE line: `Sandbox: restricted on this host
// (no user namespaces): code scripts run in Docker. Details: omega doctor sandbox`, the middle clause adapted to what
// happens on that host. Otherwise (nothing the session enabled needs it, or the host confines fine): print nothing about
// the sandbox at launch. `omega doctor sandbox` prints the full detail." At 9ec32be4 every first launch printed the
// network-"none" note, about 600 characters (eight rows of an 80-column terminal), in an empty directory too.
//
// What needs it in a chat workspace: the project's agent spec (`omega.agent.json`, which `omega init` writes) asking for
// a sandbox with `network: "none"`; chat's own commands run with full network. The host is simulated through the
// confinement probe's seam and a Docker seam; the real host is not changed.

const RESTRICTED_PROBE = () => ({
  ok: false as const,
  // What this probe printed on an Ubuntu 24.04 VM (kernel.apparmor_restrict_unprivileged_userns=1).
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net --pid --fork --kill-child true`: unshare: write failed /proc/self/uid_map: Operation not permitted; `/usr/bin/unshare --user --map-root-user --net --pid --fork --kill-child true`: unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const RESTRICTED_EGRESS_PROBE = () => ({
  ok: false as const,
  reason: "an egress network namespace could not be created (no ip executable)",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const ubuntu = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({
  platform: "linux",
  probeNamespace: RESTRICTED_PROBE,
  probeEgressNamespace: RESTRICTED_EGRESS_PROBE,
  probeDocker: () => docker
});
/** A host whose probes throw: a launch that asks them fails, so a launch that passes asked neither. */
const UNASKED: SandboxNetworkNoneHostInput = {
  platform: "linux",
  probeNamespace: () => {
    throw new Error("the namespace probe was asked");
  },
  probeDocker: () => {
    throw new Error("Docker was asked");
  }
};
const HOLDS: SandboxNetworkNoneHostInput = {
  platform: "darwin",
  hasExecutable: () => true,
  probeDocker: () => {
    throw new Error("Docker was asked on a host that holds none");
  }
};

/** Chat's own shell on a host that makes its mount namespace: the seam pins it, so the cells above test the project clause alone. */
const MOUNT_HOLDS: SandboxMountNamespaceReport = { enforced: true, readOnlyPaths: [], hiddenPaths: [], skipped: [] };
/** Chat's own shell where the mount namespace probe fails, as on an Ubuntu 24.04 VM (kernel.apparmor_restrict_unprivileged_userns=1). */
const MOUNT_RESTRICTED: SandboxMountNamespaceReport = {
  enforced: false,
  readOnlyPaths: [],
  hiddenPaths: [],
  skipped: [],
  reason:
    "a user and mount namespace could not be made (unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces"
};
/** A mount probe that throws: a launch that asks it fails, so a launch that passes did not ask it. */
const MOUNT_UNASKED = (): SandboxMountNamespaceReport => {
  throw new Error("the mount namespace probe was asked");
};
type MountHost = SandboxMountNamespaceReport | (() => SandboxMountNamespaceReport);
const mountSeam = (mount: MountHost): (() => SandboxMountNamespaceReport | undefined) => (typeof mount === "function" ? mount : () => mount);

const LINE_REFUSED = "Sandbox: restricted on this host (no user namespaces): this project's shell commands are refused. Details: omega doctor sandbox";
const LINE_REFUSED_DOCKER_WORKS =
  "Sandbox: restricted on this host (no user namespaces): this project's shell commands are refused; a docker sandbox works here. Details: omega doctor sandbox";
const LINE_DOCKER =
  "Sandbox: restricted on this host (no user namespaces): this project's agent shell commands run in Docker (chat's own shell runs on the host). Details: omega doctor sandbox";
const LINE_DOCKER_MISSING =
  "Sandbox: restricted on this host (no user namespaces): this project's shell commands need Docker, which is not usable here. Details: omega doctor sandbox";

const LINE_SHELL = "Sandbox: restricted on this host (no user namespaces): the shell tool runs without filesystem isolation, so every command asks first. Details: omega doctor sandbox";
const LINE_SHELL_DOCKER =
  "Sandbox: restricted on this host (no user namespaces): the shell tool runs without filesystem isolation, so every command asks first; code scripts run in Docker. Details: omega doctor sandbox";
const LINE_SHELL_DOCKER_REFUSED =
  "Sandbox: restricted on this host (no user namespaces): the shell tool runs without filesystem isolation, so every command asks first; code scripts run in Docker; this project's shell commands are refused; a docker sandbox works here. Details: omega doctor sandbox";
const LINE_SHELL_REFUSED =
  "Sandbox: restricted on this host (no user namespaces): the shell tool runs without filesystem isolation, so every command asks first; this project's shell commands are refused. Details: omega doctor sandbox";

type ProjectSandbox = "none" | "local-network-none" | "docker-network-none" | "local-network-full" | "local-network-egress" | "spec-is-directory";

const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

/** A workspace; with a project, an `omega.agent.json` whose sandbox is the one `omega init` writes for that case. */
async function workspace(project: ProjectSandbox, setupCompleted = false): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-line-"));
  created.push(root);
  const sandbox =
    project === "local-network-none" ? { mode: "local", root: ".", network: "none" }
      : project === "docker-network-none" ? { mode: "docker", image: "node:22-bookworm-slim", root: "./workspace", network: "none" }
        : project === "local-network-full" ? { mode: "local", root: ".", network: "full" }
          : project === "local-network-egress" ? { mode: "local", root: ".", network: "egress", egressAllowlist: ["api.example.com"] }
            : undefined;
  if (project === "spec-is-directory") await mkdir(path.join(root, "omega.agent.json"));
  if (sandbox !== undefined) {
    await writeFile(path.join(root, "omega.agent.json"), `${JSON.stringify({ id: "fixture-agent", model: "echo", sandbox }, null, 2)}\n`);
  }
  if (setupCompleted) {
    const setupConfig = `${JSON.stringify({ chat: { setup: { completedAt: "2026-12-19T00:00:00.000Z" } } })}\n`;
    // Keep completion in the user scope so the test is not accidentally satisfied by trust-gated project setup.
    await writeFile(path.join(root, "config.json"), setupConfig);
    await mkdir(path.join(root, ".omega"), { recursive: true });
    await writeFile(path.join(root, ".omega", "chat.config.json"), setupConfig);
  }
  return root;
}

/** Not asked: every session below exits before any model turn. */
class SilentProvider implements ModelProvider {
  readonly id = "fixture-sandbox-line";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    throw new Error("no model turn was expected");
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<ModelStreamEvent> {
    throw new Error("no model turn was expected");
  }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

/** A line-mode first launch (a terminal, nothing to resume, setup not completed) that exits at once: what it printed. */
async function lineModeLaunch(
  project: ProjectSandbox,
  host: SandboxNetworkNoneHostInput,
  options: { readonly json?: boolean; readonly isTty?: boolean; readonly mount?: MountHost; readonly scripts?: boolean; readonly launcher?: LauncherPick; readonly setupCompleted?: boolean } = {}
): Promise<string> {
  const root = await workspace(project, options.setupCompleted ?? false);
  pickLauncher(host, options.launcher);
  const buffer: string[] = [];
  const code = await chatCommand(["--model", "fixture", "--session", "sandbox-line", ...(options.scripts === false ? [] : ["--orchestration-scripts"]), ...(options.json === true ? ["--json"] : [])], {
    stdout: { write: (value: string) => buffer.push(value) > 0 },
    isTty: options.isTty ?? true,
    provider: new SilentProvider(),
    workspace: root,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: lines(["/exit"]),
    ...(options.setupCompleted === true ? { env: { OMEGA_HOME: root } as NodeJS.ProcessEnv } : {}),
    sandboxNetworkHost: host,
    sandboxShellMountNamespace: mountSeam(options.mount ?? MOUNT_HOLDS)
  });
  expect(code).toBe(0);
  return buffer.join("");
}

/** Every printed line that is about the sandbox's host confinement. */
function sandboxHostLines(transcript: string): string[] {
  return transcript.split("\n").filter((line) => /Sandbox:|network "none"|user namespaces|omega doctor sandbox/u.test(line));
}

/** The full-screen chat's first launch (the default for a person in a terminal): its messages. */
async function fullScreenLaunch(project: ProjectSandbox, host: SandboxNetworkNoneHostInput, mount: MountHost = MOUNT_HOLDS, scripts = true, launcher?: LauncherPick, setupCompleted = false): Promise<TuiMessage[]> {
  const root = await workspace(project, setupCompleted);
  pickLauncher(host, launcher);
  const messages: TuiMessage[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {}
  };
  const controller: ChatTuiController = createLiveTuiController({
    io: {
      provider: new SilentProvider(),
      memory: new InMemoryMemoryStore(),
      workspace: root,
      ...(setupCompleted ? { env: { OMEGA_HOME: root } as NodeJS.ProcessEnv } : {}),
      sandboxNetworkHost: host,
      sandboxShellMountNamespace: mountSeam(mount)
    },
    args: ["--model", "fixture", "--no-society-auto", ...(scripts ? ["--orchestration-scripts"] : [])],
    workspaceRoot: root
  });
  try {
    await controller.start(handlers);
  } finally {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  return messages;
}

function sandboxHostMessages(messages: readonly TuiMessage[]): TuiMessage[] {
  return messages.filter((message) => message.id === "sys-network-none" || sandboxHostLines(message.text).length > 0);
}

/** `omega doctor sandbox` in `root`: exit code, standard output and standard error. */
async function doctorSandbox(
  root: string,
  host: SandboxNetworkNoneHostInput,
  extra: readonly string[] = [],
  mount: MountHost = MOUNT_HOLDS
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runDoctorCli(["sandbox", ...extra], {
    stdout: { write: (value: string) => out.push(value) > 0 },
    stderr: { write: (value: string) => err.push(value) > 0 },
    workspace: root,
    env: {},
    sandboxNetworkHost: host,
    sandboxShellMountNamespace: mountSeam(mount)
  });
  return { code, out: out.join(""), err: err.join("") };
}

describe("line mode: the launch's sandbox line, only when it matters", () => {
  it("names a shell whose kernel write confinement is unavailable even without a Linux mount report", () => {
    expect(startLine.chatSandboxLineFor(undefined, undefined, undefined, undefined, true)).toBe("Sandbox: restricted on this host (no filesystem confinement): the shell tool runs without filesystem isolation, so every command asks first. Details: omega doctor sandbox");
  });

  it("restricted host, nothing in the session asks for a network-none sandbox: no sandbox line at all", async () => {
    const transcript = await lineModeLaunch("none", ubuntu(DOCKER_ABSENT));
    expect(sandboxHostLines(transcript)).toEqual([]);
    expect(transcript).toContain("Setup is incomplete.");
  });

  it("restricted host, a project sandbox with full network: no sandbox line", async () => {
    expect(sandboxHostLines(await lineModeLaunch("local-network-full", ubuntu(DOCKER_ABSENT)))).toEqual([]);
  });

  it("keeps the project warning after setup.completedAt is recorded", async () => {
    const transcript = await lineModeLaunch("local-network-none", ubuntu(DOCKER_ABSENT), { setupCompleted: true });
    expect(sandboxHostLines(transcript)).toEqual([`  ${LINE_REFUSED}`]);
  });

  it("uses the exact egress probe instead of the network-none probe", async () => {
    const host: SandboxNetworkNoneHostInput = {
      platform: "linux",
      probeNamespace: () => { throw new Error("network-none probe must not decide egress"); },
      probeEgressNamespace: () => ({
        ok: true as const,
        executable: "/usr/bin/unshare",
        args: ["--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child", "--"],
        ip: "/usr/sbin/ip",
        setpriv: "/usr/bin/setpriv"
      }),
      probeDocker: () => DOCKER_ABSENT
    };
    const root = await workspace("local-network-egress");
    expect(startLine.chatSandboxStartLine(root, (project) => chatSandboxNetworkHost(project, host))).toBeUndefined();
  });

  it("warns when egress is refused even if network-none is enforceable", async () => {
    const host: SandboxNetworkNoneHostInput = {
      platform: "linux",
      probeNamespace: () => ({ ok: true as const, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] }),
      probeEgressNamespace: () => ({ ok: false as const, reason: "no ip executable", missingIp: true }),
      probeDocker: () => DOCKER_ABSENT
    };
    const root = await workspace("local-network-egress");
    expect(startLine.chatSandboxStartLine(root, (project) => chatSandboxNetworkHost(project, host))).toContain("this project's shell commands are refused");
  });

  it("restricted host, no Docker, the project's local network-none sandbox: exactly one line, its commands are refused", async () => {
    const transcript = await lineModeLaunch("local-network-none", ubuntu(DOCKER_ABSENT));
    expect(sandboxHostLines(transcript)).toEqual([`  ${LINE_REFUSED}`]);
    expect(transcript.indexOf(LINE_REFUSED)).toBeLessThan(transcript.indexOf("Setup is incomplete."));
  });

  it("restricted host, Docker answers, the project's local network-none sandbox: one line, refused and a docker sandbox works", async () => {
    expect(sandboxHostLines(await lineModeLaunch("local-network-none", ubuntu(DOCKER_PRESENT)))).toEqual([`  ${LINE_REFUSED_DOCKER_WORKS}`]);
  });

  it("restricted host, Docker answers, the project's docker network-none sandbox: one line, its commands run in Docker", async () => {
    expect(sandboxHostLines(await lineModeLaunch("docker-network-none", ubuntu(DOCKER_PRESENT)))).toEqual([`  ${LINE_DOCKER}`]);
  });

  it("restricted host, no Docker, the project's docker network-none sandbox: one line, it needs Docker", async () => {
    expect(sandboxHostLines(await lineModeLaunch("docker-network-none", ubuntu(DOCKER_ABSENT)))).toEqual([`  ${LINE_DOCKER_MISSING}`]);
  });

  it("restricted host, the project's local egress sandbox: exactly one line, its commands are refused", async () => {
    expect(sandboxHostLines(await lineModeLaunch("local-network-egress", ubuntu(DOCKER_PRESENT)))).toEqual([`  ${LINE_REFUSED}`]);
  });

  it("a host that confines: no sandbox line with or without the project's network-none sandbox", async () => {
    expect(sandboxHostLines(await lineModeLaunch("none", HOLDS))).toEqual([]);
    expect(sandboxHostLines(await lineModeLaunch("local-network-none", HOLDS))).toEqual([]);
  });

  it("without a project sandbox the launch asks the host nothing for its line", async () => {
    expect(sandboxHostLines(await lineModeLaunch("none", UNASKED))).toEqual([]);
    expect(sandboxHostLines(await lineModeLaunch("spec-is-directory", UNASKED))).toEqual([]);
  });

  it("--json and a launch that is not a terminal print no sandbox line, even for the project's network-none sandbox", async () => {
    expect(sandboxHostLines(await lineModeLaunch("local-network-none", ubuntu(DOCKER_ABSENT), { json: true }))).toEqual([]);
    expect(sandboxHostLines(await lineModeLaunch("local-network-none", ubuntu(DOCKER_ABSENT), { isTty: false }))).toEqual([]);
  });
});

describe("full screen: the launch's sandbox line, only when it matters", () => {
  it("restricted host, nothing in the session asks for a network-none sandbox: no sandbox message", async () => {
    expect(sandboxHostMessages(await fullScreenLaunch("none", ubuntu(DOCKER_ABSENT)))).toEqual([]);
  }, 30_000);

  it("restricted host, no Docker, the project's local network-none sandbox: exactly one system message, the line", async () => {
    expect(sandboxHostMessages(await fullScreenLaunch("local-network-none", ubuntu(DOCKER_ABSENT)))).toEqual([
      { id: "sys-network-none", role: "system", text: LINE_REFUSED }
    ]);
  }, 30_000);

  it("restricted host, Docker answers, the project's docker network-none sandbox: one message, its commands run in Docker", async () => {
    expect(sandboxHostMessages(await fullScreenLaunch("docker-network-none", ubuntu(DOCKER_PRESENT)))).toEqual([
      { id: "sys-network-none", role: "system", text: LINE_DOCKER }
    ]);
  }, 30_000);

  it("a host that confines: no sandbox message with or without the project's network-none sandbox", async () => {
    expect(sandboxHostMessages(await fullScreenLaunch("none", HOLDS))).toEqual([]);
    expect(sandboxHostMessages(await fullScreenLaunch("local-network-none", HOLDS))).toEqual([]);
  }, 30_000);

  it("keeps the project warning after setup.completedAt is recorded", async () => {
    expect(sandboxHostMessages(await fullScreenLaunch("local-network-none", ubuntu(DOCKER_ABSENT), MOUNT_HOLDS, true, undefined, true))).toEqual([
      { id: "sys-network-none", role: "system", text: LINE_REFUSED }
    ]);
  }, 30_000);

  it("without a project sandbox the launch asks the host nothing for its line", async () => {
    expect(sandboxHostMessages(await fullScreenLaunch("none", UNASKED))).toEqual([]);
  }, 30_000);
});

describe("omega doctor sandbox: the full detail", () => {
  it("restricted host, no Docker: the probe, the kernel setting, Docker's answer, what is affected and each fix", async () => {
    const root = await workspace("none");
    const { code, out, err } = await doctorSandbox(root, ubuntu(DOCKER_ABSENT));
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain('Local sandbox, network "none": not enforceable on this host');
    expect(out).toContain(`probe: ${RESTRICTED_PROBE().reason}`);
    expect(out).toContain("kernel setting: kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces (0 allows them)");
    expect(out).toContain("Docker: not usable (no docker executable on PATH)");
    expect(out).toContain(`affected: shell commands of a local sandbox that sets network "none" or "egress", such as the omega init project's, are refused; chat's own commands run with full network`);
    expect(out).toContain(`this project: no omega.agent.json sandbox with network "none" or "egress" in ${root}`);
    expect(out).toContain('    - install Docker and use a docker sandbox with "network": "none" (omega init writes one where Docker answers)');
    expect(out).toContain("    - allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 (lowers a kernel protection for the whole machine)");
    expect(out).toContain('    - opt in to full network with "network": "full" in the spec (no network isolation');
    expect(out).toContain('chat notice: no sandbox line (nothing here asks for a network "none" or "egress" sandbox)');
  });

  it("restricted host, the project's local network-none sandbox: names the project and the line chat prints", async () => {
    const root = await workspace("local-network-none");
    const { code, out } = await doctorSandbox(root, ubuntu(DOCKER_ABSENT));
    expect(code).toBe(0);
    expect(out).toContain(`this project: ${path.join(root, "omega.agent.json")} sets a local sandbox with network "none": its shell commands are refused`);
    expect(out).toContain(`chat notice: ${LINE_REFUSED}`);
  });

  it("restricted host, the project's local egress sandbox: names it, refused", async () => {
    const root = await workspace("local-network-egress");
    const { out } = await doctorSandbox(root, ubuntu(DOCKER_ABSENT));
    expect(out).toContain(`this project: ${path.join(root, "omega.agent.json")} sets a local sandbox with network "egress": its shell commands are refused`);
    expect(out).toContain(`chat notice: ${LINE_REFUSED}`);
  });

  it("restricted host, Docker answers: omega init writes a docker sandbox here", async () => {
    const root = await workspace("docker-network-none");
    const { out } = await doctorSandbox(root, ubuntu(DOCKER_PRESENT));
    expect(out).toContain("Docker: 29.2.1 answers; omega init writes a docker sandbox here");
    expect(out).toContain(`this project: ${path.join(root, "omega.agent.json")} sets a docker sandbox with network "none": its agent shell commands run in Docker (chat's own shell runs on the host)`);
    expect(out).toContain(`chat notice: ${LINE_DOCKER}`);
  });

  it("a host that confines: says it is enforced and lists no fix", async () => {
    const root = await workspace("local-network-none");
    const { code, out } = await doctorSandbox(root, HOLDS);
    expect(code).toBe(0);
    expect(out).toContain('Local sandbox, network "none": enforced on this host (macos-seatbelt)');
    expect(out).not.toContain("fix");
    expect(out).toContain("chat notice: no sandbox line (this host confines the local sandbox)");
  });

  it("--json: one document with the host report, the project and the launch line", async () => {
    const root = await workspace("local-network-none");
    const { code, out } = await doctorSandbox(root, ubuntu(DOCKER_ABSENT), ["--json"]);
    expect(code).toBe(0);
    const report = JSON.parse(out) as { protocol: string; networkNone: { enforceable: boolean; backend: string }; project: { file: string; mode: string } | null; chatShellMountNamespace: unknown; line: string | null };
    expect(report.protocol).toBe("omega-doctor-sandbox/v1");
    expect(report.networkNone).toMatchObject({ enforceable: false, backend: "refused" });
    expect(report.project).toEqual({ file: path.join(root, "omega.agent.json"), mode: "local", network: "none" });
    // chatShellAvailability and shell are additive fields of the v1 document: whether chat's shell can start on this host
    // now, and the POSIX shell chat's shell lines run in.
    expect(Object.keys(report)).toEqual(["protocol", "networkNone", "project", "chatShellMountNamespace", "chatShellAvailability", "shell", "line"]);
    expect(report.line).toBe(LINE_REFUSED);
  });

  it("an unknown argument exits 2 with the usage", async () => {
    const root = await workspace("none");
    const { code, err } = await doctorSandbox(root, HOLDS, ["--bogus"]);
    expect(code).toBe(2);
    expect(err).toContain("omega doctor sandbox: unknown flag --bogus.");
    expect(err).toContain("omega doctor sandbox [--json]");
  });
});

// Contract: "If chat's own shell tools are enabled and run without a mount namespace on this host, the one line has to say
// that ... The behaviour doesn't change; it's just honest at launch." Chat's own shell tools (`shell`, `terminal_exec`)
// are in every session's tool runtime and run on this host unless a benchmark's hard isolation routes them to Docker; the
// mount namespace answer is the one `omega doctor sandbox` prints as the `chat's shell` row. The host is simulated through
// the mount seam; the real host is not changed.
describe("chat's own shell without a mount namespace: the same one line", () => {
  // (SBQC step 1): the shell clause names the shell tool, so it is not read as a promise about code scripts, and
  // the line still has ONE "Sandbox:" prefix with the middle clause adapted to the host (the spec's example clause is
  // "code scripts run in Docker"): where Docker answers, code scripts run there, because no user namespace means no bubblewrap.
  it("names the shell tool, and says code scripts run in Docker only where Docker answers", async () => {
    const withDocker = await lineModeLaunch("none", ubuntu(DOCKER_PRESENT), { mount: MOUNT_RESTRICTED });
    expect(sandboxHostLines(withDocker)).toEqual([`  ${LINE_SHELL_DOCKER}`]);
    expect(sandboxHostLines(await lineModeLaunch("none", ubuntu(DOCKER_ABSENT), { mount: MOUNT_RESTRICTED }))).toEqual([`  ${LINE_SHELL}`]);
    expect(sandboxHostLines(await lineModeLaunch("local-network-none", ubuntu(DOCKER_PRESENT), { mount: MOUNT_RESTRICTED }))).toEqual([`  ${LINE_SHELL_DOCKER_REFUSED}`]);
    expect(sandboxHostMessages(await fullScreenLaunch("none", ubuntu(DOCKER_PRESENT), MOUNT_RESTRICTED))).toEqual([{ id: "sys-network-none", role: "system", text: LINE_SHELL_DOCKER }]);
    expect(LINE_SHELL_DOCKER.match(/Sandbox:/gu)).toHaveLength(1);
  }, 30_000);

  it("line mode: restricted host names shell commands without filesystem isolation, one combined line with the project's clause, none where the host confines", async () => {
    // (a) no project sandbox: the shell clause alone, and the network-"none" probe is not asked.
    expect(sandboxHostLines(await lineModeLaunch("none", UNASKED, { mount: MOUNT_RESTRICTED }))).toEqual([`  ${LINE_SHELL}`]);
    const transcript = await lineModeLaunch("none", ubuntu(DOCKER_ABSENT), { mount: MOUNT_RESTRICTED });
    expect(sandboxHostLines(transcript)).toEqual([`  ${LINE_SHELL}`]);
    expect(transcript.indexOf(LINE_SHELL)).toBeLessThan(transcript.indexOf("Setup is incomplete."));
    // (b) the project's local network-none sandbox too: still one line, both clauses.
    expect(sandboxHostLines(await lineModeLaunch("local-network-none", ubuntu(DOCKER_ABSENT), { mount: MOUNT_RESTRICTED }))).toEqual([`  ${LINE_SHELL_REFUSED}`]);
    // (d) a host that confines both: no line.
    expect(sandboxHostLines(await lineModeLaunch("none", HOLDS, { mount: MOUNT_HOLDS }))).toEqual([]);
    expect(sandboxHostLines(await lineModeLaunch("local-network-none", HOLDS, { mount: MOUNT_HOLDS }))).toEqual([]);
  }, 30_000);

  it("full screen: restricted host names shell commands without filesystem isolation, one combined message with the project's clause, none where the host confines", async () => {
    expect(sandboxHostMessages(await fullScreenLaunch("none", UNASKED, MOUNT_RESTRICTED))).toEqual([{ id: "sys-network-none", role: "system", text: LINE_SHELL }]);
    expect(sandboxHostMessages(await fullScreenLaunch("local-network-none", ubuntu(DOCKER_ABSENT), MOUNT_RESTRICTED))).toEqual([
      { id: "sys-network-none", role: "system", text: LINE_SHELL_REFUSED }
    ]);
    expect(sandboxHostMessages(await fullScreenLaunch("none", HOLDS, MOUNT_HOLDS))).toEqual([]);
    expect(sandboxHostMessages(await fullScreenLaunch("local-network-none", HOLDS, MOUNT_HOLDS))).toEqual([]);
  }, 60_000);

  it("shell tools off and no project sandbox: no line and no probe; the session's fact decides it; doctor prints the launch's line", async () => {
    const throwingHost = () => {
      throw new Error("the network-none host probe was asked");
    };
    // (c) the fact the session's tool runtime holds: its tool list and whether hard isolation routes the shell to Docker.
    expect(startLine.chatOwnShellOnHost({ tools: [{ name: "read_file" }, { name: "shell" }], hardIsolationProven: false })).toBe(true);
    expect(startLine.chatOwnShellOnHost({ tools: [{ name: "terminal_exec" }], hardIsolationProven: false })).toBe(true);
    expect(startLine.chatOwnShellOnHost({ tools: [{ name: "shell" }, { name: "terminal_exec" }], hardIsolationProven: true })).toBe(false);
    expect(startLine.chatOwnShellOnHost({ tools: [{ name: "read_file" }], hardIsolationProven: false })).toBe(false);
    const empty = await workspace("none");
    expect(startLine.chatSandboxStartLine(empty, throwingHost, { onHost: false, mountNamespace: MOUNT_UNASKED })).toBeUndefined();
    expect(startLine.chatSandboxStartLine(empty, throwingHost, { onHost: true, mountNamespace: () => MOUNT_HOLDS })).toBeUndefined();
    expect(startLine.chatSandboxStartLine(empty, throwingHost, { onHost: true, mountNamespace: () => MOUNT_RESTRICTED })).toBe(LINE_SHELL);
    // Shell tools off, a project sandbox: the project's clause alone, and the mount probe is not asked.
    const project = await workspace("local-network-none");
    const restricted = () => startLine.chatSandboxStartLine(project, () => chatNetworkNoneHost(ubuntu(DOCKER_ABSENT)), { onHost: false, mountNamespace: MOUNT_UNASKED });
    expect(restricted()).toBe(LINE_REFUSED);
    // omega doctor sandbox: the same line, as text and as JSON.
    const doctor = await doctorSandbox(empty, ubuntu(DOCKER_ABSENT), [], MOUNT_RESTRICTED);
    expect(doctor.out).toContain(`chat notice: ${LINE_SHELL}`);
    const json = JSON.parse((await doctorSandbox(project, ubuntu(DOCKER_ABSENT), ["--json"], MOUNT_RESTRICTED)).out) as { chatShellMountNamespace: unknown; line: string | null };
    expect(json.chatShellMountNamespace).toEqual(MOUNT_RESTRICTED);
    expect(json.line).toBe(LINE_SHELL_REFUSED);
  });
});

// sbqc2 fix 2: "code scripts run in Docker" is said only where code scripts would run in Docker in this session:
// switched on (--orchestration-scripts or OMEGA_ORCHESTRATION_SCRIPTS) and Docker is the launcher the real choice
// (resolveOrchestrationLauncher, seamed above) picks. A daemon that answers is not enough: bubblewrap may be picked, or
// the Docker probe may fail (the pinned image not pulled).
describe("the code scripts clause is true for this session", () => {
  it("scripts off, Docker answers: the shell clause alone, in line mode and full screen, and no launcher is probed", async () => {
    launcherSeam.calls = 0;
    expect(sandboxHostLines(await lineModeLaunch("none", ubuntu(DOCKER_PRESENT), { mount: MOUNT_RESTRICTED, scripts: false, launcher: "docker" }))).toEqual([`  ${LINE_SHELL}`]);
    expect(sandboxHostMessages(await fullScreenLaunch("none", ubuntu(DOCKER_PRESENT), MOUNT_RESTRICTED, false, "docker"))).toEqual([{ id: "sys-network-none", role: "system", text: LINE_SHELL }]);
    expect(launcherSeam.calls).toBe(0);
  }, 60_000);

  it("scripts on, the launcher choice picks Docker: the clause, in line mode and full screen", async () => {
    expect(sandboxHostLines(await lineModeLaunch("none", ubuntu(DOCKER_PRESENT), { mount: MOUNT_RESTRICTED, launcher: "docker" }))).toEqual([`  ${LINE_SHELL_DOCKER}`]);
    expect(sandboxHostMessages(await fullScreenLaunch("none", ubuntu(DOCKER_PRESENT), MOUNT_RESTRICTED, true, "docker"))).toEqual([{ id: "sys-network-none", role: "system", text: LINE_SHELL_DOCKER }]);
  }, 60_000);

  it("scripts on, Docker answers but the choice picks bubblewrap (a setuid bwrap): no clause", async () => {
    expect(sandboxHostLines(await lineModeLaunch("none", ubuntu(DOCKER_PRESENT), { mount: MOUNT_RESTRICTED, launcher: "bwrap" }))).toEqual([`  ${LINE_SHELL}`]);
  }, 30_000);

  it("scripts on, Docker answers but no launcher passes its probe (the pinned image not pulled): no clause", async () => {
    expect(sandboxHostLines(await lineModeLaunch("none", ubuntu(DOCKER_PRESENT), { mount: MOUNT_RESTRICTED, launcher: "none" }))).toEqual([`  ${LINE_SHELL}`]);
  }, 30_000);

  it("scripts on, Docker not answering: no clause", async () => {
    expect(sandboxHostLines(await lineModeLaunch("none", ubuntu(DOCKER_ABSENT), { mount: MOUNT_RESTRICTED, launcher: "none" }))).toEqual([`  ${LINE_SHELL}`]);
  }, 30_000);

  it("chatSessionSandboxStartLine: a confined shell or scripts off probes no launcher; Docker picked gives the clause", async () => {
    const empty = path.join(tmpdir(), "omega-sbqc2-f2-empty");
    const host = () => chatNetworkNoneHost(ubuntu(DOCKER_PRESENT));
    const asked = vi.fn(host);
    launcherSeam.calls = 0;
    launcherSeam.kind = "docker";
    expect(await startLine.chatSessionSandboxStartLine(empty, asked, { onHost: true, mountNamespace: () => MOUNT_HOLDS }, true)).toBeUndefined();
    expect(await startLine.chatSessionSandboxStartLine(empty, asked, { onHost: true, mountNamespace: () => MOUNT_RESTRICTED }, false)).toBe(LINE_SHELL);
    expect(launcherSeam.calls).toBe(0);
    expect(asked).not.toHaveBeenCalled();
    expect(await startLine.chatSessionSandboxStartLine(empty, asked, { onHost: true, mountNamespace: () => MOUNT_RESTRICTED }, true)).toBe(LINE_SHELL_DOCKER);
    expect(launcherSeam.calls).toBe(1);
  });

  it("chatSandboxLineFor: the clause only for the docker launcher", () => {
    const report = chatNetworkNoneHost(ubuntu(DOCKER_PRESENT));
    expect(startLine.chatSandboxLineFor(undefined, report, MOUNT_RESTRICTED, "docker")).toBe(LINE_SHELL_DOCKER);
    for (const launcher of ["bwrap", "none", undefined] as const) {
      expect(startLine.chatSandboxLineFor(undefined, report, MOUNT_RESTRICTED, launcher)).toBe(LINE_SHELL);
    }
  });

  it("project docker sandbox notice explicitly states chat's own shell runs on the host", () => {
    const report = chatNetworkNoneHost(ubuntu(DOCKER_PRESENT));
    const project = { file: "/tmp/omega.agent.json", mode: "docker" as const, network: "none" as const };
    const combined = startLine.chatSandboxLineFor(project, report, MOUNT_RESTRICTED);
    expect(combined).toContain("the shell tool runs without filesystem isolation");
    expect(combined).toContain("this project's agent shell commands run in Docker (chat's own shell runs on the host)");
    expect(combined).not.toContain("this project's shell commands run in Docker");
  });
});

describe("the launch line where only Landlock is missing", () => {
  const namespace = (enforced: boolean): SandboxMountNamespaceReport => ({ enforced, readOnlyPaths: [], hiddenPaths: [], skipped: [] });
  it("names Landlock and says that writes are not confined, not that nothing is isolated", () => {
    expect(startLine.chatSandboxLineFor(undefined, undefined, namespace(true), undefined, true)).toBe(
      "Sandbox: restricted on this host (Landlock is off: it needs python3 and a kernel that has it): shell commands can change files outside the workspace, so every command asks first. Details: omega doctor sandbox"
    );
  });
  it("prints nothing where both work, and keeps its words where there is no mount namespace", () => {
    expect(startLine.chatSandboxLineFor(undefined, undefined, namespace(true), undefined, false)).toBeUndefined();
    expect(startLine.chatSandboxLineFor(undefined, undefined, namespace(false), undefined, true)).toContain("(no mount namespace): the shell tool runs without filesystem isolation");
  });
});
