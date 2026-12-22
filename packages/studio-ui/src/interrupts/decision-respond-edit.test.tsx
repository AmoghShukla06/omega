// a card offers Respond (decline with an instruction) only when the interrupt lists "respond"; a top-level
// approval step whose interrupt carries its input schema and takes edits shows an input editor; Approve all skips a row it
// cannot approve plainly; a remote MCP card stays approve or reject on the original arguments.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { ApprovalForm, ToolDecisionForm } from "./DecisionForms.js";
import { DecisionCard } from "./DecisionCard.js";
import { approvable, useDecideAll } from "./useDecideAll.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

type Sent = { method: string; path: string; body: unknown };
let connection: { api: StudioClient; epoch: number; gate: { kind: "ready" }; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T> };
let sent: Sent[], host: ActionHost | undefined;

beforeEach(() => {
  sent = [];
  const api = { send: (method: string, path: string, body: unknown) => {
    sent.push({ method, path, body });
    const ids = (body as { resolutions?: { interruptId: string }[] }).resolutions?.map((item) => item.interruptId) ?? [];
    if (path.includes("/interrupts/") && path.endsWith("/resolve")) {
      const interruptId = decodeURIComponent(path.split("/").at(-2)!);
      return Promise.resolve({ interrupt: { id: interruptId, status: "resolved" }, receipt: { id: `rc-${interruptId}`, actor: "local", at: "2026-10-17T10:05:00.000Z" } });
    }
    return Promise.resolve({ receipts: ids.map((interruptId) => ({ id: `rc-${interruptId}`, actor: "local", at: "2026-10-17T10:05:00.000Z", interruptId, runId: "run-a" })) });
  } } as unknown as StudioClient;
  connection = { api, epoch: 0, gate: { kind: "ready" }, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

const approval: StudioInterrupt = {
  id: "a1", runId: "run-a", threadId: "t", entryId: "refunds", workflowId: "refunds", kind: "approval", nodeId: "review", label: "Review", key: "review",
  checkpointId: "cp", reason: "Check the refund.", input: { amount: 5 }, answerSchema: null, breakpoint: null, tool: null,
  decisions: ["approve", "reject", "respond"],
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
};
const tool: StudioInterrupt = {
  ...approval, id: "t1", kind: "tool", nodeId: "agent", key: "c1", input: { env: "prod" },
  tool: { toolName: "deploy", callId: "c1", inputSchema: null, tag: "destructive", risk: null }
};
const schema = { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] };
/** An approval row as the server lists it with its step's input schema and allowedDecisions (own fields). */
const editable = (allowedDecisions: readonly string[], decisions: StudioInterrupt["decisions"] = ["approve", "reject"]): StudioInterrupt =>
  ({ ...approval, decisions, inputSchema: schema, allowedDecisions } as unknown as StudioInterrupt);

const mountForm = (row: StudioInterrupt, decide: ReturnType<typeof vi.fn>, busy = false) => {
  host = new ActionHost(() => createElement(ApprovalForm, { interrupt: row, busy, problems: new Map(), decide }));
  return host;
};
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));

