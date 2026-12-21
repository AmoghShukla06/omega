/**
 * @module harness-os/sandbox/exec
 *
 * The command-execution primitives for the local provider: spawning a real subprocess
 * with an incremental output cap, a hard timeout that escalates SIGTERM -> SIGKILL and
 * kills the process group, and a scrubbed env built from a fixed minimal base plus an
 * explicit allowlist (never a blanket `process.env` spread).
 */
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { SandboxError } from "./errors.js";
import type { SandboxOutputObserver } from "./types.js";

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const KILL_GRACE_MS = 1_500;
const OUTPUT_DRAIN_MS = 50;
/** Host env keys the minimal base always forwards (value read from the host) so interpreters resolve. */
const MINIMAL_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "SystemRoot", "WINDIR"] as const;

export interface SpawnCappedOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin?: string;
  /** Best-effort live-output observer; bounded by `maxOutputBytes`, throws swallowed. */
  readonly onOutput?: SandboxOutputObserver;
  /**
   * Cooperative cancellation (Signal Delivery / P-2). When the caller aborts this signal — because a
   * `kill`/`cancel` verb fired on the owning task — the child process GROUP is terminated exactly like a
   * timeout (SIGTERM, then SIGKILL after the grace), so an in-flight exec actually stops instead of running
   * to completion. `cancelled:true` is reported so the caller can tell an abort-kill from a timeout-kill
   * (`timedOut` stays false). Absent ⇒ no cancellation seam (byte-identical to before).
   */
  readonly signal?: AbortSignal;
  /** Optional spawn lifecycle hook returning a settle callback (used by orphan-process reaping). */
  readonly onSpawned?: (pid: number) => () => void;
}

export interface SpawnCappedResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly signal?: string;
  /** True when the run was terminated by an aborted {@link SpawnCappedOptions.signal} (a cancel/kill), not a timeout. */
  readonly cancelled?: boolean;
  readonly stdoutBytes: number;
  readonly stderrBytes: number; readonly notDispatched?: true;
}

/**
 * Spawn a real command with an incremental output cap and a hard timeout kill.
 *
 * - Rejects with a {@link SandboxError} `spawn_failed` ONLY when the process could not be
 *   spawned at all (the `error` event fires before the `spawn` event, e.g. a missing
 *   binary). A process that spawns and exits non-zero is a RESULT, not a rejection.
 * - The cap stops appending once a stream reaches `maxOutputBytes` (still draining while the
 *   foreground process exits); a short post-exit drain prevents inherited background pipes from
 *   delaying completion. The timeout sends SIGTERM then SIGKILL after a grace, killing the process
 *   GROUP on non-win32. The terminating signal is reported in the result.
 */
