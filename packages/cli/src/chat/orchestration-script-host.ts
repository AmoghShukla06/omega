/**
 * The interpreter host for orchestration scripts: the engine runs in a child process confined at the OS level.
 *
 * `open()` runs these steps, in order, and fails closed at each:
 * 1. The off switch (`OMEGA_ORCHESTRATION_SCRIPTS=0|false|off|no` or `--no-orchestration-scripts`) refuses with
 *    `scripts_disabled` before anything is resolved or spawned.
 * 2. A Node without the stable permission model refuses with `sandbox_unavailable`.
 * 3. `resolveOrchestrationLauncher` picks the OS launcher for this platform; when there is none the open refuses
 *    with `sandbox_unavailable` and its message names what to install. Nothing runs unconfined: there is no option,
 *    env variable or fallback that reaches a child outside a launcher.
 * 4. The launcher command is spawned with stdio pipes only, its own env (the child's env is empty) and an empty
 *    0700 cwd. A launcher that does not start refuses with `sandbox_unavailable`, with no retry.
 * 5. The child's paged `ready` carries its Node version, its permission attestation and a probe realm's report;
 *    anything but a stable permission model with every permission denied and every realm check passed is refused.
 * 6. The host listens on 127.0.0.1:0 and on a unix socket in a host-only 0700 dir, and asks the child to connect
 *    to both and to list the host home directory (the fresh host launch directory when home is `/`). A reported
 *    success, or any connection the host accepts, refuses with `sandbox_unavailable` before the script is sent.
 * 7. The script and its args go over stdin as paged messages, not argv; the `-e` source is the bootstrap constant
 *    ORCHESTRATION_ENGINE_CHILD_SOURCE.
 *
 * Inside the launcher the child is also `node --permission` with no `--allow-*` grant, code generation from strings
 * off, `--disable-proto=throw`, frozen intrinsics, `--jitless` and a capped heap.
 *
 * Where each limit of ORCHESTRATION_CHILD_OS_LIMITS is enforced (the launcher's `enforcement` record has the detail):
 * - Linux with bwrap: CPU time, address space, open files and processes as RLIMIT_CPU, RLIMIT_AS, RLIMIT_NOFILE and
 *   RLIMIT_NPROC through prlimit, the processes cap counting in bwrap's fresh user namespace; RLIMIT_AS also bounds
 *   memory.
 * - Linux with Docker: CPU time and open files as `--ulimit cpu` and `--ulimit nofile`; address space as RLIMIT_AS
 *   through prlimit inside the container; processes as `--pids-limit` and `--ulimit nproc`, with a seccomp profile
 *   that denies fork, vfork, clone without CLONE_THREAD and clone3; memory as `--memory` with an equal
 *   `--memory-swap`.
 * - macOS and Windows: no launcher is reachable from `open()`, which refuses with `sandbox_unavailable`. The macOS
 *   profile and its RSS watchdog (orchestration-script-launcher-darwin.ts) wait on a runtime proof.
 * - Every platform that runs: the parent's per-message watchdog and a wall-clock bound per run
 *   (ORCHESTRATION_CHILD_WALL_CLOCK_MS). A breach of either, a protocol or framing violation, a crash or an abort
 *   kills the child with SIGKILL.
 *
 * The host with no OS confinement that tests use is in orchestration-script-inline-host.test-helper.ts, which no
 * package entry point exports and no production module imports.
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonValue } from "@omega/core";
import { nodeHasStablePermissionModel } from "./forged-tools.js";
import { ownField, regExpTest } from "../own-fields.js";
import {
  ORCHESTRATION_ENGINE_CHILD_SOURCE,
  ORCHESTRATION_ENGINE_PROTOCOL,
  ORCHESTRATION_EXPECTED_REALM_REPORT,
  orchestrationEngineSessionInput,
  type OrchestrationAgentRequest,
  type OrchestrationEngineFailure,
  type OrchestrationEngineInput,
  type OrchestrationEngineOutcome,
  type OrchestrationEngineState
} from "./orchestration-script-engine.js";
import {
  ORCHESTRATION_IPC_FROM_CHILD_CAPS,
  ORCHESTRATION_IPC_MAX_LINE_CHARS,
  OrchestrationIpcError,
  createOrchestrationPageReader,
  orchestrationPageLines
} from "./orchestration-script-ipc.js";
import type { OrchestrationSandboxReceipt } from "./orchestration-script-journal.js";
import { ORCHESTRATION_DOCKER_IMAGE } from "./orchestration-script-launcher-docker.js";
import {
  orchestrationHomeProbeTarget,
  resolveOrchestrationLauncher,
  spawnOrchestrationLaunch,
  type OrchestrationLaunchCommand,
  type OrchestrationLauncher
} from "./orchestration-script-launcher.js";
import {
  ORCHESTRATION_CHILD_OS_LIMITS,
  ORCHESTRATION_CHILD_WALL_CLOCK_MS,
  ORCHESTRATION_SCRIPT_BOUNDS,
  orchestrationScriptsSwitchedOff
} from "./orchestration-script-limits.js";
import { ORCHESTRATION_PHASE_HISTORY_LINES, ORCHESTRATION_PHASE_LINE_CHARS, ORCHESTRATION_PHASE_MARKER } from "./orchestration-script-phase.js";

/**
 * Why a run could not use the interpreter host. `scripts_disabled`: the off switch is set. `sandbox_unavailable`:
 * no OS launcher, a launcher that did not start, a Node without the stable permission model, or a confinement probe
 * that reached the network or $HOME. `sandbox_unattested`: the child's attestation is not all-denied.
 * `sandbox_protocol_violation`: a framing or schema violation. `sandbox_crashed`: the child exited, was aborted or
 * was disposed. `sandbox_timeout`: a watchdog fired. `cpu_budget_exceeded`: the run's engine time budget is spent.
 */