describe("U1: Respond with an instruction", () => {
  it("the workflow approval card offers Respond only when the interrupt lists respond, and a blank instruction does not send", () => {
    const decide = vi.fn();
    mountForm({ ...approval, decisions: ["approve", "reject"] }, decide);
    expect(controls(host!.tree, "decision-respond")).toHaveLength(0);
    host!.unmount();
    mountForm(approval, decide);
    expect(controls(host!.tree, "respond-text")).toHaveLength(1);
    expect(html()).toContain("Instruction for the agent");
    click(host!, "decision-respond");
    expect(decide).not.toHaveBeenCalled();
    expect(controls(host!.tree, "respond-problem")).toHaveLength(1);
    change(host!, "respond-text", "Refund 3 instead.");
    expect(controls(host!.tree, "respond-problem")).toHaveLength(0);
    click(host!, "decision-respond");
    expect(decide).toHaveBeenLastCalledWith("respond", "", undefined, undefined, undefined, "Refund 3 instead.");
  });

  it("does not respond while a decision is on its way", () => {
    const decide = vi.fn();
    mountForm(approval, decide, true);
    change(host!, "respond-text", "Refund 3 instead.");
    click(host!, "decision-respond");
    expect(decide).not.toHaveBeenCalled();
  });

  it("the tool approval card offers Respond when listed and passes the instruction on", () => {
    const decide = vi.fn();
    host = new ActionHost(() => createElement(ToolDecisionForm, { interrupt: { ...tool, decisions: ["approve", "reject"] }, busy: false, problems: new Map(), decide }));
    expect(controls(host.tree, "decision-respond")).toHaveLength(0);
    host.unmount();
    host = new ActionHost(() => createElement(ToolDecisionForm, { interrupt: tool, busy: false, problems: new Map(), decide }));
    change(host, "respond-text", "Deploy to staging first.");
    click(host, "decision-respond");
    expect(decide).toHaveBeenLastCalledWith("respond", "", undefined, "Deploy to staging first.");
  });

  it.each([["tool", tool], ["approval", approval]] as const)("the %s card posts decision respond with the response through the resolve route", async (_kind, row) => {
    host = new ActionHost(() => createElement(DecisionCard, { interrupt: row, asker: "Ask", view: undefined, title: (node: string) => node,
      onDecided: () => undefined, onSelectNode: () => undefined, canOpenRecord: false, mayTakeFocus: () => false }));
    change(host, "respond-text", "  Use plan B.  ");
    click(host, "decision-respond");
    await host.settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.path).toBe(`/studio/v1/interrupts/${row.id}/resolve`);
    expect(sent[0]!.body).toEqual({ decision: "respond", response: "Use plan B." });
  });
});

describe("U2: editing a top-level approval step's input", () => {
  it("shows an input editor when the interrupt carries the step's schema and the step takes edits; Approve sends changed input as edits", () => {
    const decide = vi.fn();
    mountForm(editable(["approve", "edit", "reject"]), decide);
    expect(controls(host!.tree, "approval-input-mode")).toHaveLength(1);
    (controls(host!.tree, "approval-form")[0]!.props as any).onSubmit({ preventDefault() {} });
    expect(decide).toHaveBeenLastCalledWith("approve", "", undefined, undefined, undefined);
    click(host!, "approval-input-mode");
    change(host!, "approval-input-raw", '{"amount": 7}');
    (controls(host!.tree, "approval-form")[0]!.props as any).onSubmit({ preventDefault() {} });
    expect(decide).toHaveBeenLastCalledWith("approve", "", undefined, { amount: 7 }, undefined);
  });

  it("shows no editor without a schema, or when the step's list leaves out edit", () => {
    mountForm({ ...approval, decisions: ["approve", "reject"] }, vi.fn());
    expect(html()).not.toMatch(/approval-input/);
    host!.unmount();
    mountForm(editable(["approve", "reject"]), vi.fn());
    expect(html()).not.toMatch(/approval-input/);
  });

  it("an edit-only step's Approve asks for a change before it sends", () => {
    const decide = vi.fn();
    mountForm(editable(["edit", "reject"]), decide);
    (controls(host!.tree, "approval-form")[0]!.props as any).onSubmit({ preventDefault() {} });
    expect(decide).not.toHaveBeenCalled();
    host!.render();
    expect(controls(host!.tree, "approval-input-problems")).toHaveLength(1);
    click(host!, "approval-input-mode");
    change(host!, "approval-input-raw", '{"amount": 2}');
    (controls(host!.tree, "approval-form")[0]!.props as any).onSubmit({ preventDefault() {} });
    expect(decide).toHaveBeenLastCalledWith("approve", "", undefined, { amount: 2 }, undefined);
  });
});

