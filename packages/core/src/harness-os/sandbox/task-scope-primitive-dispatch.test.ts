import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMachineExecSandboxProvider } from "../machine/machine-exec-provider.js";
import { plumb } from "../machine/machine-exec-command.js";
import { MACHINE_SESSION_WORKSPACE_SCRIPT } from "../machine/session-workspace-script.js";
import { OMEGA_MACHINE_PROTOCOL, type MachineRecord } from "../machine/types.js";
import { dispatchAuthorityPermits, runWithDispatchAcknowledgement, runWithDispatchAuthority } from "./dispatch-authority.js";
import { spawnCapped } from "./exec.js";
import { LocalSandboxProvider } from "./local-provider.js";
import { createSessionTaskScope, SESSION_TASK_NOT_DISPATCHED, type SessionTaskControl } from "./session-task-scope.js";
import { SESSION_TASK_CONTROL, SESSION_TASK_GUARDIAN } from "./session-task-script.js";
import { supportsSessionWorkspace, type WorkspaceTaskContainment, type WorkspaceTaskExecutionScope } from "./session-workspace.js";
import type { SandboxExecResult } from "./types.js";
const irrelevantPolicy = Symbol("fixture cleanup hint");

// The only process replacement is the OS primitive. Inspection helpers, plumb,
// spawnCapped, real provider exec, cancellation listeners and task scope all run.
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));

const wallSetTimeout = setTimeout;
const wallClearTimeout = clearTimeout;
async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = wallSetTimeout(() => reject(new Error("Primitive dispatch fixture deadline exceeded.")), 5_000);
    })]);
  } finally { if (timer !== undefined) wallClearTimeout(timer); }
}
async function until(check: () => boolean): Promise<void> {
  await deadline((async () => {
    const end = Date.now() + 4_000;
    while (!check()) {
      if (Date.now() >= end) throw new Error("Primitive trace condition deadline exceeded.");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  })());
}
async function turn(): Promise<void> { await deadline(new Promise<void>(resolve => setImmediate(resolve))); }

const machine: MachineRecord = {
  protocol: OMEGA_MACHINE_PROTOCOL, machineId: "fixture-machine", driverKind: "fixture", isolationClass: "container",
  templateId: "fixture", region: "fixture", state: "bound", desiredState: "ready", tenantId: "fixture",
  createdAtMs: 0, updatedAtMs: 0, ownershipNonce: "fixture-ownership", providerRef: "fixture-container",
};
const instanceId = "a".repeat(64);
type Venue = "machine" | "local";
type Child = ReturnType<typeof fakeChild>;
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    // Every process.kill is mocked before this invented PID is made available.
    pid: 424242, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  let closed = false;
  return { child, close(stdout = "", exitCode = 0) {
    if (closed) return;
    closed = true; child.emit("spawn");
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    child.emit("close", exitCode, null);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  } };
}

