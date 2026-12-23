import { PassThrough } from "node:stream";
import type { IncomingMessage } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import type { StudioRouteContext } from "../routes/route.js";
import { societyControlRoutes } from "./control.js";

const runView = vi.hoisted(() => ({ status: "running" as string }));
const threadScope = vi.hoisted(() => ({
  scope: undefined as Record<string, string> | undefined,
  inScope: true,
}));
vi.mock("../threads/run-views.js", () => ({
  readRunView: vi.fn(async () => runView),
  runInThreadScopeOnSeam: vi.fn(async () => threadScope.inScope),
}));
vi.mock("../threads/thread-stamp.js", () => ({
  studioThreadScope: vi.fn(() => threadScope.scope),
}));

const memberRoute = societyControlRoutes[0]!;
const swarmRoute = societyControlRoutes[1]!;
let receipts: StudioReceiptLog;

afterEach(() => receipts.close());
beforeEach(async () => {
  runView.status = "running";
  threadScope.scope = undefined;
  threadScope.inScope = true;
  receipts = await StudioReceiptLog.open(":memory:", () => new Date("2026-12-20T00:00:00.000Z"));
});

function context(
  route: typeof memberRoute | typeof swarmRoute,
  body: object,
  approvers = ["local"],
  serve?: { readonly actor?: string },
): {
  context: StudioRouteContext;
  response: { status?: number; value?: unknown; headers?: Record<string, string> };
  pending: Promise<void>;
} {
  const req = new PassThrough() as unknown as IncomingMessage;
  req.headers = serve?.actor === undefined ? {} : { "x-omega-actor": serve.actor };
  req.rawHeaders = serve?.actor === undefined ? [] : ["x-omega-actor", serve.actor];
  const response: { status?: number; value?: unknown; headers?: Record<string, string> } = {};
  const state = {
    identity: { mode: serve === undefined ? "dev" : "serve" },
    societyApprovers: approvers,
    maxBodyBytes: 10_000,
    controls: { receipts },
    devStore: {
      clock: () => new Date("2026-12-20T00:00:00.000Z"),
      records: { threads: { linkOf: async () => ({ threadId: "thread-1" }) } },
    },
    dev: {
      societyControl: vi.fn(async (request: Record<string, unknown>) => ({
        ...request,
        status: request.action === "steer" ? "queued" : "delivered",
      })),
    },
  };
  const params =
    route === memberRoute ? { runId: "run-1", taskId: "member-1" } : { runId: "run-1" };
  const routeContext = {
    req,
    res: {} as never,
    url: new URL("http://localhost/studio/v1"),
    params,
    state,
    reply: {
      json: (status: number, value: unknown, headers?: Record<string, string>) => {
        response.status = status;
        response.value = value;
        response.headers = headers;
      },
    },
  } as unknown as StudioRouteContext;
  const pending = route.handle(routeContext) as Promise<void>;
  req.end(JSON.stringify(body));
  return { context: routeContext, response, pending };
}

async function call(
  route: typeof memberRoute | typeof swarmRoute,
  body: object,
  approvers?: string[],
): Promise<{
  response: { status?: number; value?: unknown; headers?: Record<string, string> };
  state: StudioRouteContext["state"];
}> {
  const made = context(route, body, approvers);
  await made.pending;
  return { response: made.response, state: made.context.state };
}

describe("society control routes", () => {
  it("forwards every action and writes a chained receipt without steer plaintext", async () => {
    for (const [route, body] of [
      [memberRoute, { action: "pause" }],
      [memberRoute, { action: "resume" }],
      [memberRoute, { action: "stop" }],
      [memberRoute, { action: "steer", note: "secret steer note" }],
      [swarmRoute, { action: "hold" }],
      [swarmRoute, { action: "release" }],
    ] as const) {
      await call(route, body);
    }
    const listed = await receipts.list();
    expect(listed.receipts).toHaveLength(6);
    expect(JSON.stringify(listed.receipts)).not.toContain("secret steer note");
    expect(
      listed.receipts.find((receipt) => receipt.detail.noteLength === 17)?.detail,
    ).toMatchObject({ noteLength: 17 });
    expect((await receipts.verify()).ok).toBe(true);
  });

  it("sends the named society on to the process that owns the run, and records it", async () => {
    const { state } = await call(memberRoute, { action: "stop", society: "run-1:call-1:2" });
    expect(vi.mocked(state.dev!.societyControl!).mock.calls).toEqual([
      [
        {
          runId: "run-1",
          scope: "member",
          action: "stop",
          taskId: "member-1",
          society: "run-1:call-1:2",
        },
      ],
    ]);
    expect((await receipts.list()).receipts[0]?.detail).toMatchObject({
      society: "run-1:call-1:2",
    });
  });

  it("answers 409 with the societies, and no receipt, when the owning process finds the task in several", async () => {
    const made = context(memberRoute, { action: "stop" });
    vi.mocked(made.context.state.dev!.societyControl!).mockResolvedValue({
      status: "ambiguous",
      societies: ["s:1", "s:2"],
    });
    await expect(made.pending).rejects.toMatchObject({
      status: 409,
      code: "run_not_steerable",
      message: expect.stringContaining('"society" set to one of: s:1, s:2'),
      details: { taskId: "member-1", societies: ["s:1", "s:2"] },
    });
    expect(made.response.status).toBeUndefined();
    expect((await receipts.list()).receipts).toHaveLength(0);
  });

  it("refuses a caller outside the named approver list", async () => {
    const made = context(memberRoute, { action: "pause" }, ["operator"]);
    await expect(made.pending).rejects.toMatchObject({ status: 403 });
    expect(made.response.status).toBeUndefined();
    expect((await receipts.list()).receipts).toHaveLength(0);
  });

  it("never takes serve's unauthenticated local fallback as an approver", async () => {
    // Under serve a request without a usable actor header is `local`; a list naming `local` must not admit it.
    const made = context(memberRoute, { action: "stop" }, ["local"], {});
    await expect(made.pending).rejects.toMatchObject({ status: 403 });
    expect((await receipts.list()).receipts).toHaveLength(0);
    const named = context(memberRoute, { action: "stop" }, ["alice"], { actor: "user:alice" });
    await named.pending;
    expect(named.response.status).toBe(200);
  });

  it("returns 409 for a settled society", async () => {
    runView.status = "succeeded";
    const made = context(swarmRoute, { action: "hold" });
    await expect(made.pending).rejects.toMatchObject({ status: 409 });
    expect((await receipts.list()).receipts).toHaveLength(0);
  });

  it("answers 404 for a run outside the caller's thread scope, as the run steer route does", async () => {
    threadScope.scope = { team: "a" };
    threadScope.inScope = false;
    const made = context(memberRoute, { action: "steer", note: "look here" });
    await expect(made.pending).rejects.toMatchObject({ status: 404 });
    expect(made.response.status).toBeUndefined();
    expect((await receipts.list()).receipts).toHaveLength(0);
  });
});
