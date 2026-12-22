// Orchestration-script runs recorded by chat: PUT a run, POST its events, read them back over real HTTP and a real
// SQLite dev store that is reopened. These runs live apart from workflow runs (GET /studio/v1/runs does not list them).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseStudioScriptRunEvent,
  parseStudioScriptRunRecord,
  StudioClient,
  STUDIO_SCRIPT_RUN_EVENT_KINDS,
  STUDIO_SCRIPT_RUN_KIND,
  STUDIO_SCRIPT_RUN_STATUSES,
  withStudioToken,
} from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { STUDIO_ROUTES } from "../routes/index.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const RUN_ID = "osr-abcdefghijklmnop";
const OTHER_ID = "osr-qrstuvwxyz234567";
const SHA = "a".repeat(64);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const ROOT = "/studio/v1/script-runs";

const record = (overrides: Record<string, unknown> = {}) => ({
  kind: "orchestration-script",
  threadId: null,
  sessionId: "session-1",
  status: "running",
  startedAt: "2026-11-29T10:00:00.000Z",
  endedAt: null,
  title: "fan out the review lanes",
  ...overrides,
});
const approval = (overrides: Record<string, unknown> = {}) => ({
  kind: "script.approval",
  approver: "operator",
  decision: "approved",
  at: "2026-11-29T10:00:00.500Z",
  scriptSha256: SHA,
  bytes: 412,
  lines: 17,
  choice: "once",
  ...overrides,
});
const receipt = (overrides: Record<string, unknown> = {}) => ({
  kind: "script.receipt",
  backend: "docker",
  image: `docker.io/library/node@sha256:${"b".repeat(64)}`,
  network: "none",
  probe: "ok",
  attempt: 0,
  status: "done",
  reason: null,
  lanes: { done: 3, failed: 1 },
  ...overrides,
});

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-script-runs-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const location = path.join(dir, "studio.sqlite");
  const open = async () => {
    const store = await StudioDevStore.open({ location });
    const server = await startStudioServer({ project, devStore: store });
    let closed = false;
    const close = async () => {
      if (!closed) {
        closed = true;
        await server.close();
        store.close();
      }
    };
    cleanups.push(close);
    const api = new StudioClient({ baseUrl: server.url, token: server.token });
    const call = (method: string, route: string, body?: unknown) =>
      fetch(
        server.url + route,
        withStudioToken(server.token, {
          method,
          headers: body === undefined ? {} : { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const bare = (method: string, route: string, body?: unknown) =>
      fetch(server.url + route, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    return { store, api, call, bare, close };
  };
  return { ...(await open()), reopen: open };
}
async function refusal(
  response: Response,
  status: number,
  code: string | undefined,
  field?: string | RegExp,
) {
  expect(response.status).toBe(status);
  const body = (await response.json()) as {
    error?: { code?: string; details?: { field?: unknown } };
  };
  // The existing Studio error envelope; a 409 code is the implementer's choice, so only its presence is pinned.
  expect(body).toMatchObject({
    error: { code: code ?? expect.any(String), message: expect.any(String) },
  });
  if (typeof field === "string") expect(body.error?.details?.field).toBe(field);
  else if (field !== undefined) expect(String(body.error?.details?.field)).toMatch(field);
}

describe("orchestration-script run protocol exports", () => {
  it("exports the run kind, statuses, event kinds and a validator per body", () => {
    expect(STUDIO_SCRIPT_RUN_KIND).toBe("orchestration-script");
    expect([...STUDIO_SCRIPT_RUN_STATUSES]).toEqual(["running", "done", "failed", "refused"]);
    expect([...STUDIO_SCRIPT_RUN_EVENT_KINDS]).toEqual(["script.approval", "script.receipt"]);
    expect(parseStudioScriptRunRecord(record())).toMatchObject({ ok: true, value: record() });
    expect(parseStudioScriptRunRecord(record({ script: "console.log(1)" }))).toMatchObject({
      ok: false,
      field: expect.stringContaining("script"),
      message: expect.any(String),
    });
    expect(parseStudioScriptRunRecord(record({ status: "paused" }))).toMatchObject({
      ok: false,
      field: expect.stringContaining("status"),
    });
    expect(parseStudioScriptRunEvent(approval())).toMatchObject({ ok: true, value: approval() });
    expect(parseStudioScriptRunEvent(receipt())).toMatchObject({ ok: true, value: receipt() });
    expect(parseStudioScriptRunEvent(receipt({ logs: ["x"] }))).toMatchObject({
      ok: false,
      field: expect.stringContaining("logs"),
    });
    expect(parseStudioScriptRunEvent(approval({ decision: "maybe" }))).toMatchObject({
      ok: false,
      field: expect.stringContaining("decision"),
    });
  });

  it("registers the five operations as Studio routes", () => {
    const ids = STUDIO_ROUTES.map((route) => route.operationId);
    for (const id of [
      "recordScriptRun",
      "appendScriptRunEvent",
      "listScriptRuns",
      "getScriptRun",
      "listScriptRunEvents",
    ])
      expect(ids, id).toContain(id);
  });
});

describe("orchestration-script runs over HTTP", () => {
  it("records a run and both events, lists and reads them back with the exact fields, across a reopen", async () => {
    const f = await serve();
    const put = await f.call("PUT", `${ROOT}/${RUN_ID}`, record());
    expect(put.status).toBe(200);
    const created = (await put.json()) as Record<string, unknown>;
    expect(Object.keys(created).sort()).toEqual([
      "createdAt",
      "endedAt",
      "kind",
      "runId",
      "sessionId",
      "startedAt",
      "status",
      "threadId",
      "title",
      "updatedAt",
    ]);
    expect(created).toMatchObject({
      runId: RUN_ID,
      kind: "orchestration-script",
      threadId: null,
      sessionId: "session-1",
      status: "running",
      startedAt: "2026-11-29T10:00:00.000Z",
      endedAt: null,
      title: "fan out the review lanes",
    });
    expect(created.createdAt).toMatch(ISO);
    expect(created.updatedAt).toMatch(ISO);

    const first = await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval());
    expect(first.status).toBe(201);
    const approvalView = (await first.json()) as Record<string, unknown>;
    expect(approvalView).toMatchObject({ ...approval(), seq: expect.any(Number) });
    expect(approvalView.recordedAt).toMatch(ISO);
    const second = await f.call("POST", `${ROOT}/${RUN_ID}/events`, receipt());
    expect(second.status).toBe(201);
    const receiptView = (await second.json()) as Record<string, unknown>;
    expect(receiptView).toMatchObject({ ...receipt(), seq: expect.any(Number) });
    expect(receiptView.seq as number).toBeGreaterThan(approvalView.seq as number);
    expect(Object.keys(receiptView).sort()).toEqual([
      "attempt",
      "backend",
      "image",
      "kind",
      "lanes",
      "network",
      "probe",
      "reason",
      "recordedAt",
      "seq",
      "status",
    ]);

    const settle = await f.call(
      "PUT",
      `${ROOT}/${RUN_ID}`,
      record({
        status: "done",
        endedAt: "2026-11-29T10:00:09.000Z",
        startedAt: "2026-11-29T10:00:05.000Z",
      }),
    );
    expect(settle.status).toBe(200);
    const settled = (await settle.json()) as Record<string, unknown>;
    // The first startedAt is kept; createdAt does not move.
    expect(settled).toMatchObject({
      runId: RUN_ID,
      status: "done",
      startedAt: "2026-11-29T10:00:00.000Z",
      endedAt: "2026-11-29T10:00:09.000Z",
      createdAt: created.createdAt,
    });

    const check = async (g: { call: typeof f.call }) => {
      const list = await g.call("GET", ROOT);
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ runs: [settled], total: 1, nextOffset: null });
      const detail = await g.call("GET", `${ROOT}/${RUN_ID}`);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toEqual({ ...settled, events: [approvalView, receiptView] });
      const events = await g.call("GET", `${ROOT}/${RUN_ID}/events`);
      expect(events.status).toBe(200);
      expect(await events.json()).toEqual({ events: [approvalView, receiptView] });
    };
    await check(f);
    await f.close();
    const reopened = await f.reopen();
    await check(reopened);
  }, 30_000);

  it("the StudioClient methods drive the same five operations", async () => {
    const f = await serve();
    const run = await f.api.recordScriptRun(RUN_ID, record() as never);
    expect(run).toMatchObject({ runId: RUN_ID, status: "running" });
    const event = await f.api.appendScriptRunEvent(RUN_ID, approval() as never);
    expect(event).toMatchObject({ kind: "script.approval", seq: expect.any(Number) });
    expect(await f.api.listScriptRuns({ sessionId: "session-1", limit: 10 })).toMatchObject({
      runs: [{ runId: RUN_ID }],
      total: 1,
      nextOffset: null,
    });
    expect(await f.api.listScriptRuns({ sessionId: "session-other" })).toMatchObject({
      runs: [],
      total: 0,
    });
    expect(await f.api.getScriptRun(RUN_ID)).toMatchObject({ runId: RUN_ID, events: [event] });
    expect(await f.api.listScriptRunEvents(RUN_ID)).toEqual({ events: [event] });
  }, 30_000);

  it("lists newest startedAt first, pages with limit and offset and filters by sessionId", async () => {
    const f = await serve();
    expect(
      (await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ startedAt: "2026-11-29T09:00:00.000Z" })))
        .status,
    ).toBe(200);
    expect(
      (
        await f.call(
          "PUT",
          `${ROOT}/${OTHER_ID}`,
          record({ startedAt: "2026-11-29T11:00:00.000Z", sessionId: "session-2" }),
        )
      ).status,
    ).toBe(200);
    const ids = async (query: string) => {
      const body = (await (await f.call("GET", `${ROOT}${query}`)).json()) as {
        runs: Array<{ runId: string }>;
        total: number;
        nextOffset: number | null;
      };
      return {
        ids: body.runs.map((run) => run.runId),
        total: body.total,
        nextOffset: body.nextOffset,
      };
    };
    expect(await ids("")).toEqual({ ids: [OTHER_ID, RUN_ID], total: 2, nextOffset: null });
    expect(await ids("?limit=1")).toEqual({ ids: [OTHER_ID], total: 2, nextOffset: 1 });
    expect(await ids("?limit=1&offset=1")).toEqual({ ids: [RUN_ID], total: 2, nextOffset: null });
    expect(await ids("?sessionId=session-2")).toEqual({
      ids: [OTHER_ID],
      total: 1,
      nextOffset: null,
    });
    for (const query of ["?limit=0", "?limit=201", "?limit=x", "?offset=-1"])
      await refusal(await f.call("GET", `${ROOT}${query}`), 400, "invalid_request");
  }, 30_000);

  it("refuses a bad runId, an unknown key and a bad enum with 400 invalid_request naming the field, and stores nothing", async () => {
    const f = await serve();
    for (const bad of [
      "run-1",
      "osr-ABCDEFGHIJKLMNOP",
      "osr-abcdefghijklmno",
      "osr-abcdefghijklmnop0",
      "osr-abcdefghijklmn18",
    ]) {
      await refusal(
        await f.call("PUT", `${ROOT}/${bad}`, record()),
        400,
        "invalid_request",
        "runId",
      );
      await refusal(
        await f.call("POST", `${ROOT}/${bad}/events`, approval()),
        400,
        "invalid_request",
        "runId",
      );
    }
    await refusal(
      await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ script: "await agent('x')" })),
      400,
      "invalid_request",
      /script/,
    );
    await refusal(
      await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ args: { a: 1 } })),
      400,
      "invalid_request",
      /args/,
    );
    await refusal(
      await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ status: "paused" })),
      400,
      "invalid_request",
      /status/,
    );
    await refusal(
      await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ kind: "workflow" })),
      400,
      "invalid_request",
      /kind/,
    );
    await refusal(
      await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ title: "" })),
      400,
      "invalid_request",
      /title/,
    );
    await refusal(
      await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ title: "x".repeat(121) })),
      400,
      "invalid_request",
      /title/,
    );
    await refusal(
      await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ title: "two\nlines" })),
      400,
      "invalid_request",
      /title/,
    );
    await refusal(
      await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ startedAt: "yesterday" })),
      400,
      "invalid_request",
      /startedAt/,
    );
    await refusal(
      await f.call("PUT", `${ROOT}/${RUN_ID}`, record({ status: "done", endedAt: null })),
      400,
      "invalid_request",
      /endedAt/,
    );
    expect(await (await f.call("GET", ROOT)).json()).toEqual({
      runs: [],
      total: 0,
      nextOffset: null,
    });

    expect((await f.call("PUT", `${ROOT}/${RUN_ID}`, record())).status).toBe(200);
    await refusal(
      await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval({ output: "secret" })),
      400,
      "invalid_request",
      /output/,
    );
    await refusal(
      await f.call("POST", `${ROOT}/${RUN_ID}/events`, receipt({ logs: ["line"] })),
      400,
      "invalid_request",
      /logs/,
    );
    await refusal(
      await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval({ decision: "maybe" })),
      400,
      "invalid_request",
      /decision/,
    );
    await refusal(
      await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval({ approver: "robot" })),
      400,
      "invalid_request",
      /approver/,
    );
    await refusal(
      await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval({ scriptSha256: "abc" })),
      400,
      "invalid_request",
      /scriptSha256/,
    );
    await refusal(
      await f.call("POST", `${ROOT}/${RUN_ID}/events`, receipt({ network: "host" })),
      400,
      "invalid_request",
      /network/,
    );
    await refusal(
      await f.call("POST", `${ROOT}/${RUN_ID}/events`, receipt({ reason: "Not A Code" })),
      400,
      "invalid_request",
      /reason/,
    );
    await refusal(
      await f.call(
        "POST",
        `${ROOT}/${RUN_ID}/events`,
        receipt({ lanes: { done: 1, failed: 0, extra: 2 } }),
      ),
      400,
      "invalid_request",
      /extra|lanes/,
    );
    await refusal(
      await f.call("POST", `${ROOT}/${RUN_ID}/events`, { kind: "script.output", text: "x" }),
      400,
      "invalid_request",
      /kind/,
    );
    expect(await (await f.call("GET", `${ROOT}/${RUN_ID}/events`)).json()).toEqual({ events: [] });
  }, 30_000);

  it("answers 404 not_found for the events and detail of a run that was not recorded", async () => {
    const f = await serve();
    // Another run is recorded, so the routes exist and the 404 is about this run.
    expect((await f.call("PUT", `${ROOT}/${OTHER_ID}`, record())).status).toBe(200);
    expect((await f.call("GET", `${ROOT}/${OTHER_ID}/events`)).status).toBe(200);
    await refusal(await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval()), 404, "not_found");
    await refusal(await f.call("GET", `${ROOT}/${RUN_ID}/events`), 404, "not_found");
    await refusal(await f.call("GET", `${ROOT}/${RUN_ID}`), 404, "not_found");
  }, 30_000);

  it("answers 409 conflict when a terminal run is put back to running, and keeps the stored run", async () => {
    const f = await serve();
    for (const status of ["done", "failed", "refused"] as const) {
      const id = { done: RUN_ID, failed: OTHER_ID, refused: "osr-zzzzzzzzzzzzzzzz" }[status];
      expect((await f.call("PUT", `${ROOT}/${id}`, record())).status).toBe(200);
      expect(
        (
          await f.call(
            "PUT",
            `${ROOT}/${id}`,
            record({ status, endedAt: "2026-11-29T10:01:00.000Z" }),
          )
        ).status,
      ).toBe(200);
      await refusal(await f.call("PUT", `${ROOT}/${id}`, record()), 409, undefined);
      expect(await (await f.call("GET", `${ROOT}/${id}`)).json()).toMatchObject({
        status,
        endedAt: "2026-11-29T10:01:00.000Z",
      });
    }
  }, 30_000);

  it("refuses the 65th event on one run with 409", async () => {
    const f = await serve();
    expect((await f.call("PUT", `${ROOT}/${RUN_ID}`, record())).status).toBe(200);
    for (let index = 0; index < 64; index += 1)
      expect((await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval())).status).toBe(201);
    await refusal(await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval()), 409, undefined);
    expect(
      ((await (await f.call("GET", `${ROOT}/${RUN_ID}/events`)).json()) as { events: unknown[] })
        .events,
    ).toHaveLength(64);
  }, 60_000);

  it("answers 401 on every operation without the token", async () => {
    const f = await serve();
    expect((await f.call("PUT", `${ROOT}/${RUN_ID}`, record())).status).toBe(200);
    const operations: Array<[string, string, unknown?]> = [
      ["PUT", `${ROOT}/${OTHER_ID}`, record()],
      ["POST", `${ROOT}/${RUN_ID}/events`, approval()],
      ["GET", ROOT],
      ["GET", `${ROOT}/${RUN_ID}`],
      ["GET", `${ROOT}/${RUN_ID}/events`],
    ];
    for (const [method, route, body] of operations)
      await refusal(await f.bare(method, route, body), 401, "unauthorized");
    const listed = (await (await f.call("GET", ROOT)).json()) as { runs: Array<{ runId: string }> };
    expect(listed.runs.map((run) => run.runId)).toEqual([RUN_ID]);
    expect(await (await f.call("GET", `${ROOT}/${RUN_ID}/events`)).json()).toEqual({ events: [] });
  }, 30_000);

  it("keeps script runs out of the workflow run list and leaves workflow runs as they were", async () => {
    const f = await serve();
    const workflow = await f.api.run({ entry: "router", input: { question: "Which lane?" } });
    const before = (await (await f.call("GET", "/studio/v1/runs")).json()) as {
      runs: Array<{ id: string }>;
    };
    expect(before.runs.map((run) => run.id)).toEqual([workflow.id]);
    expect((await f.call("PUT", `${ROOT}/${RUN_ID}`, record())).status).toBe(200);
    expect((await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval())).status).toBe(201);
    const after = (await (await f.call("GET", "/studio/v1/runs")).json()) as {
      runs: Array<{ id: string }>;
    };
    expect(after).toEqual(before);
    await refusal(await f.call("GET", `/studio/v1/runs/${RUN_ID}`), 404, "not_found");
    expect((await f.call("GET", `/studio/v1/runs/${encodeURIComponent(workflow.id)}`)).status).toBe(
      200,
    );
    expect(f.store.sqlite.prepare("SELECT id FROM studio_runs WHERE id = ?").all(RUN_ID)).toEqual(
      [],
    );
    // A workflow run id is not a script run.
    await refusal(
      await f.call("GET", `${ROOT}/${encodeURIComponent(workflow.id)}`),
      400,
      "invalid_request",
      "runId",
    );
  }, 30_000);
});
