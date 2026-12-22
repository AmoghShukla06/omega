// @vitest-environment jsdom
// round 7 (first-time-user lens): Approve is blocked for every edit that does not check, in the form and in Raw
// JSON, and across a switch between them. Raw JSON that does not parse blocks Approve before the click, a value the
// schema refuses in Raw JSON keeps the block when the person switches to the form, and a value the form refuses keeps
// the edit (and the block) when the person switches to Raw JSON. Deterministic fixtures only: no server and no model.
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
    type: "object", properties: { order: { type: "string", title: "Order", minLength: 1 }, amount: { type: "number", title: "Amount (EUR)", minimum: 1, maximum: 100 } },
    required: ["order", "amount"], additionalProperties: false
  } }
} as unknown as StudioInterrupt;

let host: HTMLDivElement;
let root: Root;
const decide = vi.fn();
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); decide.mockClear(); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const get = <T extends HTMLElement>(testId: string) => host.querySelector<T>(`[data-testid="${testId}"]`);
const approve = () => get<HTMLButtonElement>("decision-approve")!;
const open = () => {
  act(() => root.render(createElement(ToolDecisionForm, { interrupt, busy: false, problems: new Map(), decide })));
  act(() => Simulate.click(get("tool-edit")!));
};
const toggleMode = () => act(() => Simulate.click(get("tool-mode")!));
const typeRaw = (text: string) => act(() => { const raw = get<HTMLTextAreaElement>("tool-raw")!; raw.value = text; Simulate.change(raw); });
const BLOCKED_AMOUNT = "Approval is blocked. Enter an amount of EUR 100 or less, then approve the edit.";

it("keeps Approve blocked when Raw JSON holds amount 5000 and the person switches to the form", () => {
  open();
  toggleMode();
  typeRaw(JSON.stringify({ order: "A-1042", amount: 5000 }));
  expect(approve().disabled).toBe(true);
  toggleMode();
  expect(get("tool-raw")).toBeNull();
  expect({ text: approve().textContent, disabled: approve().disabled, blocked: get("decision-blocked")?.textContent ?? null })
    .toEqual({ text: "Approve with edits", disabled: true, blocked: BLOCKED_AMOUNT });
  act(() => Simulate.click(approve()));
  expect(decide).not.toHaveBeenCalled();
});

it("blocks Approve before the click while Raw JSON does not parse, with the blocked sentence and the problem named", () => {
  open();
  toggleMode();
  typeRaw('{ "order": "A-1042", "amount": 25');
  expect({ text: approve().textContent, disabled: approve().disabled, blocked: get("decision-blocked")?.textContent ?? null })
    .toEqual({ text: "Approve with edits", disabled: true, blocked: "Approval is blocked. Fix the value above, then approve the edit." });
  expect(get("tool-problems")?.textContent).toBe("The arguments are not valid JSON.");
  act(() => Simulate.click(approve()));
  expect(decide).not.toHaveBeenCalled();
  // Once it parses and checks, the block lifts and Approve names the value.
  typeRaw(JSON.stringify({ order: "A-1042", amount: 25 }));
  expect({ text: approve().textContent, disabled: approve().disabled, blocked: get("decision-blocked") }).toEqual({ text: "Approve EUR 25 (was EUR 80)", disabled: false, blocked: null });
});

it("blocks Raw JSON with a key the schema refuses and does not send it", () => {
  open();
  toggleMode();
  typeRaw(JSON.stringify({ order: "A-1042", amount: 25, note: "x" }));
  const state = { text: approve().textContent, disabled: approve().disabled };
  act(() => Simulate.click(approve()));
  expect({ ...state, sent: decide.mock.calls }).toEqual({ text: "Approve with edits", disabled: true, sent: [] });
});

it("carries a form amount of 5000 into Raw JSON and keeps Approve blocked", () => {
  open();
  const amount = host.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
  act(() => { amount.value = "5000"; Simulate.change(amount); });
  expect(approve().disabled).toBe(true);
  toggleMode();
  const raw = get<HTMLTextAreaElement>("tool-raw")!;
  expect({ raw: JSON.parse(raw.value) as unknown, disabled: approve().disabled, blocked: get("decision-blocked")?.textContent ?? null })
    .toEqual({ raw: { order: "A-1042", amount: 5000 }, disabled: true, blocked: BLOCKED_AMOUNT });
});
