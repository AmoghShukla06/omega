// The deployment stop state the page shares (S6): one concern. The Deploy panel's stop controls, the reader
// mounted with the page (DeploymentStopReader) and every stop refusal publish here, and each place runs start shows the
// stopped notice from it. One page has one connection, so the state is the page's. Every publish that reports a mode
// counts as a newer observation, so a stop read that started before one (a poll overtaken by the Deploy panel's confirmed
// resume) is dropped instead of putting the older mode back.

import { deploymentRefusal, stopRefusalText, type DeploymentStopMode } from "./stop-words.js";

export interface DeploymentStopView {
  /** null: not read (or not readable) on this server. */
  readonly mode: DeploymentStopMode | null;
  /** The server is omega serve (the resume path is the Deploy panel and POST /deployment/resume). */
  readonly served: boolean;
  /** omega serve for a project (app/header-actions.ts serveOwnStop): the words name this server. */
  readonly serveOwn?: boolean | undefined;
}

let view: DeploymentStopView = { mode: null, served: false };
/** Counts the publishes that reported a mode: a read is current only if none came after it started. */
let observed = 0;
const listeners = new Set<() => void>();

export function deploymentStopView(): DeploymentStopView { return view; }

export function subscribeDeploymentStop(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The observation count a stop read takes when it starts, to pass back to publishDeploymentStop with what it read. */
export function deploymentStopObserved(): number { return observed; }

/**
 * Publishes what a stop read, a stop or a resume reported. `since`: the count a read took when it started
 * (deploymentStopObserved); its result is dropped when a newer mode was published in between.
 */
export function publishDeploymentStop(next: Partial<DeploymentStopView>, since?: number): void {
  if (since !== undefined && since !== observed) return;
  if (next.mode !== undefined) observed += 1;
  // serveOwn says which omega serve this is, so it holds only while the page is served.
  const merged = { ...view, ...next, ...(next.served === false ? { serveOwn: undefined } : {}) };
  if (merged.mode === view.mode && merged.served === view.served && merged.serveOwn === view.serveOwn) return;
  view = merged;
  for (const listener of [...listeners]) listener();
}

/**
 * A 503 deployment_stopped refusal. A stop refusal says the deployment is stopped (an emergency already known stays one).
 * A control row regression confirms no stop mode (the server refuses work pending a current read), so the known mode stays.
 */
export function noteDeploymentStopRefusal(served: boolean, kind: "stopped" | "regressed"): void {
  if (kind === "regressed") { publishDeploymentStop({ served }); return; }
  publishDeploymentStop({ served, mode: view.mode === "emergency" ? "emergency" : "plain" });
}

/**
 * A refused run start (a rerun, fork, retry or Try this call run): for a 503 deployment_stopped refusal, notes the stop
 * (so the stopped notice shows) and returns its words for this server; undefined for any other failure.
 */
export function stopRefusalOf(error: unknown): string | undefined {
  const kind = deploymentRefusal(error);
  if (kind === undefined) return undefined;
  noteDeploymentStopRefusal(view.served, kind);
  return stopRefusalText(kind, view.served, view.serveOwn === true);
}
