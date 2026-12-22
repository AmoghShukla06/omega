// the DECISION panel's approval and tool cards send Respond (a decline with an instruction) through the resolve
// route with the instruction as `response`. Real panel hooks on the Node lifecycle host; the connection's transport is stubbed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioClient, type StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, change, click } from "../presets/actions.test-helpers.js";
import { DecisionPanel } from "./DecisionPanel.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending, known: {}, record: (item: StudioInterrupt) => { recorded.push(item); } }) }));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => createElement("aside", {}, children as never) }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listInterrupts: () => Promise.resolve({ interrupts: [], pending: 0, lastEventId: null })
}));

type Sent = { method: string; path: string; body: unknown; headers: unknown };
let connection: {
  api: StudioClient; epoch: number; gate: { kind: "ready" }; report: () => void; subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let pending: StudioInterrupt[], recorded: StudioInterrupt[], sent: Sent[], host: ActionHost | undefined;
let answer: (body: { resolutions: { interruptId: string }[] }) => Promise<unknown>;

const receiptFor = (interruptId: string) => ({ id: `rc-${interruptId}`, actor: "local", at: "2026-10-17T10:05:00.000Z", interruptId, runId: "run-a" });

beforeEach(() => {
  pending = []; recorded = []; sent = [];
  answer = (body) => Promise.resolve({ receipts: body.resolutions.map((item) => receiptFor(item.interruptId)) });
  const api = { send: (method: string, path: string, body: never, headers: unknown) => { sent.push({ method, path, body, headers }); return answer(body); } } as unknown as StudioClient;
  connection = { api, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

const approval = (id: string): StudioInterrupt => ({
  id, runId: "run-a", threadId: "t", entryId: "support", workflowId: "support", kind: "approval", nodeId: id, label: `Step ${id}`, key: id,
  checkpointId: "cp", reason: "Check it.", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
});
const tool = (id: string): StudioInterrupt => ({
  ...approval(id), kind: "tool", reason: "destructive", input: { amount: 5 },
  tool: { toolName: "issue_refund", callId: id, inputSchema: null, tag: "destructive", risk: null }
});
const wait = (id: string): StudioInterrupt => ({
  ...approval(id), kind: "wait", reason: "Which amount?", decisions: ["answer"]
});

function mount(readOnly = false): ActionHost {
  host = new ActionHost(() => createElement(DecisionPanel, { selection: { kind: "decision" }, entryId: "support", graph: undefined, runId: "run-a",
    run: undefined, stepIndex: undefined, tab: undefined, selectTab: () => undefined, readOnly, onRun: () => undefined, runNote: undefined,
    close: () => undefined }));
  return host;
}
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));

describe("Respond on the DECISION panel", () => {
  it.each([["approval", approval("a1")], ["tool", tool("t1")]] as const)("the %s card posts decision respond with the instruction", async (_kind, row) => {
    pending = [{ ...row, decisions: ["approve", "reject", "respond"] }];
    answer = () => Promise.resolve({ interrupt: { ...row, status: "resolved" } });
    mount();
    change(host!, "respond-text", "Ask the customer first.");
    click(host!, "decision-respond");
    await host!.settle();
    expect(sent.map((item) => [item.path, item.body])).toEqual([[`/studio/v1/interrupts/${row.id}/resolve`, { decision: "respond", response: "Ask the customer first." }]]);
  });
});