export type OrchestrationHostFailure =
  | "scripts_disabled" | "sandbox_unavailable" | "sandbox_unattested" | "sandbox_protocol_violation" | "sandbox_crashed" | "sandbox_timeout"
  | "cpu_budget_exceeded";

/** A host failure; `code` is the run's failure reason. */
export class OrchestrationHostError extends Error {
  constructor(readonly code: OrchestrationHostFailure, message: string) {
    super(message);
    this.name = "OrchestrationHostError";
  }
}

export interface OrchestrationInterpreterSession {
  start(): Promise<OrchestrationEngineState>;
  deliver(i: number, outcome: OrchestrationEngineOutcome): Promise<OrchestrationEngineState>;
  dispose(): void;
}

export interface OrchestrationInterpreterHost {
  readonly kind: "child-process" | "inline";
  open(input: OrchestrationEngineInput, options?: {
    readonly signal?: AbortSignal;
    /** The folder the chat's sandboxed commands can write. The launcher must not take its settings from it. */
    readonly workspaceRoot?: string;
    /** Reports the selected backend and probe outcome without paths, output or environment. */
    readonly onSandboxReceipt?: (receipt: OrchestrationSandboxReceipt) => void;
  }): Promise<OrchestrationInterpreterSession>;
}

/** Where a state stream is up to: the next request index and the log lines seen. */
export interface OrchestrationStateCursor {
  nextIndex: number;
  logLines: number;
}

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const FAILURES: ReadonlySet<OrchestrationEngineFailure> = new Set([
  "script_error", "script_syntax_error", "step_timeout", "result_not_json", "result_too_large", "engine_error", "network_disabled"
]);
const B = ORCHESTRATION_SCRIPT_BOUNDS;

/**
 * Bounds, in characters, on a failed state's error name and message. They sit above the longest the engine
 * composes: it cuts error names and messages to at most 2000 characters (the realm cuts its own error names to 200),
 * and its longest composed message is the 33-character prefix "the script's result is not JSON: " and a cut message
 * of 2000.
 */
