// Orchestration-script runs recorded as Studio runs: the protocol's names and its two body validators.
// The validators are shared by the Studio server and its callers. They refuse any key the contract does not name, so
// script bytes, args and output cannot ride along in a run record or an event, and they name the field they refuse.
import { describe, expect, it } from "vitest";
import {
  parseStudioScriptRunEvent,
  parseStudioScriptRunRecord,
  STUDIO_SCRIPT_RUN_EVENT_KINDS,
  STUDIO_SCRIPT_RUN_KIND,
  STUDIO_SCRIPT_RUN_STATUSES,
} from "./index.js";

type Parsed = { ok: true; value: unknown } | { ok: false; field: string; message: string };
const record = (value: unknown) =>
  (parseStudioScriptRunRecord as (value: unknown) => Parsed)(value);
const event = (value: unknown) => (parseStudioScriptRunEvent as (value: unknown) => Parsed)(value);

const SHA = "a".repeat(64);
const runningRecord = {
  kind: "orchestration-script",
  threadId: null,
  sessionId: "session-1",
  status: "running",
  startedAt: "2026-11-29T10:00:00.000Z",
  title: "Fan out the review lanes",
};
const doneRecord = { ...runningRecord, status: "done", endedAt: "2026-11-29T10:00:05.000Z" };
const operatorApproval = {
  kind: "script.approval",
  approver: "operator",
  decision: "approved",
  at: "2026-11-29T10:00:00.000Z",
  scriptSha256: SHA,
  bytes: 412,
  lines: 17,
  choice: "once",
};
const autoApproval = {
  kind: "script.approval",
  approver: "auto",
  decision: "approved",
  at: "2026-11-29T10:00:00.000Z",
  scriptSha256: SHA,
  bytes: 0,
  lines: 0,
};
const dockerReceipt = {
  kind: "script.receipt",
  backend: "docker",
  image: `docker.io/library/node@sha256:${"b".repeat(64)}`,
  network: "none",
  probe: "ok",
  attempt: 1,
  status: "done",
  reason: null,
  lanes: { done: 3, failed: 0 },
};
const refusedReceipt = {
  kind: "script.receipt",
  backend: null,
  image: null,
  network: "none",
  probe: "not_run",
  attempt: 0,
  status: "refused",
  reason: "network_disabled",
  lanes: { done: 0, failed: 0 },
};

const refused = (parsed: Parsed, field: string | RegExp) => {
  expect(parsed.ok).toBe(false);
  if (parsed.ok) return;
  if (typeof field === "string") expect(parsed.field).toBe(field);
  else expect(parsed.field).toMatch(field);
  expect(typeof parsed.message).toBe("string");
  expect(parsed.message.length).toBeGreaterThan(0);
};

describe("orchestration-script run names", () => {
  it("exports the run kind, the run statuses and the event kinds with their exact values", () => {
    expect(STUDIO_SCRIPT_RUN_KIND).toBe("orchestration-script");
    expect([...STUDIO_SCRIPT_RUN_STATUSES]).toEqual(["running", "done", "failed", "refused"]);
    expect([...STUDIO_SCRIPT_RUN_EVENT_KINDS]).toEqual(["script.approval", "script.receipt"]);
  });

  it("exports a record validator and an event validator", () => {
    expect(typeof parseStudioScriptRunRecord).toBe("function");
    expect(typeof parseStudioScriptRunEvent).toBe("function");
  });
});

describe("parseStudioScriptRunRecord", () => {
  it("accepts the contract's running and terminal records and returns the value", () => {
    for (const body of [
      runningRecord,
      {
        kind: "orchestration-script",
        status: "running",
        startedAt: "2026-11-29T10:00:00.000Z",
        title: "Orchestration script",
      },
      { ...runningRecord, endedAt: null, threadId: "thread-1" },
      doneRecord,
      { ...doneRecord, status: "failed" },
      { ...runningRecord, status: "refused", endedAt: runningRecord.startedAt },
    ]) {
      const parsed = record(body);
      expect(parsed, JSON.stringify(body)).toEqual({ ok: true, value: body });
    }
  });

  it.each(["script", "args", "output", "env", "token", "result"])(
    "refuses an unknown %s key and names it",
    (key) => {
      refused(record({ ...runningRecord, [key]: "console.log(1)" }), key);
    },
  );

  it("refuses a body that is not an object", () => {
    for (const body of [null, "run", 1, [runningRecord]]) expect(record(body).ok).toBe(false);
  });

  it.each([
    ["kind", { kind: "run" }],
    ["kind", { kind: undefined }],
    ["status", { status: "paused" }],
    ["status", { status: "succeeded" }],
    ["startedAt", { startedAt: "yesterday" }],
    ["startedAt", { startedAt: undefined }],
    ["title", { title: "" }],
    ["title", { title: "x".repeat(121) }],
    ["title", { title: "first line\nsecond line" }],
    ["title", { title: 7 }],
    ["threadId", { threadId: "t".repeat(201) }],
    ["sessionId", { sessionId: "s".repeat(201) }],
    ["sessionId", { sessionId: 12 }],
    ["endedAt", { endedAt: "later" }],
  ])("refuses a bad %s (%j)", (field, patch) => {
    refused(record({ ...runningRecord, ...patch }), field);
  });

  it("accepts a 120-character title and 200-character thread and session ids", () => {
    expect(
      record({
        ...runningRecord,
        title: "x".repeat(120),
        threadId: "t".repeat(200),
        sessionId: "s".repeat(200),
      }).ok,
    ).toBe(true);
  });

  it("requires endedAt on a terminal status", () => {
    for (const status of ["done", "failed", "refused"]) {
      refused(record({ ...runningRecord, status }), "endedAt");
      refused(record({ ...runningRecord, status, endedAt: null }), "endedAt");
    }
  });
});

