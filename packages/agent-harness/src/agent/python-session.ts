import { randomUUID } from "node:crypto";
import { LocalSandbox, type JsonObject, type Sandbox, type ToolDefinition } from "@omega/core";
import { PYTHON_SESSION_DRIVER_SOURCE, PYTHON_SESSION_PROTOCOL } from "./python-session-driver.js";
import { PYTHON_SESSION_KERNEL_SOURCE } from "./python-session-kernel.js";

export interface PythonSessionLimits { cellTimeoutMs: number; maxOutputBytes: number; maxLiveJobs: number; maxQueuedCells: number }
export interface PythonSessionController { readonly tool: ToolDefinition; dispose(): Promise<void> }
const DEFAULTS: PythonSessionLimits = { cellTimeoutMs: 120000, maxOutputBytes: 32768, maxLiveJobs: 16, maxQueuedCells: 32 };
const PERSISTENT = "python_session needs a persistent task sandbox; session_unavailable. State or submission outcome may be unknown; no code was replayed.";
const FIELDS: Record<string, readonly string[]> = {
  exec: ["code", "timeoutMs"], start: ["command"], poll: ["handle"], wait: ["handle", "timeoutMs"],
  kill: ["handle"], output: ["handle", "offset", "limit"], reset: []
};
const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (code: string, message: string): JsonObject => ({ ok: false, error: { code, message } });
function valid(input: JsonObject): boolean {
  if (!object(input) || ![null, Object.prototype].includes(Object.getPrototypeOf(input)) || !Object.hasOwn(input, "op")) return false;
  if (typeof input.op !== "string" || !Object.hasOwn(FIELDS, input.op)) return false;
  const fields = FIELDS[input.op]!;
  if (Object.keys(input).some((key) => key !== "op" && !fields.includes(key))) return false;
  for (const key of fields) {
    const value = input[key], required = ["code", "command", "handle"].includes(key) || (input.op === "wait" && key === "timeoutMs");
    if (!Object.hasOwn(input, key)) { if (required) return false; else continue; }
    if (["code", "command", "handle"].includes(key)) {
      if (typeof value !== "string" || !value.trim() || value.length > (key === "handle" ? 128 : 65536)) return false;
    } else if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (key === "offset" ? 0 : 1)
      || value > (key === "limit" ? 8192 : key === "timeoutMs" ? 2147483647 : Number.MAX_SAFE_INTEGER)) return false;
  }
  return true;
}
function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    work.then((value) => { signal.removeEventListener("abort", abort); resolve(value); }, (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); });
    if (signal.aborted) abort();
  });
}
export function createPythonSessionController(options: {
  sandbox: Sandbox; signal?: AbortSignal; limits?: Partial<PythonSessionLimits>; sessionDir?: string;
  /** Opt in only inside a dedicated, disposable task container; "none" remains unsupported. */
  allowLocalSandbox?: boolean;
}): PythonSessionController {
  const { sandbox } = options, limits = { ...DEFAULTS, ...options.limits };
  if (Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 1 || n > 2147483647)) throw new RangeError("Invalid python_session limits");
  // LocalSandbox file APIs reject /tmp outside their root; keep driver, kernel and socket together.
  const root = options.allowLocalSandbox === true && sandbox instanceof LocalSandbox ? sandbox.describeConfinement().root : "/tmp";
  // The dir hosts an AF_UNIX socket (<= 90 bytes): inside a workspace root use a short hidden name.
  const dir = options.sessionDir ?? (root === "/tmp" ? `/tmp/omega-py-${randomUUID()}` : `${root}/.opy-${randomUUID().slice(0, 8)}`), lifecycle = new AbortController();
  // A workspace root too long for any socket path makes the session unavailable, never a setup failure.
  const rootTooLong = options.sessionDir === undefined && root !== "/tmp" && Buffer.byteLength(dir) > 90;
  const sessionSignal = AbortSignal.any([lifecycle.signal, ...(options.signal ? [options.signal] : [])]);
  if (!dir.startsWith("/") || dir.includes("\0") || (!rootTooLong && Buffer.byteLength(dir) > 90)) throw new Error("sessionDir must be a short absolute sandbox path");
  const frameCap = Math.min(1048576, limits.maxOutputBytes * 24 + 8192);
  let generation = "", ready: Promise<void> | undefined, cleanup: Promise<void> | undefined;
  let started = false, disposed = false, unavailable = rootTooLong, recovered = false;
  async function run(mode: string, payload: JsonObject, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const result = await sandbox.run({ command: "python3", args: ["-I", "-u", `${dir}/driver.py`, mode, dir],
      stdin: `${JSON.stringify({ ...payload, requestId: randomUUID(), generation })}\n`, timeoutMs, maxOutputBytes: frameCap,
      ...(signal ? { signal } : {}) });
    if (result.exitCode !== 0 || result.timedOut || result.cancelled || result.truncated || Buffer.byteLength(result.stdout) > frameCap) throw new Error(PERSISTENT);
    return result.stdout;
  }
  async function rpc(payload: JsonObject, timeoutMs: number, signal?: AbortSignal): Promise<JsonObject> {
    const reply: unknown = JSON.parse(await run("client", payload, timeoutMs, signal));
    if (!object(reply) || typeof reply.ok !== "boolean") throw new Error(PERSISTENT);
    return reply;
  }
  async function bootstrap(remaining: () => number, launch = true): Promise<void> {
    const step = <T>(action: (timeoutMs: number, signal: AbortSignal) => Promise<T>): Promise<T> => {
      sessionSignal.throwIfAborted();
      const timeoutMs = Math.min(10000, remaining());
      if (timeoutMs <= 0) throw new Error("deadline_exhausted");
      const signal = AbortSignal.any([sessionSignal, AbortSignal.timeout(timeoutMs)]);
      return waitFor(action(timeoutMs, signal), signal);
    };
    if (launch) {
      await step(() => sandbox.writeFile(`${dir}/driver.py`, PYTHON_SESSION_DRIVER_SOURCE));
      await step(() => sandbox.writeFile(`${dir}/kernel.py`, PYTHON_SESSION_KERNEL_SOURCE));
      started = true; // The supervisor mode daemonizes and returns; never detach a host process.
      await step((timeout, signal) => run("supervisor", { ...limits, protocol: PYTHON_SESSION_PROTOCOL }, timeout, signal));
    }
    generation = (await step(() => sandbox.readFile(`${dir}/generation`))).trim();
    if (!generation || generation.length > 128) throw new Error(PERSISTENT);
    const first = await step((timeout, signal) => rpc({ op: "ping" }, timeout, signal));
    const second = await step((timeout, signal) => rpc({ op: "ping" }, timeout, signal));
    if (!first.ok || !second.ok || first.generation !== generation || second.generation !== generation) throw new Error(PERSISTENT);
  }
  const tool: ToolDefinition = {
    name: "python_session", description: "Persistent Python globals and command handles in the task sandbox. exec runs a cell; start launches a command; poll/wait/kill/output manage handles; reset loses state.", mutating: true,
    annotations: { metadata: { protocol: PYTHON_SESSION_PROTOCOL }, readOnly: false, idempotent: false, destructive: true, openWorld: true, risk: "high", approval: { mode: "on-risk" } },
    inputSchema: { type: "object", required: ["op"], additionalProperties: false, properties: {
      op: { type: "string", enum: Object.keys(FIELDS) }, code: { type: "string", minLength: 1, maxLength: 65536 }, command: { type: "string", minLength: 1, maxLength: 65536 },
      handle: { type: "string", minLength: 1, maxLength: 128 }, timeoutMs: { type: "integer", minimum: 1, maximum: 2147483647 },
      offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER }, limit: { type: "integer", minimum: 1, maximum: 8192 }
    } },
    async execute(raw, context) {
      // The runtime passes its transport callId inside the arguments (runtime.ts); it is not a session field.
      const input: JsonObject = object(raw) && Object.hasOwn(raw, "callId") ? (({ callId: _callId, ...rest }) => rest)(raw) : raw;
      if (!valid(input)) return fail("invalid_input", "Invalid python_session operation, fields, or bounds.");
      if (disposed || unavailable || sandbox.mode === "none" || (sandbox.mode === "local" && options.allowLocalSandbox !== true)) return fail("session_unavailable", PERSISTENT);
      const signal = AbortSignal.any([sessionSignal, ...(context.signal ? [context.signal] : [])]);
      if (signal.aborted) return fail("cancelled", "python_session call cancelled; no request submitted.");
      const reserve = context.commandTimeoutReserveMs ?? 120000;
      if (context.deadlineAtMs !== undefined && (!Number.isFinite(context.deadlineAtMs) || !Number.isFinite(reserve) || reserve < 0)) return fail("invalid_input", "Invalid deadline or reserve.");
      const remaining = () => context.deadlineAtMs === undefined ? Infinity : Math.floor(context.deadlineAtMs - Date.now() - reserve);
      const budget = () => Math.min(limits.cellTimeoutMs, typeof input.timeoutMs === "number" ? input.timeoutMs : limits.cellTimeoutMs, remaining());
      if (budget() <= 0) return fail("deadline_exhausted", "python_session not started: deadline reserve exhausted.");
      try {
        // Initialization belongs to the task; cancelling one caller only cancels its wait.
        await waitFor(ready ??= bootstrap(remaining), signal);
        if (disposed || signal.aborted) return fail("cancelled", "python_session call cancelled; no request submitted.");
        const timeoutMs = budget();
        if (timeoutMs <= 0) return fail("deadline_exhausted", "python_session not started: deadline reserve exhausted.");
        const request: JsonObject = { ...input };
        if (input.op === "exec" || input.op === "wait") request.timeoutMs = timeoutMs;
        if (input.op === "output") { request.offset = input.offset ?? 0; request.limit = Math.min((input.limit as number | undefined) ?? 8192, limits.maxOutputBytes); }
        const reply = await rpc(request, timeoutMs, signal), code = object(reply.error) ? reply.error.code : undefined;
        if (code === "session_unavailable") { unavailable = true; return fail("session_unavailable", PERSISTENT); }
        if (code === "stale_generation") {
          // Refresh the existing supervisor's generation once; never replay a side-effecting cell.
          if (!recovered) { recovered = true; await waitFor(ready = bootstrap(remaining, false), signal); } else unavailable = true;
          return fail("stale_generation", unavailable ? "Session generation changed again; session unavailable." : "Session generation changed; reconnected once. State may be lost; resubmit explicitly.");
        }
        if (input.op === "reset" && reply.ok) {
          if (typeof reply.generation !== "string" || !reply.generation || reply.generation.length > 128) throw new Error(PERSISTENT);
          generation = reply.generation;
        }
        let remainingOutput = limits.maxOutputBytes;
        const cut = (text: string) => {
          const kept = new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.from(text).subarray(0, remainingOutput), { stream: true });
          remainingOutput -= Buffer.byteLength(kept); if (kept !== text) reply.truncated = true; return kept;
        };
        const page = reply.text;
        for (const key of ["stdout", "stderr", "result", "text", "error"]) { const value = reply[key]; if (typeof value === "string") reply[key] = cut(value); }
        if (object(reply.error) && typeof reply.error.message === "string") reply.error.message = cut(reply.error.message);
        if (input.op === "output" && typeof reply.text === "string" && reply.text !== page) { reply.nextOffset = (request.offset as number) + Buffer.byteLength(reply.text); reply.eof = false; }
        return reply;
      } catch {
        if (signal.aborted) return fail("cancelled", "python_session RPC cancelled; submitted work may still be running. Inspect handles or dispose the session.");
        if (remaining() <= 0) return fail("deadline_exhausted", "python_session deadline reserve exhausted; submitted work may still be running.");
        unavailable = true; return fail("session_unavailable", PERSISTENT);
      }
    }
  };
  function dispose(): Promise<void> {
    if (cleanup) return cleanup;
    disposed = true; lifecycle.abort();
    cleanup = (async () => {
      await ready?.catch(() => undefined);
      if (started) {
        // Cleanup is independent of the cancelled task/RPC.
        const refresh = new AbortController(), timer = setTimeout(() => refresh.abort(), 1000);
        // readFile has no signal: bound its wait so stalled I/O cannot prevent the cleanup RPCs.
        try { generation = (await waitFor(sandbox.readFile(`${dir}/generation`), refresh.signal)).trim(); } catch { /* retain last known generation */ }
        finally { clearTimeout(timer); }
        // shutdown kills the kernel and every job's process group, then the supervisor exits. A generation that changed
        // since the read is named in the refusal: retry once with it.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          let reply: JsonObject;
          try { reply = await rpc({ op: "shutdown" }, 5000); } catch { break; /* sandbox teardown is the final containment boundary */ }
          const code = object(reply.error) ? reply.error.code : undefined;
          if (reply.ok || code !== "stale_generation" || typeof reply.generation !== "string" || !reply.generation || reply.generation.length > 128) break;
          generation = reply.generation;
        }
      }
      // In a task's own workspace the session files must not outlive the task (graders and git status see them),
      // including a bootstrap that wrote driver.py and then failed. Only a directory this controller chose is removed.
      if (options.allowLocalSandbox === true && sandbox.mode === "local" && options.sessionDir === undefined) {
        try { await sandbox.run({ command: "rm", args: ["-rf", "--", dir], timeoutMs: 5000 }); } catch { /* best effort */ }
      }
    })();
    return cleanup;
  }
  return { tool, dispose };
}