export const ORCHESTRATION_ENGINE_ERROR_CHARS = Object.freeze({ name: 2048, message: 2048 } as const);

/** Bytes of the child's stderr the host takes; a child that writes more is killed as a protocol violation. */
const STDERR_BYTES = 16 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));

function violation(message: string): OrchestrationHostError {
  return new OrchestrationHostError("sandbox_protocol_violation", message);
}

/**
 * The length of `JSON.stringify(value)` for a value JSON.parse built, or `limit + 1` once the text is known to be
 * longer than `limit`. It walks the value with an explicit stack, so a deep value does not exhaust the host's stack.
 *
 * This is the measure of the realm's final-value bound: the realm refuses a result whose
 * `JSON.stringify(result, replacer)` text is over `FINAL_CHARS`, and the value parsed from that text stringifies to
 * text of the same length (the same number and string forms; integer-like keys move to the front, which keeps the
 * length).
 */
export function orchestrationJsonTextLength(value: unknown, limit: number): number {
  let total = 0;
  const pending: unknown[] = [value];
  const over = (): boolean => total > limit;
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") {
      if (total + item.length + 2 > limit) return limit + 1;
      total += JSON.stringify(item).length;
    } else if (typeof item === "number") {
      total += JSON.stringify(item).length;
    } else if (typeof item === "boolean") {
      total += item ? 4 : 5;
    } else if (item === null) {
      total += 4;
    } else if (Array.isArray(item)) {
      total += item.length === 0 ? 2 : item.length + 1;
      if (over()) return limit + 1;
      for (let k = item.length - 1; k >= 0; k -= 1) pending.push(item[k]);
    } else if (typeof item === "object") {
      const entries = Object.entries(item);
      total += entries.length === 0 ? 2 : entries.length + 1;
      for (const [key, member] of entries) {
        if (total + key.length + 3 > limit) return limit + 1;
        total += JSON.stringify(key).length + 1;
        pending.push(member);
      }
    } else {
      // JSON.parse builds no other kind of value.
      return limit + 1;
    }
    if (over()) return limit + 1;
  }
  return total;
}

/**
 * Validates one engine state against the stream so far and advances `cursor`. Throws a protocol violation for an
 * unknown field, a wrong type, an oversize value or a request index that is not the next one. A done state's final
 * value is bounded as the realm bounds it (ORCHESTRATION_SCRIPT_BOUNDS.finalValueBytes characters of JSON text) and
 * a failed state's error by ORCHESTRATION_ENGINE_ERROR_CHARS.
 */
