// The stopped notice where runs start (S6): Home above the agent cards, the chat composer and the run composer
// say, in words, that the deployment is stopped or emergency-stopped and how to resume it. It reads the shared stop
// state (stop-state.ts), which DeploymentStopReader keeps current with the same GET /studio/v1/deployment/stop the
// Deploy panel reads. Nothing shows while the deployment runs or its state is unknown.

import { useEffect, useSyncExternalStore, type ReactElement } from "react";
import "./deployment-stop.css";
import { useConnection } from "../connection/ConnectionProvider.js";
import { deploymentStopObserved, deploymentStopView, publishDeploymentStop, subscribeDeploymentStop } from "./stop-state.js";
import {
  DEPLOYMENT_STOP_DOCS_LABEL, DEPLOYMENT_STOP_DOCS_URL, EMERGENCY_NOTICE, EMERGENCY_NOTICE_SERVER, RESUME_DEV, RESUME_SERVE_OWN, RESUME_SERVED, servedBy,
  STOPPED_NOTICE, STOPPED_NOTICE_SERVER, stopModeOf
} from "./stop-words.js";
import { serveOwnStop } from "../app/header-actions.js";

/** How often a page re-reads the stop state while it shows (or may need to show) the notice. */
export const DEPLOYMENT_STOP_READ_MS = 30_000;

export function DeploymentStopNotice(): ReactElement | null {
  const view = useSyncExternalStore(subscribeDeploymentStop, deploymentStopView, deploymentStopView);
  if (view.mode !== "plain" && view.mode !== "emergency") return null;
  return (
    <div className="deployment-stop-notice" role="status" data-testid="deployment-stop-notice" data-mode={view.mode}>
      <p><strong>{view.serveOwn === true ? (view.mode === "emergency" ? EMERGENCY_NOTICE_SERVER : STOPPED_NOTICE_SERVER)
        : view.mode === "emergency" ? EMERGENCY_NOTICE : STOPPED_NOTICE}</strong></p>
      <p>{view.serveOwn === true ? RESUME_SERVE_OWN : view.served ? RESUME_SERVED : RESUME_DEV}{" "}
        <a href={DEPLOYMENT_STOP_DOCS_URL} target="_blank" rel="noopener noreferrer">{DEPLOYMENT_STOP_DOCS_LABEL}</a></p>
    </div>
  );
}

/**
 * Keeps the shared stop state current while the page is connected: it reads the stop on every accepted key (omega dev
 * serves the same GET, so a page opened on a stopped server shows the notice before anything is sent), and again every
 * 30 s under omega serve or while the stop holds. A read that a newer stop, resume or refusal overtook is dropped.
 */
export function DeploymentStopReader(): null {
  const { connection, gate, epoch } = useConnection();
  const ready = gate.kind === "ready";
  const served = servedBy(connection.info);
  // Under omega serve for a project, the notice and the refusals name this server (undefined elsewhere, as the view starts).
  const serveOwn = serveOwnStop(connection.info) || undefined;
  const view = useSyncExternalStore(subscribeDeploymentStop, deploymentStopView, deploymentStopView);
  const poll = served || view.mode === "plain" || view.mode === "emergency";
  useEffect(() => { publishDeploymentStop({ served, serveOwn }); }, [served, serveOwn]);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    const read = () => {
      const since = deploymentStopObserved();
      // Started inside a promise, so a client that cannot read the stop fails the read, not the render.
      void Promise.resolve().then(() => connection.call((client) => client.getDeploymentStop())).then((state) => {
        const mode = stopModeOf(state);
        if (live && mode !== null) publishDeploymentStop({ mode }, since);
      }, () => { /* Keep the known state: a failed read does not prove the stop lifted. */ });
    };
    read();
    const timer = poll ? setInterval(read, DEPLOYMENT_STOP_READ_MS) : undefined;
    return () => { live = false; if (timer !== undefined) clearInterval(timer); };
  }, [connection, epoch, ready, poll]);
  return null;
}
