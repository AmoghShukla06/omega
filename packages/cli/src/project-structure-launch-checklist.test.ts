import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resetSandboxDockerProbeForTests,
  type AgentBuilderFirstRunProof,
  type SandboxDockerProbe,
  type SandboxNetworkNoneHostInput
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { firstRunCommand } from "./first-run-command.js";
import { initCommand } from "./init-command.js";

// R1-core-sandbox-c, verify H1. The Project structure page shows what `omega first-run status` prints on a fresh
// scaffold, in an `output-of:` block the docs gate runs on whatever host it is on. Since a local sandbox with network
// "none" that the host refuses is `blocked` in `.omega/first-run.json`, the default scaffold's
// progress depends on the host: on a host that refuses "none" without usable Docker (the omega-exec VM: AppArmor
// restricts user namespaces, and its daemon runs userns-remap) the block printed `Setup progress: 62%` against the
// page's 82%, and the gate failed there. This runs the page's own command on each kind of host, through omega init's
// host seam, and compares what it prints with the page's block; and it checks the page's sentence about the default
// scaffold on a refusing host. Since lead ruling 238 (M1), omega first-run status takes the same host through its seam
// and reports the blocked sandbox posture omega init recorded there: `blocked`, exit 1, not `ready`.

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(here, "..", "..", "..", "docs", "public-docs", "get-started", "project-structure-reference.md");
const CLI = ["node", "packages/cli/dist/index.js"];

