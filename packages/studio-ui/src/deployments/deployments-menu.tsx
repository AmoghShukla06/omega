// the Deployments sheet's registration (app/lazy-sheets.tsx), its frame and its loading line. The sheet's code
// (DeploymentsSheet.tsx) is its own chunk (deploymentssheet, app/lazy-chunk.ts) that opens in the frame its shell shows. Only the
// Deploy sheet opens it, so none of this is in the page's first load.

import type { ReactElement, ReactNode } from "react";
import type { StudioLocalDeployment, StudioLocalDeploymentStatus } from "@omega/studio-protocol/client";
import { SheetFrame, chunkLine } from "../app/chunk-frame.js";
import { importChunk, lazyChunk, type ChunkShellState } from "../app/lazy-chunk.js";

export const DEPLOYMENTS_LOADING = "Reading this project's deployments…";
export const DEPLOYMENTS_REREAD_MS = 5_000;
/** The window event a stop or resume made in the Deploy or Stop panel sends, so an open Deployments sheet reads its rows again. */
export const DEPLOYMENT_STOP_CHANGED = "omega:deployment-stop-changed";
/** Tells an open Deployments sheet that a stop or resume was made here. */
export function announceDeploymentStopChange(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DEPLOYMENT_STOP_CHANGED));
}
export const DEPLOYMENTS_SERVE_ONLY = "Deployments are listed by omega serve.";

/** A deployment's state as a row shows it (the Deployments sheet and, under omega serve, the Deploy sheet). */
export const STATE_WORDS: Readonly<Record<StudioLocalDeploymentStatus, string>> = {
  live: "Live", stopped: "Stopped", deploying: "Deploying", failed: "Failed", none: "Not serving", unknown: "Status unknown"
};

/** What a row says when Docker answered that a live deployment's container does not exist or is not running (`container: "gone"`). */
export const DEPLOYMENT_CONTAINER_HINT = "The container is not running; redeploy to start it again";

/** A deployment that reads unknown because Docker answered that its live container is gone: its row shows DEPLOYMENT_CONTAINER_HINT. */
export const deploymentContainerGone = (item: StudioLocalDeployment): boolean => item.status === "unknown" && item.container === "gone";

/** The URL as a link only when it is the loopback address the API names; any other text is not opened. */
export const openableDeploymentUrl = (url: string | null): string | null => (url !== null && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url) ? url : null);

/** The Runs page of a deployment's own Studio, for a deployment whose server answers (live, or stopped through it); else null. */
export function deploymentRunsHref(item: StudioLocalDeployment): string | null {
  const url = openableDeploymentUrl(item.url);
  return url !== null && (item.status === "live" || (item.status === "stopped" && item.stoppedBy !== undefined)) ? `${url}/#/runs` : null;
}

/**
 * A deployment's runs: a link to the Runs page of its own Studio (its loopback address), with the count omega serve read from its
 * running server (`runCount`), or "Runs" when no count was read. Only for a deployment whose server answers: live, or stopped
 * through that server (`stoppedBy`). Its Studio asks for the deployment's own key; this page holds none.
 */
export function DeploymentRunsLink({ item }: { readonly item: StudioLocalDeployment }): ReactElement | null {
  const href = deploymentRunsHref(item);
  if (href === null) return null;
  const count = item.runCount;
  const words = count === undefined ? "Runs" : `${count} ${count === 1 ? "run" : "runs"}`;
  return <a data-testid="deployment-runs" href={href} target="_blank" rel="noopener noreferrer"
    aria-label={`${item.name}: ${words} in its own Studio`} title="Opens the deployment's own Studio, which asks for its key">{words}</a>;
}

export function DeploymentsFrame(props: {
  readonly close: () => void; readonly busy: boolean; readonly children?: ReactNode; readonly retry?: ChunkShellState["retry"];
}): ReactElement {
  return <SheetFrame title="Deployments" titleId="deployments-title" description="This project's local deployments, as omega deploy --local-docker recorded them."
    className="deployments-sheet" contentClassName="deployments-content" testId="deployments-sheet" closeTestId="deployments-close" {...props} />;
}

/** The sheet's reading line, spoken as it changes. */
export const DeploymentsLine = ({ text }: { readonly text: string }): ReactElement => <p className="muted" role="status">{text}</p>;

/** What the Deployments sheet shows while its chunk is held. */
export function DeploymentsShell({ close, failed, retry }: { readonly close: () => void } & ChunkShellState): ReactElement {
  return <DeploymentsFrame close={close} busy={!failed} retry={retry}>
    <DeploymentsLine text={chunkLine("Deployments", DEPLOYMENTS_LOADING, failed, retry)} />
  </DeploymentsFrame>;
}

/** The Deployments sheet (DeploymentsSheet.tsx), opened from the Deploy sheet (app/DeployPanel.tsx). */
export const DeploymentsSheet = /* @__PURE__ */ lazyChunk<{ readonly close: () => void }>(
  (retry) => importChunk(retry, "deploymentssheet", () => import("./DeploymentsSheet.js")).then((module) => module.DeploymentsSheet),
  { label: "Deployments", Shell: DeploymentsShell });
