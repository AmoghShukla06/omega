// (walk-lead Studio final, steps 4-6): on a fork, Compare with the run it came from is one of the first items of
// the turn's ⋯, seen without scrolling a long menu (13 items here, as the walk had); and Compare's count is the count of
// the changes it lists under it, one line per change, the same change seen in a step and in the state said once.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf, type ParentRun } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { TurnView, type TurnViewProps } from "../story/TurnView.js";
import type { TurnAction } from "../story/turn-actions.js";
import { ComparePanel } from "./ComparePanel.js";

vi.mock("react", async (original) => ({
  ...(await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
  useId: () => "lineage-comparison",
  lazy:
    () =>
    ({ child, parent }: { child: StudioRunView; parent: ParentRun }) => (
      <section data-testid="run-compare" data-child={child.id} data-parent={parent.runId}>
        Comparison
      </section>
    ),
}));
vi.mock("../fork/useParentRun.js", () => ({
  useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}),
}));
vi.mock("../story/StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("../story/RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("../story/AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const at = "2026-11-16T00:00:00Z";
const lineage: StudioRunLineage = {
  relation: "fork",
  parentRunId: "parent",
  parentCheckpointId: "checkpoint",
  parentStep: 1,
  rootRunId: "parent",
  editedNodeIds: ["input"],
  inheritedNodeIds: [],
  reason: null,
  createdAt: at,
};
const view: StudioRunView = {
  id: "fork",
  workflowId: "workflow",
  traceId: "trace",
  status: "succeeded",
  createdAt: at,
  updatedAt: at,
  startedAt: at,
  endedAt: at,
  output: "Answer",
  supersteps: 0,
  steps: [],
  checkpoints: [],
  threadId: "thread",
  entryId: "support",
  lineage,
};
const action = (id: string, label: string, group: TurnAction["group"] = "turn"): TurnAction => ({
  id,
  label,
  group,
  select: () => undefined,
});
// The workspace's items on a finished fork's turn, as the walk's menu had them.
const ACTIONS: readonly TurnAction[] = [
  action("edit-state", "Edit state"),
  action("compare-checkpoints", "Compare saved points"),
  action("compare-run-checkpoints", "Compare checkpoints across runs"),
  action("thread-history", "Thread state history"),
  action("audit", "Run record"),
  action("trace", "Timing"),
  action("run-settings", "Run settings", "agent"),
  action("settings", "Change settings", "agent"),
  action("tests", "Tests", "agent"),
];

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
const items = () =>
  [...html().matchAll(/<button[^>]*role="menuitem"[^>]*data-testid="([^"]+)"/g)].map(
    (match) => match[1]!,
  );

beforeEach(() => {
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", {
    matchMedia: (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    }),
  } satisfies Pick<Window, "matchMedia">);
});
afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.unstubAllGlobals();
});

function fork(): TurnViewProps {
  const version = {
    runId: view.id,
    number: 2,
    createdMs: Date.parse(at),
    relation: "fork",
    parentNumber: 1,
  } as const;
  return {
    turn: { number: 1, versions: [version] },
    version,
    actions: ACTIONS,
    record: {
      runId: view.id,
      status: "succeeded",
      view,
      totals: undefined,
      decisions: [],
      live: undefined,
    },
    parent: undefined,
    agent: "Support",
    graph: undefined,
    selected: true,
    saysPageStatus: true,
    atRest: true,
    last: true,
    level: "answers",
    setLevel: () => undefined,
    canRetry: false,
    selectedNodeId: undefined,
    link: "https://studio.example.test/#/r/fork",
    onSelectNode: () => undefined,
    onWhy: () => undefined,
    onPickVersion: () => undefined,
    onRetried: () => undefined,
    onDecided: () => undefined,
    canOpenRecord: true,
    primary: { kind: "composer" },
    activeDecision: undefined,
    onChooseDecision: () => undefined,
    onRetryPlan: () => undefined,
  };
}

describe("Compare on a fork is reached without scrolling the turn's ⋯", () => {
  it("lists Compare with the run it came from among the first two of a 13-item menu", () => {
    host = new ActionHost(() => <TurnView {...fork()} />);
    click(host, "turn-menu");
    const shown = items();
    expect(shown.length).toBeGreaterThanOrEqual(13);
    expect(shown.indexOf("turn-action-compare-parent")).toBeGreaterThanOrEqual(0);
    expect(shown.indexOf("turn-action-compare-parent")).toBeLessThan(2);
    click(host, "turn-action-compare-parent");
    expect(controls(host.tree, "run-compare")).toHaveLength(1);
  });
});

// A fork that edited the message: the Input step and the state both hold the new message, Output answered again, and
// the turn count went up. Three changes, each said once.
const before = {
  nodes: { input: { message: "a" }, final: { answer: "A" } },
  state: { message: "a", answer: "A", turn: 1 },
  steps: [{ nodeId: "input" }, { nodeId: "final" }],
};
const after = {
  nodes: { input: { message: "b" }, final: { answer: "B" } },
  state: { message: "b", answer: "B", turn: 2 },
  steps: [{ nodeId: "input" }, { nodeId: "final" }],
};
// The same pair read as two runs' steps: Output read the message Input wrote.
const runsBefore = {
  Input: { input: { message: "a" }, output: { message: "a" } },
  Output: { input: { message: "a" }, output: { answer: "A", turn: 1 } },
};
const runsAfter = {
  Input: { input: { message: "b" }, output: { message: "b" } },
  Output: { input: { message: "b" }, output: { answer: "B", turn: 2 } },
};

function said(
  words: "checkpoint" | "runs",
  from: unknown,
  to: unknown,
): { readonly summary: string; readonly listed: readonly string[] } {
  host = new ActionHost(() => (
    <ComparePanel
      from={{ label: "Branch 1" }}
      to={{ label: "Branch 2" }}
      before={from}
      after={to}
      testPrefix="panel"
      words={words}
    />
  ));
  const text = html();
  const summary = text.match(/class="field-diff-summary"[^>]*>([^<]*)</)?.[1] ?? "";
  const listed = [...text.matchAll(/<li[^>]*data-testid="panel-change"[^>]*>([^<]*)</g)].map(
    (match) => match[1]!,
  );
  host.unmount();
  host = undefined;
  return { summary, listed };
}

describe("Compare's count is the count of the changes it lists", () => {
  it.each([
    ["checkpoint", before, after],
    ["runs", runsBefore, runsAfter],
  ] as const)("says 3 over the three changes it lists, read as %s", (words, from, to) => {
    const { summary, listed } = said(words, from, to);
    expect(listed).toHaveLength(3);
    expect(Number(summary.match(/^(\d+) /)?.[1])).toBe(listed.length);
    expect(summary).toBe("3 fields changed");
  });

  it("says each change once, with the step that made it", () => {
    const { listed } = said("checkpoint", before, after);
    expect(listed.filter((line) => line.includes("message"))).toHaveLength(1);
    expect(listed.join("\n")).toContain(
      "Step &#x27;Input&#x27;: message changed from &quot;a&quot; to &quot;b&quot;",
    );
  });

  it("counts a step that ran by the lines it says", () => {
    const ran = {
      nodes: { draft: { content: "Draft text", toolResults: [], memoriesWritten: 0 } },
      state: {},
    };
    const { summary, listed } = said("checkpoint", { nodes: {}, state: {} }, ran);
    expect(Number(summary.match(/^(\d+) /)?.[1])).toBe(listed.length);
  });
});
