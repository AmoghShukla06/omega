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

/** How long the requests being answered may still run when `omega web` is stopped. With the time to send the last answers, it fits the 10 s `docker stop` waits. */
export const WEB_STOP_TURN_MS = 5_000;
/** How long the last answers may take to reach their callers before the connections are dropped. */
const WEB_STOP_SEND_MS = 2_000;

/** The agent work a web server is doing, so that a caller who leaves, or a server that stops, also stops the model call. */
export interface WebTurns {
  /** Why the request behind `signal` was cancelled; undefined when it was not. A request that fails by itself while the server stops was not cancelled. */
  cancelled(signal: AbortSignal): WebTurnFailure | undefined;
  /** How many requests are running agent work now. */
  running(): number;
  /** A signal for one request's agent work. It fires when the caller hangs up before the reply is written, and when the server stops. */
  signalFor(res: ServerResponse): AbortSignal;
  /** Take no new request, give the running ones `graceMs` to finish (less when `now` fires), cancel the rest, and resolve with how many were cancelled once every connection is closed. */
  stop(server: Server, graceMs?: number, now?: AbortSignal): Promise<number>;
}

export function createWebTurns(sendMs: number = WEB_STOP_SEND_MS): WebTurns {
  const open = new Map<AbortController, ServerResponse>();
  let stopping = false;
  let onIdle: () => void = () => undefined;
  return {
    cancelled: (signal) => (signal.aborted ? (stopping ? STOPPING : CALLER_LEFT) : undefined),
    running: () => open.size,
    signalFor(res) {
      const controller = new AbortController();
      if (stopping) controller.abort();
      open.set(controller, res);
      const { socket } = res;
      res.on("close", () => {
        open.delete(controller);
        if (!res.writableFinished) controller.abort();
        if (stopping) socket?.destroySoon(); // a kept-alive connection would hold the server open
        if (open.size === 0) onIdle();
      });
      return controller.signal;
    },
    async stop(server, graceMs = 0, now) {
      stopping = true;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      if (graceMs > 0 && open.size > 0 && now?.aborted !== true) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, graceMs);
          onIdle = () => {
            clearTimeout(timer);
            resolve();
          };
          now?.addEventListener("abort", onIdle, { once: true });
        });
      }
      const cut = [...open].filter(([, res]) => !res.writableEnded);
      for (const [controller] of cut) controller.abort();
      // A client that never reads its answer must not keep the process alive.
      const drop = setTimeout(() => server.closeAllConnections(), sendMs);
      await closed;
      clearTimeout(drop);
      return cut.length;
    },
  };
}

/** Answer a request whose agent work failed: the status, and `{ error }` with the reason. */
export function answerFailure(res: ServerResponse, failure: WebTurnFailure): void {
  res.writeHead(failure.status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ error: failure.message }));
}
