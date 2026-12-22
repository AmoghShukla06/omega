// @vitest-environment jsdom
// A run's map and the graph it is drawn on (walk-lead gd48 S6). The page reads only the entry's current graph
// (GET .../entries/{id}/graph): Studio records a run's node fingerprints (studio_run_graphs), not a graph the map can draw.
// So a shown run whose code changed since it ran (its drift says `older`) says so on the map in one short line, and a
// run on the current graph, or another run's drift, adds nothing. EntryView draws the line in the map's place. Real
// component on a mocked drift read; deterministic component rendering in jsdom, not browser evidence.
import type { StudioRunDrift } from "@omega/studio-protocol/client";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const held = vi.hoisted(() => ({ drift: undefined as unknown }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => held.drift }));

import { MapGraphNote, MAP_CURRENT_GRAPH } from "./MapGraphNote.js";

const drift = (graph: StudioRunDrift["graph"], runId = "run_1"): StudioRunDrift => ({
  runId, entryId: "router", graph, basis: "recorded", ranOn: null, current: null, changedNodes: [], removedNodes: ["fast"], addedNodes: ["express"],
  label: graph === "older" ? "Ran on an older graph · 2 nodes changed" : null, checkpoints: []
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; held.drift = undefined; });

function show(runId: string | undefined): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<div className="map-view"><MapGraphNote runId={runId} status="succeeded" /></div>));
  return host;
}

describe("a run's map says which graph it is drawn on", () => {
  it("says in one line that the map shows the current graph when the run ran on an older one", () => {
    held.drift = drift("older");
    const line = show("run_1").querySelector('[data-testid="map-current-graph"]');
    expect(line?.textContent).toBe("The map shows the current graph; this turn ran on an older one.");
    expect(MAP_CURRENT_GRAPH).toBe("The map shows the current graph; this turn ran on an older one.");
  });

  it("adds nothing for a run on the current graph, another run's drift, or no run", () => {
    held.drift = drift("current");
    expect(show("run_1").querySelector('[data-testid="map-current-graph"]')).toBeNull();
    act(() => root?.unmount()); host?.remove();
    held.drift = drift("older", "run_2");
    expect(show("run_1").querySelector('[data-testid="map-current-graph"]')).toBeNull();
    act(() => root?.unmount()); host?.remove();
    held.drift = drift("older");
    expect(show(undefined).querySelector('[data-testid="map-current-graph"]')).toBeNull();
  });

  it("is drawn in the map's place for the run shown at the root of the map", () => {
    const source = readFileSync(path.join(process.cwd(), "src/app/EntryView.tsx"), "utf8");
    expect(/<MapGraphNote runId=\{readRunId\} status=\{model\?\.status\} \/>/.test(source), "EntryView renders the note for the run it read").toBe(true);
  });
});
