// @vitest-environment jsdom
// S7: the run record leads with the capture mode, folds the explanation, and labels withheld edits per argument.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";
import { CAPTURE_OFF } from "./receipt-content.js";
import { CAPTURE_OFF_DOCS, EDITED_VALUE_WITHHELD, INSTRUCTION_WITHHELD, WHY_HIDDEN, captureOffLead } from "./withheld-labels.js";

const f = vi.hoisted(() => ({
  list: vi.fn(async (_filter: unknown): Promise<unknown> => ({ receipts: [], total: 0 })),
  verify: vi.fn(async (): Promise<unknown> => ({ ok: true, length: 0 })),
  session: {
    connection: { call: (read: (api: unknown) => unknown) => read({}), subscribeIdentity: () => () => undefined, info: undefined as unknown },
    epoch: 1, gate: { kind: "ready" }
  }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => f.session }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => <section /> }));
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => <section /> }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => <section /> }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => <section /> }));
vi.mock("./RunEventsPanel.js", () => ({ RunEventsPanel: () => <section /> }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: (_api: unknown, filter: unknown) => f.list(filter), verifyReceipts: () => f.verify()
}));

const mask = "reviewer note withheld";
const decision = (seq: number, detail: StudioListedReceipt["detail"]): StudioListedReceipt => ({
  id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: "2026-11-28T09:00:00Z", actor: "token",
  action: "interrupt.resolve", operationId: "resolveInterrupt", summary: "Decided refund", runId: "run_1", threadId: "thread_1",
  interruptId: "run_1:tool:refund", detail: { kind: "tool", key: "refund", reason: null, answer: null, checkpointId: "cp", ...detail },
  previousHash: null, hash: `sha256:${String(seq).padStart(64, "0")}`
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

const byId = <T extends HTMLElement = HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const instruction = decision(1, { decision: "respond", response: mask, responseWithheld: true, deliveredAs: "tool_result" });
const oneEdit = decision(2, { decision: "approve", edits: { amount: mask }, editsWithheld: true });

describe("S7: capture-off run record", () => {
  it.each([
    {
      captureOn: false, capabilities: ["receipts", "call-try", "content-lane-off"],
      words: "Content capture is off, so this view hides reviewer instructions and edited argument values. Each entry shows the decision, who made it and when."
    },
    {
      captureOn: true, capabilities: ["receipts"],
      words: "These entries were written with content capture off, so this view hides reviewer instructions and edited argument values. Each entry shows the decision, who made it and when."
    }
  ])("leads with the right text and a closed disclosure when captureOn is $captureOn", async ({ captureOn, capabilities, words }) => {
    await render([oneEdit], capabilities);
    const lead = byId("capture-off-lead");
    const why = byId<HTMLDetailsElement>("capture-off-why");
    const docs = byId<HTMLAnchorElement>("capture-off-docs");
    const receipts = byId("receipts");
    expect(captureOffLead(captureOn)).toBe(words);
    expect(lead?.tagName).toBe("P");
    expect(lead?.textContent).toBe(words);
    expect(why?.tagName).toBe("DETAILS");
    expect(why?.open).toBe(false);
    expect(WHY_HIDDEN).toBe("Why some values are hidden");
    expect(why?.firstElementChild?.tagName).toBe("SUMMARY");
    expect(why?.firstElementChild?.textContent).toBe(WHY_HIDDEN);
    expect(lead!.compareDocumentPosition(why!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(why!.compareDocumentPosition(receipts!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(why?.textContent).toContain(CAPTURE_OFF);
    expect(why?.contains(docs)).toBe(true);
    expect(docs?.tagName).toBe("A");
    expect(docs?.textContent).toBe("Studio content capture off");
    expect(CAPTURE_OFF_DOCS).toBe("https://github.com/future-agi/omega/blob/main/docs/public-docs/reference/cli/dev.md#studio-content-capture-off");
    expect(docs?.getAttribute("href")).toBe(CAPTURE_OFF_DOCS);

    const outside = host.cloneNode(true) as HTMLElement;
    outside.querySelector('[data-testid="capture-off-why"]')?.remove();
    expect(outside.textContent).not.toContain(CAPTURE_OFF);
    expect(outside.textContent).not.toContain("These entries are shown with content capture off");
    expect(outside.textContent).not.toContain(mask);
  });

  it("labels the instruction and edits with one name, two names, or no names", async () => {
    await render([
      instruction, oneEdit,
      decision(3, { decision: "approve", edits: { amount: mask, note: mask }, editsWithheld: true }),
      decision(4, { decision: "approve", editsWithheld: true })
    ], ["receipts", "content-lane-off"]);
    expect(byId("receipt-instruction")?.textContent).toBe("Instruction withheld (content capture off): the entry records that one was sent.");
    const edits = [...host.querySelectorAll('[data-testid="receipt-edits"]')].map((entry) => entry.textContent);
    expect(edits).toEqual([
      "Edited arguments — amount: Edited value withheld (content capture off).",
      "Edited arguments — amount: Edited value withheld (content capture off); note: Edited value withheld (content capture off).",
      "Edited arguments — Edited value withheld (content capture off); the entry records that they were edited."
    ]);
    // The disclosure can name the API placeholder; receipt rows cannot show it in place of an edited value.
    expect(byId("receipts")?.textContent).not.toContain(mask);
    expect(host.textContent).not.toMatch(/Edited arguments withheld|Value withheld in this view/);
  });

  it("quotes the labels and distinguishes instruction masks from values that outputs can still contain", () => {
    expect(EDITED_VALUE_WITHHELD).toBe("Edited value withheld (content capture off)");
    expect(INSTRUCTION_WITHHELD).toBe("Instruction withheld (content capture off)");
    const quotes = CAPTURE_OFF.replace(/[“”]/g, '"');
    for (const label of [EDITED_VALUE_WITHHELD, INSTRUCTION_WITHHELD, "INSTRUCTION SENT — TEXT WITHHELD IN THIS VIEW (content capture off)"]) {
      expect(quotes).toContain(`"${label}"`);
    }
    expect(CAPTURE_OFF).toContain(mask);
    for (const surface of ["outputs", "events", "traces", "api", "tool results", "model replies", "run outputs"]) {
      expect(CAPTURE_OFF.toLowerCase()).toContain(surface);
    }
    expect(CAPTURE_OFF).not.toMatch(/\b(?:now|never|until|yet|always|hosted|unchanged|remains|no longer)\b/i);
    expect(CAPTURE_OFF).not.toMatch(/Edited arguments withheld|Value withheld in this view/);
  });
});
