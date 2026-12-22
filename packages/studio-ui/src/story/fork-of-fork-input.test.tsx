// a fork of a fork shows the input it ran with. Run 1 asks "Cancel order 7, please."; fork A edits the Input
// step to order 8; fork B forks fork A after Support (editing Support, not Input), so B's Input step is A's, taken over
// as it was (output: order 8). The turn's question, the header crumb and the composer's input (shownInput) all read
// order 8 on fork B, wherever in the fork chain the edit was made, and never the turn's first question.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { crumbRun, crumbTurn } from "../app/turn-crumb.js";
import { firstInputRead } from "../home/first-input-read.js";
import { parentRunOf } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { shownInput } from "./shown-input.js";
import { turnsOf, type TurnVersion } from "./turn-model.js";
import { TurnView, type TurnViewProps } from "./TurnView.js";

vi.mock("react", async (original) => ({
  ...(await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()),
  useId: () => "fork-of-fork"
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}) }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const at = "2026-11-29T00:00:00Z";
const ASKED = "Cancel order 7, please.";
const EDITED = "Cancel order 8, please.";
type Step = StudioRunView["steps"][number];
const step = (nodeId: string, kind: string, input: unknown, output: unknown): Step =>
  ({ nodeId, kind, status: "succeeded", superstep: 0, startedAt: at, endedAt: at, input, output }) as Step;
const lineage = (parentRunId: string, parentStep: number, editedNodeIds: string[], inheritedNodeIds: string[]): StudioRunLineage =>
  ({ relation: "fork", parentRunId, parentCheckpointId: `${parentRunId}-checkpoint`, parentStep, rootRunId: "run-1", editedNodeIds, inheritedNodeIds, reason: null, createdAt: at });
const runView = (id: string, steps: Step[], from?: StudioRunLineage): StudioRunView =>
  ({ id, workflowId: "support", traceId: `${id}-trace`, status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
    output: null, supersteps: steps.length, steps, checkpoints: [], threadId: "thread", entryId: "support", ...(from === undefined ? {} : { lineage: from }) });

// Run 1, as asked.
const run1 = runView("run-1", [step("input", "input", ASKED, ASKED), step("support", "agent", ASKED, "Order 7 is cancelled.")]);
// Fork A: Edit state on Input after step 1, order 7 -> order 8 (the step's output is the edit).
const forkA = runView("fork-a", [step("input", "input", ASKED, EDITED), step("support", "agent", EDITED, "Order 8 is cancelled.")],
  lineage("run-1", 1, ["input"], []));
// Fork B: Edit state on Support after step 2 of fork A; Input is fork A's step, taken over as it was.
const forkB = runView("fork-b", [step("input", "input", ASKED, EDITED), step("support", "agent", EDITED, "Order 8 is cancelled for sure.")],
  lineage("fork-a", 2, ["support"], ["input"]));

const turns = turnsOf([
  { id: "run-1", createdMs: 1 },
  { id: "fork-a", createdMs: 2, parentRunId: "run-1", relation: "fork", editedNodeIds: ["input"], parentStep: 1 },
  { id: "fork-b", createdMs: 3, parentRunId: "fork-a", relation: "fork", editedNodeIds: ["support"], parentStep: 2 }
]);

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);

beforeEach(() => {
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { matchMedia: (query: string): MediaQueryList => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true)
  }) } satisfies Pick<Window, "matchMedia">);
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

function turnProps(view: StudioRunView, version: TurnVersion, parentInput: unknown): TurnViewProps {
  return { turn: turns[0]!, version, parentInput,
    record: { runId: view.id, status: "succeeded", view, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Support", graph: undefined, selected: true, saysPageStatus: true, atRest: true, last: true,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: `https://studio.example.test/#/r/${view.id}`,
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
    onContinue: undefined, canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined,
    onRetryPlan: () => undefined };
}

describe("a fork of a fork shows the input it ran with", () => {
  it("the input: fork B, which forked the edited fork A at a later step, ran with order 8", () => {
    expect(shownInput(forkA)).toBe(EDITED);
    expect(shownInput(forkB)).toBe(EDITED);
  });

  it("the question: fork B's turn reads order 8, not the turn's first question", () => {
    const version = turns[0]!.versions.find((item) => item.runId === "fork-b")!;
    host = new ActionHost(() => <TurnView {...turnProps(forkB, version, shownInput(forkA))} />);
    expect(html()).toContain(EDITED);
    expect(html()).not.toContain(ASKED);
  });

  it("the breadcrumb: the crumb names the run shown (fork A or fork B), and its words are order 8", () => {
    const many = turnsOf([{ id: "turn-1", createdMs: 0 }, ...turns[0]!.versions.map((version) => ({
      id: version.runId, createdMs: version.createdMs, ...(version.runId === "run-1" ? {} : { parentRunId: version.runId === "fork-a" ? "run-1" : "fork-a", relation: "fork" as const })
    }))]);
    expect(crumbTurn(many, "fork-b")?.number).toBe(2);
    expect(crumbRun(many, "fork-b")).toBe("fork-b");
    expect(crumbRun(many, "fork-a")).toBe("fork-a");
    // With no run in the address the story shows the latest turn's newest version, and so does the crumb.
    expect(crumbRun(many, undefined)).toBe("fork-b");
    expect(firstInputRead(forkB)).toBe(EDITED);
    expect(firstInputRead(forkA)).toBe(EDITED);
    expect(firstInputRead(run1)).toBe(ASKED);
  });
});
