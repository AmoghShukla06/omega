// Request attribution through the real write wrapper, receipt log and decision orchestration.
// Execution and decision validation are isolated here; these tests do not run a model or a workflow.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { StudioReceiptList } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDecisions } from "../interrupts/decisions.js";
import { interruptRoutes } from "../interrupts/routes.js";
import type { StudioReply } from "../http/reply.js";
import type { StudioRoute, StudioRouteContext, StudioServerState } from "../routes/route.js";
import type { StudioExecution } from "../run-execution.js";
import { StudioReceiptLog } from "./receipt-log.js";
import { withStudioWriteReceipts } from "./write-receipts.js";

vi.mock("../interrupts/decision.js", async (original) => ({
  ...await original<typeof import("../interrupts/decision.js")>(),
  checkDecision: vi.fn(), decisionSummary: () => "Approved the waiting turn"
}));
vi.mock("../threads/run-views.js", async (original) => ({
  ...await original<typeof import("../threads/run-views.js")>(),
  readRunView: vi.fn(async () => ({ id: "run", status: "completed" }))
}));

const STUDIO_TOKEN = "synthetic-receipt-studio-token-000000000000";
const AUTHORIZATION = `Bearer ${STUDIO_TOKEN}`;
const clock = () => new Date("2026-01-01T00:00:00.000Z");
const logs: StudioReceiptLog[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const log of logs.splice(0)) log.close(); });

type ActorHeader = string | string[] | undefined;
async function fixture(mode: "serve" | "dev", actor: ActorHeader, body?: unknown) {
  const receipts = await StudioReceiptLog.open(":memory:", clock);
  logs.push(receipts);
  const headers: IncomingMessage["headers"] = { authorization: AUTHORIZATION };
  if (actor !== undefined) headers["x-omega-actor"] = actor;
  const rawHeaders = ["Authorization", AUTHORIZATION];
  for (const value of actor === undefined ? [] : Array.isArray(actor) ? actor : [actor]) rawHeaders.push("x-omega-actor", value);
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    headers, rawHeaders, method: "POST", url: "/studio/v1/threads"
  }) as unknown as IncomingMessage;
  // Only the fields consumed by the routes under test; no server or authentication gate is substituted.
  const state = {
    identity: { mode }, maxBodyBytes: 4096, controls: { receipts },
    calls: { contentLane: "on" },
    devStore: {
      threads: { linkOf: () => undefined },
      runs: { get: vi.fn(async () => undefined) },
      runStore: { index: { get: vi.fn(async () => undefined) } }
    }
  } as unknown as StudioServerState;
  const json = vi.fn();
  const context: StudioRouteContext = {
    req, state, params: {}, url: new URL("http://localhost/studio/v1/threads"),
    res: { getHeader: () => undefined } as unknown as ServerResponse,
    reply: { json } as unknown as StudioReply
  };
  return { context, receipts, json };
}

const writeRoute: StudioRoute = {
  method: "POST", path: "/studio/v1/threads", group: "api", operationId: "createThread",
  handle: ({ reply }) => reply.json(201, { id: "thread", name: "Notes", entryId: null })
};
async function write(context: StudioRouteContext) { await withStudioWriteReceipts([writeRoute])[0]!.handle(context); }
function expectNoCredentials(list: StudioReceiptList) {
  const text = JSON.stringify(list);
  expect(text).not.toContain(STUDIO_TOKEN);
  expect(text).not.toContain(AUTHORIZATION);
  expect(text).not.toContain("authorization");
}

