// Journey step 4: a turn paused before Support says the steps that ran so far, and a steps group says as many
// steps as it lists. Input → Support → Output, paused before Support: Input has run, Support has not, so the paused
// card says "1 step so far" (not "2 steps so far" beside one finished step). Once Continue runs Support and the
// answer, the group says "3 steps" and opens to those three steps (Input, Support, Output), with the Paused wait row
// between them, not two rows under "3 steps".
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument, StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { stepRows } from "./step-rows.js";
import { StepsGroup, type StopKind } from "./StepsGroup.js";

const step = (nodeId: string, kind: string, superstep: number) => ({
  nodeId, kind, status: "succeeded", superstep, startedAt: "2026-11-29T10:00:00.000Z", endedAt: "2026-11-29T10:00:01.000Z", input: null, output: { text: "ok" }
});
const graph = { nodes: [
  { id: "input", kind: "input", label: "Input" }, { id: "support", kind: "agent", label: "Support" }, { id: "output", kind: "output", label: "Output" }
] } as unknown as StudioGraphDocument;
const pause: StudioInterrupt = {
  id: "bp", runId: "run_1", threadId: "t", entryId: "support", workflowId: "support", kind: "breakpoint", nodeId: "support", label: null, key: "bp",
  checkpointId: "cp", reason: "Paused before Support.", input: {}, answerSchema: null, tool: null, decisions: ["continue"],
  breakpoint: { before: ["support"], after: [], nextNodeIds: ["support"] }, status: "resolved",
  createdAt: "2026-11-29T10:00:01.000Z", updatedAt: "2026-11-29T10:00:09.600Z", expiresAt: null,
  resolution: { decision: "continue", reason: null, answer: null, actor: "local", resolvedAt: "2026-11-29T10:00:09.600Z", receiptId: "rc" }
} as unknown as StudioInterrupt;
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

const render = (view: StudioRunView, rows: ReturnType<typeof stepRows>, stopped?: StopKind) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <StepsGroup runId="run_1" agent="Support" rows={rows} totals={undefined} view={view} running={false} stopped={stopped} level="answers"
      changed="" selectedNodeId={undefined} onSelectNode={() => undefined} />
  </ConnectionProvider>
);
const lineOf = (html: string) => /<span class="steps-line">([^<]*)<\/span>/.exec(html)?.[1];
/** The steps the open group lists (its wait rows are a person's time, not steps), by node, in order. */
const listedSteps = (html: string) => [...html.matchAll(/<li class="step-row[^"]*" data-testid="step-(?:row|end)" data-step-node="([^"]+)" data-kind="(step|end)"/g)]
  .map((match) => match[1]);

describe("journey step 4: a paused turn's step count", () => {
  it("counts the steps that ran, not the step the turn is paused before", () => {
    const view = { status: "paused", checkpoints: [], steps: [step("input", "input", 0)],
      pause: { kind: "breakpoint", checkpointId: "cp", before: ["support"], after: [], nextNodeIds: ["support"], reason: "Paused before Support." } } as unknown as StudioRunView;
    const rows = stepRows({ view, status: "paused", graph, totals: undefined, decisions: [{ ...pause, status: "pending", resolution: null } as StudioInterrupt], live: { support: "paused" } });
    const html = render(view, rows, "paused");
    expect(lineOf(html)).toBe("Support is paused · 1 step so far");
    // The one step that ran is listed, Done, with the step it is paused before after it.
    expect(listedSteps(html)).toEqual(["input", "support"]);
  });

  it("opens a group labelled N steps to N steps", () => {
    const view = { status: "succeeded", checkpoints: [], steps: [step("input", "input", 0), step("support", "agent", 1), step("output", "output", 2)] } as unknown as StudioRunView;
    const rows = stepRows({ view, status: "succeeded", graph, totals: undefined, decisions: [pause] });
    const html = render(view, rows, undefined);
    const open = renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <StepsGroup runId="run_1" agent="Support" rows={rows} totals={undefined} view={view} running={false} level="steps"
          changed="" selectedNodeId={undefined} onSelectNode={() => undefined} />
      </ConnectionProvider>
    );
    expect(lineOf(html)).toBe("Support worked on it · 3 steps");
    expect(listedSteps(open)).toEqual(["input", "support", "output"]);
    expect(open).toContain('data-testid="step-row" data-step-node="support" data-kind="wait"');
  });
});
