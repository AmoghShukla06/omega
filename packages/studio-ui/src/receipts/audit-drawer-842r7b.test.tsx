// @vitest-environment jsdom
// round 7b (walk): the run record says who decided with the words chat and Timing use ("the access token", "you"),
// reads capture mode from the server's content-lane-off capability (not from Try this call), and words a withheld value as
// chat does ("(content capture off)"), with the off paragraph naming what each surface shows. Deterministic fixtures only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";
import { CAPTURE_OFF } from "./receipt-content.js";

const f = vi.hoisted(() => ({
  list: vi.fn(async (_filter: unknown): Promise<unknown> => ({ receipts: [], total: 0 })),
  verify: vi.fn(async (): Promise<unknown> => ({ ok: true, length: 0 })),
  session: {
    connection: { call: (read: (api: unknown) => unknown) => read({}), subscribeIdentity: () => () => undefined, info: undefined as unknown },
    epoch: 1, gate: { kind: "ready" }
  }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => f.session }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => <section data-testid="panel-gateway" /> }));
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => <section data-testid="panel-evaluations" /> }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => <section data-testid="panel-score" /> }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => <section data-testid="panel-feedback" /> }));
vi.mock("./RunEventsPanel.js", () => ({ RunEventsPanel: () => <section data-testid="panel-notifications" /> }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: (_api: unknown, filter: unknown) => f.list(filter), verifyReceipts: () => f.verify()
}));

const receipt = (seq: number, fields: Record<string, unknown> = {}): StudioListedReceipt => ({
  id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: "2026-11-28T09:00:00Z", actor: "token",
  action: "run.start", operationId: "startRun", summary: "Started a turn", runId: "run_1", threadId: "thread_1", interruptId: null,
  detail: {}, previousHash: null, hash: `sha256:${String(seq).padStart(64, "0")}`, ...fields
}) as unknown as StudioListedReceipt;
const decision = (seq: number, detail: Record<string, unknown>, actor = "token") => receipt(seq, {
  action: "interrupt.resolve", operationId: "resolveInterrupt", summary: "Decided refund", interruptId: "run_1:tool:refund", actor,
  detail: { kind: "tool", key: "refund", reason: null, answer: null, checkpointId: "cp", ...detail }
});

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); f.session.connection.info = undefined; });

async function render(shown: readonly StudioListedReceipt[], capabilities: readonly string[]) {
  f.session.connection.info = { capabilities };
  f.list.mockReset().mockResolvedValue({ receipts: shown, total: shown.length });
  f.verify.mockReset().mockResolvedValue({ ok: true, length: shown.length, segments: 1, breaks: [], break: null, checkedAt: "x" });
  await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="refund-desk" runId="run_1"
    threadId="thread_1" run={undefined} focus={undefined} />));
}
const who = () => [...host.querySelectorAll(".receipt-who")].map((node) => node.textContent ?? "");
const lines = () => [...host.querySelectorAll('[data-testid="chain-content"] p')].map((node) => node.textContent);

describe("r7b: one actor wording in the run record", () => {
  it("says the access token, you, a schedule and a signed-in user's id, as chat and Timing do", async () => {
    await render([receipt(1, { actor: "token" }), receipt(2, { actor: "local" }), receipt(3, { actor: "cron" }), receipt(4, { actor: "user:ada" })], ["receipts"]);
    const said = who();
    expect(said.some((line) => line.startsWith("the access token · "))).toBe(true);
    expect(said.some((line) => /^you · /i.test(line))).toBe(true);
    expect(said.some((line) => line.startsWith("a schedule · "))).toBe(true);
    expect(said.some((line) => line.startsWith("ada · "))).toBe(true);
    expect(said.some((line) => /^(token|local|cron) · /.test(line))).toBe(false);
  });
});

describe("r7b: capture mode comes from the content-lane-off capability", () => {
  const recorded = () => [decision(1, { decision: "respond", response: "Offer a voucher instead.", deliveredAs: "tool_result" })];

  it("a server with local capture and no run store (no Try this call) says capture is on", async () => {
    await render(recorded(), ["receipts"]);
    expect(lines()[0]).toMatch(/^Local content capture is on\./);
  });

  it("a server that says content-lane-off does not say capture is on, even beside call-try", async () => {
    await render(recorded(), ["receipts", "call-try", "content-lane-off"]);
    expect(lines()[0]).toMatch(/^Local content capture was on when these entries were written\./);
  });
});

describe("r7b: capture-off wording matches chat", () => {
  it("entries say (content capture off), the chat label's phrase", async () => {
    await render([
      decision(1, { decision: "respond", response: "reviewer note withheld", responseWithheld: true, deliveredAs: "tool_result" }),
      decision(2, { decision: "approve", edits: { amount: "reviewer note withheld" }, editsWithheld: true })
    ], ["receipts", "content-lane-off"]);
    expect(host.querySelector('[data-testid="receipt-instruction"]')?.textContent).toBe("Instruction withheld (content capture off): the entry records that one was sent.");
    expect(host.querySelector('[data-testid="receipt-edits"]')?.textContent).toBe("Edited arguments — amount: Edited value withheld (content capture off).");
    expect(host.textContent).not.toContain("content capture is off");
  });

  it("the off paragraph names what each surface shows", () => {
    expect(CAPTURE_OFF).toContain("“Instruction withheld (content capture off)”");
    expect(CAPTURE_OFF).toContain("“Edited value withheld (content capture off)”");
    expect(CAPTURE_OFF).toContain("“INSTRUCTION SENT — TEXT WITHHELD IN THIS VIEW (content capture off)”");
    expect(CAPTURE_OFF).not.toContain("Value withheld in this view");
    expect(CAPTURE_OFF).toContain("“reviewer note withheld” is the placeholder for reviewer instruction text: Studio shows it for " +
      "recognized copies in displayed run and step outputs, recorded events, and traces");
    expect(CAPTURE_OFF).not.toContain("(shown as");
    for (const word of [" now ", " never ", " until ", " yet ", " always ", "hosted", "unchanged", "remains", "no longer"]) expect(CAPTURE_OFF).not.toContain(word);
  });
});
