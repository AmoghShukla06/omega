// @vitest-environment jsdom
// round 7 (grade r3): the run record's capture sentence says what --content-lane=off changes and what it does
// not, and the chain line, its disclosure and the entries come first in the drawer, before the evaluations, the
// feedback and the run's notifications. Deterministic fixtures only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";
import { LIMIT_CAPTURE } from "./receipt-content.js";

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

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); f.session.connection.info = undefined; });

async function render(shown: readonly StudioListedReceipt[]) {
  f.session.connection.info = { capabilities: ["receipts", "call-try"] };
  f.list.mockReset().mockResolvedValue({ receipts: shown, total: shown.length });
  f.verify.mockReset().mockResolvedValue({ ok: true, length: shown.length, segments: 1, breaks: [], break: null, checkedAt: "x" });
  await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="refund-desk" runId="run_1"
    threadId="thread_1" run={undefined} focus={undefined} />));
}

/** The drawer body's testids in document order, among those this test cares about. */
const order = () => [...host.querySelectorAll<HTMLElement>("[data-testid]")].map((node) => node.dataset.testid!)
  .filter((id) => ["chain-status", "chain-content", "receipts", "panel-gateway", "panel-evaluations", "panel-score", "panel-feedback", "panel-notifications"].includes(id));

describe("r7: the run record", () => {
  it("R7-CAPTURE-SENTENCE says what --content-lane=off keeps out of new receipts, that omega serve has no capture-off option, and what changing modes leaves", async () => {
    expect(LIMIT_CAPTURE).toBe("To keep instruction text and edited values out of new receipts, restart omega dev with --content-lane=off. " +
      "omega serve has no capture-off option. Changing modes does not erase existing receipts, and run outputs can still contain those values.");
    await render([receipt(1), receipt(2, {
      action: "interrupt.resolve", operationId: "resolveInterrupt", summary: "Declined refund with an instruction", interruptId: "run_1:tool:refund",
      detail: { kind: "tool", key: "refund", reason: null, answer: null, checkpointId: "cp", decision: "respond", response: "Call them first.", deliveredAs: "tool_result" }
    })]);
    const lines = [...host.querySelectorAll<HTMLElement>('[data-testid="chain-content"] p')].map((p) => p.textContent);
    expect(lines).toContain(LIMIT_CAPTURE);
  });

  it("R7-RECEIPTS-FIRST puts the chain line, its disclosure and the entries before the evaluations, feedback and notifications", async () => {
    await render([receipt(1), receipt(2, {
      action: "interrupt.resolve", operationId: "resolveInterrupt", summary: "Approved refund with edited arguments", interruptId: "run_1:tool:refund",
      detail: { kind: "tool", key: "refund", reason: null, answer: null, checkpointId: "cp", decision: "approve", edits: { amount: 25 } }
    })]);
    expect(order()).toEqual([
      "chain-status", "chain-content", "receipts", "panel-gateway", "panel-evaluations", "panel-score", "panel-feedback", "panel-notifications"
    ]);
  });
});
