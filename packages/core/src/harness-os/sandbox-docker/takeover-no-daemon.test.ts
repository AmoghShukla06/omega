/**
 * A browser take-over start with no container daemon. When the runtime CLI shows the connection to the daemon was never
 * made (the CLI could not spawn, "Cannot connect to the Docker daemon", "failed to connect to the docker API", a
 * `dial unix` socket that does not exist, or a refused connection), the start is refused as service_start_failed with
 * one sentence, nothing is retained and no further runtime call is made. That holds at the container-name check and at
 * the take-over `network create`. A create the daemon answered keeps today's cleanup and identity (TNF-03).
 *
 * The fake CLI is a `#!/bin/sh` script that records each argv line and fails as told; it starts nothing.
 */
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunContainerResult } from "./container-exec.js";
import { createContainerSandboxProvider } from "./provider.js";
import * as runtimeProbe from "./runtime-probe.js";

const NOT_REACHABLE = "Docker is not reachable: no container daemon answered, so nothing was started.";
const OLD_DAEMON_TEXT = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
const STAND_IN_DAEMON_TEXT = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock";
const NEW_DAEMON_TEXT = "failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory";
const DIAL_UNIX_TEXT = 'Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.24/containers/json": dial unix /var/run/docker.sock: connect: no such file or directory';
const REFUSED_TEXT = 'error during connect: Get "http://127.0.0.1:2375/v1.47/containers/json": dial tcp 127.0.0.1:2375: connect: connection refused';
const NO_SUCH_CONTAINER = "Error: No such container: x";
const IMAGE = "fake-browser:test";

interface FakeAnswers {
  /** stderr for a container `inspect` (the name check). */
  readonly inspect: string;
  readonly networkCreate?: string;
  readonly networkInspect?: string;
  /** stderr for every other call. */
  readonly other: string;
}

interface FakeCli {
  readonly path: string;
  readonly log: string;
}

const shQuote = (text: string): string => `'${text.replace(/'/gu, "'\\''")}'`;

/** A runtime CLI that records `$*` per call and fails every call with exit 1 and the stderr `answers` names. */
function fakeCli(directory: string, answers: FakeAnswers): FakeCli {
  const cli = path.join(directory, "docker");
  const log = path.join(directory, "argv.log");
  const fail = (text: string): string => `printf '%s\\n' ${shQuote(text)} >&2; exit 1`;
  writeFileSync(log, "", "utf8");
  writeFileSync(cli, [
    "#!/bin/sh",
    '[ "$1" = --version ] && { echo "Docker version 29.1.3, build f52814d"; exit 0; }',
    `printf '%s\\n' "$*" >> ${shQuote(log)}`,
    'case "$1 $2" in',
    `  "network create") ${fail(answers.networkCreate ?? answers.other)} ;;`,
    `  "network inspect") ${fail(answers.networkInspect ?? answers.other)} ;;`,
    "esac",
    `if [ "$1" = inspect ]; then ${fail(answers.inspect)}; fi`,
    fail(answers.other),
    ""
  ].join("\n"), "utf8");
  chmodSync(cli, 0o755);
  return { path: cli, log };
}

/** Each recorded call reduced to its verb: `inspect`, `run`, or `network <sub>`. */
function verbs(log: string): string[] {
  return readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0)
    .map((line) => line.split(" ").slice(0, line.startsWith("network ") ? 2 : 1).join(" "));
}

const scratches: string[] = [];
afterEach(async () => {
  for (const scratch of scratches.splice(0)) await rm(scratch, { recursive: true, force: true });
});

function scratchDir(): string {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-takeover-no-daemon-")));
  scratches.push(scratch);
  return scratch;
}

function fakeSetup(answers: FakeAnswers) {
  const scratch = scratchDir();
  const fake = fakeCli(scratch, answers);
  const provider = createContainerSandboxProvider({ baseDir: path.join(scratch, "private-base"), binaryPath: fake.path });
  return { provider, log: fake.log };
}