const RESTRICTED = () => ({
  ok: false as const,
  reason: "an unprivileged network namespace could not be created; this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const HOLDS = () => ({ ok: true as const, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] });
const DOCKER_ANSWERS: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const NO_DOCKER: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const REMAP_DAEMON: SandboxDockerProbe = {
  usable: false,
  reason: "this Docker daemon remaps user namespaces, so the container cannot write its owner-only root",
  serverVersion: "29.2.1",
  userNamespaceRemap: true
};

const REFUSING_HOSTS: ReadonlyArray<readonly [string, SandboxNetworkNoneHostInput]> = [
  ["Ubuntu 24.04 without Docker", { platform: "linux", probeNamespace: RESTRICTED, probeDocker: () => NO_DOCKER }],
  ["Ubuntu 24.04 with a userns-remap daemon (the omega-exec VM)", { platform: "linux", probeNamespace: RESTRICTED, probeDocker: () => REMAP_DAEMON }],
  ["Windows without Docker", { platform: "win32", probeDocker: () => NO_DOCKER }]
];
const HOSTS: ReadonlyArray<readonly [string, SandboxNetworkNoneHostInput]> = [
  ["Linux where a local sandbox holds none", { platform: "linux", probeNamespace: HOLDS }],
  ["Ubuntu 24.04 where Docker answers", { platform: "linux", probeNamespace: RESTRICTED, probeDocker: () => DOCKER_ANSWERS }],
  ...REFUSING_HOSTS
];

const created: string[] = [];
afterEach(async () => {
  resetSandboxDockerProbeForTests();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-launch-checklist-"));
  created.push(directory);
  return directory;
}

/** The docs gate's normalisation: trailing whitespace off every line, trailing blank lines dropped. */
function normalize(text: string): string {
  return text.split("\n").map((line) => line.replace(/\s+$/u, "")).join("\n").replace(/\n+$/u, "");
}

/** Shell words of one simple command: double-quoted words keep their spaces; `$TMPDIR` is the block's scratch dir. */
function words(part: string, tmp: string): string[] {
  return [...part.trim().matchAll(/"([^"]*)"|(\S+)/gu)].map((match) => (match[1] ?? match[2] ?? "").replaceAll("$TMPDIR", tmp));
}

interface LaunchChecklistBlock {
  /** omega init's arguments, as the page's command passes them. */
  readonly init: readonly string[];
  /** omega first-run's arguments. */
  readonly status: readonly string[];
  /** The block's body, normalised. */
  readonly expected: string;
  /** The page's text after the block, up to the next heading. */
  readonly after: string;
}

/** The `output-of:` block under "The launch checklist": `<cli> init … > /dev/null && <cli> first-run status …`. */
function launchChecklistBlock(markdown: string, tmp: string): LaunchChecklistBlock {
  const lines = markdown.split("\n");
  const heading = lines.indexOf("## The launch checklist");
  expect(heading).toBeGreaterThan(-1);
  const markerAt = lines.findIndex((line, index) => index > heading && line.startsWith("<!-- output-of: "));
  const command = (/^<!-- output-of: (.+) -->$/u.exec(lines[markerAt] ?? "")?.[1] ?? "").replace(/(\s+(cwd|timeout)=\S+)+$/u, "");
  expect(lines[markerAt + 1]).toBe("```text");
  const end = lines.indexOf("```", markerAt + 2);
  expect(end).toBeGreaterThan(markerAt + 2);
  const next = lines.findIndex((line, index) => index > end && line.startsWith("#"));
  const [initPart = "", statusPart = "", ...rest] = command.split(" && ");
  expect(rest).toEqual([]);
  const initWords = words(initPart, tmp);
  const statusWords = words(statusPart, tmp);
  expect(initWords.slice(0, 3)).toEqual([...CLI, "init"]);
  expect(initWords.slice(-2)).toEqual([">", "/dev/null"]);
  expect(statusWords.slice(0, 4)).toEqual([...CLI, "first-run", "status"]);
  return {
    init: initWords.slice(3, -2),
    status: statusWords.slice(3),
    expected: normalize(lines.slice(markerAt + 2, end).join("\n")),
    after: lines.slice(end + 1, next === -1 ? undefined : next).join("\n")
  };
}

async function initThenStatus(
  initArgs: readonly string[],
  statusArgs: readonly string[],
  host: SandboxNetworkNoneHostInput,
  expectedStatusCode = 0
): Promise<string> {
  let initError = "";
  const initCode = await initCommand(initArgs, {
    stdout: { write: () => undefined },
    stderr: { write: (chunk: string) => void (initError += chunk) },
    sandboxNetworkHost: host,
    pnpmVersion: () => "10.12.1"
  });
  expect(initCode, initError).toBe(0);
  let stdout = "";
  const statusCode = await firstRunCommand(statusArgs, {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: () => undefined },
    sandboxNetworkHost: host
  });
  expect(statusCode).toBe(expectedStatusCode);
  return normalize(stdout);
}

const progressOf = (text: string): number => Number(/^Setup progress: (\d+)%$/mu.exec(text)?.[1] ?? Number.NaN);

describe("Project structure, the launch checklist block", () => {
  it.each(HOSTS)("prints the page's block on %s", async (_name, host) => {
    const tmp = await scratch();
    const block = launchChecklistBlock(await readFile(PAGE, "utf8"), tmp);
    expect(await initThenStatus(block.init, block.status, host)).toBe(block.expected);
  });

  it.each(REFUSING_HOSTS)("says what the default local scaffold's progress is on %s", async (_name, host) => {
    const tmp = await scratch();
    const block = launchChecklistBlock(await readFile(PAGE, "utf8"), tmp);
    const target = path.join(tmp, "greeter");
    const printed = await initThenStatus([target], ["status", "--dir", target], host, 1);
    const firstRun = JSON.parse(await readFile(path.join(target, ".omega/first-run.json"), "utf8")) as AgentBuilderFirstRunProof;
    expect(firstRun.items.find((item) => item.id === "sandbox-posture")?.status).toBe("blocked");
    const progress = progressOf(printed);
    expect(progress).toBe(firstRun.score);
    expect(progress).toBeLessThan(progressOf(block.expected));
    expect(block.after).toContain(`\`Setup progress: ${progress}%\``);
    const verdict = printed.split("\n")[0] ?? "";
    expect(verdict).toBe("First-run status: blocked (3 of 5 ready; to review: release packet; blocked: sandbox posture)");
    expect(block.after).toContain(`\`${verdict}\``);
    expect(printed.split("\n")).toContain("blocked Sandbox Posture");
  });
});
