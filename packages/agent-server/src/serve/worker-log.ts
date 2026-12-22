// What the server's log says when the project's worker goes away and comes back.
import type { StudioDevEvent } from "@omega/studio-protocol";

/** The log line for a worker event, or undefined for one that needs none. */
export function serveWorkerLine(event: StudioDevEvent): string | undefined {
  switch (event.kind) {
    case "studio.worker.exited": {
      const runs =
        event.inFlight === 0
          ? ""
          : `; ${event.inFlight} run(s) it was executing are interrupted and can be continued`;
      return `the project's worker (pid ${event.pid}) exited on its own (${event.signal ?? `code ${event.code}`})${runs}`;
    }
    case "studio.worker.reloaded":
      return `the project's worker is running again (pid ${event.pid})`;
    case "studio.worker.failed":
      return `the project's worker ${event.failure === "crashes" ? "is not running" : "could not load the project"}: ${event.problem}. Runs are refused and /health answers 503 until it runs`;
    default:
      return undefined;
  }
}
