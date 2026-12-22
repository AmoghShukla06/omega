// round 6 (Condition C): with Studio content capture off, a reviewer's respond instruction and the arguments a
// reviewer edited appear on no surface: the trace summary (/trace), the Timing tree (/trace-tree), the project's own
// trace.json, Studio's local trace file, the run record (/receipts), the approval rows and their events, the run's
// stream (approval and tool events), and the run view and node calls the Graph reads. With capture `local` the copies
// the README names are there (receipts, the Timing tree, the project's trace.json). Scripted model only.
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { StudioClient, withStudioToken, type StudioContentLane, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerHost } from "../worker/host.js";
import { studioTraceDirectory } from "../calls/local-trace.js";

const INSTRUCTION = "g1-842r6-reviewer-instruction-5b17e0";
const EDITED = "g1-842r6-edited-argument-c94d21";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(contentLane: StudioContentLane) {
  const root = await mkdtemp(join(tmpdir(), "omega-studio-content-off-surfaces-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const traceFile = join(root, "trace.json");
  await writeFile(join(root, "omega.studio.json"), JSON.stringify({ name: "review", entries: [
    { id: "desk", kind: "agent", module: "./agent.mjs", export: "desk" }
  ] }));
  await mkdir(join(root, "node_modules/@omega"), { recursive: true });
  const core = await realpath(fileURLToPath(new URL("../../../core", import.meta.url)));
  await symlink(core, join(root, "node_modules/@omega/core"), "dir");
  // The model asks for one refund; it echoes a respond instruction it reads, and says only "Done" after a refund ran.
  await writeFile(join(root, "agent.mjs"), `
    import { agent, createOmega, FileTraceSink, tool } from "@omega/core";
    import { functionModel } from "@omega/core/testing";
    const provider = functionModel({ id: "review-model", stream: true, respond: ({ messages }) => {
      const result = messages.findLast((message) => message.role === "tool");
      if (result === undefined) return { content: "", toolCalls: [{ id: "refund-1", name: "refund", arguments: { amount: 25, memo: "as asked" } }] };
      return result.content.includes("responded") ? "Reviewer said: " + result.content : "Done";
    } });
    const refund = tool({ name: "refund", description: "Refund an order", inputSchema: { amount: "number", memo: "string" },
      annotations: { approval: { mode: "always" } }, execute() { return { refunded: true }; } });
    export const desk = agent({ id: "desk", name: "Desk", instructions: "Handle refund requests", model: provider.id, tools: [refund], memory: false });
    export function app(studio) {
      return createOmega({ agents: [desk], providers: [provider], trace: new FileTraceSink(${JSON.stringify(traceFile)}), autoTracing: false, ...studio });
    }
  `);
  const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, startupMode: "serve",
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] }, env: { HOME: root, TMPDIR: root, LANG: "C" } });
  cleanups.push(() => host.close());
  expect(host.project.entries[0]?.loadError).toBeUndefined();
  const location = join(root, "studio.sqlite");
  const devStore = await StudioDevStore.open({ location });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ dev: host, devStore, contentLane, identity: { mode: "serve", deployment: null, authHandlers: false } });
  cleanups.push(() => server.close());
  const client = new StudioClient({
    baseUrl: server.url, token: server.token,
    fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set("x-omega-preset-decision", JSON.stringify([{ id: null, readable: true }])); return fetch(input, { ...init, headers }); }
  });
  const request = async (route: string, body?: unknown) => {
    const res = await fetch(`${server.url}/studio/v1${route}`, withStudioToken(server.token, {
      signal: AbortSignal.timeout(10_000),
      ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    }));
    const bytes = await res.text();
    expect(res.status, `${route}: ${bytes}`).toBe(200);
    return bytes;
  };
  const localTraces = async () => {
    const directory = studioTraceDirectory(location);
    const names = await readdir(directory).catch(() => [] as string[]);
    return (await Promise.all(names.filter((name) => name.endsWith(".json")).map((name) => readFile(join(directory, name), "utf8")))).join("\n");
  };
  return { client, request, traceFile, localTraces };
}