describe("Studio receipt actors", () => {
  it.each([
    ["user", "user:alice"], ["token", "token"], ["bounded fallback", "user"], ["maximum id", `user:${"a".repeat(200)}`]
  ])("serve write records the %s actor and keeps the chain valid", async (_name, actor) => {
    const f = await fixture("serve", actor);
    await write(f.context);
    const list = await f.receipts.list();
    expect(list.receipts).toHaveLength(1);
    expect(list.receipts[0]).toMatchObject({ actor, action: "thread.create", operationId: "createThread" });
    expect(f.json).toHaveBeenCalledWith(201, expect.anything(), { "studio-receipt-id": list.receipts[0]!.id });
    expectNoCredentials(list);
    expect((await f.receipts.verify()).ok).toBe(true);
  });

  it.each<{ name: string; mode: "serve" | "dev"; actor: ActorHeader }>([
    { name: "dev ignores forwarded identity", mode: "dev", actor: "user:alice" },
    { name: "serve without an actor", mode: "serve", actor: undefined },
    { name: "empty actor", mode: "serve", actor: "" },
    { name: "whitespace actor", mode: "serve", actor: "   " },
    { name: "overlong actor", mode: "serve", actor: `user:${"a".repeat(201)}` },
    { name: "control character", mode: "serve", actor: "user:al\u0000ice" },
    { name: "tab character", mode: "serve", actor: "user:al\tice" },
    { name: "C1 control character", mode: "serve", actor: "user:al\u0085ice" },
    { name: "multiple header values", mode: "serve", actor: ["user:alice", "user:bob"] }
  ])("$name keeps the local actor", async ({ mode, actor }) => {
    const f = await fixture(mode, actor);
    await write(f.context);
    const list = await f.receipts.list();
    expect(list.receipts).toHaveLength(1);
    expect(list.receipts[0]!.actor).toBe("local");
    expectNoCredentials(list);
  });

  it("duplicate raw actor headers are not treated as one identity", async () => {
    const f = await fixture("serve", "user:alice, user:bob");
    f.context.req.rawHeaders.push("X-Omega-Actor", "user:bob");
    await write(f.context);
    expect((await f.receipts.list()).receipts[0]!.actor).toBe("local");
  });

  it("concurrent writes keep request-local actors on a shared receipt log", async () => {
    const alice = await fixture("serve", "user:alice");
    const bob = await fixture("serve", "user:bob");
    await Promise.all([write(alice.context), write({ ...bob.context, state: alice.context.state })]);
    const list = await alice.receipts.list();
    expect(list.receipts.map(receipt => receipt.actor).sort()).toEqual(["user:alice", "user:bob"]);
    expect((await alice.receipts.verify()).ok).toBe(true);
    expectNoCredentials(list);
  });

  /** The resolve route over a pending approval row, with real claim and receipt append; `workflow` is what the run index holds. */
  async function decide(mode: "serve" | "dev", workflow: object | undefined) {
    const f = await fixture(mode, "user:alice", { decision: "approve" });
    const row = {
      id: "interrupt", runId: "run", kind: "approval", status: "pending", nodeId: "approve",
      key: "approval", checkpointId: "checkpoint", resolution: null
    };
    const interrupts = {
      store: { get: vi.fn(() => row), claim: vi.fn(() => true), resolve: vi.fn(() => row), release: vi.fn() },
      hold: () => () => undefined, publish: vi.fn(), syncRun: vi.fn(async () => undefined), view: () => row
    };
    const decisions = new StudioDecisions(interrupts as unknown as ConstructorParameters<typeof StudioDecisions>[0], f.receipts, clock);
    // The execution is outside this unit's scope; public resolve, claim and receipt append remain real.
    vi.spyOn(decisions as unknown as { apply(): Promise<StudioExecution> }, "apply").mockResolvedValue({
      completed: Promise.resolve({ id: "run" })
    } as unknown as StudioExecution);
    Object.assign(f.context.state.controls, { interrupts, decisions });
    vi.mocked(f.context.state.devStore.runStore.index.get).mockResolvedValue(workflow === undefined ? undefined : { workflow } as never);
    f.context.req.headers.prefer = "respond-async";
    const append = vi.spyOn(f.receipts, "append");
    const route = interruptRoutes.find(candidate => candidate.operationId === "resolveInterrupt")!;
    const handle = () => route.handle({ ...f.context, params: { interruptId: row.id }, url: new URL("http://localhost/studio/v1/interrupts/interrupt/resolve") });
    return { f, row, interrupts, append, handle };
  }

  it.each(["serve", "dev"] as const)("%s decision route passes its actor into the decision receipt append", async (mode) => {
    // The run's workflow: its approval step names no approvers, so the roles check alone applies.
    const { f, row, interrupts, append, handle } = await decide(mode, { nodes: [{ id: "approve", kind: "approval", config: {} }], edges: [] });
    await handle();
    const actor = mode === "serve" ? "user:alice" : "local";
    expect(append.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ actor, action: "interrupt.resolve", interruptId: row.id }));
    const list = await f.receipts.list();
    expect(list.receipts).toHaveLength(1);
    expect(list.receipts[0]!.actor).toBe(actor);
    expect(interrupts.store.resolve).toHaveBeenCalledWith(row.id, expect.objectContaining({ actor }));
    expect(f.json).toHaveBeenCalledWith(202, expect.objectContaining({ receipt: expect.objectContaining({ actor }) }), expect.anything());
    expectNoCredentials(list);
    expect((await f.receipts.verify()).ok).toBe(true);
  });

  it("refuses a decision on a run whose workflow cannot be read, says why, and claims nothing", async () => {
    const { f, interrupts, append, handle } = await decide("serve", undefined);
    await expect(handle()).rejects.toMatchObject({
      status: 403, code: "approval_not_allowed", message: expect.stringContaining("workflow cannot be read"),
      details: { refusal: { code: "APPROVAL_NOT_ALLOWED", cause: expect.stringContaining("workflow cannot be read") } }
    });
    expect(interrupts.store.claim).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect((await f.receipts.list()).receipts).toHaveLength(0);
  });
});
