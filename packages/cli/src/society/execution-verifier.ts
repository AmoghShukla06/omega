/**
 * Phase N-FLEET (slice 1) — EXECUTION-grounded verification for the chat society.
 *
 * The society engine exposes a `verifyNode` slot; we fill it with a verifier that runs the society's artifact and
 * uses the REAL exit code as the verdict — NEVER a model's opinion. This matters because of the project's own
 * theorem ([[omega-rsi-why-loop-cant-close-research]]): you can't raise truth by consulting a same-model measure
 * downstream of the belief; 3 same-model verifiers have diversity ≈ 0. So "verified" here means "its code ran
 * cleanly," not "a model said it looks good."
 *
 * Scope: only fires when the artifact contains a self-contained runnable block (```bash/```python/```node). When
 * there's nothing executable to check it returns `{ ok: true, verified: false }` (a prose answer is not penalised,
 * and is not a pass). A block that exists but was not run is never a pass either: it gets `ok: false` when the guard
 * refused it or could not vet it, or when its runner or its run could not start or threw, and `ok: true` with
 * `verified: false` only in the by-design cases below. A block runs as a subprocess, never as in-process eval, and by
 * default only where it is confined or isolated: what runs where, and with which access, follows.
 *
 * What runs by default, and with which access (SOC-EXEC-VERIFIER-CONFINE, lead ruling 356 (b)). The block is
 * model-written and runs with no approval, so by default it runs only where it is confined:
 *
 * - **node** runs in a fresh folder of its own through the runner the team's shared tools use
 *   ({@link societyShareToolsSandbox}): of the environment only PATH, HOME and the temp variables; reads only that
 *   folder (Node's permission model; on macOS the kernel also denies the home credential paths and every socket); no
 *   file writes, child processes or network. It runs only where that runner's `confinement()` report says reads
 *   `sandbox-dir` and network `off`: macOS, and Linux or Windows with Node 25 or later. Node documents its permission
 *   model as a seat belt for trusted code, not a boundary against malicious code.
 * - **python and bash**: no runner keeps their reads in their folder, so outside a `docker` or `remote` caller sandbox
 *   they run only with {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} set to `1`, which chat announces at startup
 *   ({@link societyVerifyUnconfinedNotice}). Then python runs in a temp folder under macOS Seatbelt or Linux Landlock (writes stay there
 *   and in the temp folders; reads and network are not confined; elsewhere it is not run), and bash runs in the
 *   caller's sandbox after its guard.
 * - **A `docker` or `remote` caller sandbox** is the isolation: a bash or python block, and a node block the runner
 *   above cannot confine, runs there after its guard, with or without the opt-in.
 *
 * The exceptions to `ok: false` for a block that was not run are these by-design cases: a block left unrun because
 * nothing here confines it (no opt-in, or a host that cannot confine it, and no isolated caller sandbox) gets the prose
 * verdict, `{ ok: true, verified: false }` with the reason: never a pass claim, and the society tree grows no helper
 * for a check that did not run. A node block whose runner's probe ran but found no permission model (its node failed
 * or timed out) is one of them. A runner that cannot be made or started, or whose probe throws, is
 * `{ ok: false, verified: false }`.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, resolveSandboxShellConfinement } from "@omega/core";
import { NOTHING_RUNNABLE_REASON } from "./contract.js";
import {
  OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV,
  resolveSocietyVerifyUnconfined,
  SocietyVerifyUnconfinedValueError,
  societyVerifyUnconfinedNotice,
  type VerifierEnv
} from "./execution-verifier-opt-in.js";
import { societyShareToolsSandbox, type SocietyShareToolsSandbox } from "./share-tools-sandbox.js";

export {
  OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV,
  resolveSocietyVerifyUnconfined,
  SocietyVerifyUnconfinedValueError,
  societyVerifyUnconfinedNotice,
  type VerifierEnv
};

/** Coarse verdict class for downstream gating (e.g. what the shared brain persists). */
export type VerdictClass = "passed" | "failed" | "unverifiable";

/**
 * Classify a verifyNode verdict for memory-gating: a runnable artifact that ran cleanly is `passed` (worth
 * persisting as execution-verified); one that ran and failed is `failed` (must NOT pollute the brain); a
 * non-runnable artifact is `unverifiable` (persist only as a soft prior). Reads the verdict shape this module
 * produces, so it stays the single source of truth for the reason strings.
 */
