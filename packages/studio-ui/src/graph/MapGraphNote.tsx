// The map's one line for a run whose code changed since it ran: the page draws a run on the graph its entry
// declares (GET .../entries/{id}/graph), as Studio records only each run's node fingerprints (studio_run_graphs), not a
// graph to draw. So where the run's drift says `older`, the map says it shows the current graph; a run on the current
// graph adds nothing. The story's "Ran on an older graph · N nodes changed" lists which nodes changed.

import type { ReactElement } from "react";
import { useRunDrift } from "../drift/useRunDrift.js";
import "../drift/drift.css";

export const MAP_CURRENT_GRAPH = "The map shows the current graph; this turn ran on an older one.";

export function MapGraphNote({ runId, status }: { readonly runId: string | undefined; readonly status: string | undefined }): ReactElement | null {
  const drift = useRunDrift(runId, status);
  if (runId === undefined || drift === undefined || drift.runId !== runId || drift.graph !== "older") return null;
  return <p role="status" className="quiet map-graph-note" data-testid="map-current-graph">{MAP_CURRENT_GRAPH}</p>;
}