function processRig() {
  const trace: string[] = []; const signals: string[] = []; const children: Child[] = []; const workspaceActions: string[] = [];
  let hold: { kind: string; entered: ReturnType<typeof Promise.withResolvers<void>>; child?: Child; output?: string } | undefined;
  let execution: Child | undefined;
  let holdExec = true; let closeOnKill = false; let closeOnContain = false; let failNextInspection = false;
  vi.spyOn(process, "kill").mockImplementation((_pid, signal) => { if (signal !== 0) signals.push(String(signal)); if (closeOnKill && signal === "SIGKILL") queueMicrotask(() => execution?.close()); return true; });
  vi.mocked(spawn).mockImplementation((binary, args) => {
    const argv = Array.isArray(args) ? args : [];
    let kind = argv[0] === "inspect" ? "inspect"
      : binary === "/usr/sbin/ioreg" ? "ioreg"
      : binary === "/usr/sbin/sysctl" ? "sysctl"
      : argv.includes(MACHINE_SESSION_WORKSPACE_SCRIPT) ? "workspace"
      : argv.includes(SESSION_TASK_CONTROL) ? "control"
      : argv.includes(SESSION_TASK_GUARDIAN) || binary === "fixture-payload" || argv.includes("fixture-payload") ? "exec"
      : argv.some(arg => arg.includes('kill -9 "-$pid"')) ? "pidfile" : "setup";
    const index = trace.push(kind) - 1;
    const child = fakeChild(); children.push(child);
    let stdin = "";
    child.child.stdin.on("data", (chunk: Buffer) => { stdin += chunk.toString(); });
    // spawnCapped writes stdin and calls end synchronously after installing its
    // listeners. Resolve the protocol only then, never before they are installed.
    vi.spyOn(child.child.stdin, "end").mockImplementation(() => {
      let output = "";
      if (failNextInspection && (kind === "inspect" || kind === "workspace")) {
        failNextInspection = false; queueMicrotask(() => child.close("", 1)); return child.child.stdin;
      }
      if (kind === "inspect") output = JSON.stringify([instanceId, true, machine.machineId, machine.ownershipNonce]);
      if (kind === "ioreg") output = '"IOPlatformUUID" = "fixture-host"';
      if (kind === "sysctl") output = "fixture-boot";
      if (kind === "workspace") {
        const request = JSON.parse(stdin) as { action: string }; workspaceActions.push(request.action);
        const value = request.action === "read" ? { base64: Buffer.from("fixture-file").toString("base64"), revision: "fixture-revision" }
          : request.action === "list" ? { path: ".", entries: [], truncated: false } : {};
        output = JSON.stringify({ ok: true, value });
      }
      if (kind === "control") {
        const request = JSON.parse(stdin) as { action: string };
        kind = `control:${request.action}`; trace[index] = kind;
        if (request.action === "contain" && closeOnContain) queueMicrotask(() => execution?.close("", 125));
        output = JSON.stringify({ ok: true, fenced: false, contained: true, processGroups: 1 });
      }
      if (kind === "exec" && holdExec) execution = child;
      else if (hold?.kind === kind && hold.child === undefined) {
        hold.child = child; hold.output = output; hold.entered.resolve();
      } else queueMicrotask(() => child.close(output));
      return child.child.stdin;
    });
    return child.child as unknown as ReturnType<typeof spawn>;
  });
  return {
    trace, signals, workspaceActions,
    pause(kind: string) {
      const entered = Promise.withResolvers<void>(); hold = { kind, entered };
      return { entered: entered.promise, release(exitCode = 0) { const held = hold; hold = undefined; held?.child?.close(held.output, exitCode); } };
    },
    closeExec(exitCode = 0) { execution?.close("", exitCode); },
    settleOnKill() { closeOnKill = true; },
    settleOnContain() { closeOnContain = true; },
    failInspection() { failNextInspection = true; },
    automaticExec() { holdExec = false; },
    finish() { for (const child of children) child.close(); },
  };
}

const directories: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
let activeRig: ReturnType<typeof processRig> | undefined;
beforeEach(() => { vi.mocked(spawn).mockReset(); });
afterEach(async () => {
  vi.useRealTimers();
  try { for (const cleanup of cleanups.splice(0)) await deadline(cleanup()); }
  finally {
    activeRig?.finish(); activeRig = undefined; vi.restoreAllMocks();
    for (const directory of directories.splice(0)) await deadline(rm(directory, { recursive: true, force: true }));
  }
});

async function fixture(venue: Venue) {
  const rig = processRig(); activeRig = rig;
  const base = venue === "local" ? await deadline(realpath(await deadline(mkdtemp(path.join(os.tmpdir(), "omega-f6-"))))) : undefined;
  if (base) directories.push(base);
  const provider = venue === "machine"
    ? createMachineExecSandboxProvider({ machine, dockerBinary: "fixture-docker" }) : new LocalSandboxProvider();
  if (!supportsSessionWorkspace(provider)) throw new Error("Primitive fixture needs session capability.");
  const workspace = await deadline(provider.createWorkspace(base ? { baseDir: base } : {}));
  cleanups.push(() => provider.destroyWorkspace(workspace));
  if (venue === "machine") {
    // Make real exec perform its persistent workspace preflight, not just control.
    await deadline(provider.commitWorkspaceAdoption(workspace, { approvedBaseDir: "/workspaces", ownershipScope: "fixture" }));
  }
  const scope = await deadline(provider.createWorkspaceTaskScope(workspace, "primitive-fixture"));
  if (base) {
    // The Python protocol is simulated, but the directory/inode ownership checks
    // and identity key remain real. This selects the real session exec preflight.
    await deadline(writeFile(path.join(base, ".omega-session-ownership", `${workspace.id}.json`), "{}"));
  }
  const inspection = venue === "machine" ? ["inspect", "workspace"]
    : [...(process.platform === "darwin" ? ["ioreg", "sysctl"] : []), "workspace"];
  const control = (action: string): string[] => [...inspection, ...(venue === "machine" ? inspection : []), `control:${action}`];
  rig.trace.length = 0; rig.signals.length = 0;
  return { rig, scope, provider, workspace, inspection, control };
}
function guarded(scope: WorkspaceTaskExecutionScope, check: () => void): Promise<WorkspaceTaskContainment> {
  if (!scope.containWithAuthority) throw new Error("Primitive fixture needs guarded capability.");
  return deadline(scope.containWithAuthority(check));
}
function refusal(receipt: WorkspaceTaskContainment): void {
  expect(receipt.contained === false && receipt.reason === "authority_revoked" && receipt.containment === "unknown",
    "F6 primitive refusal is unknown and never contained").toBe(true);
}
function trace(actual: readonly string[], expected: readonly string[]): void {
  expect(actual.join(",") === expected.join(","), "F6 full ordered process trace matches without filtering any launch").toBe(true);
}