describe("U3: Approve all approves only rows that take a plain approve", () => {
  const row = (id: string, extra: Record<string, unknown> = {}): StudioInterrupt =>
    ({ ...approval, id, nodeId: id, key: id, input: null, decisions: ["approve", "reject"], ...extra } as unknown as StudioInterrupt);

  it("leaves out an edit-only row and a row that does not list approve", () => {
    const items = [row("a"), row("edit-only", { inputSchema: schema, allowedDecisions: ["edit", "reject"] }), row("reject-only", { decisions: ["reject"] }), row("b")];
    expect(approvable(items).map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("sends approve only for rows that take a plain approve, whatever it is handed", async () => {
    const Page = ({ items }: { items: readonly StudioInterrupt[] }) => {
      const all = useDecideAll();
      return createElement("button", { "data-testid": "all", onClick: () => all.approveAll(items, () => undefined) });
    };
    const items = [row("a"), row("edit-only", { inputSchema: schema, allowedDecisions: ["edit", "reject"] }), row("reject-only", { decisions: ["reject"] }), row("b")];
    host = new ActionHost(() => createElement(Page, { items }));
    click(host, "all");
    await host.settle();
    expect(sent).toHaveLength(1);
    expect((sent[0]!.body as { resolutions: { interruptId: string }[] }).resolutions.map((item) => item.interruptId)).toEqual(["a", "b"]);
  });

  it("groups across runs only identical requests: a different command or path never joins", () => {
    const bash = (risk: string) => ({ toolName: "bash", risk });
    const member = (id: string, runId: string, input: unknown, risk = "high") => row(id, { runId, input, tool: bash(risk) });
    const items = [
      member("a", "member-run-a", { command: "ls" }),
      member("b", "member-run-b", { command: "rm -rf ~" }),
      member("c", "member-run-c", { command: "ls" }),
      member("d", "member-run-d", { path: "/workspace/a" }),
      member("e", "member-run-e", { command: "ls" }, "low"),
    ];
    expect(approvable(items).map((item) => item.id)).toEqual(["a", "c"]);
    const unknown = [member("u1", "member-run-a", { command: "ls" }, "unknown"), member("u2", "member-run-b", { command: "ls" }, "unknown")];
    expect(approvable(unknown).map((item) => item.id)).toEqual(["u1"]);
    // The step it asks for is part of the request: the same arguments under another reason or workflow never join.
    const steps = [
      member("s1", "member-run-a", { command: "ls" }),
      { ...member("s2", "member-run-b", { command: "ls" }), reason: "Deploy to production" },
      { ...member("s3", "member-run-c", { command: "ls" }), workflowId: "another-workflow" },
      member("s4", "member-run-d", { command: "ls" }),
    ];
    expect(approvable(steps).map((item) => item.id)).toEqual(["s1", "s4"]);
  });

  it("approves identical requests across member runs without touching a different one", async () => {
    const Page = ({ items }: { items: readonly StudioInterrupt[] }) => {
      const all = useDecideAll();
      return createElement("button", { "data-testid": "all", onClick: () => all.approveAll(items, () => undefined) });
    };
    const writeFile = { toolName: "write_file", risk: "high" };
    const items = [
      row("a", { runId: "member-run-a", tool: writeFile, input: { path: "/workspace/a" } }),
      row("b", { runId: "member-run-b", tool: writeFile, input: { path: "/workspace/a" } }),
      row("different", { runId: "member-run-c", tool: writeFile, input: { path: "/workspace/b" } }),
    ];
    host = new ActionHost(() => createElement(Page, { items }));
    click(host, "all");
    await host.settle();
    expect(sent.map((item) => item.path)).toEqual([
      "/studio/v1/interrupts/a/resolve",
      "/studio/v1/interrupts/b/resolve",
    ]);
    expect(sent.map((item) => (item.body as { decision: string }).decision)).toEqual(["approve", "approve"]);
  });
});

describe("U4: remote MCP card", () => {
  it("keeps approve or reject on the original arguments, with no editor and no Respond, where an ordinary tool card offers both", () => {
    const render = (row: StudioInterrupt) => renderToStaticMarkup(createElement(ToolDecisionForm, { interrupt: row, busy: false, problems: new Map(), decide: () => undefined }));
    const listed = { ...tool, tool: { ...tool.tool!, inputSchema: schema } } as StudioInterrupt;
    expect(render(listed)).toContain("decision-respond");
    const remote = render({ ...listed, remoteMcp: true });
    expect(remote).toContain("tool-original-arguments");
    expect(remote).toContain("decision-approve");
    expect(remote).toContain("decision-reject");
    expect(remote).not.toMatch(/tool-raw|tool-mode|approval-input|decision-respond|respond-text/);
  });
});
