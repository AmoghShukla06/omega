// @vitest-environment jsdom
// round 7 (verifier): in Raw JSON mode an amount of 5000 against the tool schema's maximum of 100 showed an
// enabled "Approve EUR 5000 (was EUR 80)" and sent it. Raw JSON is checked against the tool's input schema as it is
// typed, as the form is: a value the schema refuses blocks Approve (disabled, with the blocked sentence), Approve reads
// "Approve with edits" (it names only a value the card considers valid), and a click sends nothing. A valid Raw JSON edit
// still names its value and sends it. Deterministic fixtures only: no server and no model.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ToolDecisionForm } from "./ToolDecisionForm.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const interrupt = {
  id: "issue-refund", kind: "tool", input: { order: "A-1042", amount: 80 }, decisions: ["approve", "edit", "reject", "respond"],
  tool: { toolName: "issue_refund", callId: "c1", tag: null, risk: null, inputSchema: {
    type: "object", properties: { order: { type: "string" }, amount: { type: "number", title: "Amount (EUR)", minimum: 1, maximum: 100 } },
    required: ["order", "amount"], additionalProperties: false
  } }
} as unknown as StudioInterrupt;

let host: HTMLDivElement;
let root: Root;
const decide = vi.fn();
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  decide.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const get = <T extends HTMLElement>(testId: string) => host.querySelector<T>(`[data-testid="${testId}"]`);
const openRaw = () => {
  act(() => root.render(createElement(ToolDecisionForm, { interrupt, busy: false, problems: new Map(), decide })));
  act(() => Simulate.click(get("tool-edit")!));
  act(() => Simulate.click(get("tool-mode")!));
  expect(get("tool-raw")).not.toBeNull();
};
const type = (value: unknown) => act(() => { const raw = get<HTMLTextAreaElement>("tool-raw")!; raw.value = JSON.stringify(value); Simulate.change(raw); });

it("blocks Approve and reads Approve with edits while the Raw JSON amount is over the schema's maximum", () => {
  openRaw();
  type({ order: "A-1042", amount: 5000 });
  const approve = get<HTMLButtonElement>("decision-approve")!;
  expect(approve.textContent).toBe("Approve with edits");
  expect(approve.disabled).toBe(true);
  expect(get("decision-blocked")?.textContent).toBe("Approval is blocked. Enter an amount of EUR 100 or less, then approve the edit.");
  expect(approve.getAttribute("aria-describedby")).toBe(get("decision-blocked")!.id);
  act(() => Simulate.click(approve));
  expect(decide).not.toHaveBeenCalled();
});

it("names and sends a Raw JSON amount the schema takes, also after a refused one", () => {
  openRaw();
  type({ order: "A-1042", amount: 5000 });
  expect(get<HTMLButtonElement>("decision-approve")!.disabled).toBe(true);
  type({ order: "A-1042", amount: 25 });
  const approve = get<HTMLButtonElement>("decision-approve")!;
  expect(approve.textContent).toBe("Approve EUR 25 (was EUR 80)");
  expect(approve.disabled).toBe(false);
  expect(get("decision-blocked")).toBeNull();
  act(() => Simulate.click(approve));
  expect(decide).toHaveBeenCalledWith("approve", "", { order: "A-1042", amount: 25 });
});