it("F6-PRIMITIVE-001", async () => {
  const rig = processRig(); activeRig = rig;
  const options = { command: "fixture-payload", args: [], cwd: "/fixture", env: {}, timeoutMs: 10_000, maxOutputBytes: 1024 };
  let refused = false;
  const result = await deadline(runWithDispatchAuthority(() => { refused = true; return false; }, () => spawnCapped(options)));
  expect(refused && result.exitCode !== 0 && result.notDispatched === true && rig.trace.length === 0,
    "F6 primitive refusal creates no child and has a non-success private marker").toBe(true);
  expect(dispatchAuthorityPermits(), "F6 ambient authority is restored outside the operation").toBe(true);
  rig.automaticExec(); const ordinary = await deadline(spawnCapped(options));
  expect(ordinary.exitCode === 0 && !Object.hasOwn(ordinary, "notDispatched"), "F6 ordinary result shape remains unchanged").toBe(true);
  trace(rig.trace, ["exec"]);
});

// There is no platform injection seam in inspectLocalSessionMachine. Linux runs
// cover Python; Darwin runs additionally assert both real identity dispatches.
for (const venue of ["machine", "local"] as const) {
describe.skipIf(venue === "local" && process.platform !== "linux" && process.platform !== "darwin")(`primitive task controls ${venue}`, () => {
  it("F6-HOLD-001", async () => {
    const f = await fixture(venue);
    const held = f.rig.pause(venue === "machine" ? "inspect" : "workspace"); let current = true;
    const pending = guarded(f.scope, () => { if (!current) throw undefined; });
    try {
      await deadline(held.entered); current = false; held.release(); refusal(await pending);
      trace(f.rig.trace, venue === "machine" ? ["inspect"] : f.inspection);
      // Refusal never enters the plain memo, including the primitive-refused
      // machine workspace helper following the held docker inspect.
      const plain = await deadline(f.scope.contain());
      expect(plain.contained, "F6 plain cutoff still dispatches after primitive refusal").toBe(true);
      trace(f.rig.trace, [...(venue === "machine" ? ["inspect"] : f.inspection), ...f.control("contain")]);
    } finally { held.release(); await deadline(pending); }
  });

  it.runIf(venue === "local" && process.platform === "darwin")("F6-IDENTITY-001", async () => {
    const f = await fixture(venue); const held = f.rig.pause("ioreg"); let current = true;
    const pending = guarded(f.scope, () => { if (!current) throw undefined; });
    try {
      await deadline(held.entered); current = false; held.release(); refusal(await pending);
      trace(f.rig.trace, ["ioreg"]);
      const plain = await deadline(f.scope.contain());
      expect(plain.contained, "F6 identity refusal leaves independent plain inspection available").toBe(true);
      trace(f.rig.trace, ["ioreg", ...f.control("contain")]);
    } finally { held.release(); await deadline(pending); }
  });

  it("F6-M3A-001", async () => {
    const f = await fixture(venue); let checks = 0; let settled = false;
    const user = new AbortController(); f.rig.settleOnKill();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const running = f.scope.exec({ command: "fixture-payload", signal: user.signal, timeoutMs: 30_000 })
      .then(value => { settled = true; return value; });
    try {
      await until(() => f.rig.trace.includes("exec"));
      refusal(await guarded(f.scope, () => { if (++checks > 1) throw undefined; }));
      await deadline(vi.advanceTimersByTimeAsync(1_600));
      trace(f.rig.trace, [...f.inspection, "exec"]);
      expect(!settled && f.rig.signals.length === 0, "F6 refusal neither aborts nor settles the active execution").toBe(true);
      // R7-001: the first independent task inspection fails, but the untouched
      // provider abort listener still owns both host signals and transport exit.
      f.rig.failInspection(); user.abort(); await turn();
      await deadline(vi.advanceTimersByTimeAsync(1_500));
      const terminal = await deadline(running);
      expect(terminal.cancelled === true && !terminal.timedOut && terminal.evidence.metadata?.taskScopeContained !== true
        && f.rig.signals.join(",") === "SIGTERM,SIGKILL", "F6 late user cancellation retains both signals without hand-closing transport").toBe(true);
      const failedInspection = venue === "machine" ? ["inspect"] : f.inspection;
      trace(f.rig.trace, [...f.inspection, "exec", ...failedInspection,
        ...(venue === "machine" ? ["pidfile"] : []), ...f.control("kill-exec")]);
      expect((await deadline(f.scope.contain())).contained && checks === 2,
        "F6 later plain containment dispatches independently of the refused guard").toBe(true);
      trace(f.rig.trace, [...f.inspection, "exec", ...failedInspection,
        ...(venue === "machine" ? ["pidfile"] : []), ...f.control("kill-exec"), ...f.control("contain")]);
    } finally { user.abort(); await deadline(vi.advanceTimersByTimeAsync(1_500)); await deadline(running); }
  });

  it("F8-CONTAIN-001", async () => {
    const f = await fixture(venue); f.rig.settleOnContain();
    const running = f.scope.exec({ command: "fixture-payload", timeoutMs: 30_000 });
    try {
      await until(() => f.rig.trace.includes("exec"));
      const receipt = await guarded(f.scope, () => {});
      const terminal = await deadline(running);
      expect(receipt.contained && terminal.exitCode === 125 && !terminal.cancelled && !terminal.timedOut
        && terminal.evidence.metadata?.taskScopeContained === true && f.rig.signals.length === 0,
        "F8 guardian EOF is typed containment without any host signal or cancellation flag").toBe(true);
      trace(f.rig.trace, [...f.inspection, "exec", ...f.control("contain")]);
      const other = await deadline(f.provider.createWorkspaceTaskScope(f.workspace, "ordinary-exit-fixture"));
      const ordinary = other.exec({ command: "fixture-payload", timeoutMs: 30_000 });
      await until(() => f.rig.trace.filter(kind => kind === "exec").length === 2);
      f.rig.closeExec(125); const exit125 = await deadline(ordinary);
      expect(exit125.exitCode === 125 && exit125.evidence.metadata?.taskScopeContained !== true && !exit125.cancelled,
        "F8 an ordinary exit 125 is not task-scope containment").toBe(true);
    } finally { f.rig.closeExec(); await deadline(running); }
  });

  it.each([{ id: "F6-USER-001", timeout: false }, { id: "F6-TIMEOUT-001", timeout: true }])("$id", async row => {
    const f = await fixture(venue); const user = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const running = f.scope.exec({ command: "fixture-payload", signal: user.signal, timeoutMs: row.timeout ? 100 : 30_000 });
    try {
      await until(() => f.rig.trace.includes("exec"));
      if (row.timeout) await deadline(vi.advanceTimersByTimeAsync(100));
      else {
        user.abort(); await until(() => f.rig.trace.includes("control:kill-exec")); await turn();
      }
      await deadline(vi.advanceTimersByTimeAsync(1_500));
      expect(f.rig.signals.join(",") === "SIGTERM,SIGKILL", "F6 independent user and timeout preserve both signal escalations").toBe(true);
      f.rig.closeExec(); const terminal = await deadline(running);
      expect(terminal.timedOut === row.timeout && (terminal.cancelled === true) === !row.timeout
        && terminal.evidence.metadata?.taskScopeContained !== true,
        "F6 independent execution flags remain honest").toBe(true);
      trace(f.rig.trace, [...f.inspection, "exec", ...(row.timeout ? [] : f.control("kill-exec")),
        ...(venue === "machine" ? ["pidfile"] : []), ...f.control("kill-exec")]);
    } finally { f.rig.closeExec(); await deadline(running); }
  });

  it("F6-SENTINEL-003", async () => {
    const f = await fixture(venue); let suppressed = true;
    // Deliberately cooperating adapter consumes a passing gate, then declines.
    // The active execution and held inspection still use real provider paths.
    const control: SessionTaskControl = async (script, stdin, gate) => {
      if (gate && !gate()) return SESSION_TASK_NOT_DISPATCHED;
      if (suppressed && (JSON.parse(stdin) as { action: string }).action === "contain") return SESSION_TASK_NOT_DISPATCHED;
      return venue === "machine"
        ? plumb("fixture-docker", instanceId, 'exec python3 -I -S -c "$1"', [script], { stdin })
        : spawnCapped({ command: "python3", args: ["-I", "-S", "-c", script], stdin, cwd: process.cwd(), env: {}, timeoutMs: 15_000, maxOutputBytes: 16_384 });
    };
    const scope = await deadline(createSessionTaskScope({ workspace: f.workspace, scopeId: "sentinel-fixture", defaultTimeoutMs: 30_000,
      inspect: () => f.provider.inspectSessionWorkspace(f.workspace),
      execute: request => f.provider.exec(f.workspace, request), controlGate: true, control }));
    f.rig.trace.length = 0;
    const running = scope.exec({ command: "fixture-payload", timeoutMs: 30_000 });
    try {
      await until(() => f.rig.trace.includes("exec"));
      refusal(await guarded(scope, () => {})); await turn();
      trace(f.rig.trace, [...f.inspection, "exec", ...f.inspection]);
      expect(f.rig.signals.length === 0, "F6 consumed sentinel never signals an active execution").toBe(true);
      f.rig.closeExec(125); const terminal = await deadline(running);
      expect(terminal.evidence.metadata?.taskScopeContained !== true && !terminal.cancelled,
        "F6 consumed gate without a dispatched contain cannot mark an execution").toBe(true);
      suppressed = false; const plain = await deadline(scope.contain());
      expect(plain.contained, "F6 consumed sentinel cannot publish a success memo").toBe(true);
      trace(f.rig.trace, [...f.inspection, "exec", ...f.inspection, ...f.inspection, "control:contain"]);
    } finally { f.rig.closeExec(); await deadline(running); }
  });

  it("F8-PUBLIC-LIVE-001", async () => {
    const f = await fixture(venue); f.rig.automaticExec();
    const terminal = await deadline(runWithDispatchAuthority(() => false,
      () => f.provider.exec(f.workspace, { command: "fixture-payload" })));
    expect(terminal.exitCode === 0 && !terminal.cancelled && !terminal.timedOut,
      "F8 a public operation replaces a live inherited decision for its entire preflight and exec").toBe(true);
    trace(f.rig.trace, [...f.inspection, "exec"]);
  });

  it("F8-WITNESS-001", async () => {
    const f = await fixture(venue); let current = true; let prepared = false;
    const scope = await deadline(createSessionTaskScope({ workspace: f.workspace, scopeId: "witness-fixture", defaultTimeoutMs: 30_000,
      inspect: () => f.provider.inspectSessionWorkspace(f.workspace), execute: request => f.provider.exec(f.workspace, request),
      controlGate: true, control: async (script, stdin, gate, onDispatch) => {
        if (gate && !gate()) return SESSION_TASK_NOT_DISPATCHED;
        // Cooperating gate allows, but the primitive check is the final authority.
        if (gate) { prepared = true; current = false; }
        return runWithDispatchAcknowledgement(onDispatch, () => venue === "machine"
          ? plumb("fixture-docker", instanceId, 'exec python3 -I -S -c "$1"', [script], { stdin })
          : spawnCapped({ command: "python3", args: ["-I", "-S", "-c", script], stdin, cwd: process.cwd(), env: {}, timeoutMs: 15_000, maxOutputBytes: 16_384 }));
      } }));
    f.rig.trace.length = 0;
    const running = scope.exec({ command: "fixture-payload", timeoutMs: 30_000 });
    try {
      await until(() => f.rig.trace.includes("exec"));
      refusal(await guarded(scope, () => { if (!current) throw undefined; }));
      f.rig.closeExec(125); const terminal = await deadline(running);
      expect(prepared && !terminal.cancelled && terminal.evidence.metadata?.taskScopeContained !== true,
        "F8 a consumed allowed gate without primitive dispatch does not mark the exec").toBe(true);
      trace(f.rig.trace, [...f.inspection, "exec", ...f.inspection]);
    } finally { f.rig.closeExec(); await deadline(running); }
  });

  it("F6-CONCURRENT-001", async () => {
    const f = await fixture(venue); const held = f.rig.pause(venue === "machine" ? "inspect" : "workspace");
    let current = true;
    const guardedResult = guarded(f.scope, () => { if (!current) throw undefined; });
    try {
      await deadline(held.entered); current = false;
      f.rig.automaticExec();
      const independent = await deadline(f.provider.exec(f.workspace, { command: "fixture-payload" }));
      expect(independent.exitCode === 0 && !independent.timedOut && !independent.cancelled,
        "F6 concurrent unguarded exec on the same workspace never inherits a guarded inspection").toBe(true);
      held.release(); refusal(await guardedResult);
      trace(f.rig.trace, [...(venue === "machine" ? ["inspect"] : f.inspection), ...f.inspection, "exec"]);
    } finally { held.release(); await deadline(guardedResult); }
  });

  it.each([
    { id: "F6-POLICY-B0", classBase: false, policy: "false" }, { id: "F6-POLICY-C0", classBase: true, policy: "false" },
    { id: "F6-POLICY-B1", classBase: false, policy: "invalid" }, { id: "F6-POLICY-C1", classBase: true, policy: "invalid" },
    { id: "F6-POLICY-B2", classBase: false, policy: "throw" }, { id: "F6-POLICY-C2", classBase: true, policy: "throw" },
    { id: "F6-POLICY-B3", classBase: false, policy: "getter" }, { id: "F6-POLICY-C3", classBase: true, policy: "getter" },
  ])("$id", async row => {
    const f = await fixture(venue); const user = new AbortController(); let reads = 0;
    class Base {}
    const prototype: object = row.classBase ? Base.prototype : {};
    Object.defineProperty(prototype, irrelevantPolicy, row.policy === "getter"
      ? { get() { reads++; throw undefined; } }
      : { value: row.policy === "invalid" ? false : () => { reads++; if (row.policy === "throw") throw undefined; return false; } });
    const request = Object.assign(row.classBase ? new Base() : Object.create(prototype) as object,
      { command: "fixture-payload", signal: user.signal, timeoutMs: 30_000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const running = f.provider.exec(f.workspace, request);
    try {
      await until(() => f.rig.trace.includes("exec")); user.abort();
      await deadline(vi.advanceTimersByTimeAsync(1_500)); f.rig.closeExec(); const terminal = await deadline(running);
      expect(reads === 0 && terminal.cancelled === true && !terminal.timedOut && f.rig.signals.join(",") === "SIGTERM,SIGKILL",
        "F6 unrecognized prototype hints cannot suppress or observe ordinary user cancellation").toBe(true);
      trace(f.rig.trace, [...f.inspection, "exec", ...(venue === "machine" ? ["pidfile"] : [])]);
    } finally { f.rig.closeExec(); await deadline(running); }
  });
});
}

// F5-R6-001 / F5-R6-TESTS-001: work an authority assertion schedules while the primitive consults it must not keep the
// refused control's authority. After that control refuses, another scope's plain contain and an ordinary exec started
// from those continuations run their complete independent command traces.
for (const venue of ["machine", "local"] as const) {
describe.skipIf(venue === "local" && process.platform !== "linux" && process.platform !== "darwin")(`dispatch authority isolation ${venue}`, () => {
  it.each([{ id: "F8-GETTER-001", hook: "getter" }, { id: "F8-JSON-001", hook: "json" }])("$id", async row => {
    const f = await fixture(venue); const plain = { ...f.workspace };
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let scheduled: Promise<SandboxExecResult | undefined> | undefined; let armed = true;
    const schedule = (): void => {
      if (!armed || scheduled) return;
      scheduled = new Promise(resolve => { setImmediate(() => { void gate.then(async () => {
        try { resolve(await f.provider.exec(plain, { command: "fixture-payload" })); }
        catch { resolve(undefined); }
      }); }); });
    };
    const workspace = { ...plain };
    if (row.hook === "getter") Object.defineProperty(workspace, "rootDir", { get() { schedule(); return plain.rootDir; } });
    else Object.defineProperty(workspace, "toJSON", { value() { schedule(); return plain; } });
    // SOURCE now captures accessors at creation, never inside guarded inspection.
    // Serialization hooks are deliberately not part of the scope snapshot; the
    // caller can still schedule its own continuation before handing over a handle.
    if (row.hook === "json") JSON.stringify(workspace);
    const scope = await deadline(f.provider.createWorkspaceTaskScope(workspace, "caller-code-fixture"));
    f.rig.trace.length = 0; armed = false;
    const held = f.rig.pause("workspace"); let current = true;
    const pending = guarded(scope, () => { if (!current) throw undefined; });
    try {
      await deadline(held.entered);
      expect(scheduled !== undefined, "F8 caller continuation is prepared outside guarded inspection").toBe(true);
      current = false; held.release(); refusal(await pending);
      const prefix = [...f.rig.trace]; f.rig.automaticExec(); release();
      const terminal = await deadline(scheduled!);
      expect(terminal?.exitCode === 0 && !terminal.cancelled && !terminal.timedOut,
        "F8 independent execution from caller hooks outlives the control decision").toBe(true);
      trace(f.rig.trace, [...prefix, ...f.inspection, "exec"]);
    } finally { held.release(); release(); await deadline(pending); if (scheduled) await deadline(scheduled); }
  });

  it("F7-LEAK-001", async () => {
    const f = await fixture(venue);
    const other = await deadline(f.provider.createWorkspaceTaskScope(f.workspace, "primitive-fixture-other"));
    f.rig.trace.length = 0;
    const held = f.rig.pause(venue === "machine" ? "inspect" : "workspace"); let current = true;
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const permits: boolean[] = []; const scheduled: Promise<boolean>[] = [];
    let latest = -1; let independent = undefined as { contained: boolean; exitCode: number } | undefined;
    const pending = guarded(f.scope, () => {
      const index = scheduled.length; latest = index;
      scheduled.push(new Promise<boolean>(resolve => { setImmediate(() => { void gate.then(async () => {
        try {
        permits[index] = dispatchAuthorityPermits();
        if (index === latest) {
          f.rig.automaticExec();
          const plain = await other.contain();
          const ordinary = await f.provider.exec(f.workspace, { command: "fixture-payload" });
          independent = { contained: plain.contained, exitCode: ordinary.exitCode };
        }
        resolve(true);
        } catch { resolve(false); }
      }); }); }));
      if (!current) throw undefined;
    });
    try {
      await deadline(held.entered); current = false; held.release(); refusal(await pending);
      const guardedTrace = [...f.rig.trace];
      release(); const outcomes = await deadline(Promise.all(scheduled));
      expect(outcomes.every(Boolean), "F7 scheduled failures are resolved values, never unhandled rejections").toBe(true);
      expect(permits.length > 0 && permits.every(value => value === true),
        "F7 no continuation scheduled by an assertion inherits the refused control's authority").toBe(true);
      expect(independent?.contained === true && independent.exitCode === 0,
        "F7 another scope's plain contain and an ordinary exec still dispatch after the refusal").toBe(true);
      trace(f.rig.trace, [...guardedTrace, ...f.control("contain"), ...f.inspection, "exec"]);
    } finally { held.release(); release(); await deadline(pending); }
  });
});
}

// SOURCE and SINK are independent defenses. The source test uses the real scope
// factory. The sink test deliberately supplies a live inherited store even though
// a snapshotted scope can no longer create that store through a caller handle.
for (const venue of ["machine", "local"] as const) {
describe.skipIf(venue === "local" && process.platform !== "linux" && process.platform !== "darwin")(`public operation isolation ${venue}`, () => {
  it("F9-SOURCE-001", async () => {
    const f = await fixture(venue); const plain = { ...f.workspace };
    let reads = 0; let jsonReads = 0; let outside = true;
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let scheduled: Promise<boolean> | undefined;
    const workspace = { ...plain };
    for (const key of ["id", "providerId", "rootDir", "createdAt", "recoveryToken", "label", "projectAttachment"] as const) {
      Object.defineProperty(workspace, key, { configurable: true, enumerable: true, get() {
        reads++; outside &&= dispatchAuthorityPermits();
        if (!scheduled) scheduled = gate.then(async () => {
          try {
            const file = await f.provider.readWorkspaceFile(plain, "fixture.txt");
            const listing = await f.provider.listWorkspaceDirectory(plain, ".");
            return file.content.toString() === "fixture-file" && Array.isArray(listing.entries);
          } catch { return false; }
        });
        return plain[key];
      } });
    }
    Object.defineProperty(workspace, "toJSON", { get() { jsonReads++; throw new Error("Fixture serialization hook must not run."); } });
    const scope = await deadline(runWithDispatchAuthority(() => false,
      () => f.provider.createWorkspaceTaskScope(workspace, "source-snapshot-fixture")));
    expect(reads === 7 && outside && jsonReads === 0 && scheduled !== undefined,
      "F9 snapshot reads each declared handle field once outside the inherited store and never reads toJSON").toBe(true);
    reads = 0; f.rig.trace.length = 0; f.rig.workspaceActions.length = 0;
    // Later changes to the caller's handle cannot retarget the existing scope.
    Object.defineProperty(workspace, "rootDir", { get() { reads++; throw new Error("Fixture retained handle must not be read."); } });
    const held = f.rig.pause("workspace"); let current = true; let settled = false;
    const pending = guarded(scope, () => { if (!current) throw undefined; }).then(value => { settled = true; return value; });
    try {
      await deadline(held.entered); current = false; release();
      expect(await deadline(scheduled!), "F9 captured caller continuation completes independent file and directory operations").toBe(true);
      const operation = venue === "local" ? [...f.inspection, ...f.inspection] : f.inspection;
      trace(f.rig.trace, [...f.inspection, ...operation, ...operation]);
      expect(!settled && reads === 0 && jsonReads === 0,
        "F9 independent operations finish before guarded inspection settles with zero retained-handle reads").toBe(true);
      held.release(); refusal(await pending);
      expect(reads === 0 && jsonReads === 0, "F9 refusal never re-reads caller getters or serialization hooks").toBe(true);
    } finally { held.release(); release(); await deadline(pending); if (scheduled) await deadline(scheduled); }
  });

  it.each([{ id: "F9-LIVE-GETTER-001", hook: "getter" }, { id: "F9-LIVE-JSON-001", hook: "json" }])("$id", async row => {
    const f = await fixture(venue); const plain = { ...f.workspace };
    const held = f.rig.pause("workspace"); let current = true; let settled = false;
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let scheduled: Promise<boolean> | undefined; const permits: boolean[] = [];
    const schedule = (): void => {
      if (scheduled) return;
      scheduled = gate.then(async () => {
        // Positive control: this continuation really inherited a still-live veto.
        permits.push(dispatchAuthorityPermits());
        try {
          const read = await f.provider.readWorkspaceFile(plain, "fixture.txt");
          const listing = await f.provider.listWorkspaceDirectory(plain, ".");
          permits.push(dispatchAuthorityPermits());
          return read.content.toString() === "fixture-file" && read.revision === "fixture-revision" && Array.isArray(listing.entries);
        } catch { return false; }
      });
    };
    const caller = { ...plain };
    if (row.hook === "getter") Object.defineProperty(caller, "rootDir", { get() { schedule(); return plain.rootDir; } });
    else Object.defineProperty(caller, "toJSON", { value() { schedule(); return plain; } });
    f.rig.workspaceActions.length = 0;
    const pending = runWithDispatchAuthority(() => current, async () => {
      // Model a continuation from caller code with inherited authority. Do not
      // weaken the production snapshot merely to make this adversarial fixture.
      if (row.hook === "getter") void caller.rootDir; else JSON.stringify(caller);
      return guarded(f.scope, () => { if (!current) throw undefined; });
    }).then(value => { settled = true; return value; });
    try {
      await deadline(held.entered); current = false; release();
      expect(scheduled !== undefined && await deadline(scheduled),
        "F9 live inherited veto cannot suppress public read or public list").toBe(true);
      expect(!settled && permits.length === 2 && permits.every(value => value === false),
        "F9 both independent operations finish while the original decision remains live and refused").toBe(true);
      const operation = venue === "local" ? [...f.inspection, ...f.inspection] : f.inspection;
      trace(f.rig.trace, [...f.inspection, ...operation, ...operation]);
      trace(f.rig.workspaceActions, venue === "local" ? ["inspect", "inspect", "read", "inspect", "list"] : ["inspect", "read", "list"]);
      held.release(); refusal(await pending);
      trace(f.rig.trace, [...f.inspection, ...operation, ...operation]);
    } finally { held.release(); release(); await deadline(pending); if (scheduled) await deadline(scheduled); }
  });

  it("F9-JOIN-001", async () => {
    const f = await fixture(venue); const user = new AbortController(); f.rig.settleOnKill();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const running = f.scope.exec({ command: "fixture-payload", signal: user.signal, timeoutMs: 30_000 })
      .then(value => { settled = true; return value; });
    let held: ReturnType<typeof f.rig.pause> | undefined;
    try {
      await until(() => f.rig.trace.includes("exec")); held = f.rig.pause("workspace");
      user.abort(); await deadline(held.entered);
      await deadline(vi.advanceTimersByTimeAsync(1_500)); await turn();
      expect(!settled && f.rig.signals.join(",") === "SIGTERM,SIGKILL",
        "F9 terminal cancellation joins the still-pending independent inspection").toBe(true);
      held.release(1); const terminal = await deadline(running);
      expect(terminal.cancelled === true && !terminal.timedOut,
        "F9 failed joined inspection retries without converting cancellation to workspace_unavailable").toBe(true);
      trace(f.rig.trace, [...f.inspection, "exec", ...f.inspection,
        ...(venue === "machine" ? ["pidfile"] : []), ...f.control("kill-exec")]);
    } finally { held?.release(); user.abort(); f.rig.closeExec(); await deadline(running); }
  });
});
}