function cliResult(fields: Partial<RunContainerResult>): RunContainerResult {
  return {
    exitCode: 1, stdout: "", stderr: "", timedOut: false, truncated: false,
    stdoutBytes: 0, stderrBytes: 0, spawnFailed: false, runtimeInvoked: true, ...fields
  };
}

/** The predicate under test, read off the module so a missing export fails an assertion rather than a call. */
function neverReached(result: RunContainerResult): boolean {
  const predicate = (runtimeProbe as unknown as Readonly<Record<string, unknown>>)["isDaemonNeverReached"];
  expect(typeof predicate, "runtime-probe.ts exports isDaemonNeverReached").toBe("function");
  return (predicate as (result: RunContainerResult) => boolean)(result);
}

describe.skipIf(process.platform === "win32")("a browser take-over start with no container daemon", () => {
  it.each([
    ["the older CLI text", OLD_DAEMON_TEXT],
    ["the newer CLI text", NEW_DAEMON_TEXT],
    ["a refused TCP connection", REFUSED_TEXT]
  ])("TND-01 a name check no daemon answered (%s) says Docker is not reachable and calls nothing more", async (_label, text) => {
    const { provider, log } = fakeSetup({ inspect: text, other: text });
    const sessionId = "no-daemon-name";
    await expect(provider.startBrowserSession({ sessionId, image: IMAGE }))
      .rejects.toMatchObject({ code: "service_start_failed", message: NOT_REACHABLE });
    expect(verbs(log), "only the name check reached the CLI: no network and no run").toEqual(["inspect"]);
    await expect(provider.stopBrowserSession(sessionId)).rejects.toMatchObject({ code: "service_not_found" });
  }, 30_000);

  it("TND-02 a runtime binary that does not exist says Docker is not reachable", async () => {
    const scratch = scratchDir();
    const provider = createContainerSandboxProvider({
      baseDir: path.join(scratch, "private-base"), binaryPath: path.join(scratch, "no-such-dir", "docker")
    });
    const sessionId = "no-daemon-binary";
    await expect(provider.startBrowserSession({ sessionId, image: IMAGE }))
      .rejects.toMatchObject({ code: "service_start_failed", message: NOT_REACHABLE });
    await expect(provider.stopBrowserSession(sessionId)).rejects.toMatchObject({ code: "service_not_found" });
  }, 30_000);

  it("TND-03 a name check that passes and a network create no daemon answered keep nothing and call nothing more", async () => {
    const { provider, log } = fakeSetup({ inspect: NO_SUCH_CONTAINER, other: STAND_IN_DAEMON_TEXT });
    const sessionId = "no-daemon-network";
    await expect(provider.startBrowserSession({ sessionId, image: IMAGE }))
      .rejects.toMatchObject({ code: "service_start_failed", message: NOT_REACHABLE });
    expect(verbs(log), "one network create; no network inspect, network rm or run").toEqual(["inspect", "network create"]);
    await expect(provider.stopBrowserSession(sessionId), "no cleanup record was retained")
      .rejects.toMatchObject({ code: "service_not_found" });
    await expect(provider.startBrowserSession({ sessionId, image: IMAGE }), "no reservation or record refuses a second start")
      .rejects.toMatchObject({ code: "service_start_failed", message: NOT_REACHABLE });
  }, 30_000);

  it("TND-04 GUARD (TNF-03): a create the daemon refused whose cleanup cannot prove absence stays unsafe_destroy, retained", async () => {
    const { provider, log } = fakeSetup({
      inspect: NO_SUCH_CONTAINER,
      networkCreate: "Error response from daemon: something failed",
      networkInspect: "Error response from daemon: internal error",
      other: "Error response from daemon: unexpected call"
    });
    const sessionId = "daemon-answered-unproven";
    await expect(provider.startBrowserSession({ sessionId, image: IMAGE })).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(verbs(log), "the cleanup was tried and no container was run").toEqual(["inspect", "network create", "network inspect"]);
    await expect(provider.stopBrowserSession(sessionId), "the retained cleanup is retried, not missing")
      .rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(verbs(log)).toEqual(["inspect", "network create", "network inspect", "network inspect"]);
  }, 30_000);

  it("TND-05 GUARD: a create the daemon refused, proven absent, still could not create its dedicated network", async () => {
    const { provider, log } = fakeSetup({
      inspect: NO_SUCH_CONTAINER,
      networkCreate: "Error response from daemon: something failed",
      networkInspect: "Error: No such network: x",
      other: "Error response from daemon: unexpected call"
    });
    const sessionId = "daemon-answered-absent";
    await expect(provider.startBrowserSession({ sessionId, image: IMAGE })).rejects.toMatchObject({
      code: "service_start_failed",
      message: `Browser take-over session '${sessionId}' could not create its dedicated network.`
    });
    expect(verbs(log)).toEqual(["inspect", "network create", "network inspect", "network inspect"]);
    await expect(provider.stopBrowserSession(sessionId)).rejects.toMatchObject({ code: "service_not_found" });
  }, 30_000);
});

