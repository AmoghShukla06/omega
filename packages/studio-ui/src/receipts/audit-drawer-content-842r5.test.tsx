// @vitest-environment jsdom
// round 5 (B): the run record says what its verified entries hold. A decision entry that records the reviewer's
// instruction or the edited arguments shows them, and the line under "Chain verified" says they are recorded; an entry
// written with content capture off says they are withheld. Deterministic fixtures only (the round-4 walk's two receipts).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";

const f = vi.hoisted(() => ({
  list: vi.fn(async (_filter: unknown): Promise<unknown> => ({ receipts: [], total: 0 })),
  verify: vi.fn(async (): Promise<unknown> => ({ ok: true, length: 0 })),
  session: {
    connection: { call: (read: (api: unknown) => unknown) => read({}), subscribeIdentity: () => () => undefined },
    epoch: 1, gate: { kind: "ready" }
  }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => f.session }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => null }));
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => null }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => null }));
vi.mock("./RunEventsPanel.js", () => ({ RunEventsPanel: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: (_api: unknown, filter: unknown) => f.list(filter), verifyReceipts: () => f.verify()
}));

const INSTRUCTION = "Do not pay this refund; tell the customer a manager calls them back by Friday (walk-instruction-7f3a).";
function decision(seq: number, summary: string, detail: Record<string, unknown>): StudioListedReceipt {
  return {
    id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: "2026-11-27T22:13:00Z", actor: "token",
    action: "interrupt.resolve", operationId: "resolveInterrupt", summary, runId: "run_1", threadId: "thread_1",
    interruptId: `run_1:tool:refund-${seq}`, detail: { kind: "tool", key: `refund-${seq}`, reason: null, answer: null, checkpointId: "cp", ...detail },
    previousHash: null, hash: `sha256:${String(seq).repeat(64).slice(0, 64)}`
  } as unknown as StudioListedReceipt;
}
const respondedRecorded = decision(2, "Declined issue_refund with an instruction", { decision: "respond", response: INSTRUCTION, deliveredAs: "tool_result" });
const editedRecorded = decision(1, "Approved issue_refund with edited arguments", { decision: "approve", edits: { order: "A-1042", amount: 25 } });
const respondedWithheld = decision(3, "Declined issue_refund with an instruction", { decision: "respond", deliveredAs: "tool_result" });

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render(receipts: readonly StudioListedReceipt[]) {
  f.list.mockReset().mockResolvedValue({ receipts, total: receipts.length });
  f.verify.mockReset().mockResolvedValue({ ok: true, length: 13, segments: 1, breaks: [] });
  await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="refund-desk" runId="run_1"
    threadId="thread_1" run={undefined} focus={undefined} />));
}
const one = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("B: the run record discloses what its verified entries hold", () => {
  it("says the reviewer's instruction and the edited arguments are recorded, and shows them on their entries", async () => {
    await render([respondedRecorded, editedRecorded]);
    expect(one("chain-status")?.textContent).toContain("Chain verified · 13 entries");
    const content = one("chain-content")?.textContent ?? "";
    expect(content).toContain("This record stores reviewer instructions and edited arguments, and the chain check verifies them as stored.");
    expect(content).not.toContain("withheld");
    const rows = [...host.querySelectorAll<HTMLElement>('[data-testid="receipt"]')];
    expect(rows[0]!.querySelector('[data-testid="receipt-instruction"]')?.textContent).toContain(INSTRUCTION);
    expect(rows[1]!.querySelector('[data-testid="receipt-edits"]')?.textContent).toContain('"amount":25');
  });

  it("says an instruction is withheld when its entry is shown with content capture off", async () => {
    await render([respondedWithheld]);
    expect(one("chain-content")).toBeNull();
    expect(one("capture-off-lead")?.textContent).toContain("this view hides reviewer instructions");
    expect(one("capture-off-why")?.textContent).toContain("With content capture off, each entry shows the decision");
    expect(host.querySelector('[data-testid="receipt-instruction"]')?.textContent).toContain("Instruction withheld");
  });

  it("reads the content lane's mask as a withheld instruction, not as its words", async () => {
    await render([decision(5, "Declined issue_refund with an instruction", { decision: "respond", response: "reviewer note withheld", deliveredAs: "tool_result" })]);
    expect(one("capture-off-why")?.textContent).toContain("With content capture off, each entry shows the decision");
    expect(host.querySelector('[data-testid="receipt-instruction"]')?.textContent).toContain("Instruction withheld");
  });

  it("says nothing of instructions or edits when no entry is a decision that carries them", async () => {
    await render([decision(4, "Approved issue_refund", { decision: "approve" })]);
    expect(one("chain-content")).toBeNull();
  });
});