export function validateOrchestrationEngineState(value: unknown, cursor: OrchestrationStateCursor): OrchestrationEngineState {
  if (!isRecord(value) || !onlyKeys(value, ["status", "requests", "logs", "result", "error", "reason"])) throw violation("state is not an engine state");
  const status = ownField(value, "status");
  if (status !== "running" && status !== "done" && status !== "failed") throw violation("state has an unknown status");
  if (!Array.isArray(value.requests) || !Array.isArray(value.logs)) throw violation("state lacks requests or logs");
  const requests: OrchestrationAgentRequest[] = [];
  let next = cursor.nextIndex;
  for (const raw of value.requests as unknown[]) {
    if (!isRecord(raw) || !onlyKeys(raw, ["i", "agent", "prompt", "key", "label", "occ"])) throw violation("a request has unknown fields");
    const { i, agent, prompt, key, label, occ } = raw;
    if (i !== next) throw violation(`request index ${String(i)} is not the next index ${next}`);
    if (typeof agent !== "string" || !regExpTest(AGENT_ID, agent)) throw violation("a request names no valid agent id");
    if (typeof prompt !== "string" || prompt.length === 0 || prompt.length > B.promptBytes) throw violation("a request prompt is empty or too long");
    if (key !== undefined && (typeof key !== "string" || key.length > B.keyChars)) throw violation("a request key is not a short string");
    if (label !== undefined && (typeof label !== "string" || label.length > B.labelChars)) throw violation("a request label is not a short string");
    if (typeof occ !== "number" || !Number.isSafeInteger(occ) || occ < 0) throw violation("a request occurrence is not a count");
    requests.push({ i, agent, prompt, occ, ...(key !== undefined ? { key } : {}), ...(label !== undefined ? { label } : {}) });
    next += 1;
  }
  const logs = value.logs as unknown[];
  let logLines = cursor.logLines;
  let phaseLines = 0;
  for (const line of logs) {
    if (typeof line !== "string" || line.length > B.logLineChars) throw violation("a log line is not a short string");
    if (line.startsWith(ORCHESTRATION_PHASE_MARKER)) {
      if (line.length > ORCHESTRATION_PHASE_LINE_CHARS) throw violation("a phase marker is too long");
      if (++phaseLines > ORCHESTRATION_PHASE_HISTORY_LINES) throw violation("more phase markers than the state cap");
    } else if (++logLines > B.logLines) {
      throw violation("more log lines than the cap");
    }
  }
  if (status !== "done" && "result" in value) throw violation("a result on a run that is not done");
  if (status === "done" && !("result" in value)) throw violation("a done state without a result");
  if (status === "done" && orchestrationJsonTextLength(value.result, B.finalValueBytes) > B.finalValueBytes) {
    throw violation(`a done state's final value is over ${B.finalValueBytes} characters of JSON text`);
  }
  if (status === "failed") {
    const error = value.error;
    if (!isRecord(error) || !onlyKeys(error, ["name", "message"]) || typeof error.name !== "string" || typeof error.message !== "string") throw violation("a failed state without an error");
    if (error.name.length > ORCHESTRATION_ENGINE_ERROR_CHARS.name) throw violation(`a failed state's error name is over ${ORCHESTRATION_ENGINE_ERROR_CHARS.name} characters`);
    if (error.message.length > ORCHESTRATION_ENGINE_ERROR_CHARS.message) throw violation(`a failed state's error message is over ${ORCHESTRATION_ENGINE_ERROR_CHARS.message} characters`);
    if (typeof value.reason !== "string" || !FAILURES.has(value.reason as OrchestrationEngineFailure)) throw violation("a failed state with an unknown reason");
  } else if ("error" in value || "reason" in value) {
    throw violation("an error on a state that did not fail");
  }
  cursor.nextIndex = next;
  cursor.logLines = logLines;
  return {
    status,
    requests,
    logs: logs as string[],
    ...(status === "done" ? { result: (value.result ?? null) as JsonValue } : {}),
    ...(status === "failed" ? { error: value.error as { name: string; message: string }, reason: value.reason as OrchestrationEngineFailure } : {})
  };
}

/** Why a realm report is not the expected one, or undefined when it is. */
export function orchestrationRealmReportProblem(report: unknown): string | undefined {
  if (!isRecord(report)) return "the realm sent no report";
  for (const [key, expected] of Object.entries(ORCHESTRATION_EXPECTED_REALM_REPORT)) {
    if (report[key] !== expected) return `realm check ${key} is ${JSON.stringify(report[key])}, expected ${JSON.stringify(expected)}`;
  }
  return undefined;
}

/** Why a permission attestation is not all-denied, or undefined when it is. */
export function orchestrationPermissionProblem(permission: unknown): string | undefined {
  if (!isRecord(permission)) return "the child sent no permission attestation";
  for (const key of ["fsRead", "fsWrite", "childProcess", "worker", "addon"]) {
    if (ownField(permission, key) !== false) return `the child has permission ${key}`;
  }
  // Code generation from strings in the child's main context, probed there: a host object that leaks into the realm
  // must not reach a Function constructor that compiles.
  if (ownField(permission, "hostCodegen") !== false) return "the child's host context can generate code (hostCodegen is not false)";
  return undefined;
}