describe("mapRuntimeFailure reads the newer no-daemon text", () => {
  it("TND-06 the newer CLI text maps to daemon_unavailable", () => {
    expect(runtimeProbe.mapRuntimeFailure(cliResult({ exitCode: 1, stderr: NEW_DAEMON_TEXT }))).toBe("daemon_unavailable");
  });

  it.each([
    ["the older text, exit 1", cliResult({ exitCode: 1, stderr: OLD_DAEMON_TEXT }), "daemon_unavailable"],
    ["the stand-in text, exit 125", cliResult({ exitCode: 125, stderr: STAND_IN_DAEMON_TEXT }), "daemon_unavailable"],
    ["a daemon answer, exit 125", cliResult({ exitCode: 125, stderr: "docker: Error response from daemon: OCI runtime create failed: boom." }), "container_start_failed"],
    ["a timeout", cliResult({ exitCode: 137, timedOut: true, signal: "SIGKILL" }), undefined]
  ] as const)("TND-06 GUARD: %s keeps its mapping", (_label, result, code) => {
    expect(runtimeProbe.mapRuntimeFailure(result)).toBe(code);
  });
});

describe("isDaemonNeverReached: the connection to the daemon was never made", () => {
  it.each([
    ["the CLI could not spawn", cliResult({ spawnFailed: true, runtimeInvoked: false, spawnErrorMessage: "spawn /missing/docker ENOENT" })],
    ["the older text", cliResult({ stderr: OLD_DAEMON_TEXT })],
    ["the stand-in text", cliResult({ stderr: STAND_IN_DAEMON_TEXT })],
    ["the newer text", cliResult({ stderr: NEW_DAEMON_TEXT })],
    ["a dial unix socket that does not exist", cliResult({ stderr: DIAL_UNIX_TEXT })],
    ["a refused connection", cliResult({ stderr: REFUSED_TEXT })]
  ] as const)("TND-07 %s is never reached", (_label, result) => {
    expect(neverReached(result)).toBe(true);
  });

  it.each([
    ["an input/output error", cliResult({ exitCode: 125, stderr: "blob sha256:abc: input/output error" })],
    ["a bare error during connect", cliResult({ stderr: "error during connect: EOF" })],
    ["a daemon answer", cliResult({ stderr: "Error response from daemon: conflict: unable to remove network" })],
    ["a daemon answer about its own refused dial", cliResult({ stderr: 'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp 127.0.0.1:443: connect: connection refused' })],
    ["a timeout", cliResult({ exitCode: 137, timedOut: true, signal: "SIGKILL", stderr: OLD_DAEMON_TEXT })],
    ["a clean exit", cliResult({ exitCode: 0, stderr: REFUSED_TEXT })]
  ] as const)("TND-07 %s is not never reached", (_label, result) => {
    expect(neverReached(result)).toBe(false);
  });
});