/** Runs one turn to its tool approval, decides it with `decision`, and reads every surface that could show the decision's words. */
async function surfacesAfter(lane: StudioContentLane, decision: Record<string, unknown>): Promise<Record<string, string>> {
  const { client, request, traceFile, localTraces } = await setup(lane);
  const thread = await client.createThread({ entryId: "desk" });
  const { id: runId } = await client.sendChatMessage(thread.id, { message: "Refund the order." }, { background: true });
  let interrupt: StudioInterrupt | undefined;
  await expect.poll(async () => {
    const { interrupts } = JSON.parse(await request(`/interrupts?runId=${runId}`)) as { interrupts: StudioInterrupt[] };
    interrupt = interrupts.find(({ kind }) => kind === "tool");
    return interrupt?.decisions;
  }, { timeout: 10_000 }).toContain("respond");
  const live: string[] = [];
  const stream = client.streamRun(runId, { lastEventId: "0", onFrame: (frame) => live.push(frame.data) });
  let resolved: string;
  try {
    await expect.poll(() => live.some((data) => JSON.parse(data).kind === "studio.replayed"), { timeout: 10_000 }).toBe(true);
    resolved = await request(`/interrupts/${interrupt!.id}/resolve`, decision);
    expect((JSON.parse(resolved) as { run: StudioRunView }).run.status).toBe("succeeded");
    await stream.done;
  } finally { stream.close(); }
  const view = JSON.parse(await request(`/runs/${runId}`)) as StudioRunView;
  const nodeIds = [...new Set(view.steps.map((step) => step.nodeId))];
  const calls = (await Promise.all(nodeIds.map((nodeId) => request(`/runs/${runId}/calls?nodeId=${encodeURIComponent(nodeId)}`)))).join("\n");
  return {
    "GET /runs/:id/trace": await request(`/runs/${runId}/trace`),
    "GET /runs/:id/trace-tree (Timing)": await request(`/runs/${runId}/trace-tree`),
    "GET /runs/:id/totals (Timing numbers)": await request(`/runs/${runId}/totals`),
    "project trace.json": await readFile(traceFile, "utf8"),
    "Studio local trace file": await localTraces(),
    "GET /receipts (run record detail)": await request(`/receipts?runId=${runId}`),
    "GET /interrupts (approval rows)": await request(`/interrupts?runId=${runId}`),
    "GET /interrupts/:id (approval row)": await request(`/interrupts/${encodeURIComponent(interrupt!.id)}`),
    "POST resolve answer": resolved,
    "live SSE (approval and tool events)": live.join("\n"),
    "replayed SSE (approval and tool events)": await request(`/runs/${runId}/stream`),
    "GET /runs/:id (Graph run view)": JSON.stringify(view),
    "GET /runs/:id/calls (Graph node calls)": calls
  };
}

const copies = (bytes: string, text: string) => bytes.split(text).length - 1;
function counts(surfaces: Record<string, string>, text: string): Record<string, number> {
  return Object.fromEntries(Object.entries(surfaces).map(([name, bytes]) => [name, copies(bytes, text)]));
}
const zeros = (surfaces: Record<string, string>) => Object.fromEntries(Object.keys(surfaces).map((name) => [name, 0]));

it("content capture off: a respond instruction is on no surface", async () => {
  const surfaces = await surfacesAfter("off", { decision: "respond", response: INSTRUCTION });
  const found = counts(surfaces, INSTRUCTION);
  console.info("content-off instruction copies", JSON.stringify(found));
  expect(found).toEqual(zeros(surfaces));
  // The run record keeps the decision and its length, not its words.
  expect(surfaces["GET /receipts (run record detail)"]).toContain('"decision":"respond"');
}, 60_000);

it("content capture off: an edited argument is on no surface", async () => {
  const surfaces = await surfacesAfter("off", { decision: "approve", edits: { amount: 25, memo: EDITED } });
  const found = counts(surfaces, EDITED);
  console.info("content-off edited-argument copies", JSON.stringify(found));
  expect(found).toEqual(zeros(surfaces));
  expect(surfaces["GET /receipts (run record detail)"]).toContain('"editsWithheld":true');
}, 60_000);

it("content capture local: the instruction is in the run record, the Timing tree and the project trace, and not in the trace summary", async () => {
  const surfaces = await surfacesAfter("local", { decision: "respond", response: INSTRUCTION });
  const found = counts(surfaces, INSTRUCTION);
  console.info("content-local instruction copies", JSON.stringify(found));
  expect(found["GET /receipts (run record detail)"]).toBeGreaterThan(0);
  expect(found["GET /runs/:id/trace-tree (Timing)"]).toBeGreaterThan(0);
  expect(found["project trace.json"]).toBeGreaterThan(0);
  expect(found["GET /runs/:id/trace"]).toBe(0);
  expect(found["Studio local trace file"]).toBe(0);
}, 60_000);
