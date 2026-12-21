// Waiting for a served project to answer: one concern. Polls GET /health until it answers 200 for the
// expected revision, fails fast when the caller says the server is gone (its container exited), and gives
// up after the timeout with the last answer it had.

import type { ServeHealthBody } from "../serve/health.js";

export interface HealthWaitOptions {
  /** The revision /health must report (a deploy stamps it). */
  readonly revision?: number;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  /** Checked between polls: false means the server is gone and waiting is pointless. */
  readonly alive?: () => Promise<boolean>;
}

export class HealthWaitError extends Error {
  constructor(
    message: string,
    readonly last: string,
    readonly terminalEntryDiagnostics?: NonNullable<ServeHealthBody["entryDiagnostics"]>
  ) {
    super(message);
    this.name = "HealthWaitError";
  }
}

export async function waitForHealth(baseUrl: string, options: HealthWaitOptions = {}): Promise<ServeHealthBody> {
  const deadline = Date.now() + (options.timeoutMs ?? 90_000);
  let last = "no answer yet";
  for (;;) {
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(3_000) });
      const body = await response.json() as ServeHealthBody;
      last = `${response.status} ${JSON.stringify(body)}`;
      if (response.status === 200 && (options.revision === undefined || body.deployment?.revision === options.revision)) return body;
      if (
        response.status === 503 &&
        (options.revision === undefined || body.deployment?.revision === options.revision) &&
        body.status === "unavailable" &&
        body.worker === "ready" &&
        Array.isArray(body.entryDiagnostics) &&
        body.entryDiagnostics.length > 0
      ) {
        throw new HealthWaitError(
          `The server finished starting with failed entries (last: ${last}).`,
          last,
          body.entryDiagnostics
        );
      }
    } catch (error) {
      if (error instanceof HealthWaitError && error.terminalEntryDiagnostics !== undefined) throw error;
      last = error instanceof Error ? error.message : String(error);
    }
    if (options.alive !== undefined && !(await options.alive())) throw new HealthWaitError(`The server stopped before it was healthy (last: ${last}).`, last);
    if (Date.now() > deadline) throw new HealthWaitError(`The server was not healthy in time (last: ${last}).`, last);
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 500));
  }
}
