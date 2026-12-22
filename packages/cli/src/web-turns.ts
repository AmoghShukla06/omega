import type { Server, ServerResponse } from "node:http";
import type { WebTurnFailure } from "./web-turn-failure.js";

/** What a request that was still running when the server stopped is answered with. */
const STOPPING: WebTurnFailure = {
  status: 503,
  message: "omega web is stopping, so this request was cancelled",
};

/** What the traces say about a request whose caller did not wait for the answer; nobody reads the reply itself. */
const CALLER_LEFT: WebTurnFailure = {
  status: 499,
  message: "cancelled: the page or program that asked left before the answer was ready",
};

/** How long a stopping server waits for its cancelled requests to be answered before it drops the connections. */
const STOP_GRACE_MS = 2_000;

/** The agent work a web server is doing, so that a caller who leaves, or a server that stops, also stops the model call. */
export interface WebTurns {
  /** Why the request behind `signal` was cancelled; undefined when it was not. */
  cancelled(signal: AbortSignal): WebTurnFailure | undefined;
  /** How many requests are running agent work now. */
  running(): number;
  /** A signal for one request's agent work. It fires when the caller hangs up before the reply is written, and when the server stops. */
  signalFor(res: ServerResponse): AbortSignal;
  /** Take no new request, cancel the running ones, and resolve once every connection is closed. */
  stop(server: Server): Promise<void>;
}

export function createWebTurns(graceMs: number = STOP_GRACE_MS): WebTurns {
  const open = new Set<AbortController>();
  let stopping = false;
  return {
    cancelled: (signal) => (stopping ? STOPPING : signal.aborted ? CALLER_LEFT : undefined),
    running: () => open.size,
    signalFor(res) {
      const controller = new AbortController();
      if (stopping) controller.abort();
      open.add(controller);
      res.on("close", () => {
        open.delete(controller);
        if (!res.writableFinished) controller.abort();
      });
      return controller.signal;
    },
    stop: (server) =>
      new Promise<void>((resolve) => {
        stopping = true;
        // A client that never reads its answer must not keep the process alive.
        const drop = setTimeout(() => server.closeAllConnections(), graceMs);
        server.close(() => {
          clearTimeout(drop);
          resolve();
        });
        for (const controller of open) controller.abort();
      }),
  };
}

/** Answer a request whose agent work failed: the status, and `{ error }` with the reason. */
export function answerFailure(res: ServerResponse, failure: WebTurnFailure): void {
  res.writeHead(failure.status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ error: failure.message }));
}
