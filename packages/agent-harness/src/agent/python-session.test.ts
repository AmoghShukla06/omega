import { beforeAll, describe, expect, it, vi } from "vitest";
import type { JsonObject, Sandbox, SandboxCommandResult, SandboxRunCommand, ToolDefinition, ToolExecutionContext } from "@omega/core";

// Variable import + assertion keeps every test individually RED on the implementation-free BASE.
const modulePath = "./python-session.js";
// The first import loads @omega/core (tens of seconds on a loaded machine); warm it outside any test timeout.
beforeAll(async () => { await import(modulePath).catch(() => undefined); }, 120_000);
interface Controller { readonly tool: ToolDefinition; dispose(): Promise<void> }
interface Options {
  sandbox: Sandbox;
  signal?: AbortSignal;
  sessionDir?: string;
  limits?: Partial<{ cellTimeoutMs: number; maxOutputBytes: number; maxLiveJobs: number; maxQueuedCells: number }>;
}
async function create(options: Options): Promise<Controller> {
  const module = await import(modulePath).catch(() => ({})) as { createPythonSessionController?: (options: Options) => Controller };
  expect(module.createPythonSessionController, "python-session controller export must exist").toBeTypeOf("function");
  return module.createPythonSessionController!(options);
}
const SESSION = "/tmp/omega-python-unit";
function fixture(mode: Sandbox["mode"] = "docker") {
  const commands: SandboxRunCommand[] = [];
  const requests: JsonObject[] = [];
  const writes: Array<{ path: string; text: string }> = [];
  const state = {
    generation: "generation-1",
    reply: undefined as ((request: JsonObject) => JsonObject) | undefined,
    result: undefined as ((command: SandboxRunCommand, result: SandboxCommandResult) => SandboxCommandResult) | undefined,
    beforeRun: undefined as ((command: SandboxRunCommand) => Promise<void>) | undefined
  };
  const sandbox: Sandbox = {
    mode,
    async writeFile(path, text) { writes.push({ path, text }); },
    async readFile(path) {
      expect(path).toBe(`${SESSION}/generation`);
      return `${state.generation}\n`;
    },
    async listFiles() { return []; },
    async run(command) {
      commands.push(command);
      await state.beforeRun?.(command);
      let response: JsonObject = { ok: true };
      if (command.args?.includes("client")) {
        const request = JSON.parse(command.stdin ?? "null") as JsonObject;
        requests.push(request);
        if (state.reply) response = state.reply(request);
        else if (request.op === "ping") response = { ok: true, generation: state.generation };
        else if (request.op === "reset") {
          state.generation = "generation-2";
          response = { ok: true, generation: state.generation };
        }
      }
      const result = { exitCode: 0, stdout: `${JSON.stringify(response)}\n`, stderr: "", timedOut: false };
      return state.result?.(command, result) ?? result;
    }
  };
  return { sandbox, commands, requests, writes, state };
}
function invoke(controller: Controller, input: JsonObject, context: Partial<ToolExecutionContext> = {}) {
  return Promise.resolve(controller.tool.execute(input, context as ToolExecutionContext));
}
function clients(f: ReturnType<typeof fixture>) { return f.commands.filter((command) => command.args?.includes("client")); }
function launches(f: ReturnType<typeof fixture>) { return f.commands.filter((command) => command.args?.includes("supervisor")); }

