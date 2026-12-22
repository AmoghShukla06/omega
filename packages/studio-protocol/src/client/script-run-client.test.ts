// StudioClient's orchestration-script run methods: each hits its operation's method and path with the bearer token,
// sends the record or event as the JSON body unchanged, returns the server's answer, and keeps a refusal's status
// and code.
import { describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioClientOptions } from "./client.js";

const RUN_ID = "osr-abcdefghijklmnop";
const BASE = "https://studio.invalid/studio/v1/script-runs";
const record = {
  kind: "orchestration-script",
  threadId: null,
  sessionId: "session-1",
  status: "running",
  startedAt: "2026-11-29T10:00:00.000Z",
  title: "Fan out the review lanes",
};
const run = {
  runId: RUN_ID,
  ...record,
  endedAt: null,
  createdAt: "2026-11-29T10:00:00.100Z",
  updatedAt: "2026-11-29T10:00:00.100Z",
};
const approval = {
  kind: "script.approval",
  approver: "operator",
  decision: "approved",
  at: "2026-11-29T10:00:00.000Z",
  scriptSha256: "a".repeat(64),
  bytes: 412,
  lines: 17,
  choice: "once",
};
const receipt = {
  kind: "script.receipt",
  backend: "docker",
  image: null,
  network: "none",
  probe: "ok",
  attempt: 1,
  status: "done",
  reason: null,
  lanes: { done: 3, failed: 0 },
};
const approvalView = { ...approval, seq: 1, recordedAt: "2026-11-29T10:00:00.200Z" };
const receiptView = { ...receipt, seq: 2, recordedAt: "2026-11-29T10:00:05.200Z" };

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function setup() {
  const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response(run));
  return {
    fetch,
    client: new StudioClient({
      baseUrl: "https://studio.invalid/",
      token: "fixture",
      fetch,
    }) as StudioClient & Record<string, (...args: unknown[]) => Promise<unknown>>,
  };
}
const call = (fetch: ReturnType<typeof setup>["fetch"], index: number) => {
  const [input, init] = fetch.mock.calls[index] ?? [];
  return {
    url: String(input),
    method: String(init?.method ?? "GET").toUpperCase(),
    headers: new Headers(init?.headers),
    body:
      init?.body === undefined || init?.body === null
        ? undefined
        : (JSON.parse(String(init.body)) as unknown),
  };
};

describe("StudioClient orchestration-script runs", () => {
  it("has the five methods", () => {
    const { client } = setup();
    for (const name of [
      "recordScriptRun",
      "appendScriptRunEvent",
      "listScriptRuns",
      "getScriptRun",
      "listScriptRunEvents",
    ]) {
      expect([name, typeof client[name]]).toEqual([name, "function"]);
    }
  });

  it("recordScriptRun PUTs the record to the run's path with the token and returns the stored run", async () => {
    const { client, fetch } = setup();
    expect(await client.recordScriptRun(RUN_ID, record)).toEqual(run);
    expect(fetch).toHaveBeenCalledTimes(1);
    const sent = call(fetch, 0);
    expect([sent.method, sent.url]).toEqual(["PUT", `${BASE}/${RUN_ID}`]);
    expect(sent.headers.get("authorization")).toBe("Bearer fixture");
    expect(sent.body).toEqual(record);
  });

  it("appendScriptRunEvent POSTs each event kind to the run's events path and returns the stored event", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response(approvalView, 201));
    expect(await client.appendScriptRunEvent(RUN_ID, approval)).toEqual(approvalView);
    fetch.mockResolvedValueOnce(response(receiptView, 201));
    expect(await client.appendScriptRunEvent(RUN_ID, receipt)).toEqual(receiptView);
    for (const [index, body] of [
      [0, approval],
      [1, receipt],
    ] as const) {
      const sent = call(fetch, index);
      expect([sent.method, sent.url]).toEqual(["POST", `${BASE}/${RUN_ID}/events`]);
      expect(sent.headers.get("authorization")).toBe("Bearer fixture");
      expect(sent.body).toEqual(body);
    }
  });

  it("listScriptRuns GETs the collection, with limit, offset and sessionId when given", async () => {
    const { client, fetch } = setup();
    const page = { runs: [run], total: 1, nextOffset: null };
    fetch.mockResolvedValueOnce(response(page));
    expect(await client.listScriptRuns()).toEqual(page);
    expect([call(fetch, 0).method, call(fetch, 0).url]).toEqual(["GET", BASE]);
    expect(call(fetch, 0).body).toBeUndefined();
    fetch.mockResolvedValueOnce(response({ runs: [], total: 1, nextOffset: null }));
    await client.listScriptRuns({ limit: 5, offset: 10, sessionId: "session 1/a" });
    const url = new URL(call(fetch, 1).url);
    expect([call(fetch, 1).method, `${url.origin}${url.pathname}`]).toEqual(["GET", BASE]);
    expect([
      url.searchParams.get("limit"),
      url.searchParams.get("offset"),
      url.searchParams.get("sessionId"),
    ]).toEqual(["5", "10", "session 1/a"]);
  });

  it("getScriptRun GETs the run's detail and listScriptRunEvents its events", async () => {
    const { client, fetch } = setup();
    const detail = { ...run, events: [approvalView, receiptView] };
    fetch.mockResolvedValueOnce(response(detail));
    expect(await client.getScriptRun(RUN_ID)).toEqual(detail);
    expect([call(fetch, 0).method, call(fetch, 0).url]).toEqual(["GET", `${BASE}/${RUN_ID}`]);
    const list = { events: [approvalView, receiptView] };
    fetch.mockResolvedValueOnce(response(list));
    expect(await client.listScriptRunEvents(RUN_ID)).toEqual(list);
    expect([call(fetch, 1).method, call(fetch, 1).url]).toEqual([
      "GET",
      `${BASE}/${RUN_ID}/events`,
    ]);
    for (const index of [0, 1])
      expect(call(fetch, index).headers.get("authorization")).toBe("Bearer fixture");
  });

  it.each([
    ["recordScriptRun", 409, "conflict"],
    ["recordScriptRun", 400, "invalid_request"],
    ["appendScriptRunEvent", 404, "not_found"],
    ["appendScriptRunEvent", 409, "conflict"],
    ["getScriptRun", 404, "not_found"],
    ["listScriptRunEvents", 401, "unauthorized"],
  ])("%s keeps a %s %s refusal's status and code", async (method, status, code) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ error: { code, message: "refused" } }, Number(status)));
    const args =
      method === "recordScriptRun"
        ? [RUN_ID, record]
        : method === "appendScriptRunEvent"
          ? [RUN_ID, approval]
          : [RUN_ID];
    await expect(client[method]!(...args)).rejects.toMatchObject({ status, code });
  });
});
