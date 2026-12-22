// An approval that lists several guarded calls offers one checkbox per call; an unchecked call is sent as denied.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { ApprovalForm, ToolDecisionForm } from "./DecisionForms.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });

const interrupt: StudioInterrupt = {
  id: "i1", runId: "run-a", threadId: "t", entryId: "guarded", workflowId: "guarded", kind: "approval", nodeId: "agent", label: "Omega Agents: 2 guarded calls", key: "k",
  checkpointId: "cp", reason: "Approve", answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  input: { sessionId: "s", requests: [
    { callId: "c-a", toolName: "workspace_edit", arguments: { path: "a.txt" }, reason: "write" },
    { callId: "c-b", toolName: "workspace_edit", arguments: { path: "b.txt" }, reason: "write" }
  ] },
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
};

describe("per-call approval form", () => {
  it("lists each guarded call and sends unchecked ones as denied", () => {
    const spy = vi.fn();
    host = new ActionHost(() => createElement(ApprovalForm, { interrupt, busy: false, problems: new Map(), decide: spy }));
    const html = () => renderToStaticMarkup(host!.tree);
    expect(controls(host.tree, "decision-call")).toHaveLength(2);
    const submit = () => (controls(host!.tree, "approval-form")[0]!.props as any).onSubmit({ preventDefault() {} });
    submit();
    expect(spy).toHaveBeenLastCalledWith("approve", "", undefined, undefined, undefined);
    controls(host.tree, "decision-call")[1]!.props.onChange!({ target: { value: "", checked: false } }); host.render();
    expect(html()).toContain("Approve 1 of 2");
    submit();
    expect(spy).toHaveBeenLastCalledWith("approve", "", undefined, undefined, { "c-a": true, "c-b": false });
    controls(host.tree, "decision-call")[0]!.props.onChange!({ target: { value: "", checked: false } }); host.render();
    expect(html()).not.toContain("decision-approve");
    expect(html()).toContain("No call is checked.");
  });
});


describe("server-listed review decisions", () => {
  it.each(["approve", "reject"] as const)("shows only %s on a restricted child approval", (kind) => {
    const decide = vi.fn();
    const child: StudioInterrupt = { ...interrupt, input: null, key: "child/review", nodeId: "child", decisions: [kind] };
    host = new ActionHost(() => createElement(ApprovalForm, { interrupt: child, busy: false, problems: new Map(), decide }));
    expect(controls(host.tree, "decision-approve")).toHaveLength(kind === "approve" ? 1 : 0);
    expect(controls(host.tree, "decision-reject")).toHaveLength(kind === "reject" ? 1 : 0);
    if (kind === "reject") {
      (controls(host.tree, "approval-form")[0]!.props as any).onSubmit({ preventDefault() {} });
      expect(decide).not.toHaveBeenCalled();
    }
  });

  it("displays remote arguments without an editor but keeps ordinary tool arguments editable", () => {
    const tool: StudioInterrupt = {
      ...interrupt, kind: "tool", input: { sides: 6 }, tool: { toolName: "mcp:dice/roll", callId: "c1", inputSchema: null, tag: null, risk: null }
    };
    const render = (row: StudioInterrupt) => renderToStaticMarkup(createElement(ToolDecisionForm, {
      interrupt: row, busy: false, problems: new Map(), decide: () => undefined
    }));
    const remote = render({ ...tool, remoteMcp: true });
    expect(remote).toContain("tool-original-arguments");
    expect(remote).toContain("decision-approve");
    expect(remote).toContain("decision-reject");
    expect(remote).not.toMatch(/tool-raw|tool-mode|decision-respond/);
    // An ordinary call reads its arguments and offers Edit arguments (the editor opens on it).
    expect(render(tool)).toContain("tool-edit");
    expect(render({ ...tool, decisions: ["reject"] })).not.toContain("decision-approve");
  });
});