describe("python_session controller", () => {
  it("bootstraps lazily once, writes both sources, and proves persistence with two client pings", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    expect(f.writes).toEqual([]);
    expect(f.commands).toEqual([]);
    await invoke(controller, { op: "exec", code: "x = 1" });
    await invoke(controller, { op: "exec", code: "x + 1" });
    expect(f.writes.map((entry) => entry.path)).toEqual([`${SESSION}/driver.py`, `${SESSION}/kernel.py`]);
    const driverPath = "./python-session-driver.js", kernelPath = "./python-session-kernel.js";
    const driver = await import(driverPath), kernel = await import(kernelPath);
    expect(f.writes[0]?.text).toBe(driver.PYTHON_SESSION_DRIVER_SOURCE);
    expect(f.writes[1]?.text).toBe(kernel.PYTHON_SESSION_KERNEL_SOURCE);
    expect(launches(f)).toHaveLength(1);
    expect(f.requests.map((request) => request.op)).toEqual(["ping", "ping", "exec", "exec"]);
    expect(clients(f)).toHaveLength(4);
    expect(controller.tool.name).toBe("python_session");
    expect(controller.tool.annotations).toMatchObject({ readOnly: false, idempotent: false, destructive: true, openWorld: true, risk: "high" });
    expect(controller.tool.annotations?.repeatPolicy).toBeUndefined();
    expect(controller.tool.inputSchema).toMatchObject({ type: "object", required: ["op"], additionalProperties: false });
    expect(JSON.parse(launches(f)[0]?.stdin ?? "{}")).toMatchObject({ cellTimeoutMs: 120000, maxOutputBytes: 32768, maxLiveJobs: 16, maxQueuedCells: 32 });
  });

  it("different handshake generations latch a persistent-sandbox error without further runs", async () => {
    const f = fixture();
    let pings = 0;
    f.state.reply = () => ({ ok: true, generation: ++pings === 1 ? "generation-1" : "generation-other" });
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    expect(await invoke(controller, { op: "exec", code: "1" })).toMatchObject({ ok: false, error: { code: "session_unavailable", message: expect.stringContaining("python_session needs a persistent task sandbox") } });
    const count = f.commands.length;
    await invoke(controller, { op: "exec", code: "2" });
    expect(f.commands).toHaveLength(count);
    expect(f.requests.every((request) => request.op === "ping")).toBe(true);
  });

  it("maps every operation to one stdin JSON RPC and adopts reset's generation", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    await invoke(controller, { op: "exec", code: "x=1" });
    const operations: JsonObject[] = [
      { op: "exec", code: "x+1", timeoutMs: 123 }, { op: "start", command: "printf hello" },
      { op: "poll", handle: "job-1" }, { op: "wait", handle: "job-1", timeoutMs: 55 },
      { op: "kill", handle: "job-1" }, { op: "output", handle: "job-1", offset: 4, limit: 12 }, { op: "reset" }
    ];
    for (const operation of operations) {
      const count = f.commands.length;
      await invoke(controller, operation);
      expect(f.commands).toHaveLength(count + 1);
      expect(f.requests.at(-1)).toEqual({ ...operation, requestId: expect.any(String), generation: "generation-1" });
      expect(f.commands.at(-1)).toMatchObject({ command: "python3", args: ["-I", "-u", `${SESSION}/driver.py`, "client", SESSION] });
      expect(f.commands.at(-1)?.stdin?.endsWith("\n")).toBe(true);
    }
    await invoke(controller, { op: "poll", handle: "job-2" });
    expect(f.requests.at(-1)?.generation).toBe("generation-2");
    const ids = f.requests.map((request) => request.requestId);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(f.requests.every((request) => typeof request.generation === "string" && request.generation.length > 0)).toBe(true);
  });

  it("rejects malformed input for every op before bootstrap or any sandbox run", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    const invalid = [
      null, [], {}, { op: "__proto__" }, { op: "execute", code: "1" }, { op: "exec" }, { op: "exec", code: "" },
      { op: "exec", code: "x".repeat(65537) }, { op: "exec", code: "1", timeoutMs: 0 },
      { op: "exec", code: "1", timeoutMs: NaN }, { op: "exec", code: "1", timeoutMs: Infinity },
      { op: "start" }, { op: "start", command: " " }, { op: "start", command: "echo x", code: "1" },
      { op: "poll" }, { op: "poll", handle: 1 }, { op: "poll", handle: "h", timeoutMs: 1 },
      { op: "wait", handle: "h" }, { op: "wait", handle: "h", timeoutMs: -1 }, { op: "wait", handle: "h", timeoutMs: 1.5 },
      { op: "kill" }, { op: "kill", handle: "" }, { op: "output", handle: "h", offset: -1 },
      { op: "output", handle: "h", limit: 0 }, { op: "output", handle: "h", limit: 8193 },
      { op: "output", handle: "h", offset: Number.MAX_SAFE_INTEGER + 1 }, { op: "reset", code: "1" },
      { op: "reset", requestId: "model-chosen" }, Object.create({ op: "exec", code: "1" }),
      Object.assign(Object.create({ code: "1" }), { op: "exec" })
    ];
    for (const input of invalid) expect(await invoke(controller, input as JsonObject)).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(f.commands).toEqual([]);
    expect(f.writes).toEqual([]);
  });

  for (const mode of ["local", "none"] as const) {
    it(`refuses ${mode} sandboxes without writes or host execution`, async () => {
      const f = fixture(mode);
      const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
      expect(await invoke(controller, { op: "exec", code: "1" })).toMatchObject({ ok: false, error: { code: "session_unavailable", message: expect.stringContaining("persistent task sandbox") } });
      await controller.dispose();
      expect(f.writes).toEqual([]);
      expect(f.commands).toEqual([]);
    });
  }

  it("stale_generation re-handshakes once without replaying a cell and then latches another stale error", async () => {
    const f = fixture();
    f.state.reply = (request) => {
      if (request.op === "ping") return { ok: true, generation: f.state.generation };
      f.state.generation = "generation-2";
      return { ok: false, error: { code: "stale_generation" } };
    };
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    expect(await invoke(controller, { op: "exec", code: "side_effect()" })).toMatchObject({ ok: false, error: { code: "stale_generation", message: expect.any(String) } });
    expect(f.requests.map((request) => request.op)).toEqual(["ping", "ping", "exec", "ping", "ping"]);
    expect(f.requests.at(-1)?.generation).toBe("generation-2");
    expect(await invoke(controller, { op: "exec", code: "next_cell()" })).toMatchObject({ ok: false, error: { code: "stale_generation" } });
    const count = f.commands.length;
    expect(await invoke(controller, { op: "poll", handle: "h" })).toMatchObject({ ok: false, error: { code: "session_unavailable" } });
    expect(f.commands).toHaveLength(count);
    expect(launches(f)).toHaveLength(1);
  });

  it("session_unavailable is clear, latched, and never replays submitted code", async () => {
    const f = fixture();
    f.state.reply = (request) => request.op === "ping" ? { ok: true, generation: f.state.generation } : { ok: false, error: { code: "session_unavailable" } };
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    expect(await invoke(controller, { op: "exec", code: "side_effect()" })).toMatchObject({ ok: false, error: { code: "session_unavailable", message: expect.stringContaining("persistent task sandbox") } });
    const count = f.commands.length;
    await invoke(controller, { op: "exec", code: "side_effect()" });
    expect(f.commands).toHaveLength(count);
    expect(f.requests.filter((request) => request.op === "exec")).toHaveLength(1);
  });

  it("honors configured cell timeout and propagates either caller or task cancellation", async () => {
    const f = fixture();
    const task = new AbortController(), call = new AbortController();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION, signal: task.signal, limits: { cellTimeoutMs: 250 } });
    await invoke(controller, { op: "exec", code: "1", timeoutMs: 999 }, { signal: call.signal });
    expect(f.commands.at(-1)?.timeoutMs).toBe(250);
    expect(f.requests.at(-1)?.timeoutMs).toBe(250);
    const runningSignal = f.commands.at(-1)?.signal;
    expect(runningSignal?.aborted).toBe(false);
    call.abort();
    expect(runningSignal?.aborted).toBe(true);
    await invoke(controller, { op: "exec", code: "2" });
    const taskSignal = f.commands.at(-1)?.signal;
    task.abort();
    expect(taskSignal?.aborted).toBe(true);
    const count = f.commands.length;
    expect(await invoke(controller, { op: "exec", code: "3" })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.commands).toHaveLength(count);
  });

  it("uses the deadline reserve for RPC timeouts and refuses exhausted budgets before bootstrap", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    expect(await invoke(controller, { op: "exec", code: "1" }, { deadlineAtMs: 1, commandTimeoutReserveMs: 0 })).toMatchObject({ ok: false, error: { code: "deadline_exhausted" } });
    expect(f.commands).toHaveLength(0);
    await invoke(controller, { op: "exec", code: "1", timeoutMs: 99999 }, { deadlineAtMs: Date.now() + 5000, commandTimeoutReserveMs: 1000 });
    expect(f.commands.at(-1)?.timeoutMs).toBeGreaterThan(0);
    expect(f.commands.at(-1)?.timeoutMs).toBeLessThanOrEqual(4000);
    expect(f.requests.at(-1)?.timeoutMs).toBe(f.commands.at(-1)?.timeoutMs);
  });

  it("caps combined UTF-8 cell output and bounds output pages without skipping retained bytes", async () => {
    const f = fixture();
    f.state.reply = (request) => {
      if (request.op === "ping") return { ok: true, generation: f.state.generation };
      if (request.op === "output") return { ok: true, text: "ééééé", nextOffset: 14, eof: true };
      return { ok: true, stdout: "ééééé", stderr: "more", result: "more", truncated: false };
    };
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION, limits: { maxOutputBytes: 7 } });
    const cell = await invoke(controller, { op: "exec", code: "1" }) as JsonObject;
    expect(cell).toMatchObject({ ok: true, truncated: true });
    expect(Buffer.byteLength(`${cell.stdout}${cell.stderr}${cell.result}`, "utf8")).toBeLessThanOrEqual(7);
    expect(JSON.stringify(cell)).not.toContain("�");
    const page = await invoke(controller, { op: "output", handle: "h", offset: 4, limit: 8192 });
    expect(f.requests.at(-1)).toMatchObject({ offset: 4, limit: 7 });
    expect(page).toMatchObject({ ok: true, text: "ééé", nextOffset: 10, eof: false, truncated: true });
    expect(f.commands.every((command) => Number.isSafeInteger(command.maxOutputBytes) && command.maxOutputBytes! > 0)).toBe(true);
    f.state.reply = () => ({ ok: true, stdout: "﻿kept", truncated: false });
    expect(await invoke(controller, { op: "exec", code: "1" })).toMatchObject({ stdout: "﻿kept", truncated: false });
  });

  for (const kind of ["malformed", "oversized", "truncated", "nonzero", "timed-out"] as const) {
    it(`rejects ${kind} client responses without replay`, async () => {
      const f = fixture();
      const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
      await invoke(controller, { op: "poll", handle: "warmup" });
      f.state.result = (command, result) => {
        if (!command.args?.includes("client")) return result;
        if (kind === "malformed") return { ...result, stdout: "not-json" };
        if (kind === "oversized") return { ...result, stdout: "x".repeat((command.maxOutputBytes ?? 0) + 1) };
        if (kind === "truncated") return { ...result, truncated: true };
        if (kind === "nonzero") return { ...result, exitCode: 1 };
        return { ...result, timedOut: true };
      };
      const count = f.commands.length;
      expect(await invoke(controller, { op: "exec", code: "side_effect()" })).toMatchObject({ ok: false, error: { code: "session_unavailable" } });
      expect(f.commands).toHaveLength(count + 1);
    });
  }

  it("concurrent initial calls share one bootstrap", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    await Promise.all([invoke(controller, { op: "poll", handle: "a" }), invoke(controller, { op: "poll", handle: "b" })]);
    expect(launches(f)).toHaveLength(1);
    expect(f.writes).toHaveLength(2);
    expect(f.requests.filter((request) => request.op === "ping")).toHaveLength(2);
  });

  it("dispose shuts the supervisor down (kernel and jobs with it) once with an independent cleanup budget", async () => {
    const f = fixture(), task = new AbortController();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION, signal: task.signal });
    await invoke(controller, { op: "start", command: "sleep 10" });
    task.abort();
    const count = f.commands.length;
    await Promise.all([controller.dispose(), controller.dispose()]);
    expect(f.requests.slice(-1).map((request) => request.op)).toEqual(["shutdown"]);
    expect(f.commands).toHaveLength(count + 1);
    for (const command of f.commands.slice(-1)) {
      expect(command.signal?.aborted ?? false).toBe(false);
      expect(command.timeoutMs).toBeGreaterThan(0);
      expect(command.timeoutMs).toBeLessThanOrEqual(10000);
    }
    expect(await invoke(controller, { op: "poll", handle: "h" })).toMatchObject({ ok: false });
    expect(f.commands).toHaveLength(count + 1);
  });

  it("dispose retries shutdown once with the generation a stale refusal names", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    await invoke(controller, { op: "start", command: "job" });
    f.state.reply = (request) => request.op === "shutdown" && request.generation === "generation-1"
      ? { ok: false, error: { code: "stale_generation", message: "" }, generation: "generation-2" } : { ok: true };
    await controller.dispose();
    expect(f.requests.slice(-2).map((request) => [request.op, request.generation])).toEqual([["shutdown", "generation-1"], ["shutdown", "generation-2"]]);
  });

  it("dispose stops after one failed shutdown transport", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    await invoke(controller, { op: "start", command: "job" });
    const count = f.commands.length;
    f.state.result = (command, result) => command.stdin?.includes('"shutdown"') ? { ...result, stdout: "bad" } : result;
    await controller.dispose();
    expect(f.requests.slice(-1).map((request) => request.op)).toEqual(["shutdown"]);
    expect(f.commands).toHaveLength(count + 1);
  });

  it("dispose before use never bootstraps and prevents later calls", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    await controller.dispose();
    expect(await invoke(controller, { op: "exec", code: "1" })).toMatchObject({ ok: false });
    expect(f.commands).toEqual([]);
    expect(f.writes).toEqual([]);
  });

  it("dispose racing bootstrap prevents user-code submission and cleans any started supervisor", async () => {
    const f = fixture();
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    f.state.beforeRun = async (command) => { if (command.args?.includes("supervisor")) { entered(); await waiting; } };
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    const call = invoke(controller, { op: "exec", code: "must_not_run()" });
    await started;
    const cleanup = controller.dispose();
    release();
    await Promise.all([call, cleanup]);
    expect(f.requests.some((request) => request.op === "exec")).toBe(false);
    expect(f.requests.slice(-1).map((request) => request.op)).toEqual(["shutdown"]);
  });

  // Repair regressions are written before product changes; cloud RED/GREEN is still required.
  it("stores protocol metadata only on ToolAnnotations", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    const definition: ToolDefinition = controller.tool;
    expect(definition.annotations?.metadata).toEqual({ protocol: "omega-python-session/v1" });
    expect(Object.hasOwn(definition, "metadata")).toBe(false);
    expect(f.commands).toEqual([]);
  });

  for (const phase of ["supervisor", "first ping"] as const) {
    it(`stops bootstrap after ${phase} exhausts the deadline reserve`, async () => {
      const f = fixture();
      const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
      let now = 10000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      f.state.beforeRun = async (command) => {
        if (phase === "supervisor" ? command.args?.includes("supervisor") : command.stdin?.includes('"ping"')) now = 10500;
      };
      try {
        const context = { deadlineAtMs: 11500, commandTimeoutReserveMs: 1000 };
        expect(await invoke(controller, { op: "exec", code: "must_not_run()" }, context)).toMatchObject({ ok: false, error: { code: "deadline_exhausted" } });
        expect(f.commands).toHaveLength(phase === "supervisor" ? 1 : 2);
        expect(f.commands.every((command) => command.timeoutMs === 500)).toBe(true);
        expect(f.requests.map((request) => request.op)).toEqual(phase === "supervisor" ? [] : ["ping"]);
        const count = f.commands.length;
        await invoke(controller, { op: "exec", code: "also_must_not_run()" }, context);
        expect(f.commands).toHaveLength(count);
      } finally { clock.mockRestore(); }
    });
  }

  it("recomputes bootstrap budgets after file I/O and every handshake command", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    let now = 10000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const write = f.sandbox.writeFile.bind(f.sandbox), read = f.sandbox.readFile.bind(f.sandbox);
    f.sandbox.writeFile = async (path, text) => { await write(path, text); now += 50; };
    f.sandbox.readFile = async (path) => { const result = await read(path); now += 50; return result; };
    f.state.beforeRun = async () => { now += 100; };
    try {
      expect(await invoke(controller, { op: "exec", code: "1" }, { deadlineAtMs: 12000, commandTimeoutReserveMs: 1000 })).toMatchObject({ ok: true });
      expect(f.commands.map((command) => command.timeoutMs)).toEqual([900, 750, 650, 550]);
      expect(f.requests.map((request) => request.op)).toEqual(["ping", "ping", "exec"]);
    } finally { clock.mockRestore(); }
  });

  it("stops bootstrap after a file write consumes the remaining deadline", async () => {
    const f = fixture();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
    let now = 10000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const write = f.sandbox.writeFile.bind(f.sandbox);
    f.sandbox.writeFile = async (path, text) => { await write(path, text); now = 10500; };
    try {
      expect(await invoke(controller, { op: "exec", code: "1" }, { deadlineAtMs: 11500, commandTimeoutReserveMs: 1000 })).toMatchObject({ ok: false, error: { code: "deadline_exhausted" } });
      expect(f.writes.map((entry) => entry.path)).toEqual([`${SESSION}/driver.py`]);
      expect(f.commands).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  for (const phase of ["supervisor", "ping"] as const) {
    it(`cancelling the first caller during ${phase} leaves shared bootstrap usable`, async () => {
      const f = fixture(), caller = new AbortController();
      let release!: () => void, entered!: () => void, settled = false, blocked: SandboxRunCommand | undefined;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { entered = resolve; });
      f.state.beforeRun = async (command) => {
        if (!blocked && (phase === "supervisor" ? command.args?.includes("supervisor") : command.stdin?.includes('"ping"'))) {
          blocked = command; entered(); await waiting;
        }
      };
      const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION });
      const first = invoke(controller, { op: "exec", code: "cancelled_cell()" }, { signal: caller.signal });
      void first.then(() => { settled = true; });
      await started;
      const second = invoke(controller, { op: "exec", code: "live_cell()" });
      try {
        caller.abort();
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();
        expect(blocked?.signal?.aborted).toBe(false);
        expect(settled).toBe(true);
      } finally { release(); await Promise.all([first, second]); }
      expect(await first).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(await second).toMatchObject({ ok: true });
      expect(await invoke(controller, { op: "exec", code: "later_cell()" })).toMatchObject({ ok: true });
      expect(f.requests.filter((request) => request.op === "exec").map((request) => request.code)).toEqual(["live_cell()", "later_cell()"]);
      expect(f.requests.filter((request) => request.op === "ping")).toHaveLength(2);
      expect(launches(f)).toHaveLength(1);
      expect(f.writes).toHaveLength(2);
    });
  }

  it("task cancellation interrupts shared bootstrap and its caller wait", async () => {
    const f = fixture(), task = new AbortController();
    let release!: () => void, entered!: () => void, settled = false;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    f.state.beforeRun = async (command) => { if (command.args?.includes("supervisor")) { entered(); await waiting; } };
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION, signal: task.signal });
    const call = invoke(controller, { op: "exec", code: "must_not_run()" });
    void call.then(() => { settled = true; });
    await started;
    try {
      task.abort();
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      expect(launches(f)[0]?.signal?.aborted).toBe(true);
      expect(settled).toBe(true);
    } finally { release(); await call; }
    expect(await call).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.requests).toEqual([]);
    await controller.dispose();
    expect(f.requests.slice(-1).map((request) => request.op)).toEqual(["shutdown"]);
  });

  it("dispose bounds a stalled generation read and still sends shutdown without releasing it", async () => {
    const f = fixture(), task = new AbortController();
    const controller = await create({ sandbox: f.sandbox, sessionDir: SESSION, signal: task.signal });
    expect(await invoke(controller, { op: "start", command: "sleep 10" })).toMatchObject({ ok: true });
    const count = f.commands.length;
    const stalledRead = new Promise<string>(() => {}); // Deliberately never released, even after disposal.
    const read = vi.fn(async (path: string) => { expect(path).toBe(`${SESSION}/generation`); return stalledRead; });
    f.sandbox.readFile = read;
    task.abort();
    vi.useFakeTimers();
    try {
      let settled = false;
      const cleanup = controller.dispose().then(() => { settled = true; });
      const duplicate = controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      expect(f.commands).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1000);
      // Assert before awaiting cleanup so the pre-fix version fails by name, not a test timeout.
      expect(settled).toBe(true);
      expect(f.requests.slice(-1)).toEqual([{ op: "shutdown", generation: "generation-1", requestId: expect.any(String) }]);
      expect(f.commands).toHaveLength(count + 1);
      for (const command of f.commands.slice(-1)) {
        expect(command.signal?.aborted ?? false).toBe(false);
        expect(command.timeoutMs).toBe(5000);
      }
      await Promise.all([cleanup, duplicate]);
      expect(read).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
