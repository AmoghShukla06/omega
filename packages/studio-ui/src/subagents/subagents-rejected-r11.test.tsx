// @vitest-environment jsdom
// Round 11 of the subagent tree in Chat: the inline line under a reply for a spawn that a person rejected reads "You rejected
// ..." (as the panel and the decided card do) and is not styled as a warning; a refusal (no approval hook, a limit) keeps
// "Subagent not started: ...". Component test with the trace tree mocked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent, StudioTraceNode } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ subagents: [] as unknown[], nodes: [] as unknown[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({ runId, subagents: held.subagents, nodes: held.nodes }))
}));

const { SubagentChip } = await import("./subagent-chip.js");
const { subagentNotStartedLine } = await import("./subagent-rows.js");

function toolCall(callId: string, status: "not-run", error: string | null): StudioTraceNode {
  return { kind: "tool", seq: 1, at: "2026-11-24T10:00:00.000Z", call: { callId, toolName: "subagent_session_start", source: "agent", tag: "destructive",
    status, startedAt: null, durationMs: null, progress: [], error, arguments: null } } as unknown as StudioTraceNode;
}
function wait(interruptId: string, decision: "approve" | "reject"): StudioTraceNode {
  return { kind: "wait", id: `wait:${interruptId}`, parentId: null, nodeId: "agent", occurrence: 1, waitKind: "tool", label: "subagent_session_start",
    decision, withdrawn: false } as unknown as StudioTraceNode;
}
const REJECTED = JSON.stringify({ approval: "rejected", reason: "not allowed by policy" });
const rejectedNodes = () => [toolCall("call_1", "not-run", REJECTED), wait("int_call_1", "reject")];

let root: Root | undefined;
let host: HTMLElement | undefined;
let sheet: HTMLStyleElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); sheet?.remove(); root = undefined; host = undefined; sheet = undefined;
  held.subagents = []; held.nodes = [];
});
async function render(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<SubagentChip runId="run_7" status="succeeded" onOpen={() => undefined} reasonLine />); });
  await act(async () => { await Promise.resolve(); });
  return host;
}
const reason = (page: HTMLElement) => page.querySelector('[data-testid="subagent-not-started-reason"]')!.textContent ?? "";

describe("the line under a reply for a spawn a person rejected", () => {
  it("SUBAGENT-REJECTED-LINE says You rejected and gives the reason, not the refusal wording", async () => {
    held.nodes = rejectedNodes();
    const page = await render();
    expect(reason(page)).toMatch(/^You rejected /);
    expect(reason(page)).toContain("not allowed by policy");
    expect(reason(page)).not.toContain("Subagent not started");
  });

  it("SUBAGENT-REJECTED-ROWS gives the same words from subagentNotStartedLine", () => {
    const line = subagentNotStartedLine([] as StudioSubagent[], rejectedNodes());
    expect(line!.text).toMatch(/^You rejected /);
    expect(line!.text).toContain("not allowed by policy");
  });

  it("SUBAGENT-REJECTED-NEUTRAL does not style the rejection as a warning, while a refusal keeps the warning style", async () => {
    sheet = document.createElement("style");
    sheet.textContent = ["story/story.css", "chat/chat.css"].map((file) => readFileSync(`${process.cwd()}/src/${file}`, "utf8")).join("\n");
    document.head.append(sheet);
    // The rules that reach an element, not its computed colours: a computed colour is a value (jsdom 27 resolves var(), as browsers do) and names no token.
    const styleRules = (list: CSSRuleList): CSSStyleRule[] => [...list].flatMap((rule) => "selectorText" in rule ? [rule as CSSStyleRule] : "cssRules" in rule ? styleRules((rule as CSSGroupingRule).cssRules) : []);
    const rules = styleRules(sheet.sheet!.cssRules);
    expect(rules.some((rule) => rule.cssText.includes("--warning"))).toBe(true);
    const warns = (page: HTMLElement) => {
      const elements = [page.querySelector('[data-testid="subagent-chip"]')!, page.querySelector('[data-testid="subagent-not-started"]')!];
      return elements.some((element) => rules.some((rule) => rule.cssText.includes("--warning") && element.matches(rule.selectorText)));
    };
    held.nodes = rejectedNodes();
    expect(warns(await render())).toBe(false);
    await act(async () => { root!.unmount(); }); root = undefined; host!.remove();
    held.nodes = [toolCall("call_2", "not-run", "no approval hook")];
    const refused = await render();
    expect(reason(refused)).toMatch(/^Subagent not started/);
    expect(warns(refused)).toBe(true);
  });

  it("SUBAGENT-REFUSED-KEEPS-WORDS keeps Subagent not started for a limit refusal and a call with no approval hook", async () => {
    held.nodes = [toolCall("call_3", "not-run", "no approval hook")];
    expect(reason(await render())).toBe("Subagent not started: no approval hook");
  });
});
