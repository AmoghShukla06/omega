// @vitest-environment jsdom
// "Can't fork" names a way forward (walk-lead gd48 S6). A step whose checkpoint relies on a removed node keeps its
// grey chip word for word, and beside it the step panel names what the server allows. After a node is removed or renamed
// the workflow graph changed, and Studio refuses every fork and state write under a changed graph (studio fork-plan.ts
// :136, fork-graph-change.test.ts), so an earlier step is no way out: the next step is a new run, from the composer where
// the page can run the agent, else what unblocks one (an entry gone, code that does not load, a page that does not run it).
// The fork panel's refusal (409 checkpoint_not_forkable) keeps the server's words and adds the next step after them,
// unless the server's own words name one. Real components on a mocked drift read; deterministic component interactions
// in jsdom, not browser evidence.
import type { StudioCheckpoint, StudioRunDrift, StudioRunView } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const held = vi.hoisted(() => ({ drift: undefined as unknown }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => held.drift }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { info: undefined } }) }));

import { ForkabilityChip } from "../drift/ForkabilityChip.js";
import { runFromView } from "../run/run-model.js";
import { ForkPreview } from "./ForkPreview.js";
import { refusalWords } from "./fork-words.js";

const at = (second: number) => new Date(Date.parse("2026-11-28T10:00:00.000Z") + second * 1000).toISOString();
const cp = (id: string, superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id, phase: "after_superstep", superstep, createdAt: at(superstep + 0.6), completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...next], state: { at: id }
});
const view = {
  id: "run_1", status: "succeeded", threadId: null,
  checkpoints: [cp("c0", 0, ["route"]), cp("c1", 1, ["fast"]), cp("c2", 2, ["final"]), cp("c3", 3, [])],
  steps: []
} as unknown as StudioRunView;
const run = runFromView(view);
const REMOVED = "Can't fork: node `fast` no longer exists";
const drift = (forkable: Record<string, "ok" | "warn" | "blocked">, graph: StudioRunDrift["graph"] = "older", reason = REMOVED): StudioRunDrift => ({
  runId: "run_1", entryId: "router", graph, basis: "recorded", ranOn: null, current: null, changedNodes: [], removedNodes: ["fast"], addedNodes: [], label: null,
  checkpoints: Object.entries(forkable).map(([checkpointId, value]) => value === "blocked"
    ? { checkpointId, forkable: value, reason, nodes: reason === REMOVED ? ["fast"] : [] }
    : { checkpointId, forkable: value, reason: value === "warn" ? "Code changed since this run · 1 node" : null, nodes: value === "warn" ? ["fast"] : [] })
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; held.drift = undefined; vi.restoreAllMocks(); });

function show(index: number, readOnly = false): { page: HTMLElement; openFork: ReturnType<typeof vi.fn> } {
  const openFork = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const checkpointId = run.checkpoints[index]!.id;
  act(() => root!.render(<section data-testid="step-panel">
    <ForkabilityChip runId={run.runId} status={run.status} checkpointId={checkpointId} readOnly={readOnly} />
  </section>));
  return { page: host, openFork };
}

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

describe("a step that can't be forked names a next step", () => {
  const next = (page: HTMLElement) => page.querySelector('[data-testid="fork-next-step"]');

  it("keeps the chip's words and names a new run from the composer, not an earlier step the changed graph refuses", () => {
    held.drift = drift({ c0: "warn", c1: "warn", c2: "blocked", c3: "blocked" });
    const { page, openFork } = show(2);
    expect(page.querySelector('[data-testid="forkability"]')!.textContent).toBe("Can't fork: node fast no longer exists");
    expect(next(page)?.textContent).toBe("Start a new run from the composer instead.");
    expect(next(page)!.querySelector("button"), "no control that opens a fork the server refuses").toBeNull();
    expect(openFork).not.toHaveBeenCalled();
  });

  it("names what unblocks a new run where the entry is gone or its code does not load", () => {
    held.drift = drift({ c0: "blocked", c1: "blocked", c2: "blocked", c3: "blocked" }, "unknown", "Can't fork: entry `router` is no longer in this project");
    expect(next(show(2).page)?.textContent).toBe("Start a new run from an agent in this project.");
    act(() => root?.unmount()); host?.remove();
    held.drift = drift({ c0: "blocked", c1: "blocked", c2: "blocked", c3: "blocked" }, "unknown", "Can't fork: entry `router` didn't load");
    expect(next(show(2).page)?.textContent).toBe("Fix the load error, then start a new run.");
  });

  it("does not send a page that cannot run the agent to the composer (read only)", () => {
    held.drift = drift({ c0: "warn", c1: "warn", c2: "blocked", c3: "blocked" });
    expect(next(show(2, true).page)?.textContent).toBe("Start a new run once this agent can run here.");
  });

  it("adds nothing beside a step that can be forked", () => {
    held.drift = drift({ c0: "warn", c1: "warn", c2: "blocked", c3: "blocked" });
    expect(next(show(1).page)).toBeNull();
  });
});

describe("the fork panel's Can't fork refusal names a next step", () => {
  it("keeps the server's words and adds the next step for a removed node", () => {
    const words = refusalWords("checkpoint_not_forkable", "Can't fork: node `fast` no longer exists", { checkpointId: "c2", nodeIds: ["fast"] });
    expect(words.text).toBe("Can't fork: node `fast` no longer exists");
    expect(words.next).toBe("Start a new run from the composer instead.");
  });

  it("names a new run for a changed graph and for a run whose graph Studio does not hold", () => {
    expect(refusalWords("checkpoint_not_forkable", "Can't fork: the workflow graph changed since this checkpoint was written.", { refusal: "graph_changed" }).next)
      .toBe("Start a new run from the composer instead.");
    expect(refusalWords("checkpoint_not_forkable", "Can't fork: Studio does not hold the graph and input run run_1 executed", { runId: "run_1" }).next)
      .toBe("Start a new run from the composer instead.");
  });

  it("adds nothing when the server's words name the way already", () => {
    expect(refusalWords("checkpoint_not_forkable", "Omega Agents sessions are append-only; start a new thread instead", {}).next).toBeUndefined();
    expect(refusalWords("checkpoint_not_forkable", "A bridge graph's nodes are its own Python code; edit state instead", {}).next).toBeUndefined();
    expect(refusalWords("checkpoint_not_forkable", "This bridge process is older and cannot apply state edits; upgrade the omega_bridge package", {}).next).toBeUndefined();
  });

  it("shows the next step after the refusal in the panel", () => {
    const refusal = refusalWords("checkpoint_not_forkable", "Can't fork: node `fast` no longer exists", { nodeIds: ["fast"] });
    const markup = renderToStaticMarkup(<ForkPreview preview={{ state: "refused", refusal }} acknowledged={false} acknowledge={() => undefined} moveTo={() => undefined} />);
    expect(text(markup)).toBe("Can't fork: node `fast` no longer exists Start a new run from the composer instead.");
    expect(markup).toContain('data-testid="fork-refusal-next"');
  });
});