describe("parseStudioScriptRunEvent", () => {
  it("accepts the contract's approval and receipt events and returns the value", () => {
    for (const body of [
      operatorApproval,
      autoApproval,
      { ...operatorApproval, decision: "denied" },
      { ...operatorApproval, choice: "session" },
      dockerReceipt,
      refusedReceipt,
      {
        ...dockerReceipt,
        backend: "bwrap",
        image: null,
        probe: "unavailable",
        status: "paused",
        reason: "operator_paused",
      },
      {
        ...dockerReceipt,
        backend: "inline",
        image: null,
        probe: "inline",
        status: "failed",
        reason: "script.error",
        lanes: { done: 1, failed: 2 },
      },
    ]) {
      expect(event(body), JSON.stringify(body)).toEqual({ ok: true, value: body });
    }
  });

  it.each(["script", "output", "args", "logs", "result", "env", "source"])(
    "refuses an approval carrying a %s key and names it",
    (key) => {
      refused(event({ ...operatorApproval, [key]: "secret" }), key);
    },
  );

  it.each(["script", "output", "args", "logs", "result", "stderr"])(
    "refuses a receipt carrying a %s key and names it",
    (key) => {
      refused(event({ ...dockerReceipt, [key]: "secret" }), key);
    },
  );

  it("refuses an extra key inside lanes", () => {
    refused(event({ ...dockerReceipt, lanes: { done: 1, failed: 0, output: "x" } }), /^lanes/);
  });

  it("refuses an unknown event kind and a body that is not an object", () => {
    refused(event({ ...operatorApproval, kind: "script.output" }), "kind");
    refused(event({ ...dockerReceipt, kind: "studio.custom" }), "kind");
    for (const body of [null, "script.approval", 3, [operatorApproval]])
      expect(event(body).ok).toBe(false);
  });

  it.each([
    ["approver", { approver: "bot" }],
    ["decision", { decision: "maybe" }],
    ["at", { at: "soon" }],
    ["at", { at: undefined }],
    ["scriptSha256", { scriptSha256: "A".repeat(64) }],
    ["scriptSha256", { scriptSha256: "a".repeat(63) }],
    ["scriptSha256", { scriptSha256: undefined }],
    ["bytes", { bytes: -1 }],
    ["bytes", { bytes: 1.5 }],
    ["bytes", { bytes: "12" }],
    ["lines", { lines: -1 }],
    ["lines", { lines: 2.5 }],
    ["choice", { choice: "always" }],
  ])("refuses an approval with a bad %s (%j)", (field, patch) => {
    refused(event({ ...operatorApproval, ...patch }), field);
  });

  it.each([
    ["backend", { backend: "b".repeat(33) }],
    ["backend", { backend: 1 }],
    ["image", { image: "i".repeat(301) }],
    ["network", { network: "host" }],
    ["network", { network: undefined }],
    ["probe", { probe: "p".repeat(65) }],
    ["probe", { probe: null }],
    ["attempt", { attempt: -1 }],
    ["attempt", { attempt: 0.5 }],
    ["status", { status: "s".repeat(33) }],
    ["status", { status: null }],
    ["reason", { reason: "Network Disabled" }],
    ["reason", { reason: "r".repeat(65) }],
    ["reason", { reason: "" }],
  ])("refuses a receipt with a bad %s (%j)", (field, patch) => {
    refused(event({ ...dockerReceipt, ...patch }), field);
  });

  it("refuses lanes that are missing or not whole counts", () => {
    refused(event({ ...dockerReceipt, lanes: undefined }), /^lanes/);
    refused(event({ ...dockerReceipt, lanes: { done: -1, failed: 0 } }), /^lanes/);
    refused(event({ ...dockerReceipt, lanes: { done: 1 } }), /^lanes/);
    refused(event({ ...dockerReceipt, lanes: { done: 1, failed: 0.5 } }), /^lanes/);
  });
});
