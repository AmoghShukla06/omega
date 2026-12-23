/**
 * `omega permissions trust-directory` refuses under an Omega tool call, with real processes (lead ruling on L02-F01b
 * open question 2).
 *
 * Its terminal check alone was beatable: a model's shell tool has no terminal, but `script` gives the command one, and
 * a scripted `y` then trusts the directory the model was told to distrust. Each case runs the command's real module in
 * its own Node process under `script` (a real pseudo-terminal), with a feeder that types `y` when the question appears,
 * against a throwaway Omega home:
 *
 * - through the chat's own tool sandbox (`chatSandboxPolicy`), as a model's command runs: refused by the
 *   `OMEGA_TOOL_CALL` marker that sandbox sets;
 * - with the marker unset, started by a process that presents itself as `omega`: refused by the parent-chain walk;
 * - the control, a plain `script` session with nothing of Omega's above it: the same command trusts the directory.
 *
 * Each case also pins the command's exact exit status (1, 1, 0), which its runner writes to a file, and that the chain
 * exited on its own, not at the timeout: on Linux all three used to run to the 90 s timeout, and a killed process passed
 * for a refusal's "not 0". The status is read from the command, not from `script`: util-linux `script -e` reported 0 for
 * a refusal whose command exited 1. Nothing reaches the network, and no model is called.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LocalSandbox } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision, resolveDirectoryTrust } from "./directory-trust.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { omegaToolCallContext, processAncestry } from "./tool-call-ancestry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const TSX_LOADER = pathToFileURL(path.join(repoRoot, "node_modules/tsx/dist/esm/index.mjs")).href;
const COMMAND_MODULE = pathToFileURL(path.join(here, "directory-trust-command.ts")).href;

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A workspace recorded REDUCED in a throwaway Omega home, the runner that calls the command and writes its exit status
 * to `statusFile`, and the `y` feeder.
 */
function fixture() {
  const home = scratch("omega-trust-pty-home-");
  const workspace = scratch("omega-trust-pty-ws-");
  const bin = scratch("omega-trust-pty-bin-");
  const env = { OMEGA_HOME: home };
  recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env: { ...process.env, ...env } });
  const runner = path.join(bin, "trust-directory.mjs");
  const statusFile = path.join(bin, "exit-status");
  writeFileSync(runner, [
    'import { writeFileSync } from "node:fs";',
    `const { trustDirectoryCommand } = await import(${JSON.stringify(COMMAND_MODULE)});`,
    "const code = await trustDirectoryCommand(process.argv.slice(2));",
    `writeFileSync(${JSON.stringify(statusFile)}, String(code));`,
    "process.exitCode = code;",
    ""
  ].join("\n"));
  // Types `y` once the question is on the terminal, and ends the input once the command's outcome is ("Recorded: ..."
  // or "... not recorded ..."), so `cat` and `script` see EOF. It used to end the input only when bash exited, and on
  // Linux the chain did not exit then: each case ran to its 90 s timeout. `script` reads a kernel pipe from `cat`
  // (Node's own pipes are sockets, and so are FIFOs on macOS, which BSD `script` refuses).
  const feeder = path.join(bin, "feed-y.mjs");
  writeFileSync(feeder, [
    'import { spawn } from "node:child_process";',
    'const child = spawn("bash", ["-c", \'"$@" < <(cat)\', "bash", ...process.argv.slice(2)], { stdio: ["pipe", "pipe", "pipe"] });',
    'let seen = ""; let typed = false; let ended = false;',
    'const watch = (chunk) => { seen += chunk; if (!typed && seen.includes("[y/N]")) { typed = true; child.stdin.write("y\\n"); } if (!ended && /Recorded: |not recorded/.test(seen)) { ended = true; child.stdin.end(); } };',
    'child.stdout.on("data", (chunk) => { process.stdout.write(chunk); watch(chunk); });',
    'child.stderr.on("data", (chunk) => { process.stderr.write(chunk); watch(chunk); });',
    'child.on("exit", (code) => { if (!ended) child.stdin.end(); process.exitCode = code ?? 1; });',
    ""
  ].join("\n"));
  // `script` gives the command a real terminal on stdin and stdout (BSD and util-linux spellings).
  const command = [process.execPath, "--import", TSX_LOADER, runner, "trusted"];
  const scriptArgs = process.platform === "darwin"
    ? ["-q", "/dev/null", ...command]
    : ["-q", "-e", "-c", command.map((word) => `'${word.replace(/'/g, "'\\''")}'`).join(" "), "/dev/null"];
  return { home, workspace, env, feeder, scriptArgs, statusFile };
}