export function classifyVerdict(verdict: { readonly ok: boolean; readonly reason?: string }): VerdictClass {
  // A verdict that checked nothing (`verified: false`) is unverifiable whether or not it counts as ok: "could not run"
  // is not "ran and failed", and only the second may keep a prior out of the shared brain.
  if ((verdict as { verified?: boolean }).verified === false) return "unverifiable";
  if (!verdict.ok) return "failed";
  return (verdict.reason ?? "").toLowerCase().includes("unverified") ? "unverifiable" : "passed";
}

export type RunnableLang = "bash" | "python" | "node";

export interface RunnableBlock {
  readonly lang: RunnableLang;
  readonly code: string;
}

const FENCE = /```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g;

function normalizeLang(tag: string): RunnableLang | undefined {
  const t = tag.trim().toLowerCase();
  if (t === "bash" || t === "sh" || t === "shell" || t === "zsh") return "bash";
  if (t === "python" || t === "py" || t === "python3") return "python";
  if (t === "node" || t === "js" || t === "javascript" || t === "mjs") return "node";
  return undefined;
}

/** The FIRST self-contained runnable fenced block in the artifact, or undefined. Pure. */
export function extractRunnableBlock(artifact: string): RunnableBlock | undefined {
  FENCE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FENCE.exec(artifact)) !== null) {
    const lang = normalizeLang(m[1] ?? "");
    const code = (m[2] ?? "").trim();
    if (lang !== undefined && code.length > 0) return { lang, code };
  }
  return undefined;
}

/** Minimal sandbox surface (matches core Sandbox.run) so the verifier is testable with a fake. */
export interface VerifierSandbox {
  /**
   * Which kind of sandbox this is (core `Sandbox.mode`: `none`, `local`, `docker` or `remote`). A `docker` or
   * `remote` sandbox is isolated enough to run, by default, a bash or python block and a node block the confined
   * runner cannot take; any other value, or none, is not: such a block never runs in it, except a bash block under
   * {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}.
   */
  readonly mode?: string;
  run(command: { command: string; args?: string[]; timeoutMs?: number }): Promise<{ exitCode: number; stdout?: string; stderr?: string; timedOut?: boolean }>;
  /**
   * The shell-line guard's verdict on the command BEFORE it is run (core `LocalSandbox.inspectCommand`).
   * The verifier runs the society's own model artifact with NO approval gate, so it asks this first for
   * every block it would run in this sandbox: a bash or python block in a `docker` or `remote` sandbox, a
   * node block the confined runner cannot take in one, and a bash block in any sandbox under
   * {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}. A refusal (denylisted program / protected path) is
   * never run; for a bash block neither is anything the guard could not resolve statically, while a
   * python/node block's unresolved factors, like its code that the guard cannot see into, are left to the
   * isolation.
   * Optional so a fake can omit it: on every branch that runs in this sandbox, a sandbox that cannot be
   * inspected (or whose guard throws) is treated as un-vettable, and the block is not run and is left
   * unverified, `{ ok: false, verified: false }` (fail closed). A node block the confined runner takes, and
   * a python block run under the opt-in when this sandbox is not isolated, run in a temp folder of their own,
   * never in this one.
   */
  inspectCommand?(command: { command: string; args?: string[] }): Promise<{ readonly refusal?: string; readonly unresolved: readonly { readonly factor: string; readonly detail: string }[] }>;
}

export interface ExecutionVerdict {
  readonly ok: boolean;
  readonly reason?: string;
  /**
   * `false` when nothing was checked. `ok` is then true for a prose answer (nothing to run, not penalised) and for a
   * block left unrun by design: a bash or python block outside a `docker` or `remote` sandbox without
   * {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}, and a python or node block on a host that cannot confine it with no
   * such sandbox to run it in. It is false for every other block that exists but was not run ("unverified (not
   * run)"): a guard refusal, a sandbox that cannot be inspected or a guard that throws, a bash line the guard could
   * not resolve, a confined runner that cannot be asked or cannot start, and a run in a `docker` or `remote` sandbox
   * that threw. A check that ran, passing, failing or timing out, has no flag, and neither has a bash run that threw
   * ("execution error").
   */
  readonly verified?: boolean;
}

/** The confined runner one node block runs in: the shared tools' sandbox's `run` and `confinement`. */
export type VerifierNodeSandbox = Pick<SocietyShareToolsSandbox, "run" | "confinement">;

/** How {@link createExecutionVerifier} decides what it runs. */
export interface ExecutionVerifierOptions {
  /**
   * Where {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} is read. Default: `process.env`. A value other than `1`, `0`,
   * empty or unset makes {@link createExecutionVerifier} throw {@link SocietyVerifyUnconfinedValueError}.
   */
  readonly env?: VerifierEnv;
  /** Receives {@link societyVerifyUnconfinedNotice} of `env` once, when the verifier is made, if there is one. */
  readonly notice?: (text: string) => void;
  /** Test seam: the confined runner for one node block's folder. Default: `societyShareToolsSandbox({ root })`. Never set in production. */
  readonly nodeSandbox?: (root: string) => VerifierNodeSandbox;
  /** Test seam: the platform the python confinement question is asked for. Never set in production. */
  readonly platform?: NodeJS.Platform;
  /** Test seam: whether the seatbelt driver exists, for the python confinement question. Never set in production. */
  readonly hasExecutable?: (candidate: string) => boolean;
}

/** How long a snippet may run. */
const SNIPPET_TIMEOUT_MS = 30_000;

/** The file a node block is written to in its folder. */
const NODE_SNIPPET = "snippet.mjs";

/**
 * Runs a node snippet in a fresh folder through the confined runner (the shared tools' sandbox): of the environment
 * only PATH, HOME and the temp variables; reads only that folder; no file writes, child processes or network. Asks the
 * runner's `confinement()` report first, and returns undefined, having run nothing, when the report does not say reads
 * `sandbox-dir` and network `off`: the caller then tries an isolated caller sandbox or leaves the block unverified. A
 * runner that cannot be made, asked or started is a failure, never a pass (fail closed). The folder is removed after.
 */
async function runNodeConfined(block: RunnableBlock, makeRunner: (root: string) => VerifierNodeSandbox): Promise<ExecutionVerdict | undefined> {
  let dir: string | undefined;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "omega-verify-"));
    await writeFile(path.join(dir, NODE_SNIPPET), block.code, "utf8");
    const confinedRunner = makeRunner(dir);
    const found = await confinedRunner.confinement();
    if (found.reads !== "sandbox-dir" || found.network !== "off") return undefined;
    const res = await confinedRunner.run({ command: "node", args: [NODE_SNIPPET], timeoutMs: SNIPPET_TIMEOUT_MS });
    if (res.timedOut === true) return { ok: false, reason: `execution FAILED (node, timed out after ${SNIPPET_TIMEOUT_MS}ms)` };
    return res.exitCode === 0
      ? { ok: true, reason: "execution passed (node, exit 0, confined: reads only its folder, no network)" }
      : { ok: false, reason: `execution FAILED (node, exit ${res.exitCode})${firstLine(res.stderr)}` };
  } catch (err) {
    return { ok: false, verified: false, reason: maskCaughtErrorText(err, `node block could not be run confined — unverified (not run): ${err instanceof Error ? err.message : String(err)}`) };
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Runs a python snippet under {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} in its own LocalSandbox, a fresh temp folder as root with only PATH, HOME and
 * the temp variables, under `required`, or `auto` where Linux cannot make the mount namespace `required` also needs (Landlock alone holds the writes).
 * Reads and network stay open. The verdict is the exit code; a run that cannot start is not run, and its verdict is a failure, never a pass.
 */
async function runSnippetConfined(block: RunnableBlock): Promise<ExecutionVerdict> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-verify-"));
  try {
    const file = "snippet.py";
    await writeFile(path.join(dir, file), block.code, "utf8");
    const required = new LocalSandbox({ mode: "local", root: dir, confineShell: "required" }), { shell } = required.describeConfinement();
    const scratch = shell.mechanism === "linux-landlock" && shell.mountNamespace?.enforced === false ? new LocalSandbox({ mode: "local", root: dir, confineShell: "auto" }) : required;
    if (scratch.describeConfinement().shell.writeConfinement !== "enforced") return { ...UNCONFINED_HOST_VERDICT };
    const res = await scratch.run({ command: "python3", args: [file], timeoutMs: SNIPPET_TIMEOUT_MS });
    if (res.timedOut === true) return { ok: false, reason: `execution FAILED (${block.lang}, timed out after ${SNIPPET_TIMEOUT_MS}ms)` };
    return res.exitCode === 0
      ? { ok: true, reason: `execution passed (${block.lang}, exit 0, opt-in: reads and network not confined)` }
      : { ok: false, reason: `execution FAILED (${block.lang}, exit ${res.exitCode})${firstLine(res.stderr)}` };
  } catch (err) {
    return { ok: false, verified: false, reason: maskCaughtErrorText(err, `${block.lang} block could not be run confined — unverified (not run): ${err instanceof Error ? err.message : String(err)}`) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The verdict for a python/node block on a host that cannot confine it and a caller sandbox that is not isolated. */
const UNCONFINED_HOST_VERDICT: ExecutionVerdict = {
  ok: true,
  verified: false,
  reason: "not run: this host cannot confine python/node; the answer is unverified"
};

/** The verdict for a bash or python block that only {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} would run. */
function optInVerdict(lang: "bash" | "python"): ExecutionVerdict {
  return {
    ok: true,
    verified: false,
    reason: `not run: ${lang} answers run only with ${OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}=1, because their reads and network cannot be confined; the answer is unverified`
  };
}

/**
 * Whether this host can kernel-confine a python snippet's writes in a scratch directory, from core's own platform
 * switch. The scratch directories are made under `tmpdir()`, so that is the root asked about. A question that throws
 * is not an answer: the confined run is then attempted and fails closed as before.
 */
function hostConfinesSnippets(seams: Pick<ExecutionVerifierOptions, "platform" | "hasExecutable">): boolean {
  try {
    return resolveSandboxShellConfinement({
      root: tmpdir(),
      mode: "required",
      ...(seams.platform !== undefined ? { platform: seams.platform } : {}),
      ...(seams.hasExecutable !== undefined ? { hasExecutable: seams.hasExecutable } : {})
    }).active;
  } catch {
    return true;
  }
}

function isIsolated(sandbox: VerifierSandbox): boolean {
  return sandbox.mode === "docker" || sandbox.mode === "remote";
}

/**
 * Runs a python or node snippet in the caller's own sandbox when that sandbox is isolated (a container or a remote
 * sandbox): the isolation is the containment. The sandbox's guard is asked first, as for a bash block: a sandbox that
 * cannot be inspected, a guard that throws and a refusal are not run (fail closed); the guard's unresolved factors,
 * like the snippet's code that it cannot see into, are left to the isolation. Any other sandbox gets
 * {@link UNCONFINED_HOST_VERDICT}.
 */
async function runSnippetInIsolatedSandbox(block: RunnableBlock, sandbox: VerifierSandbox): Promise<ExecutionVerdict> {
  const mode = sandbox.mode;
  if (mode !== "docker" && mode !== "remote") return { ...UNCONFINED_HOST_VERDICT };
  const command = commandFor(block);
  if (typeof sandbox.inspectCommand !== "function") {
    return { ok: false, verified: false, reason: "sandbox cannot be inspected — unverified (not run)" };
  }
  let refusal: string | undefined;
  try {
    refusal = (await sandbox.inspectCommand(command)).refusal;
  } catch {
    return { ok: false, verified: false, reason: "guard could not inspect the block — unverified (not run)" };
  }
  if (refusal !== undefined) return { ok: false, verified: false, reason: `blocked by sandbox policy — unverified (not run): ${refusal}` };
  try {
    const { res, notStarted } = await runWatchingStart(sandbox, { ...command, timeoutMs: SNIPPET_TIMEOUT_MS }); if (notStarted !== undefined) return notStartedVerdict(block.lang, notStarted);
    if (res.timedOut === true) return { ok: false, reason: `execution FAILED (${block.lang}, timed out after ${SNIPPET_TIMEOUT_MS}ms, in the ${mode} sandbox)` };
    return res.exitCode === 0
      ? { ok: true, reason: `execution passed (${block.lang}, exit 0, in the ${mode} sandbox)` }
      : { ok: false, reason: `execution FAILED (${block.lang}, exit ${res.exitCode}, in the ${mode} sandbox)${firstLine(res.stderr)}` };
  } catch (err) {
    return { ok: false, verified: false, reason: maskCaughtErrorText(err, `${block.lang} block could not be run in the ${mode} sandbox — unverified (not run): ${err instanceof Error ? err.message : String(err)}`) };
  }
}

function firstLine(stderr: string | undefined): string {
  const line = maskForDisplay(stderr ?? "").trim().split("\n").filter((l) => l.length > 0).pop(); // masked before trim/line selection (review R32S10-SEC-FINAL-ANSWER-TRIM-*: the analogous path)
  return line === undefined ? "" : `: ${cutForDisplay(line, 160)}`;
}

function commandFor(block: RunnableBlock): { command: string; args: string[] } {
  switch (block.lang) {
    case "bash": return { command: "sh", args: ["-c", block.code] };
    case "python": return { command: "python3", args: ["-c", block.code] };
    case "node": return { command: "node", args: ["-e", block.code] };
  }
}

/**
 * Build a `verifyNode`-shaped verifier that EXECUTES a runnable artifact and verdicts on the exit code. No model is
 * ever consulted. Non-runnable artifacts pass through as honestly "unverified". What runs where (the module comment
 * has the access each one gets):
 *
 * - a node block: in its own folder through the confined runner, when the runner's report confines it; otherwise in
 *   `sandbox` after its guard if that is a container or remote sandbox; otherwise not run;
 * - a python block: in `sandbox` after its guard if that is a container or remote sandbox, which confines more than
 *   the opt-in's temp folder; otherwise under {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} on a host that can confine
 *   its writes (macOS, Linux 5.13 or later), in its own temp folder; otherwise not run;
 * - a bash block: in `sandbox` after its guard, when that is a container or remote sandbox or under the opt-in;
 *   otherwise not run.
 *
 * A block left unrun gets `{ ok: true, verified: false }` and a reason that says why: `not run: this host cannot
 * confine python/node; the answer is unverified`, or that only the opt-in runs bash or python. Whether the host can
 * confine python is asked at most once per verifier. `options.notice` receives the opt-in's startup notice when the
 * verifier is made.
 *
 * @throws SocietyVerifyUnconfinedValueError - When {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} in `options.env`
 * (default `process.env`) is not `1`, `0`, empty or unset: no verifier is made, and `options.notice` is not called.
 */
export function createExecutionVerifier(
  sandbox: VerifierSandbox,
  options: ExecutionVerifierOptions = {}
): (input: { readonly goal: string; readonly artifact: string; readonly nodeId: string; readonly depthRemaining: number }) => Promise<ExecutionVerdict> {
  const env = options.env ?? process.env;
  const unconfined = resolveSocietyVerifyUnconfined(env);
  const notice = societyVerifyUnconfinedNotice(env);
  if (notice !== undefined) options.notice?.(notice);
  const makeNodeRunner = options.nodeSandbox ?? ((root: string) => societyShareToolsSandbox({ root }));
  let hostConfines: boolean | undefined;
  const hostConfinesPython = (): boolean => (hostConfines ??= hostConfinesSnippets(options));
  return async ({ artifact }) => {
    // The tree joins a node's own answer and its repair children with `---`, repairs last: the LAST segment that
    // holds a runnable block is the current answer, so a repaired answer is not failed for the block it replaced.
    const block = artifact.split("\n---\n").reverse().map(extractRunnableBlock).find((b) => b !== undefined);
    if (block === undefined) {
      // Prose: nothing to check, so nothing is penalised, but it is not a pass either (`verified: false`).
      return { ok: true, verified: false, reason: NOTHING_RUNNABLE_REASON };
    }
    // A python/node block runs arbitrary code that the shell-line guard cannot see into, so it never runs in a
    // caller's sandbox that is not isolated. node runs in the confined runner where it confines it; python runs in an
    // isolated caller sandbox when there is one, and otherwise in a temp folder only under the opt-in, because nothing
    // there confines its reads or network.
    if (block.lang === "node") {
      return (await runNodeConfined(block, makeNodeRunner)) ?? runSnippetInIsolatedSandbox(block, sandbox);
    }
    if (block.lang === "python") {
      if (isIsolated(sandbox)) return runSnippetInIsolatedSandbox(block, sandbox);
      if (unconfined && hostConfinesPython()) return runSnippetConfined(block);
      return hostConfinesPython() ? optInVerdict("python") : { ...UNCONFINED_HOST_VERDICT };
    }
    // A bash block runs in the caller's sandbox, whose shell reads the whole host and has network: only when that
    // sandbox is isolated, or under the opt-in.
    if (!unconfined && !isIsolated(sandbox)) return optInVerdict("bash");
    const command = commandFor(block);
    // The society's own model wrote this; there is no approval gate on this path. Ask the sandbox's
    // shell-line guard first, exactly as an approval gate would: a refusal or anything it could not
    // resolve statically means the block cannot be vetted in advance, so it is left unverified rather
    // than run unattended.
    if (typeof sandbox.inspectCommand !== "function") {
      return { ok: false, verified: false, reason: "sandbox cannot be inspected — unverified (not run)" };
    }
    let inspection: { readonly refusal?: string; readonly unresolved: readonly { readonly factor: string }[] };
    try {
      inspection = await sandbox.inspectCommand(command);
    } catch {
      return { ok: false, verified: false, reason: "guard could not inspect the block — unverified (not run)" };
    }
    if (inspection.refusal !== undefined) {
      return { ok: false, verified: false, reason: `blocked by sandbox policy — unverified (not run): ${inspection.refusal}` };
    }
    const unresolved = inspection.unresolved[0];
    if (unresolved !== undefined) {
      return { ok: false, verified: false, reason: `not statically checkable (${unresolved.factor}) — unverified (not run)` };
    }
    try {
      const { res, notStarted } = await runWatchingStart(sandbox, command); if (notStarted !== undefined) return notStartedVerdict(block.lang, notStarted);
      return res.exitCode === 0
        ? { ok: true, reason: `execution passed (${block.lang}, exit 0)` }
        : { ok: false, reason: `execution FAILED (${block.lang}, exit ${res.exitCode})` };
    } catch (err) {
      return { ok: false, reason: maskCaughtErrorText(err, `execution error: ${err instanceof Error ? err.message : String(err)}`) };
    }
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay, maskForDisplay } from "../display-cut.js";

/** Core's docker sandbox calls this with the container it created, before the command starts (`sandbox.ts`). */
const SPAWN_OBSERVER = Symbol.for("omega.sandbox.spawn-observer");

/** Docker's own words when it made no container: the daemon, the image or its pull failed. */
const NO_CONTAINER = /^(?:docker: |Error response from daemon: |Unable to find image |error during connect: |Cannot connect to the Docker daemon)/mu;

/** Docker's own words when it made the container but could not start the command in it: the image has no such program. */
const NO_COMMAND = /^Error response from daemon: .*(?:OCI runtime|failed to create task).*(?:executable file not found|no such file or directory|permission denied)/mu;

/** tini's words for the same: core starts every container with `--init`, so on Docker tini is what fails to start the program. */
const TINI_NO_COMMAND = /^\[FATAL tini \(\d+\)\] exec (.+) failed: .+$/u;

type VerifierRunResult = Awaited<ReturnType<VerifierSandbox["run"]>>;

/**
 * Whether the container was made but `program` never started in it. tini exits 127 for a missing program and 126 for one
 * it may not run; its line counts only when it is all the container printed, and only for the program the check started.
 */
function commandNotFound(program: string, res: VerifierRunResult): boolean {
  const stderr = res.stderr ?? "";
  if (NO_COMMAND.test(stderr)) return true;
  return (res.exitCode === 127 || res.exitCode === 126) && (res.stdout ?? "") === "" && TINI_NO_COMMAND.exec(stderr.trim())?.[1] === program;
}

/**
 * Runs `command`, and tells a command that ran and failed from one Docker never started: `notStarted` is then what
 * Docker said. Docker reports both as a non-zero exit. Its words count only where no container ran the block, or for
 * the one line it prints when a container could not start it.
 */
async function runWatchingStart(sandbox: VerifierSandbox, command: Parameters<VerifierSandbox["run"]>[0]): Promise<{ readonly res: VerifierRunResult; readonly notStarted?: string }> {
  if (sandbox.mode !== "docker") return { res: await sandbox.run(command) };
  let created = false;
  const res = await sandbox.run(Object.defineProperty({ ...command }, SPAWN_OBSERVER, { value: () => { created = true; } }));
  if (res.exitCode === 0 && res.timedOut !== true) return { res };
  const stderr = res.stderr ?? "";
  // Core's own time limit for the pull, the create and the start.
  const neverStarted = res.timedOut === true && stderr.includes("timed out before container start completed");
  return neverStarted || (created ? commandNotFound(command.command, res) : NO_CONTAINER.test(stderr)) ? { res, notStarted: firstLine(stderr) } : { res };
}

/** The verdict for a block Docker never started: nothing ran, so nothing failed, and nothing passed. */
function notStartedVerdict(lang: RunnableLang, said: string): ExecutionVerdict {
  return { ok: false, verified: false, reason: `${lang} block could not be started in the docker sandbox — unverified (not run)${said}` };
}
