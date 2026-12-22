import type { Server, ServerResponse } from "node:http";

/** What a request that was still running when the server stopped is answered with (HTTP 503). */
export const WEB_STOPPING = "omega web is stopping, so this request was cancelled";

/** How long a stopping server waits for its cancelled requests to be answered before it drops the connections. */
const STOP_GRACE_MS = 2_000;

/** The agent work a web server is doing, so that a caller who leaves, or a server that stops, also stops the model call. */
export interface WebTurns {
  /** Whether the server has begun to stop. */
  stopping(): boolean;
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
    stopping: () => stopping,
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

/** Answer 503 to a request the stopping server cancelled. */
export function refuseWhileStopping(res: ServerResponse): void {
  res.writeHead(503, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ error: WEB_STOPPING }));
}