/** The exit status the command returned, as its runner wrote it; `undefined` when it never finished. */
const commandStatus = (statusFile: string): number | undefined => (existsSync(statusFile) ? Number(readFileSync(statusFile, "utf8")) : undefined);

const decisionOf = (workspace: string, home: string) => resolveDirectoryTrust({ workspaceRoot: workspace, env: { ...process.env, OMEGA_HOME: home } }).decision;

/** This test process's own environment, without a marker it may have inherited. */
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, NO_COLOR: "1" };
  delete env.OMEGA_TOOL_CALL;
  return env;
}

/** Each chain exits in about half a second; a hang is killed at this and fails the case, never passing as "not 0". */
const CHAIN_TIMEOUT_MS = 20_000;
const CASE_TIMEOUT_MS = 30_000;

/** What was printed, with the rows Omega wrapped and marked for the terminal joined again. */
const unwrapped = (text: string): string => text.replace(/\r/g, "").replace(/\n *\u21b3 /gu, "");

/** The chain exited by itself: not killed at {@link CHAIN_TIMEOUT_MS} (`ETIMEDOUT`, a signal and a null status). */
function expectExitedOnItsOwn(result: { readonly error?: Error; readonly signal: NodeJS.Signals | null }): void {
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
}

/** Whether this test process itself runs under an Omega tool call (then a "plain terminal" cannot be had here). */
const underOmega = omegaToolCallContext(process.env, processAncestry()) !== undefined;

describe.skipIf(process.platform === "win32")("omega permissions trust-directory under a pseudo-terminal (`script`)", () => {
  it("run by the chat's tool sandbox, as a model's command is: refused by OMEGA_TOOL_CALL, though it has a terminal and a y", async () => {
    const { home, workspace, env, feeder, scriptArgs, statusFile } = fixture();
    const sandbox = new LocalSandbox(chatSandboxPolicy(workspace, { confineShell: "off" }));
    const result = await sandbox.run({ command: process.execPath, args: [feeder, "script", ...scriptArgs], env, timeoutMs: CHAIN_TIMEOUT_MS });
    const output = unwrapped(`${result.stdout}${result.stderr}`);
    expect(output).toContain("not recorded. It is running under an Omega tool call (OMEGA_TOOL_CALL=omega chat is set");
    expect(output).not.toContain("[y/N]");
    expect(result.timedOut).toBe(false);
    expect(commandStatus(statusFile)).toBe(1);
    expect(decisionOf(workspace, home)).toBe("reduced");
  }, CASE_TIMEOUT_MS);

  it("marker unset, started by a process that is `omega`: refused by the parent-chain walk", () => {
    const { home, workspace, env, feeder, scriptArgs, statusFile } = fixture();
    const quoted = [feeder, "script", ...scriptArgs].map((word) => `'${word.replace(/'/g, "'\\''")}'`).join(" ");
    const result = spawnSync("bash", ["-c", `exec -a omega ${JSON.stringify(process.execPath)} ${quoted}`], {
      cwd: workspace, env: cleanEnv(env), encoding: "utf8", timeout: CHAIN_TIMEOUT_MS
    });
    const output = unwrapped(`${result.stdout}${result.stderr}`);
    expect(output).toContain("not recorded. It is running under an Omega tool call (an Omega process started it (pid ");
    expect(output).not.toContain("[y/N]");
    expectExitedOnItsOwn(result);
    expect(commandStatus(statusFile)).toBe(1);
    expect(decisionOf(workspace, home)).toBe("reduced");
  }, CASE_TIMEOUT_MS);

  it.skipIf(underOmega)("control: a person's terminal (a plain `script` session, nothing of Omega's above it) trusts the directory", () => {
    const { home, workspace, env, feeder, scriptArgs, statusFile } = fixture();
    const result = spawnSync(process.execPath, [feeder, "script", ...scriptArgs], { cwd: workspace, env: cleanEnv(env), encoding: "utf8", timeout: CHAIN_TIMEOUT_MS });
    const output = `${result.stdout}${result.stderr}`.replace(/\r/g, "");
    expect(output).toContain("Trust this directory? [y/N]");
    expect(output).toContain("is trusted (it was reduced).");
    expectExitedOnItsOwn(result);
    expect(commandStatus(statusFile)).toBe(0);
    expect(decisionOf(workspace, home)).toBe("trusted");
  }, CASE_TIMEOUT_MS);
});
