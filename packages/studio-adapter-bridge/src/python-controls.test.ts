import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeEntryKind, startBridge, type BridgeStart } from "./kind.js";
import { parseDescription, parseFrame, type BridgeFrame, type BridgeRunRequest } from "./protocol.js";
import { forgetBridgeThread } from "./thread-state.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const FIXTURE = path.join(ROOT, "sdks/python/omega_bridge/fixtures/cancel-forget");
const ADAPTER = readFileSync(path.join(FIXTURE, "adapter.py"), "utf8");
const roots: string[] = [];
const children: Extract<BridgeStart, { ok: true }>[] = [];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
afterEach(async () => {
  for (const child of children.splice(0)) { child.process.stop(); await child.process.exited; }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function put(root: string, file: string, value = "") {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), value);
}
function project(adapter = ADAPTER) {
  const scratch = path.join(ROOT, ".omega/proof/p3-s3/scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "controls-"));
  roots.push(root);
  cpSync(path.join(DIST, "omega_bridge"), path.join(root, ".installed/omega_bridge"), { recursive: true });
  cpSync(path.join(DIST, "runtimes.js"), path.join(root, ".installed/runtimes.js"));
  rmSync(path.join(root, ".installed/omega_bridge/adapters"), { recursive: true, force: true });
  put(root, ".installed/omega_bridge/adapters/__init__.py");
  put(root, ".installed/omega_bridge/adapters/controls.py", adapter);
  put(root, "synthetic_controls.py", "# Synthetic import selector only.\n");
  put(root, "agent.py", "import synthetic_controls\nalpha = 'alpha'\nbeta = 'beta'\n");
  return root;
}
async function start(root: string, registration = false) {
  const argv = registration
    ? ["python3", "-I", "-B", path.join(FIXTURE, "registration.py"), path.join(root, ".installed/omega_bridge/bootstrap.py")]
    : [process.execPath, path.join(root, ".installed/runtimes.js")];
  const child = await startBridge({
    source: { id: "bridge", module: "synthetic-controls", argv, cwd: root, env: [] }, root,
    dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 20_000,
    environment: { PATH: process.env.PATH ?? "/usr/bin" }, output: () => undefined
  });
  expect(child.ok, "synthetic control runtime starts").toBe(true);
  if (!child.ok) throw new Error("synthetic runtime did not start");
  children.push(child);
  return child;
}
type Child = Awaited<ReturnType<typeof start>>;
function body(extra: Partial<BridgeRunRequest> = {}): BridgeRunRequest {
  return { runId: "one", entryId: "agent.alpha", threadId: "thread", input: {}, previous: null, history: [], resume: null,
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01", contentLane: true, ...extra };
}
function dir(root: string, entry = "agent.alpha", thread: string | null = "thread", run = "one") {
  return path.join(root, ".omega/bridge/process/adapters", hash(entry), thread === null ? "runs" : "threads", hash(thread ?? run));
}
async function route(child: Child, route: string, method: string, request?: BridgeRunRequest) {
  const response = await fetch(`http://127.0.0.1:${child.process.connection.port}/omega-bridge/v1/${route}`, {
    method, headers: { Authorization: `Bearer ${child.process.connection.token}`, "Content-Type": "application/json" },
    ...(request ? { body: JSON.stringify(request) } : {})
  });
  return { status: response.status, body: await response.json() };
}
const cancel = (child: Child, id = "one") => route(child, `runs/${encodeURIComponent(id)}/cancel`, "POST");
const forget = (child: Child, thread = "thread") => route(child, `threads/${encodeURIComponent(thread)}`, "DELETE");
function running(child: Child, request = body()) {
  const frames: BridgeFrame[] = [];
  let ended = false;
  const done = (async () => {
    for await (const frame of new BridgeClient(child.process.connection).run(request, undefined)) frames.push(frame);
    ended = true;
    return frames;
  })();
  // A RED assertion may exit before awaiting the stream; teardown must not create an unhandled rejection.
  void done.catch(() => undefined);
  return { frames, done, ended: () => ended };
}
const wait = (root: string, file: string) => expect.poll(() => existsSync(path.join(root, ".signals", file)), { timeout: 5_000 }).toBe(true);
const release = (root: string, file: string) => put(root, `.signals/${file}`);
const terminal = (frames: BridgeFrame[]) => frames.filter((frame) => frame.kind !== "message");
const failure = { kind: "error", message: "Adapter execution failed", code: "adapter_failed" };

describe("Python cooperative controls", () => {
  it("latches registration-window cancel before user code or state creation", async () => {
    const root = project();
    const child = await start(root, true);
    const run = running(child);
    await wait(root, "registered");
    expect(await cancel(child)).toEqual({ status: 202, body: { status: "requested" } });
    release(root, "registration-release");
    expect(await run.done).toEqual([{ kind: "cancelled" }]);
    expect(existsSync(path.join(root, ".signals/one/started"))).toBe(false);
    expect(existsSync(dir(root))).toBe(false);
  });

  it("refuses unknown and duplicate IDs and keeps siblings isolated", async () => {
    const root = project();
    const child = await start(root);
    expect(await cancel(child, "unknown")).toEqual({ status: 404, body: { error: "run_not_active" } });
    const run = running(child, body({ input: { mode: "wait" } }));
    await wait(root, "one/started");
    expect(await route(child, "runs", "POST", body())).toEqual({ status: 409, body: { error: "run_active" } });
    const sibling = await running(child, body({ runId: "two", threadId: "sibling" })).done;
    expect(terminal(sibling)[0]?.kind).toBe("final");
    expect(await cancel(child)).toEqual({ status: 202, body: { status: "requested" } });
    expect(terminal(await run.done)).toEqual([{ kind: "cancelled" }]);
    expect(await cancel(child)).toEqual({ status: 404, body: { error: "run_not_active" } });
  });

  it("injects once and retains the reservation through finally before cancelled", async () => {
    const root = project();
    const child = await start(root);
    const run = running(child, body({ input: { mode: "wait", holdCleanup: true } }));
    await wait(root, "one/started");
    expect((await cancel(child)).status).toBe(202);
    await wait(root, "one/cleanup-start");
    expect((await cancel(child)).status).toBe(202);
    expect(await forget(child)).toEqual({ status: 409, body: { error: "thread_busy" } });
    expect(run.ended()).toBe(false);
    expect(terminal(run.frames)).toEqual([]);
    release(root, "one/release-cleanup");
    expect(terminal(await run.done)).toEqual([{ kind: "cancelled" }]);
    expect(existsSync(path.join(root, ".signals/one/closed"))).toBe(true);
  });

  it("normal terminal selection rejects late cancellation while aclose finishes", async () => {
    const root = project();
    const child = await start(root);
    const run = running(child, body({ input: { holdCleanup: true } }));
    await wait(root, "one/cleanup-start");
    expect(await cancel(child)).toEqual({ status: 409, body: { error: "run_finishing" } });
    expect(terminal(run.frames)).toEqual([]);
    release(root, "one/release-cleanup");
    expect(terminal(await run.done)[0]?.kind).toBe("final");
    expect(existsSync(path.join(root, ".signals/one/closed"))).toBe(true);
    expect(existsSync(path.join(root, ".signals/one/after-terminal"))).toBe(false);
  });

  it("cleanup failure replaces cancellation with a sanitized error", async () => {
    const root = project();
    const child = await start(root);
    const run = running(child, body({ input: { mode: "wait", cleanupFailure: true } }));
    await wait(root, "one/started");
    expect((await cancel(child)).status).toBe(202);
    expect(terminal(await run.done)).toEqual([failure]);
    expect(await forget(child)).toEqual({ status: 200, body: { status: "forgotten" } });
  });

  it("accepted intent suppresses output after bounded synchronous blocking returns", async () => {
    const root = project();
    const child = await start(root);
    const run = running(child, body({ input: { mode: "blocking" } }));
    await wait(root, "one/started");
    expect((await cancel(child)).status).toBe(202);
    expect(run.ended()).toBe(false);
    expect(existsSync(path.join(root, ".signals/one/closed"))).toBe(false);
    release(root, "one/release-run");
    expect(terminal(await run.done)).toEqual([{ kind: "cancelled" }]);
    expect(existsSync(path.join(root, ".signals/one/closed"))).toBe(true);
  });

  it("cancellation suppression does not imply stopped and still suppresses later final", async () => {
    const root = project();
    const child = await start(root);
    const run = running(child, body({ input: { mode: "suppress" } }));
    await wait(root, "one/started");
    expect((await cancel(child)).status).toBe(202);
    await wait(root, "one/suppressed");
    expect((await cancel(child)).status).toBe(202);
    expect(run.ended()).toBe(false);
    release(root, "one/release-run");
    expect(terminal(await run.done)).toEqual([{ kind: "cancelled" }]);
    expect(existsSync(path.join(root, ".signals/one/closed"))).toBe(true);
  });

  it("received cancelled maps to failed-with-cancelled-reason without P1 persistence", async () => {
    const root = project();
    const child = await start(root);
    const value = child.values[0]!;
    const loaded = bridgeEntryKind.load(value);
    let requested: Promise<unknown> | undefined;
    const result = await loaded.fixture.app.runWorkflow(loaded.workflow, { mode: "wait" }, {
      sessionId: "thread", onEvent: (event) => {
        if (event.kind === "workflow.model.stream") requested = cancel(child, event.workflowRunId!);
      }
    });
    await requested;
    expect(result.status).toBe("failed");
    expect(result.output).toEqual({ error: "The run was cancelled." });
    expect(value.threads.read("thread")).toBeUndefined();
  });

  it("R29-STARTUP-FORGET retries only the deleted entry's thread after restart", async () => {
    const root = project();
    const child = await start(root);
    for (const entryId of ["agent.alpha", "agent.beta"]) {
      const value = child.values.find((item) => item.entry.id === entryId)!;
      const loaded = bridgeEntryKind.load(value);
      const result = await loaded.fixture.app.runWorkflow(loaded.workflow, {}, { sessionId: "thread" });
      expect(result.status).toBe("succeeded");
    }
    child.process.stop();
    await child.process.exited;
    forgetBridgeThread(path.join(root, ".omega/bridge"), "agent.alpha", "thread");
    const restarted = await start(root);
    expect(restarted.values.find((value) => value.entry.id === "agent.alpha")!.threads.forgotten()).toEqual([]);
    expect(existsSync(dir(root, "agent.alpha"))).toBe(false);
    expect(existsSync(path.join(dir(root, "agent.beta"), "owned"))).toBe(true);
    const order = readFileSync(path.join(root, ".signals/forget-order"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(order).toEqual([{ agent: "alpha", exists: true }]);
  });

  it("forgets every entry in sorted hook-before-default order including missing state", async () => {
    const root = project();
    const child = await start(root);
    for (const entryId of ["agent.alpha", "agent.beta"]) await running(child, body({ entryId, runId: entryId })).done;
    const other = dir(root, "agent.alpha", "other");
    const noThread = dir(root, "agent.alpha", null, "run-only");
    put(other, "owned");
    put(noThread, "owned");
    expect(await forget(child)).toEqual({ status: 200, body: { status: "forgotten" } });
    expect(await forget(child)).toEqual({ status: 200, body: { status: "forgotten" } });
    const order = readFileSync(path.join(root, ".signals/forget-order"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(order).toEqual([{ agent: "alpha", exists: true }, { agent: "beta", exists: true }, { agent: "alpha", exists: false }, { agent: "beta", exists: false }]);
    expect(existsSync(dir(root))).toBe(false);
    expect(existsSync(dir(root, "agent.beta"))).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(noThread)).toBe(true);
    expect(existsSync(path.dirname(dir(root)))).toBe(true);
  });

  it("no-hook forget removes only the scope and does not create missing directories", async () => {
    const root = project(ADAPTER + "\ndel forget\n");
    const child = await start(root);
    expect(await forget(child, "missing")).toEqual({ status: 200, body: { status: "forgotten" } });
    expect(existsSync(path.join(root, ".omega/bridge/process/adapters"))).toBe(false);
    await running(child).done;
    expect(await forget(child)).toEqual({ status: 200, body: { status: "forgotten" } });
    expect(existsSync(dir(root))).toBe(false);
  });

  it("thread-wide reservations block active runs concurrent forget and new same-thread runs", async () => {
    const root = project();
    const child = await start(root);
    const run = running(child, body({ entryId: "agent.beta", input: { mode: "wait" } }));
    await wait(root, "one/started");
    expect(await forget(child)).toEqual({ status: 409, body: { error: "thread_busy" } });
    await cancel(child);
    await run.done;
    release(root, "hold-forget");
    const forgetting = forget(child);
    await wait(root, "forget-entered");
    expect(await forget(child)).toEqual({ status: 409, body: { error: "thread_busy" } });
    expect(await route(child, "runs", "POST", body({ runId: "new" }))).toEqual({ status: 409, body: { error: "thread_busy" } });
    expect(terminal(await running(child, body({ runId: "sibling", threadId: "other" })).done)[0]?.kind).toBe("final");
    release(root, "release-forget");
    expect(await forgetting).toEqual({ status: 200, body: { status: "forgotten" } });
    expect(terminal(await running(child, body({ runId: "retry" })).done)[0]?.kind).toBe("final");
  });

  it("hook failures and non-None returns preserve default state and allow retry", async () => {
    const root = project();
    const child = await start(root);
    await running(child).done;
    for (const flag of ["fail-forget", "bad-return"]) {
      release(root, flag);
      expect(await forget(child)).toEqual({ status: 500, body: { error: "thread_forget_failed" } });
      expect(existsSync(path.join(dir(root), "owned"))).toBe(true);
      rmSync(path.join(root, ".signals", flag));
    }
    expect(await forget(child)).toEqual({ status: 200, body: { status: "forgotten" } });
    expect(existsSync(dir(root))).toBe(false);
  }, 25_000);

  it("refuses symlinks at each scope component without touching an external neighbor", async () => {
    for (const component of ["adapters", `adapters/${hash("agent.alpha")}`, `adapters/${hash("agent.alpha")}/threads`, `adapters/${hash("agent.alpha")}/threads/${hash("thread")}`]) {
      const root = project();
      const child = await start(root);
      const neighbor = path.join(root, ".signals/neighbor");
      put(neighbor, "kept", "neighbor");
      const link = path.join(root, ".omega/bridge/process", component);
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(neighbor, link);
      expect(await forget(child)).toEqual({ status: 409, body: { error: "unsafe_thread_path" } });
      expect(readFileSync(path.join(neighbor, "kept"), "utf8")).toBe("neighbor");
      expect(existsSync(path.join(root, ".signals/forget-entered"))).toBe(false);
    }
  });

  it("revalidates after hook and never follows its replacement symlink", async () => {
    const root = project();
    const child = await start(root);
    await running(child).done;
    put(root, ".signals/neighbor/kept", "neighbor");
    release(root, "swap-scope");
    expect(await forget(child)).toEqual({ status: 409, body: { error: "unsafe_thread_path" } });
    expect(readFileSync(path.join(root, ".signals/neighbor/kept"), "utf8")).toBe("neighbor");
    expect(existsSync(dir(root) + "-kept")).toBe(true);
  });

  it("malformed forget exports fail catalog and DELETE never reports false absence", async () => {
    for (const hook of ["forget = None", "def forget(a, b, c):\n    return None", "async def forget(a, b, c):\n    yield None"]) {
      const child = await start(project(ADAPTER + "\n" + hook + "\n"));
      expect(child.description.entries[0]?.loadError?.code).toBe("discovery_failed");
      expect(await forget(child)).toEqual({ status: 503, body: { error: "adapter_unavailable" } });
      expect(await new BridgeClient(child.process.connection).forget("thread")).toBe(false);
    }
  });

  it("Python optionalEnv preserves names without making them required", async () => {
    const child = await start(project());
    expect(child.description.entries[0]).toMatchObject({ optionalEnv: ["SYNTHETIC_OPTIONAL"], requiredEnv: [] });
    expect(terminal(await running(child).done)[0]?.kind).toBe("final");
  });

  it("Python optionalEnv rejects invalid non-list non-string and reserved names", async () => {
    for (const value of ["None", "'NAME'", "[3]", "['NAME=value']", "['fi_NAME']", "['OmEgA_NAME']", "['pythonPATH']"]) {
      const child = await start(project(ADAPTER.replace('["SYNTHETIC_OPTIONAL"]', value)));
      expect(child.description.entries[0]?.loadError?.code).toBe("discovery_failed");
    }
  });

  it("surfaces exception class and masked message in error frame and stderr without leaking secrets", async () => {
    const envFixtureVal = ["fixture", "bridge", "canary", "1554"].join("-");
    const boomAdapter = ADAPTER.replace(
      'async def run(agent, input, state):',
      'async def run(agent, input, state):\n' +
      '    if isinstance(input, dict) and input.get("mode") == "boom":\n' +
      '        raise RuntimeError("missing OPENROUTER_API_KEY in graph")\n' +
      '    if isinstance(input, dict) and input.get("mode") == "secret_boom":\n' +
      '        raise ValueError(f"upstream rejected Bearer {input.get(\'tok\')} and api_key={input.get(\'kv\')} with env={__import__(\'os\').environ.get(\'TEST_BRIDGE_API_KEY\', \'\')}")'
    );
    const root = project(boomAdapter);
    let stderr = "";
    const child = await startBridge({
      source: { id: "bridge", module: "synthetic-controls", argv: [process.execPath, path.join(root, ".installed/runtimes.js")], cwd: root, env: ["TEST_BRIDGE_API_KEY"] },
      root,
      dataRoot: path.join(root, ".omega/bridge"),
      timeoutMs: 5_000,
      environment: { PATH: process.env.PATH ?? "/usr/bin", TEST_BRIDGE_API_KEY: envFixtureVal },
      output: (text, pipe) => { if (pipe === "stderr") stderr += text; }
    });
    expect(child.ok).toBe(true);
    if (!child.ok) return;
    children.push(child);

    // 1. Plain runtime exception surfaces class + message in BOTH error frame (for `omega runs get`) and stderr (for `omega deploy logs`).
    const frames = await running(child, body({ runId: "boom-1", input: { mode: "boom" } })).done;
    expect(terminal(frames)).toEqual([{
      kind: "error",
      code: "adapter_failed",
      message: "Adapter execution failed: RuntimeError: missing OPENROUTER_API_KEY in graph"
    }]);
    await expect.poll(() => stderr, { timeout: 3_000 }).toContain("omega-bridge: agent.alpha (boom-1) failed: RuntimeError: missing OPENROUTER_API_KEY in graph");

    // 2. Secret values in exception text are masked in BOTH error frame and stderr.
    const bearerCanary = "BearerFixtureCanary1554";
    const kvCanary = "InlineFixtureCanary1554";
    const secretFrames = await running(child, body({
      runId: "boom-2",
      input: { mode: "secret_boom", tok: bearerCanary, kv: kvCanary }
    })).done;
    const errFrame = terminal(secretFrames)[0];
    expect(errFrame).toMatchObject({ kind: "error", code: "adapter_failed" });
    const msg = (errFrame as { message: string }).message;
    expect(msg).toContain("ValueError:");
    expect(msg).toContain("[REDACTED]");
    expect(msg).not.toContain(envFixtureVal);
    expect(msg).not.toContain(bearerCanary);
    expect(msg).not.toContain(kvCanary);
    expect(msg.length).toBeLessThanOrEqual(300);

    await expect.poll(() => stderr, { timeout: 3_000 }).toContain("omega-bridge: agent.alpha (boom-2) failed: ValueError:");
    expect(stderr).not.toContain(envFixtureVal);
    expect(stderr).not.toContain(bearerCanary);
    expect(stderr).not.toContain(kvCanary);
  });
});

describe("additive control protocol", () => {
  it("recognizes object cancelled payloads and rejects every non-object payload", () => {
    expect(parseFrame("cancelled", {})).toEqual({ kind: "cancelled" });
    expect(parseFrame("cancelled", { output: "ignored", save: "ignored" })).toEqual({ kind: "cancelled" });
    for (const value of [null, [], true, 1, "text"]) expect(() => parseFrame("cancelled", value)).toThrow("not an object");
  });

  it("preserves optionalEnv names while rejecting invalid and reserved metadata", () => {
    const parse = (extra: object) => parseDescription({ protocol: "omega-bridge/1", agent: { language: "python" }, entries: [{ id: "agent", ...extra }] }).entries[0];
    expect(parse({})).not.toHaveProperty("optionalEnv");
    expect(parse({ optionalEnv: ["OPTIONAL_NAME"] })).toMatchObject({ requiredEnv: [], optionalEnv: ["OPTIONAL_NAME"] });
    for (const optionalEnv of [null, "NAME", [4], ["NAME=value"], ["fi_NAME"], ["OmEgA_NAME"], ["pythonPATH"]]) {
      expect(() => parse({ optionalEnv })).toThrow("optionalEnv");
    }
  });

  it("old peer keeps final and best-effort cancel, but 404 is not completed cleanup", async () => {
    const seen: string[] = [];
    const client = new BridgeClient({ port: 1, token: "synthetic" }, async (url) => {
      seen.push(url);
      if (url.endsWith("/cancel")) return new Response('{"error":"unsupported"}', { status: 501 });
      if (url.includes("/threads/")) return new Response('{}', { status: 404 });
      return new Response('event: final\ndata: {"output":"old peer"}\n\n', { headers: { "Content-Type": "text/event-stream" } });
    });
    const frames = [];
    for await (const frame of client.run(body(), undefined)) frames.push(frame);
    expect(frames).toEqual([{ kind: "final", output: "old peer" }]);
    await expect(client.cancel("one")).resolves.toBeUndefined();
    // Legacy callers keep best-effort absence; Studio deletion requires a strict completed acknowledgement.
    expect(await client.forget("thread")).toBe(true);
    expect(await client.forgetOutcome("thread")).toBe("ambiguous");
    expect(seen).toHaveLength(4);
  });
});