/** Options of the child-process host. None of them selects a launcher or relaxes the child's confinement. */
export interface ChildProcessInterpreterHostOptions {
  /** The version checked for the stable permission model (default: this process's). */
  readonly nodeVersion?: string;
  /** Watchdog per message after start-up (default 10 s). */
  readonly messageTimeoutMs?: number;
  /** Watchdog from spawn to the child's ready message (default 30 s; a container launcher starts in seconds). */
  readonly startupTimeoutMs?: number;
  /** Wall-clock bound on the child, from spawn (default and ceiling ORCHESTRATION_CHILD_WALL_CLOCK_MS). */
  readonly wallClockMs?: number;
  /** The child's heap cap in MiB (default 96). */
  readonly maxOldSpaceMb?: number;
}

/** The node flags of the child (before `-e <source>`). No `--allow-*` flag is given. */
export function orchestrationChildNodeArgs(maxOldSpaceMb = 96): readonly string[] {
  return [
    "--permission",
    "--disallow-code-generation-from-strings",
    "--disable-proto=throw",
    // Lets the script's import() reject with a realm error rather than a host one.
    "--experimental-vm-modules",
    "--frozen-intrinsics",
    // No JIT and no WebAssembly in the child.
    "--jitless",
    `--max-old-space-size=${maxOldSpaceMb}`
  ];
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Runs the engine in a child process confined by the platform's OS launcher, one child per run. `open()` refuses
 * with `scripts_disabled` when the off switch is set and with `sandbox_unavailable` when no launcher is available,
 * in both cases before anything is spawned.
 */
export function createChildProcessInterpreterHost(options: ChildProcessInterpreterHostOptions = {}): OrchestrationInterpreterHost {
  return {
    kind: "child-process",
    async open(input, openOptions = {}) {
      if (orchestrationScriptsSwitchedOff(process.env, process.argv)) {
        throw new OrchestrationHostError("scripts_disabled", "orchestration scripts are switched off (OMEGA_ORCHESTRATION_SCRIPTS or --no-orchestration-scripts).");
      }
      const version = options.nodeVersion ?? process.versions.node;
      if (!nodeHasStablePermissionModel(version)) {
        openOptions.onSandboxReceipt?.({ backend: null, image: null, network: null, probe: "unavailable" });
        throw new OrchestrationHostError("sandbox_unavailable", `Node ${version} has no stable --permission model; orchestration scripts do not run unconfined.`);
      }
      const signal = openOptions.signal;
      let launcher: OrchestrationLauncher;
      try {
        const choice = await resolveOrchestrationLauncher({
          ...(signal !== undefined ? { signal } : {}),
          ...(openOptions.workspaceRoot !== undefined ? { workspaceRoot: openOptions.workspaceRoot } : {})
        });
        if (!choice.ok) throw new OrchestrationHostError("sandbox_unavailable", choice.message);
        launcher = choice.launcher;
      } catch (error) {
        openOptions.onSandboxReceipt?.({ backend: null, image: null, network: null, probe: "unavailable" });
        if (error instanceof OrchestrationHostError) throw error;
        throw new OrchestrationHostError("sandbox_unavailable", `no OS sandbox could be resolved: ${errorText(error)}`);
      }
      if (signal?.aborted === true) throw new OrchestrationHostError("sandbox_crashed", "the run was aborted");
      const backend = launcher.kind === "sandbox-exec" ? "darwin" : launcher.kind;
      const image = backend === "docker" || backend === "podman" ? ORCHESTRATION_DOCKER_IMAGE : null;
      const session = await openChildSession(input, options, launcher, signal).catch((error: unknown) => {
        openOptions.onSandboxReceipt?.({ backend, image, network: null, probe: "failed" });
        throw error;
      });
      openOptions.onSandboxReceipt?.({ backend, image, network: "none", probe: "ok" });
      return session;
    }
  };
}

type Waiter = { readonly resolve: (value: unknown) => void; readonly reject: (error: OrchestrationHostError) => void; readonly timer: NodeJS.Timeout };

/** The host's side of the confinement probe: a loopback TCP listener and a unix socket in a host-only dir. */
interface ProbeTargets {
  readonly port: number;
  readonly unixPath: string;
  /** Connections accepted on either target so far. */
  accepted(): number;
  close(): void;
}

function listen(server: Server, ...args: [number, string] | [string]): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(...(args as [number, string]), () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function openProbeTargets(): Promise<ProbeTargets> {
  let accepted = 0;
  const onConnection = (socket: Socket): void => {
    accepted += 1;
    socket.destroy();
  };
  const tcp = createServer(onConnection);
  const unix = createServer(onConnection);
  tcp.on("error", () => undefined);
  unix.on("error", () => undefined);
  const dir = mkdtempSync(path.join(tmpdir(), "omega-orchestration-probe-"));
  const close = (): void => {
    tcp.close();
    unix.close();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    chmodSync(dir, 0o700);
    const unixPath = path.join(dir, "probe.sock");
    await listen(tcp, 0, "127.0.0.1");
    await listen(unix, unixPath);
    const address = tcp.address();
    if (address === null || typeof address === "string") throw new Error("the TCP probe listener has no port");
    return { port: address.port, unixPath, accepted: () => accepted, close };
  } catch (error) {
    close();
    throw error;
  }
}

const PROBE_RESULTS = { tcp: "blocked", home: "blocked", unix: "blocked" } as const;
const PROBE_SETTLE_MS = 50;

type Phase = "starting" | "probing" | "running";

async function openChildSession(
  input: OrchestrationEngineInput,
  options: ChildProcessInterpreterHostOptions,
  launcher: OrchestrationLauncher,
  signal: AbortSignal | undefined
): Promise<OrchestrationInterpreterSession> {
  let cwd: string | undefined;
  let command: OrchestrationLaunchCommand | undefined;
  const cleanUp = (): void => {
    try {
      if (cwd !== undefined) rmSync(cwd, { recursive: true, force: true });
    } catch {
      // Removing the launch directory is best-effort: a failure here must not replace the reason the child stopped.
    }
    const pending = command;
    command = undefined;
    try {
      pending?.cleanup?.();
    } catch {
      // A launcher's temp files are best-effort; the child is already dead here.
    }
  };
  let child: ChildProcessWithoutNullStreams;
  try {
    cwd = mkdtempSync(path.join(tmpdir(), "omega-orchestration-"));
    chmodSync(cwd, 0o700);
    command = launcher.command({
      nodeArgs: orchestrationChildNodeArgs(options.maxOldSpaceMb ?? 96),
      bootstrapSource: ORCHESTRATION_ENGINE_CHILD_SOURCE,
      limits: ORCHESTRATION_CHILD_OS_LIMITS
    });
    child = spawnOrchestrationLaunch(command, cwd);
  } catch (error) {
    cleanUp();
    throw new OrchestrationHostError("sandbox_unavailable", `the ${launcher.kind} sandbox did not start: ${errorText(error)}`);
  }
  let phase: Phase = "starting";
  let dead: OrchestrationHostError | undefined;
  let waiter: Waiter | undefined;
  let stdoutBuffer = "";
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  let disposed = false;
  let probe: ProbeTargets | undefined;
  const reader = createOrchestrationPageReader(ORCHESTRATION_IPC_FROM_CHILD_CAPS);
  let outId = 0;
  const wallClockMs = Math.min(options.wallClockMs ?? ORCHESTRATION_CHILD_WALL_CLOCK_MS, ORCHESTRATION_CHILD_WALL_CLOCK_MS);
  let wallClock: NodeJS.Timeout | undefined;
  const kill = (reason: OrchestrationHostError): void => {
    if (dead === undefined) dead = reason;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    clearTimeout(wallClock);
    cleanUp();
    const pending = waiter;
    waiter = undefined;
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      pending.reject(dead);
    }
  };
  wallClock = setTimeout(
    () => kill(new OrchestrationHostError("sandbox_timeout", `the sandbox ran past its wall-clock bound of ${wallClockMs} ms`)),
    wallClockMs
  );
  wallClock.unref?.();
  const onAbort = (): void => kill(new OrchestrationHostError("sandbox_crashed", "the run was aborted"));
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    kill(new OrchestrationHostError("sandbox_crashed", "the sandbox was disposed"));
    signal?.removeEventListener("abort", onAbort);
    probe?.close();
    probe = undefined;
    cleanUp();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const notStarted = (what: string): OrchestrationHostError => new OrchestrationHostError(
    phase === "running" ? "sandbox_crashed" : "sandbox_unavailable",
    phase === "running" ? what : `the ${launcher.kind} sandbox did not start: ${what}`
  );
  child.stdin.on("error", () => undefined);
  // Raw bytes up to the cap, decoded only for an exit message; past the cap the stream is dropped and the child killed.
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes > STDERR_BYTES) return;
    stderrBytes += chunk.length;
    if (stderrBytes <= STDERR_BYTES) {
      stderrChunks.push(chunk);
      return;
    }
    child.stderr.destroy();
    kill(violation(`the sandbox wrote more than ${STDERR_BYTES / 1024} KiB to stderr`));
  });
  child.on("error", (error) => kill(notStarted(`the sandbox process failed: ${error.message}`)));
  child.on("exit", (code, exitSignal) => {
    const tail = Buffer.concat(stderrChunks).toString("utf8").split("\n").filter((line) => line.trim().length > 0 && !/ExperimentalWarning|--trace-warnings|--expose_wasm/u.test(line)).slice(-3).join(" | ");
    kill(notStarted(`the sandbox process exited (${exitSignal ?? `code ${String(code)}`})${tail.length > 0 ? `: ${tail.slice(0, 500)}` : ""}`));
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (dead !== undefined) return;
    stdoutBuffer += chunk;
    // A reply resolves only after the whole chunk is read, so a page after it in the same chunk still fails the exchange.
    let answer: { readonly value: unknown } | undefined;
    while (stdoutBuffer.length > 0) {
      const pending = waiter;
      if (pending === undefined || answer !== undefined) return kill(violation("the sandbox wrote a page nobody asked for"));
      const newline = stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      let page: { readonly complete: unknown } | undefined;
      try {
        page = reader.push(line);
      } catch (error) {
        return kill(violation(error instanceof OrchestrationIpcError ? `the sandbox broke the page framing (${error.violation}): ${error.message}` : errorText(error)));
      }
      if (page === undefined) continue;
      answer = { value: page.complete };
    }
    if (stdoutBuffer.length > ORCHESTRATION_IPC_MAX_LINE_CHARS) return kill(violation(`a sandbox line is over ${ORCHESTRATION_IPC_MAX_LINE_CHARS} characters`));
    const pending = waiter;
    if (answer !== undefined && pending !== undefined) {
      waiter = undefined;
      clearTimeout(pending.timer);
      pending.resolve(answer.value);
    }
  });
  const receive = (timeoutMs: number, onTimeout: () => OrchestrationHostError): Promise<unknown> => new Promise((resolve, reject) => {
    if (dead !== undefined) {
      reject(dead);
      return;
    }
    const timer = setTimeout(() => kill(onTimeout()), timeoutMs);
    timer.unref?.();
    waiter = { resolve, reject, timer };
  });
  const send = (message: unknown): void => {
    if (dead !== undefined) throw dead;
    for (const line of orchestrationPageLines(outId, JSON.stringify(message))) child.stdin.write(`${line}\n`);
    outId += 1;
  };
  const messageTimeoutMs = options.messageTimeoutMs ?? B.messageTimeoutMs;
  const timedOut = (timeoutMs: number) => () => new OrchestrationHostError("sandbox_timeout", `the sandbox did not answer within ${timeoutMs} ms`);
  const ask = async (message: unknown): Promise<unknown> => {
    if (dead !== undefined) throw dead;
    const reply = receive(messageTimeoutMs, timedOut(messageTimeoutMs));
    try {
      send(message);
    } catch (error) {
      reply.catch(() => undefined);
      throw error;
    }
    return await reply;
  };
  try {
    const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
    const ready = await receive(startupTimeoutMs, () => new OrchestrationHostError("sandbox_unavailable", `the ${launcher.kind} sandbox sent no ready message within ${startupTimeoutMs} ms`));
    if (!isRecord(ready) || ready.op !== "ready" || ready.v !== ORCHESTRATION_ENGINE_PROTOCOL || !onlyKeys(ready, ["op", "v", "node", "permission", "realm"])) {
      throw violation("the sandbox did not start with a ready message");
    }
    const node = ownField(ready, "node");
    if (typeof node !== "string" || !nodeHasStablePermissionModel(node)) {
      throw new OrchestrationHostError("sandbox_unattested", `the sandbox runs Node ${typeof node === "string" ? node.slice(0, 32) : "(unreported)"}, which has no stable --permission model`);
    }
    const problem = orchestrationPermissionProblem(ready.permission) ?? orchestrationRealmReportProblem(ready.realm);
    if (problem !== undefined) throw new OrchestrationHostError("sandbox_unattested", problem);
    phase = "probing";
    try {
      probe = await openProbeTargets();
    } catch (error) {
      throw new OrchestrationHostError("sandbox_unavailable", `the confinement probe could not listen: ${errorText(error)}`);
    }
    const answer = await ask({ op: "probe", home: orchestrationHomeProbeTarget(cwd), port: probe.port, unixPath: probe.unixPath });
    if (!isRecord(answer) || answer.op !== "probe" || !onlyKeys(answer, ["op", "tcp", "home", "unix"])) throw violation("the sandbox answered the probe with something other than a probe");
    for (const [key, expected] of Object.entries(PROBE_RESULTS)) {
      const value = ownField(answer, key);
      if (value === expected) continue;
      if (value === "connected" || value === "read") {
        throw new OrchestrationHostError("sandbox_unavailable", `the ${launcher.kind} sandbox is not confined: its probe reports ${key} ${value}`);
      }
      throw violation(`the sandbox's probe reports ${key} as ${JSON.stringify(value)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, PROBE_SETTLE_MS));
    if (probe.accepted() > 0) throw new OrchestrationHostError("sandbox_unavailable", `the ${launcher.kind} sandbox is not confined: the host accepted ${probe.accepted()} probe connection(s)`);
    probe.close();
    probe = undefined;
    if (dead !== undefined) throw dead;
    phase = "running";
  } catch (error) {
    const failure = phase === "probing"
      ? new OrchestrationHostError("sandbox_unavailable", errorText(error))
      : error instanceof OrchestrationHostError ? error : violation(errorText(error));
    kill(failure);
    try {
      dispose();
    } catch {
      // Disposal is best-effort after killing the child; preserve the startup diagnostic.
    }
    throw failure;
  }
  const cursor: OrchestrationStateCursor = { nextIndex: 0, logLines: 0 };
  const exchange = async (message: unknown): Promise<OrchestrationEngineState> => {
    const answer = await ask(message);
    try {
      if (!isRecord(answer) || answer.op !== "state" || !onlyKeys(answer, ["op", "state"])) throw violation("the sandbox answered with something other than a state");
      return validateOrchestrationEngineState(answer.state, cursor);
    } catch (error) {
      const failure = error instanceof OrchestrationHostError ? error : violation(errorText(error));
      kill(failure);
      throw failure;
    }
  };
  return {
    start: () => exchange({ op: "start", input: orchestrationEngineSessionInput(input) }),
    deliver: (i, outcome) => exchange({ op: "deliver", i, outcome }),
    dispose
  };
}

/** the per-call receipt tap the tool uses to put where a run ran on its result. */
export { tapOrchestrationSandboxReceipt, withOrchestrationSandboxReceipt } from "./orchestration-script-sandbox-receipt.js";
