// @vitest-environment jsdom
// round 6 (copy-mask lane): the run record's disclosure says only what holds. It names what the shown entries
// store (instructions, edited arguments, or both); the way to stop capture names omega dev's option and says omega serve
// has none; the trace file removal is qualified to the local SQLite run store; with capture off it says the entries are
// shown masked (an entry sealed under local capture still holds its values), that recognized instruction text is masked
// in output views while edited values can still appear, and a withheld edit names the arguments it kept. Fixtures only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";
import { CAPTURE_OFF, LIMIT_CAPTURE, RECORDED_ALREADY, contentLines } from "./receipt-content.js";

const f = vi.hoisted(() => ({
  list: vi.fn(async (_filter: unknown): Promise<unknown> => ({ receipts: [], total: 0 })),
  verify: vi.fn(async (): Promise<unknown> => ({ ok: true, length: 0 })),
  session: {
    connection: { call: (read: (api: unknown) => unknown) => read({}), subscribeIdentity: () => () => undefined, info: undefined as unknown },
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

let seq = 0;
const decision = (detail: Record<string, unknown>, summary = "Approved refund with edited arguments") => {
  seq += 1;
  return {
    id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: "2026-11-28T09:00:00Z", actor: "local",
    action: "interrupt.resolve", operationId: "resolveInterrupt", summary, runId: "run_1", threadId: "thread_1", interruptId: "run_1:tool:refund",
    detail: { kind: "tool", key: "refund", reason: null, answer: null, checkpointId: "cp", ...detail },
    previousHash: null, hash: `sha256:${String(seq).padStart(64, "0")}`
  } as unknown as StudioListedReceipt;
};
const responded = () => decision({ decision: "respond", response: "Call them back by Friday.", deliveredAs: "tool_result" }, "Declined refund with an instruction");
const edited = () => decision({ decision: "approve", edits: { order: "A-1042", amount: 30 } });

const VIEWS = "the Timing view, your project's own trace file and the Graph's step outputs.";
const LOCAL_BOTH = "Local content capture is on. This record stores reviewer instructions and edited arguments, and the chain check " +
  `verifies them as stored. The trace summary omits instruction text, but detailed traces and model replies can contain it: ${VIEWS}`;
const LOCAL_EDITS = "Local content capture is on. This record stores edited arguments, and the chain check verifies them as stored. " +
  `Detailed traces, tool results and model replies can contain the edited values: ${VIEWS}`;
const LOCAL_INSTRUCTIONS = "Local content capture is on. This record stores reviewer instructions, and the chain check verifies them as " +
  `stored. The trace summary omits instruction text, but detailed traces and model replies can contain it: ${VIEWS}`;

describe("copy-mask: the disclosure names only what holds", () => {
  it("names what the shown entries store: both, edited arguments only, or instructions only", () => {
    expect(contentLines([responded(), edited()], true)[0]).toBe(LOCAL_BOTH);
    expect(contentLines([edited()], true)[0]).toBe(LOCAL_EDITS);
    expect(contentLines([responded()], true)[0]).toBe(LOCAL_INSTRUCTIONS);
  });

  it("names omega dev's option for stopping capture, says omega serve has none, and qualifies the trace file removal", () => {
    expect(LIMIT_CAPTURE).toBe("To keep instruction text and edited values out of new receipts, restart omega dev with --content-lane=off. " +
      "omega serve has no capture-off option. Changing modes does not erase existing receipts, and run outputs can still contain those values.");
    expect(RECORDED_ALREADY).toBe("For an instruction or edited values already recorded: Delete run in Runs (or deleting its conversation, " +
      "for an agent's turns) removes the turn's stored steps, checkpoints and events; on the local SQLite run store, Studio also removes " +
      "its trace file on its next start. The entries in this record stay, because the chain covers them as written, and a trace file " +
      "your project writes itself is yours to remove.");
  });

  it("with capture off, distinguishes instruction delivery from masking in receipts, events and displayed output", () => {
    expect(CAPTURE_OFF).toBe("With content capture off, each entry shows the decision, who made it and when, and the names of any " +
      "edited arguments. An entry reads “Instruction withheld (content capture off)” in place of the instruction text and " +
      "“Edited value withheld (content capture off)” in place of each edited value. In chat, the instruction reads " +
      "“INSTRUCTION SENT — TEXT WITHHELD IN THIS VIEW (content capture off)” and an edited value reads " +
      "“Edited value withheld (content capture off)”, next to the value the call asked for. An entry written with capture off does not store " +
      "them; one sealed while local capture was on still holds them in the stored record. The model or workflow still receives " +
      "the instruction. “reviewer note withheld” is the placeholder for reviewer instruction text: Studio shows it for " +
      "recognized copies in displayed run and step outputs, recorded events, and traces, and the API returns it in place of " +
      "withheld instructions. Tool results, model replies and run outputs can still contain edited values, " +
      "because the run used them. The run's own saved state keeps what the run used, so Continue and later decisions work.");
    expect(CAPTURE_OFF).not.toContain("written with content capture off");
  });
});

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); f.session.connection.info = undefined; });

describe("copy-mask: a withheld edit names its arguments", () => {
  it("shows the names the masked entry keeps", async () => {
    const receipts = [decision({ decision: "approve", edits: { amount: "reviewer note withheld" }, editsWithheld: true })];
    f.session.connection.info = { capabilities: ["receipts", "content-lane-off"] };
    f.list.mockReset().mockResolvedValue({ receipts, total: 1 });
    f.verify.mockReset().mockResolvedValue({ ok: true, length: 1, segments: 1, breaks: [], break: null, checkedAt: "x" });
    await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="refund-desk" runId="run_1"
      threadId="thread_1" run={undefined} focus={undefined} />));
    expect(host.querySelector('[data-testid="receipt-edits"]')?.textContent)
      .toBe("Edited arguments — amount: Edited value withheld (content capture off).");
  });
});
