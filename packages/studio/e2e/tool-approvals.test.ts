// W7 acceptance, end to end at the API: the BUILT `omega dev` CLI as a real OS process on a copy of the Studio
// fixture project, with its real worker process (which runs `support-tools` and its write_file tool) and its
// real SQLite dev store. `support-tools` uses a function model (deterministic) from @omega/core/testing: it calls
// the destructive write_file with the input's file name and note. Nothing else is faked; nothing reaches a
// non-loopback host. The fake detector: the outbox file holds exactly the EDITED content and writes.log has one
// line (none after a reject, none while a call waits, none after the worker died waiting).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  parseStudioToolCallEvent, STUDIO_COMPONENT_SCHEMAS, StudioClientError, validateStudioJsonSchema, type StudioInterrupt, type StudioToolCallEvent
} from "@omega/studio-protocol";
import { listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { cli, fixtureCopy, killDevs, poll, removeTempDirs, startDev, tempDir, type Dev } from "./dev-cli.js";

const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const WRITE_CALL_ID = "call_write_file_1";
const SYNC_FAILURE = "The CRM is unreachable (scripted failure).";

beforeAll(() => { if (!existsSync(cli)) throw new Error(`This e2e drives the built CLI; build it first: ${cli} is missing`); });
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

async function devWithOutbox(name: string, extra: readonly string[] = []): Promise<{ dev: Dev; outbox: string; project: string }> {
  const project = await fixtureCopy(name);
  const outbox = path.join(await tempDir(`${name}-outbox`), "outbox");
  const dev = await startDev(project, extra, { OMEGA_STUDIO_FIXTURE_OUT: outbox });
  return { dev, outbox, project };
}

const writes = (outbox: string) => existsSync(path.join(outbox, "writes.log"))
  ? readFileSync(path.join(outbox, "writes.log"), "utf8").split("\n").filter(Boolean)
  : [];

async function waitingCall(dev: Dev, runId: string): Promise<StudioInterrupt> {
  const list = await poll(() => listInterrupts(dev.client, { runId }), (answer) => answer.interrupts.some((item) => item.kind === "tool"),
    "the write_file approval");
  return list.interrupts.find((item) => item.kind === "tool")!;
}

async function toolEvents(dev: Dev, runId: string): Promise<{ frames: unknown[]; tools: StudioToolCallEvent[] }> {
  const response = await fetch(`${dev.url}/studio/v1/runs/${encodeURIComponent(runId)}/stream`, { headers: { authorization: `Bearer ${dev.token}` } });
  const text = await response.text();
  const frames = text.split("\n\n").filter((frame) => /^data: /m.test(frame))
    .map((frame) => JSON.parse(frame.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n")) as unknown);
  const tools = frames.filter((frame) => /^studio\.tool\./.test(String((frame as { kind?: unknown }).kind))).map(parseStudioToolCallEvent);
  return { frames, tools };
}

const refusal = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as StudioClientError);

describe("omega dev tool approvals (built CLI, real worker; function model (deterministic))", () => {
  it("fake-detector (function model, deterministic): write_file waits with typed arguments; edit then approve writes exactly the edited " +
    "content once; reject writes nothing", async () => {
    const { dev, outbox } = await devWithOutbox("tools-edit");
    const thread = await dev.client.createThread({ entryId: "support-tools", name: "tool approvals" });
    const started = await dev.client.runOnThread(thread.id, { input: NOTE }, { background: true });
    const waiting = await waitingCall(dev, started.id);
    expect(waiting).toMatchObject({
      kind: "tool", nodeId: "assist", label: "write_file", input: { path: NOTE.file, content: NOTE.note }, decisions: ["approve", "edit", "reject", "respond"],
      tool: { toolName: "write_file", callId: WRITE_CALL_ID, tag: "destructive" }
    });
    expect(waiting.tool!.inputSchema).toMatchObject({ required: ["path", "content"] });
    // While the call waits for a person the run read says waiting (the run index row still says running).
    expect((await dev.client.getRun(started.id)).status).toBe("waiting");
    expect(writes(outbox)).toEqual([]);
    const broken = await refusal(resolveInterrupt(dev.client, waiting.id, { decision: "approve", edits: { path: NOTE.file } }));
    expect(broken).toMatchObject({ status: 422, code: "invalid_tool_arguments" });
    // maxLength is a keyword only the runtime's check reads: an edit it would refuse is refused here, before anything is recorded.
    const tooLong = await refusal(resolveInterrupt(dev.client, waiting.id, { decision: "approve", edits: { path: NOTE.file, content: "x".repeat(2001) } }));
    expect(tooLong).toMatchObject({ status: 422, code: "invalid_tool_arguments", details: { problems: [expect.objectContaining({ path: "$.content" })] } });
    expect((await listInterrupts(dev.client, { runId: started.id })).interrupts.map((item) => item.status)).toEqual(["pending"]);
    const edited = { path: NOTE.file, content: "Refund approved by a person (edited)." };
    const decided = await resolveInterrupt(dev.client, waiting.id, { decision: "approve", edits: edited });
    expect(decided.run.status).toBe("succeeded");
    expect(decided.interrupt.resolution).toMatchObject({ decision: "approve", edits: edited });
    expect(readFileSync(path.join(outbox, NOTE.file), "utf8")).toBe(edited.content);
    expect(writes(outbox)).toEqual([NOTE.file]);

    // The same entry again, rejected: nothing more is written.
    const second = await dev.client.runOnThread(thread.id, { input: { ...NOTE, file: "second.txt" } }, { background: true });
    const again = await waitingCall(dev, second.id);
    const rejected = await resolveInterrupt(dev.client, again.id, { decision: "reject", reason: "Refunds need a manager" });
    expect(rejected.run.status).toBe("succeeded");
    expect(existsSync(path.join(outbox, "second.txt"))).toBe(false);
    expect(writes(outbox)).toEqual([NOTE.file]);
    expect(JSON.stringify(rejected.run.steps.find((step) => step.nodeId === "assist"))).toContain("Refunds need a manager");
  }, 60_000);

  it("function model (deterministic): tool events by call id: progress in order, a failing tool fails its step and the run, and every " +
    "stream frame stays schema-valid", async () => {
    const { dev, outbox } = await devWithOutbox("tools-events");
    const started = await dev.client.run({ entry: "support-tools", input: { ...NOTE, failSync: true } }, { background: true });
    const waiting = await waitingCall(dev, started.id);
    const decided = await resolveInterrupt(dev.client, waiting.id, { decision: "approve" });
    expect(decided.run.status).toBe("failed");
    expect(decided.run.steps.find((step) => step.nodeId === "sync")).toMatchObject({ status: "failed", error: SYNC_FAILURE });
    expect(writes(outbox)).toEqual([NOTE.file]);
    const { frames, tools } = await toolEvents(dev, started.id);
    expect(frames.length).toBeGreaterThan(tools.length);
    expect(frames.every((frame) => typeof frame === "object" && frame !== null && !Array.isArray(frame))).toBe(true);
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    for (const event of tools) expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioToolCallEvent" }, event, document)).toEqual([]);
    const byNode = (nodeId: string) => tools.filter((event) => event.nodeId === nodeId);
    expect(byNode("assist").map((event) => [event.kind, event.metadata.toolCall.callId])).toEqual([
      ["studio.tool.started", WRITE_CALL_ID], ["studio.tool.finished", WRITE_CALL_ID]
    ]);
    expect(byNode("export").map((event) => event.kind)).toEqual([
      "studio.tool.started", "studio.tool.progress", "studio.tool.progress", "studio.tool.progress", "studio.tool.finished"
    ]);
    expect(byNode("export").filter((event) => event.kind === "studio.tool.progress").map((event) => event.metadata.toolCall.progress))
      .toEqual([{ page: 1, of: 3 }, { page: 2, of: 3 }, { page: 3, of: 3 }]);
    expect(new Set(byNode("export").map((event) => event.metadata.toolCall.callId)).size).toBe(1);
    expect(byNode("sync").at(-1)!.metadata.toolCall).toMatchObject({ ok: false, tag: "writes" });
    expect(byNode("sync").at(-1)!.metadata.toolCall.error).toContain(SYNC_FAILURE);
  }, 60_000);

  it("fake-detector (function model, deterministic): SIGKILL of the worker while write_file waits makes the run Interrupted with nothing " +
    "written; Continue in the next worker asks again; approving then writes once", async () => {
    const { dev, outbox } = await devWithOutbox("tools-restart");
    const first = (await dev.client.info()).worker!;
    const started = await dev.client.run({ entry: "support-tools", input: NOTE }, { background: true });
    const waiting = await waitingCall(dev, started.id);
    process.kill(first.pid!, "SIGKILL");
    const interrupted = await poll(() => dev.client.getRun(started.id), (run) => run.status === "interrupted", "interrupted");
    expect(writes(outbox)).toEqual([]);
    const withdrawn = await poll(() => listInterrupts(dev.client, { runId: started.id, status: "all" }),
      (list) => list.interrupts.find((item) => item.id === waiting.id)?.status === "withdrawn", "the withdrawn approval");
    expect(withdrawn.pending).toBe(0);
    const late = await refusal(resolveInterrupt(dev.client, waiting.id, { decision: "approve" }));
    expect(late).toMatchObject({ status: 409 });
    expect(writes(outbox)).toEqual([]);
    await poll(() => dev.client.info(), (info) => info.worker?.state === "ready" && info.worker.pid !== first.pid, "the next worker");
    await dev.client.continueRun(started.id, { checkpointId: interrupted.lastCheckpointId! }, { background: true });
    const asked = await poll(() => listInterrupts(dev.client, { runId: started.id }),
      (list) => list.interrupts.some((item) => item.kind === "tool" && item.status === "pending"), "the approval asked again");
    const again = asked.interrupts.find((item) => item.kind === "tool")!;
    expect(again.id).not.toBe(waiting.id);
    expect(again.input).toEqual({ path: NOTE.file, content: NOTE.note });
    expect(writes(outbox)).toEqual([]);
    const done = await resolveInterrupt(dev.client, again.id, { decision: "approve" });
    expect(done.run.status).toBe("succeeded");
    expect(done.run.id).toBe(started.id);
    expect(readFileSync(path.join(outbox, NOTE.file), "utf8")).toBe(NOTE.note);
    expect(writes(outbox)).toEqual([NOTE.file]);
  }, 90_000);

  it("fake-detector (function model, deterministic): a graceful stop of omega dev (SIGTERM) while write_file waits exits cleanly and " +
    "leaves the run Interrupted with nothing written; after a start Continue asks again; approving then writes once", async () => {
    const { dev, outbox, project } = await devWithOutbox("tools-sigterm");
    const started = await dev.client.run({ entry: "support-tools", input: NOTE }, { background: true });
    const waiting = await waitingCall(dev, started.id);
    dev.child.kill("SIGTERM");
    expect(await dev.exited).toEqual({ code: 0, signal: null });
    expect(dev.stdout()).not.toMatch(/shutdown incomplete|could not finalize/i);
    expect(writes(outbox)).toEqual([]);
    const next = await startDev(project, [], { OMEGA_STUDIO_FIXTURE_OUT: outbox });
    const stopped = await next.client.getRun(started.id);
    expect(stopped.status).toBe("interrupted");
    const rows = await listInterrupts(next.client, { runId: started.id, status: "all" });
    expect(rows.interrupts.map((item) => [item.id, item.status])).toEqual([[waiting.id, "withdrawn"]]);
    expect(await refusal(resolveInterrupt(next.client, waiting.id, { decision: "approve" }))).toMatchObject({ status: 409 });
    await next.client.continueRun(started.id, { checkpointId: stopped.lastCheckpointId! }, { background: true });
    const asked = await poll(() => listInterrupts(next.client, { runId: started.id }),
      (list) => list.interrupts.some((item) => item.kind === "tool" && item.status === "pending"), "the approval asked again");
    const again = asked.interrupts.find((item) => item.kind === "tool")!;
    expect(again.id).not.toBe(waiting.id);
    expect(writes(outbox)).toEqual([]);
    const done = await resolveInterrupt(next.client, again.id, { decision: "approve" });
    expect(done.run.status).toBe("succeeded");
    expect(readFileSync(path.join(outbox, NOTE.file), "utf8")).toBe(NOTE.note);
    expect(writes(outbox)).toEqual([NOTE.file]);
  }, 90_000);
});