export function spawnCapped(options: SpawnCappedOptions): Promise<SpawnCappedResult> {
  options = ownOptionCopy(options, SPAWN_CAPPED_OPTION_FIELDS); return new Promise((resolve, reject) => {
    // Fail fast: an already-aborted signal never spawns a child at all (nothing to kill).
    if (options.signal?.aborted === true) {
      resolve({
        exitCode: 130,
        stdout: "",
        stderr: "Command cancelled before start.",
        timedOut: false,
        truncated: false,
        signal: "SIGTERM",
        cancelled: true,
        stdoutBytes: 0,
        stderrBytes: 0
      });
      return;
    }
    const detached = process.platform !== "win32"; if (!dispatchAuthorityPermits()) { resolve(SPAWN_NOT_DISPATCHED); return; }
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached
    });

    const stdout = createCappedBuffer(options.maxOutputBytes);
    const stderr = createCappedBuffer(options.maxOutputBytes);
    let settled = false;
    let spawned = false;
    let timedOut = false;
    let cancelled = false;
    let killSignal: string | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let exitedCode: number | undefined;
    let exitedSignal: NodeJS.Signals | null = null;
    let settleTrackedGroup: (() => void) | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      killSignal = "SIGTERM";
      terminateChild(child.pid, detached, "SIGTERM");
      forceKillTimer = setTimeout(() => {
        killSignal = "SIGKILL";
        terminateChild(child.pid, detached, "SIGKILL");
      }, KILL_GRACE_MS);
    }, options.timeoutMs);

    // Cancellation (P-2): an aborted signal kills the process GROUP exactly like a timeout, escalating
    // SIGTERM -> SIGKILL after the grace, so a `kill`/`cancel` verb actually stops the running exec.
    const onAbort = () => {
      if (settled) {
        return;
      }
      cancelled = true;
      killSignal = "SIGTERM";
      terminateChild(child.pid, detached, "SIGTERM");
      if (forceKillTimer === undefined) {
        forceKillTimer = setTimeout(() => {
          killSignal = "SIGKILL";
          terminateChild(child.pid, detached, "SIGKILL");
        }, KILL_GRACE_MS);
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer);
      }
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (exitCode: number, closeSignal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      settleTrackedGroup?.();
      // A background descendant can keep the parent's pipes open after the foreground exits. Once the
      // drain window has elapsed, close our copies so the result does not wait for that descendant.
      child.stdout.destroy();
      child.stderr.destroy();
      const signal = closeSignal ?? killSignal;
      resolve({
        exitCode,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut,
        truncated: stdout.truncated() || stderr.truncated(),
        ...(signal ? { signal } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        stdoutBytes: stdout.totalBytes(),
        stderrBytes: stderr.totalBytes()
      });
    };

    const emitStdout = createObserverEmitter("stdout", options.maxOutputBytes, options.onOutput);
    const emitStderr = createObserverEmitter("stderr", options.maxOutputBytes, options.onOutput);

    child.on("spawn", () => {
      spawned = true;
      if (child.pid !== undefined) {
        settleTrackedGroup = options.onSpawned?.(child.pid);
      }
    });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.append(chunk);
      emitStdout(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.append(chunk);
      emitStderr(chunk);
    });
    child.stdin.on("error", () => {
      // The child may exit before consuming stdin; close/error handlers settle the run.
    });
    child.on("error", (error) => {
      if (settled) {
        return;
      }
      if (!spawned) {
        // The process could not be started at all: a hard failure, surfaced as a typed throw.
        settled = true;
        cleanup();
        reject(new SandboxError("spawn_failed", `Failed to spawn command: ${options.command}`, { cause: error }));
        return;
      }
      // A post-spawn error (rare) is degraded to a non-zero result rather than a throw.
      finish(1, null);
    });
    child.on("exit", (code, signal) => {
      exitedCode = code ?? 1;
      exitedSignal = signal;
      // `close` waits for every inherited stdio handle, including handles owned by a background child.
      // Prefer it when it arrives, but do not let an unrelated child turn a completed foreground run into a timeout.
      drainTimer = setTimeout(() => finish(exitedCode ?? 1, exitedSignal), OUTPUT_DRAIN_MS);
    });
    child.on("close", (code, signal) => finish(code ?? exitedCode ?? 1, signal ?? exitedSignal));

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

/**
 * Build the per-stream live-output emitter for {@link SpawnCappedOptions.onOutput}. A `StringDecoder`
 * carries partial multi-byte sequences across chunk boundaries so the concatenation of emitted `data`
 * equals a whole-buffer decode (no split-character corruption in the live view). Emission stops once the
 * stream has produced `maxBytes` (mirroring the result cap); it stores nothing, so it cannot grow memory.
 * A throw from the observer is swallowed — observation must never fail the exec.
 */
function createObserverEmitter(
  stream: "stdout" | "stderr",
  maxBytes: number,
  onOutput: SandboxOutputObserver | undefined
): (chunk: Buffer) => void {
  if (onOutput === undefined) {
    return () => {};
  }
  const decoder = new StringDecoder("utf8");
  let emitted = 0;
  return (chunk: Buffer) => {
    if (emitted >= maxBytes) {
      return; // cap reached: stop emitting (the result buffer records the truncation).
    }
    emitted += chunk.length;
    const data = decoder.write(chunk);
    if (data.length === 0) {
      return;
    }
    try {
      onOutput({ stream, data });
    } catch {
      // Best-effort observation: a throw inside the observer must never fail (or alter) the exec.
    }
  };
}

interface CappedBuffer {
  append(chunk: Buffer): void;
  text(): string;
  truncated(): boolean;
  totalBytes(): number;
}

/**
 * A byte-bounded output accumulator. It keeps at most `maxBytes` bytes; once the limit
 * is reached it drops further bytes (the caller keeps draining the stream so the process
 * still closes) and records that truncation happened plus the total observed byte count.
 */
function createCappedBuffer(maxBytes: number): CappedBuffer {
  const chunks: Buffer[] = [];
  let stored = 0;
  let total = 0;
  let truncated = false;
  return {
    append(chunk: Buffer) {
      total += chunk.length;
      if (stored >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - stored;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        stored += chunk.length;
      } else {
        chunks.push(chunk.subarray(0, remaining));
        stored += remaining;
        truncated = true;
      }
    },
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
    truncated() {
      return truncated;
    },
    totalBytes() {
      return total;
    }
  };
}

