// (walk step 6): Compare with the run it came from says what its count counts, "N changes across M steps", M the
// step rows above it that changed; and a step's whole input that repeats an earlier step's write is that write, said once.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { ComparePanel } from "./ComparePanel.js";
import { RunCompareView } from "./RunCompare.js";
import { compareRuns, comparedValues } from "./run-compare.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const lineage: StudioRunLineage = {
  relation: "fork", parentRunId: "parent", parentCheckpointId: "checkpoint", parentStep: 0,
  rootRunId: "parent", editedNodeIds: ["input"], inheritedNodeIds: [], reason: null,
  createdAt: "2026-11-16T00:00:02Z"
};
const step = (nodeId: string, superstep: number, input: unknown, output: unknown) => ({
  nodeId, superstep, input, output, kind: "agent", status: "succeeded",
  startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z"
});
const run = (id: string, steps: readonly ReturnType<typeof step>[], extra: Partial<StudioRunView> = {}) =>
  ({ id, status: "succeeded", threadId: null, checkpoints: [], steps, ...extra }) as unknown as StudioRunView;

const ASKED = "Where is my order 42?", EDITED = "Where is my order 77?";
const reply = (content: string) => ({ content, toolResults: [], learningItems: 0, memoriesWritten: 0 });
// The walk: Input -> Support -> Output. The fork edited Input's output; Support read it as its whole input and answered
// again; Output read Support's content and said it.
const walkParent = run("parent", [
  step("input", 0, ASKED, ASKED),
  step("support", 1, ASKED, reply("Order 42 ships tomorrow.")),
  step("final", 2, { content: "Order 42 ships tomorrow." }, "Order 42 ships tomorrow.")
]);
const walkChild = run("child", [
  step("input", 0, ASKED, EDITED),
  step("support", 1, EDITED, reply("Order 77 is on its way.")),
  step("final", 2, { content: "Order 77 is on its way." }, "Order 77 is on its way.")
], { lineage });
// A step that changed only by reading what an earlier step wrote: Support was given the new question and answered alike.
const readParent = run("parent", [step("input", 0, ASKED, ASKED), step("support", 1, ASKED, reply("Your order ships tomorrow."))]);
const readChild = run("child", [step("input", 0, ASKED, EDITED), step("support", 1, EDITED, reply("Your order ships tomorrow."))], { lineage });

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const text = (html: string) => html.replace(/<[^>]*>/g, "").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
function shown(markup: string) {
  const summary = text(markup.match(/class="field-diff-summary"[^>]*>(.*?)<\/p>/)?.[1] ?? "");
  const lines = [...markup.matchAll(/<li[^>]*data-testid="run-compare-change"[^>]*>(.*?)<\/li>/g)].map((match) => text(match[1]!));
  const steps = [...markup.matchAll(/<li[^>]*data-testid="run-compare-step"[^>]*data-node-id="([^"]*)"[^>]*data-kind="([^"]*)"[^>]*>(.*?)<\/li>/g)]
    .map((match) => ({ nodeId: match[1]!, kind: match[2]!, text: text(match[3]!) }));
  return { summary, lines, steps };
}
const compared = (child: StudioRunView, parent: StudioRunView) => {
  host = new ActionHost(() => <RunCompareView child={child} state={{ kind: "ready", view: parent }} />);
  return shown(renderToStaticMarkup(<>{host.tree}</>));
};

describe("Compare's count says what it counts, across the steps that changed", () => {
  it("says the walk's three changes once each, across its three steps", () => {
    const { summary, lines, steps } = compared(walkChild, walkParent);
    expect(steps.map((row) => row.kind)).toEqual(["changed", "changed", "changed"]);
    expect(lines).toHaveLength(3);
    expect(summary).toBe("3 changes across 3 steps");
    expect(lines.join("\n")).toContain(`Step 'Input': output changed from "${ASKED}" to "${EDITED}"`);
    expect(lines.filter((line) => line.includes(EDITED))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith("Step 'Support'"))).toHaveLength(1);
    expect(lines.join("\n")).not.toMatch(/Step 'Support': input\b/);
  });

  it("counts a step that changed only by reading a prior write, and gives it no line of its own", () => {
    const { summary, lines, steps } = compared(readChild, readParent);
    const support = steps.find((row) => row.nodeId === "support")!;
    expect(support.kind).toBe("changed");
    expect(support.text).toMatch(/· Changed$/);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Step 'Input'");
    expect(lines.some((line) => line.includes("Support"))).toBe(false);
    expect(summary).toBe("1 change across 2 steps");
  });

  it("keeps a whole input said when no step wrote its value", () => {
    const parent = run("parent", [step("support", 0, ASKED, reply("Same."))]);
    const child = run("child", [step("support", 0, EDITED, reply("Same."))], { lineage });
    const { summary, lines } = compared(child, parent);
    expect(lines).toEqual([`Step 'Support': input changed from "${ASKED}" to "${EDITED}"`]);
    expect(summary).toBe("1 change across 1 step");
  });

  it("says the same lines in a panel without the step count, as fields changed", () => {
    const rows = compareRuns(walkParent, walkChild);
    const { before, after } = comparedValues(rows);
    host = new ActionHost(() => <ComparePanel from={{ label: "Original" }} to={{ label: "Branch 2" }} before={before} after={after} testPrefix="run-compare" words="runs" />);
    const { summary, lines } = shown(renderToStaticMarkup(<>{host.tree}</>));
    expect(lines).toHaveLength(3);
    expect(summary).toBe("3 fields changed");
  });
});
