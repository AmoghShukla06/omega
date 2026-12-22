// @vitest-environment jsdom
// round 6 (G1): the run record says plainly what local content capture stores and where else the text can be,
// how to stop capture and what to do about a recorded instruction; with capture off, what its entries keep and leave
// out. "Chain verified · N entries" agrees with what the drawer shows: how many show here and what the others are.
// Deterministic fixtures only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";
import { CAPTURE_OFF, LIMIT_CAPTURE, RECORDED_ALREADY } from "./receipt-content.js";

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

const INSTRUCTION = "Tell the customer a manager calls them back by Friday (g1-842r6).";
let seq = 0;
function entry(fields: Partial<Record<keyof StudioListedReceipt, unknown>>): StudioListedReceipt {
  seq += 1;
  return {
    id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: "2026-11-28T09:00:00Z", actor: "local",
    action: "run.start", operationId: "startRun", summary: "Started a turn", runId: "run_1", threadId: "thread_1", interruptId: null,
    detail: {}, previousHash: null, hash: `sha256:${String(seq).padStart(64, "0")}`, ...fields
  } as unknown as StudioListedReceipt;
}
const decision = (detail: Record<string, unknown>, summary = "Declined refund with an instruction") => entry({
  action: "interrupt.resolve", operationId: "resolveInterrupt", summary, interruptId: "run_1:tool:refund",
  detail: { kind: "tool", key: "refund", reason: null, answer: null, checkpointId: "cp", ...detail }
});

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); f.session.connection.info = undefined; });
async function render(shown: readonly StudioListedReceipt[], options: { length?: number; all?: readonly StudioListedReceipt[] | Error; captureOn?: boolean } = {}) {
  f.session.connection.info = { capabilities: options.captureOn === true ? ["receipts", "call-try"] : ["receipts", "content-lane-off"] };
  f.list.mockReset().mockImplementation(async (filter: unknown) => {
    if (filter !== null && typeof filter === "object" && Object.keys(filter).length > 0) return { receipts: shown, total: options.length ?? shown.length };
    if (options.all instanceof Error) throw options.all;
    return { receipts: options.all ?? shown, total: options.length ?? shown.length };
  });
  f.verify.mockReset().mockResolvedValue({ ok: true, length: options.length ?? shown.length, segments: 1, breaks: [], break: null, checkedAt: "x" });
  await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="refund-desk" runId="run_1"
    threadId="thread_1" run={undefined} focus={undefined} />));
}
const one = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const lines = () => [...host.querySelectorAll<HTMLElement>('[data-testid="chain-content"] p')].map((p) => p.textContent);

const LOCAL_ON = "Local content capture is on. This record stores reviewer instructions and edited arguments, and the chain check " +
  "verifies them as stored. The trace summary omits instruction text, but detailed traces and model replies can contain it: " +
  "the Timing view, your project's own trace file and the Graph's step outputs.";

describe("G1: the run record's content disclosure", () => {
  it("with local capture on, says what it stores, where else the text can be, how to stop it and what to do about a recorded one", async () => {
    await render([
      decision({ decision: "respond", response: INSTRUCTION, deliveredAs: "tool_result" }),
      decision({ decision: "approve", edits: { amount: 30 } }, "Approved refund with edited arguments")
    ], { captureOn: true });
    expect(lines()).toEqual([LOCAL_ON, LIMIT_CAPTURE, RECORDED_ALREADY]);
    expect(LIMIT_CAPTURE).toBe("To keep instruction text and edited values out of new receipts, restart omega dev with --content-lane=off. " +
      "omega serve has no capture-off option. Changing modes does not erase existing receipts, and run outputs can still contain those values.");
    expect(RECORDED_ALREADY).toContain("Delete run in Runs");
    expect(RECORDED_ALREADY).toContain("The entries in this record stay");
  });

  it("without the server's word that capture is on, says capture was on when the entries were written", async () => {
    await render([decision({ decision: "approve", edits: { amount: 30 } }, "Approved refund with edited arguments")]);
    expect(lines()[0]).toBe("Local content capture was on when these entries were written. This record stores edited arguments, and the " +
      "chain check verifies them as stored. Detailed traces, tool results and model replies can contain the edited values: the Timing " +
      "view, your project's own trace file and the Graph's step outputs.");
  });

  it("with capture off, says what the entries keep and leave out, and reads masked edits as withheld", async () => {
    await render([
      decision({ decision: "respond", response: "reviewer note withheld", deliveredAs: "tool_result" }),
      decision({ decision: "approve", edits: { amount: "reviewer note withheld" }, editsWithheld: true }, "Approved refund with edited arguments")
    ]);
    expect(lines()).toEqual([]);
    const why = host.querySelector('[data-testid="capture-off-why"] p')?.textContent;
    expect(why).toBe(CAPTURE_OFF);
    expect(why).toContain("The model or workflow still receives the instruction.");
    expect(why).toContain("Studio shows it for recognized copies in displayed run and step outputs, recorded events, and traces");
    expect(why).toContain("Tool results, model replies and run outputs can still contain edited values");
    expect(host.querySelector('[data-testid="receipt-edits"]')?.textContent).toBe("Edited arguments — amount: Edited value withheld (content capture off).");
    expect(host.querySelector('[data-testid="receipt-edits"]')?.getAttribute("data-recorded")).toBe("false");
    expect(host.textContent).not.toContain("Local content capture");
  });

  it("counts what it shows and says what the chain's other entries are", async () => {
    const shown = [entry({}), entry({}), entry({}), entry({}), decision({ decision: "approve" }, "Approved refund")];
    const otherTurns = Array.from({ length: 9 }, () => entry({ runId: "run_2" }));
    const conversation = [entry({ runId: null, action: "thread.create" }), entry({ runId: null, action: "thread.update" })];
    const studio = [entry({ runId: null, threadId: null, action: "breakpoints.set" })];
    await render(shown, { length: 17, all: [...shown, ...otherTurns, ...conversation, ...studio] });
    expect(one("chain-status")?.textContent?.trim()).toBe(
      "Chain verified · 17 entries · 5 shown here. The other 12 are from other turns (9), conversation changes (2) and other Studio writes (1).");
    expect(one("chain-status")?.getAttribute("data-shown")).toBe("5");
    expect(host.querySelectorAll('[data-testid="receipt"]')).toHaveLength(5);
  });

  it("names the other entries' kinds when the whole list cannot be read", async () => {
    await render([entry({}), entry({})], { length: 6, all: new Error("refused") });
    expect(one("chain-status")?.textContent?.trim()).toBe(
      "Chain verified · 6 entries · 2 shown here. The other 4 are from other turns, conversation changes and other Studio writes.");
  });

  it("says only the count when every entry of the chain is shown", async () => {
    await render([entry({}), entry({}), entry({})]);
    expect(one("chain-status")?.textContent?.trim()).toBe("Chain verified · 3 entries");
    expect(f.list).toHaveBeenCalledTimes(1);
  });
});