function terminateChild(pid: number | undefined, detached: boolean, signal: NodeJS.Signals): void {
  if (pid === undefined) {
    return;
  }
  try {
    if (detached) {
      // Negative pid targets the whole process group, so grandchildren are killed too.
      process.kill(-pid, signal);
      return;
    }
    process.kill(pid, signal);
  } catch {
    // The process may already be gone; the close/error handler performs final resolution.
  }
}

/**
 * Build the child env from a fixed minimal base plus explicit allowlisted keys. NEVER a
 * blanket `process.env` spread: only named host keys (the minimal base + `envPassthrough`)
 * and caller-provided `env` values reach the child.
 */
export function buildScrubbedEnv(
  explicit: Readonly<Record<string, string>> | undefined,
  passthrough: readonly string[] | undefined
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = childEnvironment();
  for (const key of MINIMAL_ENV_KEYS) {
    const value = hostVariable(key);
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const key of passthrough ?? []) {
    const value = hostVariable(key);
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(explicit ?? {})) {
    env[key] = value;
  }
  return env;
}

export function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Every field of {@link SandboxExecInput}: `command` and its optional fields, as declared in ./types.ts. */
export const SANDBOX_EXEC_INPUT_FIELDS = [
  "command", "args", "cwd", "timeoutMs", "env", "envPassthrough", "stdin", "maxOutputBytes", "signal"
] as const satisfies readonly (keyof SandboxExecInput)[];
const execInputFieldsComplete: EveryField<SandboxExecInput, typeof SANDBOX_EXEC_INPUT_FIELDS> = true;
void execInputFieldsComplete;

/**
 * The exec request as the caller set it (PPOLL-SANDBOX): each field of {@link SandboxExecInput}, and each of a
 * provider's `extraFields`, that the input holds itself or through its own class or base object, in an object with no
 * prototype, and `env` as its own entries only. A field the caller did not set reads as absent, whatever
 * `Object.prototype` holds, so an inherited `stdin`, `args`, `env`, `envPassthrough` or `cwd` never reaches the command.
 */
export function ownExecInput<T extends SandboxExecInput>(input: T, extraFields: readonly Exclude<keyof T, keyof SandboxExecInput>[] = []): T {
  const copy = ownOptionCopy(input, [...SANDBOX_EXEC_INPUT_FIELDS, ...extraFields] as (keyof T)[]) as { -readonly [K in keyof SandboxExecInput]: SandboxExecInput[K] };
  if (copy.env !== undefined) copy.env = ownEnvironmentMap(copy.env);
  return copy as unknown as T;
}

/** Every field of {@link SandboxWorkspaceSpec}; a provider's `createWorkspace` reads each as the caller set it. */
export const SANDBOX_WORKSPACE_SPEC_FIELDS = ["label", "prefix", "baseDir", "files", "fileModes", "ownershipScope"] as const satisfies readonly (keyof SandboxWorkspaceSpec)[];
const workspaceSpecFieldsComplete: EveryField<SandboxWorkspaceSpec, typeof SANDBOX_WORKSPACE_SPEC_FIELDS> = true;
void workspaceSpecFieldsComplete;

const SPAWN_CAPPED_OPTION_FIELDS = [
  "command", "args", "cwd", "timeoutMs", "maxOutputBytes", "env", "stdin", "onOutput", "signal", "onSpawned"
] as const satisfies readonly (keyof SpawnCappedOptions)[];
const spawnCappedOptionFieldsComplete: EveryField<SpawnCappedOptions, typeof SPAWN_CAPPED_OPTION_FIELDS> = true;
void spawnCappedOptionFieldsComplete;

// PPOLL-SANDBOX: imports are hoisted; they sit here so the change leaves every earlier line where it was.
import type { SandboxExecInput, SandboxWorkspaceSpec } from "./types.js";
import { childEnvironment, hostVariable, ownEnvironmentMap, ownOptionCopy, type EveryField } from "../../sandbox-request.js";

/** Internal refusal cannot be mistaken for a successful command by any existing caller. */
const SPAWN_NOT_DISPATCHED: SpawnCappedResult = Object.freeze({ exitCode: -1, stdout: "", stderr: "",
  timedOut: false, truncated: false, stdoutBytes: 0, stderrBytes: 0, notDispatched: true });

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { dispatchAuthorityPermits } from "./dispatch-authority.js";
