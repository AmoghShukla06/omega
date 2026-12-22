// The header's Deploy and Stop or resume sheets (DeployAction.tsx): Deploy reads the project's deployment status, deploys it, shows
// its log, its address and a newly issued token; Stop or resume reads whether the served deployment accepts new runs and stops or
// resumes it. This code is its own chunk, loaded the first time one of the sheets opens, so the page's first load does not carry
// sheets most visits never open (build/budgets.mjs). The header's buttons, and why one is refused, stay in DeployAction.tsx; the
// sheets' loading frames are in deploy-menu.tsx. DeployPanel.tsx re-exports DeployPanel for DeployTrigger's own chunk.
// Under omega serve started for a project (its info names no deployment), Deploy shows the command that deploys the project and
// its local deployments (GET /studio/v1/deployments), each whose server answers linked to its own Studio's Runs page with its run
// count, and each that reads unknown because Docker answered that its container is gone with DEPLOYMENT_CONTAINER_HINT. A
// deployment's own Studio (its info names the deployment) says it cannot deploy itself.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import type { StudioDeploySnapshot } from "@omega/studio-protocol";
import type { StudioLocalDeployment } from "@omega/studio-protocol/client";
import { StudioClientError } from "@omega/studio-protocol/client";
import { readModelNeed, type StudioModelNeed } from "../add-model/model-access.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { served, servedForProject, serveOwnStop } from "./header-actions.js";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { SheetClose } from "./chunk-frame.js";
import { useModalFocus } from "./useModalFocus.js";
import { ModalSlot, newModalSlot, ownsModalFocus } from "./modal-stack.js";
import { LazyDeploymentsSheet } from "./lazy-sheets.js";
import {
  announceDeploymentStopChange, DEPLOYMENT_CONTAINER_HINT, deploymentContainerGone, DEPLOYMENT_STOP_CHANGED, DEPLOYMENTS_REREAD_MS, DeploymentRunsLink, deploymentRunsHref, STATE_WORDS
} from "../deployments/deployments-menu.js";

const PROVIDER_SECRET_ENV_VARS: Readonly<Record<string, string>> = {
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  google: "GEMINI_API_KEY",
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  xai: "XAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  mistral: "MISTRAL_API_KEY",
  futureagi: "AGENTCC_API_KEY",
  vertex: "GOOGLE_APPLICATION_CREDENTIALS"
};

function envVarsForModelNeed(need: StudioModelNeed): readonly string[] {
  const vars = new Set<string>();
  const addProvider = (id: string | undefined) => {
    if (typeof id !== "string") return;
    const mapped = PROVIDER_SECRET_ENV_VARS[id.trim().toLowerCase()];
    if (mapped !== undefined) vars.add(mapped);
  };
  if (need.provider !== null) addProvider(need.provider.id);
  for (const m of need.models ?? []) addProvider(m.provider);
  if (typeof need.model === "string" && need.model.includes(":")) {
    addProvider(need.model.split(":")[0]);
  }
  return [...vars];
}

/** Under omega serve, the deployment and live revision this page is served by (its info's `deployment`), else null. */
function servedDeployment(info: unknown): { readonly name: string; readonly revision: number } | null {
  if (!served(info)) return null;
  const stamp: unknown = Object.hasOwn(info as object, "deployment") ? Reflect.get(info as object, "deployment") : null;
  if (typeof stamp !== "object" || stamp === null || !Object.hasOwn(stamp, "name") || !Object.hasOwn(stamp, "revision")) return null;
  const name: unknown = Reflect.get(stamp, "name"), revision: unknown = Reflect.get(stamp, "revision");
  return typeof name === "string" && name !== "" && typeof revision === "number" && Number.isSafeInteger(revision) ? { name, revision } : null;
}

/** The command that deploys the project, shown where this server does not deploy it. */
const DEPLOY_COMMAND = "omega deploy --local-docker";

/** Under omega serve for a project: the command that deploys it and its local deployments, each linked to its own Studio's runs. */
function ServeDeployments(): ReactElement {
  const { connection } = useConnection();
  const [list, setList] = useState<readonly StudioLocalDeployment[] | "loading" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const pending = useRef(false);
  // Re-read on a stop or resume here, every DEPLOYMENTS_REREAD_MS while visible (skipping overlapping ticks), and once when visible again.
  useEffect(() => {
    const again = () => setAttempt((count) => count + 1);
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => { if (timer !== undefined) { clearInterval(timer); timer = undefined; } };
    const arm = () => { stop(); if (document.visibilityState === "visible") timer = setInterval(() => { if (document.visibilityState === "visible" && !pending.current) again(); }, DEPLOYMENTS_REREAD_MS); };
    const visibility = () => { arm(); if (document.visibilityState === "visible") again(); };
    arm(); window.addEventListener(DEPLOYMENT_STOP_CHANGED, again); document.addEventListener("visibilitychange", visibility);
    return () => { stop(); window.removeEventListener(DEPLOYMENT_STOP_CHANGED, again); document.removeEventListener("visibilitychange", visibility); };
  }, []);
  useEffect(() => {
    let live = true;
    pending.current = true;
    connection.call((api) => api.listLocalDeployments()).then(
      (items) => { if (!live) return; pending.current = false; setList(items); },
      () => { if (!live) return; pending.current = false; setList((before) => typeof before === "string" ? "failed" : before); }
    );
    return () => { live = false; };
  }, [connection, attempt]);
  return <div className="deploy-local">
    <p className="muted">omega serve does not deploy this project. To deploy it, run <code data-testid="deploy-command">{DEPLOY_COMMAND}</code> in its folder.</p>
    {list === "loading" ? <p className="muted" role="status">Reading this project&apos;s local deployments…</p>
      : list === "failed" ? <p role="status">The local deployments did not load. Deployments… reads them again.</p>
      : list.length === 0 ? <p className="muted" data-testid="deploy-local-deployments-none">This project has no local deployments.</p>
      : <ul className="preset-list deployments-list" data-testid="deploy-local-deployments" aria-label="Local deployments">
        {list.map((item) => <li key={item.name} className="preset-row" data-testid="deploy-local-deployment-row" data-name={item.name}>
          <span className="preset-row-name"><span data-testid="deployment-name">{item.name}</span>{" · "}<span data-testid="deployment-state">{STATE_WORDS[item.status]}</span></span>
          <span className="quiet preset-row-detail">
            <span data-testid="deployment-revision">{item.currentRevision === null ? "No current revision" : `Revision ${item.currentRevision}`}</span>
            {deploymentRunsHref(item) !== null && <>{" · "}<DeploymentRunsLink item={item} /></>}
            {item.status === "stopped" && <>{" · "}<span data-testid="deployment-start-hint">{item.stoppedBy !== undefined
              ? <>Resume it in its own Studio, or run <code>omega deploy start --local-docker --name {item.name} --yes</code> in the project folder.</>
              : <>Studio does not start it: run <code>omega deploy start --local-docker --name {item.name}</code> in the project folder.</>}</span></>}
            {deploymentContainerGone(item) && <>{" · "}<span data-testid="deployment-container-hint">{DEPLOYMENT_CONTAINER_HINT}</span></>}
          </span>
        </li>)}
      </ul>}
  </div>;
}

/** Under omega dev: shows this project's local Docker deployments (.omega/deploy/local/*) with live state, 5s re-read, and Stop/Resume controls. */
function DevLocalDeployments({
  refreshKey,
  onItems
}: {
  readonly refreshKey: string;
  readonly onItems: (items: readonly StudioLocalDeployment[]) => void;
}): ReactElement | null {
  const { connection, epoch } = useConnection();
  const api = useSyncExternalStore(connection.subscribeIdentity, () => connection.api);
  const canList = typeof (api as Partial<{ readonly listLocalDeployments: unknown }> | null)?.listLocalDeployments === "function";
  const [items, setItems] = useState<readonly StudioLocalDeployment[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const pending = useRef(false);

  useEffect(() => {
    if (!canList) return;
    const again = () => setAttempt((count) => count + 1);
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopTimer = () => { if (timer !== undefined) { clearInterval(timer); timer = undefined; } };
    const arm = () => {
      stopTimer();
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        timer = setInterval(() => {
          if ((typeof document === "undefined" || document.visibilityState === "visible") && !pending.current) again();
        }, DEPLOYMENTS_REREAD_MS);
      }
    };
    const visibility = () => { arm(); if (document.visibilityState === "visible") again(); };
    arm();
    if (typeof window !== "undefined") window.addEventListener(DEPLOYMENT_STOP_CHANGED, again);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", visibility);
    return () => {
      stopTimer();
      if (typeof window !== "undefined") window.removeEventListener(DEPLOYMENT_STOP_CHANGED, again);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visibility);
    };
  }, [canList, epoch]);

  useEffect(() => {
    onItems(canList ? items : []);
  }, [canList, items, onItems]);

  useEffect(() => {
    if (!canList) { setItems([]); return; }
    let live = true;
    pending.current = true;
    connection.call((client) => client.listLocalDeployments()).then(
      (list) => {
        if (!live) return;
        pending.current = false;
        setItems(list);
      },
      () => {
        if (!live) return;
        pending.current = false;
      }
    );
    return () => { live = false; };
  }, [canList, connection, epoch, attempt, refreshKey]);

  const control = async (item: StudioLocalDeployment, action: "stop" | "resume") => {
    if (busyName !== null) return;
    setBusyName(item.name);
    setNote(null);
    setAlert(null);
    try {
      const updated = await connection.call((client) =>
        client.send<StudioLocalDeployment>("POST", `/studio/v1/deployments/${encodeURIComponent(item.name)}/${action}`, {})
      );
      setItems((before) => before.map((entry) => entry.name === item.name ? updated : entry));
      setNote(action === "stop"
        ? `Stopped ${item.name}. New runs are refused until you resume it.`
        : `Resumed ${item.name}. It accepts new runs again.`);
      announceDeploymentStopChange();
    } catch (error) {
      setAlert(error instanceof StudioClientError
        ? `Could not ${action} ${item.name}: ${error.message}`
        : `Could not ${action} ${item.name}. Check the connection and try again.`);
      setAttempt((count) => count + 1);
    } finally {
      setBusyName(null);
    }
  };

  if (!canList || items.length === 0) return null;
  return <div className="deploy-stop" data-testid="dev-local-deployments">
    {note !== null && <p role="status">{note}</p>}
    {alert !== null && <p role="alert">{alert}</p>}
    <ul className="preset-list deployments-list" aria-label="Local deployments">
      {items.map((item) => {
        const link = openable(item.url);
        const isBusy = busyName === item.name;
        return <li key={item.name} className="preset-row" data-testid="dev-local-deployment-row" data-name={item.name}>
          <span className="preset-row-name">
            <span data-testid="deployment-name">{item.name}</span>{" · "}<span data-testid="deployment-state">{STATE_WORDS[item.status]}</span>
          </span>
          <span className="quiet preset-row-detail">
            <span data-testid="deployment-revision">{item.currentRevision === null ? "No current revision" : `Revision ${item.currentRevision}`}</span>
            {link !== null && <>{" · "}<a data-testid="deployment-url" href={link} target="_blank" rel="noopener noreferrer">{link}</a></>}
            {deploymentRunsHref(item) !== null && <>{" · "}<DeploymentRunsLink item={item} /></>}
            {item.status === "stopped" && " · New runs are refused until you resume it."}
            {item.status === "live" && " · Accepting new runs."}
            {deploymentContainerGone(item) && <>{" · "}<span data-testid="deployment-container-hint">{DEPLOYMENT_CONTAINER_HINT}</span></>}
          </span>
          {(item.status === "live" || item.status === "stopped") && <div className="deploy-actions">
            {isBusy ? <span role="status">{item.status === "stopped" ? "Resuming…" : "Stopping…"}</span>
              : item.status === "live"
                ? <button type="button" className="button" data-variant="danger" data-testid="dev-deployment-stop" onClick={() => void control(item, "stop")}>Stop</button>
                : <button type="button" className="button" data-testid="dev-deployment-resume" onClick={() => void control(item, "resume")}>Resume</button>}
          </div>}
        </li>;
      })}
    </ul>
  </div>;
}

/** Stop and Resume alone: from the header for a caller the list lets stop the deployment but not deploy it, and from the phone's ☰ menu. */
export function StopPanel({ close }: { close: () => void }): ReactElement {
  const { connection } = useConnection();
  const root = useRef<HTMLDivElement>(null), closeButton = useRef<HTMLButtonElement>(null);
  useModalFocus(root, close);
  useEffect(() => { if (ownsModalFocus(root.current)) closeButton.current?.focus(); }, []);
  const project = connection.info?.project.name ?? null;
  const title = serveOwnStop(connection.info) ? "Stop or resume this server" : `Stop or resume ${project ?? "the deployment"}`;
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet" role="dialog" aria-modal="true" aria-labelledby="stop-title" onClick={(event) => event.stopPropagation()}>
      <header className="sheet-head"><h2 id="stop-title" className="panel-title">{title}</h2>
        <SheetClose label="Close" close={close} buttonRef={closeButton} /></header>
      <StopControls project={project} />
    </div>
  </div>;
}
/** A running deployment has no Docker or control-plane credentials to deploy with. */
const SERVED_DEPLOY_NOTE = "A running deployment cannot deploy itself: it has no Docker or control-plane credentials. Run omega deploy from your project.";
function openable(value: string | null): string | null {
  if (value === null || !/^(?:https:\/\/[^\s\\/?#@\u0000-\u001f\u007f-\u009f]+(?:\/[^\s\\?#@\u0000-\u001f\u007f-\u009f]*)?|http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?)$/u.test(value)) return null;
  try { new URL(value); return value; } catch { return null; }
}
export interface DeployPanelProps { readonly close: () => void; readonly writes: Set<object> }

export function DeployPanel({ close, writes }: DeployPanelProps): ReactElement {
  const { connection, epoch } = useConnection();
  const api = useSyncExternalStore(connection.subscribeIdentity, () => connection.api);
  const available = connection.info?.capabilities.includes("deploy") === true;
  const project = connection.info?.project.name ?? "this project";
  const root = useRef<HTMLDivElement>(null), closeButton = useRef<HTMLButtonElement>(null);
  useModalFocus(root, close);
  useEffect(() => { if (ownsModalFocus(root.current)) closeButton.current?.focus(); }, []);
  // Deployments… opens the project's local deployments over this sheet (its own chunk and its own place in the modal stack).
  const [listing, setListing] = useState(false);
  const [listSlot] = useState(newModalSlot);
  const listButton = useRef<HTMLButtonElement>(null);
  const [devLocalItems, setDevLocalItems] = useState<readonly StudioLocalDeployment[]>([]);
  const handleDevLocalItems = useMemo(() => (items: readonly StudioLocalDeployment[]) => setDevLocalItems(items), []);
  const scope = useMemo(() => ({ live: false, epoch: connection.epoch, reading: false, tokenVersion: 0,
    snapshot: null as StudioDeploySnapshot | null, timer: undefined as ReturnType<typeof setTimeout> | undefined }), [connection, api, epoch, available]);
  const [view, setView] = useState<{ scope: typeof scope; snapshot: StudioDeploySnapshot | null; error: string | null } | null>(null);
  const active = () => scope.live && connection.api === api && connection.epoch === scope.epoch && connection.gate.kind === "ready";
  const [secret, setSecret] = useState<{ scope: typeof scope; attempt: number; attemptId: string; value: string | null; message: string | null } | null>(null);
  const clearToken = () => { scope.tokenVersion++; setSecret(null); };
  const reveal = async (copy: boolean) => {
    const current = scope.snapshot;
    if (!active() || !available || writes.has(api) || current?.state !== "succeeded" || typeof current.attemptId !== "string" || !current.attemptId) return;
    const attemptId = current.attemptId;
    const ticket = ++scope.tokenVersion;
    setSecret(null);
    const valid = () => active() && ticket === scope.tokenVersion && !writes.has(api) &&
      scope.snapshot?.attempt === current.attempt && scope.snapshot.attemptId === attemptId && scope.snapshot.state === "succeeded";
    try {
      const result = await connection.call((client) => {
        if (client !== api) throw new Error("Deployment connection changed");
        return client.send<{ token: string }>("GET", `/studio/v1/deploy/token?attempt=${current.attempt}&attemptId=${encodeURIComponent(attemptId)}`);
      });
      if (!valid()) return;
      if (typeof result.token !== "string" || result.token.length === 0) throw new Error("Unavailable");
      if (copy) {
        await navigator.clipboard.writeText(result.token);
        if (valid()) setSecret({ scope, attempt: current.attempt, attemptId, value: null, message: "Token copied." });
      } else setSecret({ scope, attempt: current.attempt, attemptId, value: result.token, message: null });
    } catch {
      if (valid()) setSecret({ scope, attempt: current.attempt, attemptId, value: null, message: "Deployment token unavailable. Only a newly issued remote token can be shown here." });
    }
  };
  const request = async (method: "GET" | "POST") => {
    if (!active() || !available || (method === "GET" ? scope.reading : writes.has(api) || scope.snapshot === null || scope.snapshot.state === "running")) return;
    if (method === "GET") scope.reading = true; else { clearToken(); writes.add(api); }
    clearTimeout(scope.timer);
    setView({ scope, snapshot: method === "POST" ? null : scope.snapshot, error: null });
    try {
      const snapshot = await connection.call((client) => {
        if (client !== api) throw new Error("Deployment connection changed");
        return method === "GET" ? client.send<StudioDeploySnapshot>("GET", "/studio/v1/deploy")
          : client.send<StudioDeploySnapshot>("POST", "/studio/v1/deploy", {});
      });
      if (active() && (scope.snapshot === null || snapshot.attemptId !== scope.snapshot.attemptId || snapshot.version >= scope.snapshot.version)) {
        if (scope.snapshot?.attempt !== snapshot.attempt || scope.snapshot?.attemptId !== snapshot.attemptId || scope.snapshot?.state !== snapshot.state) clearToken();
        scope.snapshot = snapshot; setView({ scope, snapshot, error: null });
      }
    } catch (failure) {
      if (active()) {
        clearToken(); scope.snapshot = null;
        // A 403 on Deploy reads in the role's voice (caller-may.ts), as the header's refused Deploy says it.
        const error = method === "GET" ? "Could not read the deployment status."
          : refusedOnAttempt(failure, "deployment:deploy", connection.info) ?? "Could not confirm the deployment request. Read its status before trying again.";
        setView({ scope, snapshot: null, error });
      }
    } finally {
      if (method === "GET") scope.reading = false; else writes.delete(api);
      if (active() && scope.snapshot !== null && (scope.snapshot.state === "running" || writes.has(api))) scope.timer = setTimeout(() => void request("GET"), 1000);
    }
  };
  const [requiredSecretVars, setRequiredSecretVars] = useState<readonly string[]>([]);
  useEffect(() => {
    scope.live = true; clearToken();
    void request("GET");
    return () => { scope.live = false; scope.tokenVersion++; clearTimeout(scope.timer); };
  }, [scope]);
  useEffect(() => {
    if (served(connection.info)) return;
    let alive = true;
    void (async () => {
      try {
        const listFn = (api as { listEntries?: () => Promise<ReadonlyArray<{ id: string }>> }).listEntries;
        const entries: ReadonlyArray<{ id: string }> = typeof listFn === "function"
          ? await connection.call((client) => (client as unknown as { listEntries: () => Promise<ReadonlyArray<{ id: string }>> }).listEntries())
          : typeof (api as { entries?: () => Promise<{ entries: ReadonlyArray<{ id: string }> }> }).entries === "function"
            ? (await connection.call((client) => client.entries())).entries
            : [];
        if (entries.length === 0) return;
        const found = new Set<string>();
        for (const entry of entries) {
          try {
            const need = await connection.call((client) => readModelNeed(client, entry.id));
            for (const envVar of envVarsForModelNeed(need)) found.add(envVar);
          } catch { /* older server or entry without model-need */ }
        }
        if (alive) setRequiredSecretVars([...found].sort());
      } catch { /* entries list unavailable */ }
    })();
    return () => { alive = false; };
  }, [connection, api]);
  const snapshot = view?.scope === scope ? view.snapshot : null;
  const error = view?.scope === scope ? view.error : null;
  const running = writes.has(api) || snapshot?.state === "running";
  const shown = active() && !running && snapshot?.state === "succeeded" && secret?.scope === scope && secret.attempt === snapshot.attempt && !!snapshot.attemptId && secret.attemptId === snapshot.attemptId ? secret : null;
  const logs = snapshot?.logs.slice(-200).map((line) => line.slice(0, 80)) ?? [];
  const url = snapshot?.state === "succeeded" ? openable(snapshot.url) : null;
  // The target line reads only while the target is being read: it goes once it is read, once the read failed, and where no read is made.
  const target = snapshot?.target === "self-hosted" ? "Self-hosted deployment configured by your operator. " : snapshot !== null ? "Docker for this project. "
    : available && error === null ? "Reading deployment target. " : "";
  const deployment = servedDeployment(connection.info);
  const matchedLocal = !served(connection.info)
    ? (url !== null
      ? devLocalItems.find((item) => item.url !== null && item.url.replace(/\/+$/, "") === url.replace(/\/+$/, ""))
      : undefined)
      ?? devLocalItems.find((item) => item.name === project)
      ?? (devLocalItems.length === 1 ? devLocalItems[0] : undefined)
    : undefined;
  const failure = snapshot?.state === "failed" ? deployFailureCategory(snapshot) : null;
  const phase = error ?? (running ? logs.at(-1) ?? "Deploying…"
    : snapshot?.state === "succeeded"
      ? (matchedLocal?.status === "stopped" ? "Stopped. New runs are refused until you resume it."
        : matchedLocal !== undefined && deploymentContainerGone(matchedLocal) ? "Deployment container is not running. Deploy again to start it."
        : matchedLocal?.status === "unknown" ? "Last deploy succeeded, but live container status is unavailable."
        : "Deployed.")
    : snapshot?.state === "failed" ? (snapshot.failureReason ?? failure!.message)
    : snapshot === null ? "Reading deployment status…" : "Ready to deploy.");
  return <><div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet preset-sheet deploy-sheet" role="dialog" aria-modal="true" aria-labelledby="deploy-title" onClick={(event) => event.stopPropagation()}>
      <header className="sheet-head"><h2 id="deploy-title" className="panel-title">Deploy {project}</h2>
        <SheetClose label="Close" close={close} buttonRef={closeButton} /></header>
      <div className="deploy-content">
      <p className="muted">{target}Deploys the whole project, as it is saved now.</p>
      {deployment !== null && <p className="muted" data-testid="served-deployment">{`This page is served by the ${deployment.name} deployment, revision ${deployment.revision}.`}</p>}
      {!available ? (servedForProject(connection.info) ? <ServeDeployments />
        : <p className="muted">{served(connection.info) ? SERVED_DEPLOY_NOTE : "Deploying is not set up for this project here. Run omega deploy from a terminal."}</p>) : <>
        <p role="status" {...(failure === null ? {} : { "data-failure-category": failure.category })}>{phase}</p>
        {snapshot?.state === "succeeded" && (url === null
          ? <p className="muted">Deployed. The server gave no address to open.</p>
          : <a className="deploy-url" href={url} target="_blank" rel="noopener noreferrer">{url}</a>)}
        {snapshot?.state === "succeeded" && !running && <div>
          <button type="button" className="button" disabled={!snapshot.attemptId} onClick={() => shown?.value ? clearToken() : void reveal(false)}>{shown?.value ? "Hide token" : "Show token"}</button>
          <button type="button" className="button" disabled={!snapshot.attemptId} onClick={() => void reveal(true)}>Copy token</button>
          {shown?.value && <pre className="value">{shown.value}</pre>}
          {shown?.message && <p role="status">{shown.message}</p>}
        </div>}
        {logs.length > 0 && <details className="deploy-log" open={snapshot?.state === "failed"}>
          <summary>Log</summary><pre className="value">{logs.join("\n")}</pre>
        </details>}
        <p className="muted">Closing this does not stop a deployment already requested. Open Deploy again to read its status.</p>
        {!served(connection.info) && snapshot?.target !== "self-hosted" && (
          <p className="muted" data-testid="deploy-secrets-note">
            Local Docker deploys do not automatically forward API keys from your shell.{" "}
            {requiredSecretVars.length > 0 ? (
              <>
                Pass {requiredSecretVars.join(", ")} with{" "}
                <code>{`omega deploy --local-docker ${requiredSecretVars.map((v) => `--secret ${v}`).join(" ")}`}</code>.
              </>
            ) : (
              <>
                If your agents call external models, pass credentials with{" "}
                <code>omega deploy --local-docker --secret VAR_NAME</code>.
              </>
            )}
          </p>
        )}
      </>}
      <StopControls project={connection.info?.project.name ?? null} />
      {available && !served(connection.info) && (
        <DevLocalDeployments
          refreshKey={`${snapshot?.attempt ?? 0}:${snapshot?.state ?? "none"}`}
          onItems={handleDevLocalItems}
        />
      )}
      <div className="deploy-actions">
        {available && error !== null && <button type="button" className="button" onClick={() => void request("GET")}>Try again</button>}
        {available && !running && snapshot !== null && <button
          type="button" className="button" data-variant="primary"
          onClick={() => { closeButton.current?.focus(); void request("POST"); }}>
          {snapshot.state === "failed" ? "Try again" : snapshot.state === "succeeded" ? "Deploy again" : `Deploy ${project}`}
        </button>}
        {/* Where Deploy is set up here, or behind omega serve (which lists the project's local deployments). */}
        {(available || served(connection.info)) && <button ref={listButton} type="button" className="button" data-testid="deploy-deployments"
          onClick={() => { listButton.current?.focus(); setListing(true); }}>Deployments…</button>}
      </div>
      </div>
    </div>
  </div>
  {listing && <ModalSlot.Provider value={listSlot}><LazyDeploymentsSheet close={() => setListing(false)} /></ModalSlot.Provider>}
  </>;
}

/** True when stopped, false when accepting work, null when the reply is not a stop state. */
function stoppedOf(value: unknown): boolean | null {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, "stopped")) return null;
  const stopped: unknown = Reflect.get(value, "stopped");
  return stopped === null ? false : typeof stopped === "object" && !Array.isArray(stopped) ? true : null;
}
type Halt = { stopped: boolean | null; confirming: boolean; busy: boolean; note: string | null; refusal: string | null };
/** Stop or resume the served deployment: each control shows only for the state it can change. */
function StopControls({ project }: { project: string | null }): ReactElement | null {
  const { connection, epoch } = useConnection();
  // The list's refusal, read from the sheet's own connection (as useCallerRefusal reads it from the header's).
  const refusedStop = refusedReason(connection.info, "deployment:stop");
  const api = useSyncExternalStore(connection.subscribeIdentity, () => connection.api);
  const serving = served(connection.info);
  const serveOwn = serveOwnStop(connection.info);
  const scope = useMemo(() => ({ live: false, busy: false }), [connection, api, epoch, serving]);
  const [view, setView] = useState<{ scope: typeof scope; halt: Halt } | null>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const halt = view?.scope === scope ? view.halt : null;
  const update = (next: Partial<Halt>) => { if (scope.live) setView((before) => ({ scope, halt: { stopped: null, confirming: false, busy: false, note: null, refusal: null, ...(before?.scope === scope ? before.halt : {}), ...next } })); };
  /** Reads the server's state; a failed read keeps `known` (what a write just returned) rather than hiding the controls. */
  const read = async (note: string | null, known: boolean | null = null) => {
    try {
      const stopped = stoppedOf(await connection.call((client) => {
        if (client !== api) throw new Error("Deployment connection changed");
        return client.getDeploymentStop();
      }));
      update({ stopped: stopped ?? known, note: (stopped ?? known) === null ? null : note });
    } catch { update({ stopped: known, note: known === null ? null : note }); }
  };
  const act = async (stop: boolean) => {
    if (!scope.live || scope.busy) return;
    scope.busy = true;
    update({ busy: true, confirming: false, note: null, refusal: null });
    try {
      const reply = await connection.call((client) => {
        if (client !== api) throw new Error("Deployment connection changed");
        return stop ? client.stopDeployment({}) : client.resumeDeployment();
      });
      await read(serveOwn ? (stop ? "Stopped. New runs are refused while this server is stopped." : "Resumed. This server accepts new runs again.")
        : stop ? "Stopped. New runs are refused until you resume the deployment." : "Resumed. The deployment accepts new runs again.", stoppedOf(reply));
      announceDeploymentStopChange();
    } catch (error) {
      const verb = stop ? "stop" : "resume";
      const target = serveOwn ? "this server" : "the deployment";
      // A 403 reads in the role's voice (caller-may.ts), as a Stop or resume the list refuses says it; any other failure as before.
      update({ refusal: refusedOnAttempt(error, "deployment:stop", connection.info) ?? (error instanceof StudioClientError ? `Could not ${verb} ${target}: ${error.message}`
        : `Could not ${verb} ${target}. Check the connection and try again.`) });
      // A failed reply does not prove nothing changed: show what the server now says.
      const known = view?.scope === scope ? view.halt.stopped : null;
      await read(null, known);
    } finally { scope.busy = false; update({ busy: false }); }
  };
  useEffect(() => {
    if (!serving) return;
    scope.live = true;
    void read(null);
    return () => { scope.live = false; };
  }, [scope]);
  useEffect(() => { if (halt?.confirming === true) keep.current?.focus(); }, [halt?.confirming]);
  if (!serving || halt === null || (halt.stopped === null && halt.refusal === null)) return null;
  // The deployment this page is served by, by name and live revision, when omega serve names it.
  const deployment = servedDeployment(connection.info);
  const named = deployment !== null ? `the ${deployment.name} deployment (revision ${deployment.revision})` : project === null ? "the deployment" : `the ${project} deployment`;
  const subject = deployment !== null ? `The ${deployment.name} deployment (revision ${deployment.revision})` : null;
  if (refusedStop !== null) return <div className="deploy-stop"><p className="muted">{refusedStop}</p></div>;
  return <div className="deploy-stop">
    <p className="muted">{serveOwn ? (halt.stopped === true ? "This omega serve server is stopped. New runs are refused while it is stopped."
      : halt.stopped === false ? "This omega serve server is accepting new runs. Stop and Resume here act on this server, not on the project's local deployments." : "")
      : halt.stopped === true ? (subject === null ? "This deployment is stopped. New runs are refused until you resume it." : `${subject} is stopped. New runs are refused while it is stopped.`)
      : halt.stopped === false ? (subject === null ? "This deployment is accepting new runs." : `${subject} is accepting new runs.`) : ""}</p>
    {halt.note !== null && <p role="status">{halt.note}</p>}
    {halt.refusal !== null && <p role="alert">{halt.refusal}</p>}
    {halt.busy ? <p role="status">{halt.stopped === true ? "Resuming…" : "Stopping…"}</p>
      : halt.stopped === false && (halt.confirming ? <div className="deploy-confirm">
        <p>{serveOwn ? "Stop this omega serve server? It refuses new runs while it is stopped." : `Stop ${named}? It refuses new runs until you resume it.`} Runs already in progress keep going.</p>
        <div className="deploy-actions">
          <button type="button" className="button" data-variant="danger" onClick={() => void act(true)}>{serveOwn ? "Stop server" : deployment !== null ? `Stop ${deployment.name}` : project === null ? "Stop it" : `Stop ${project}`}</button>
          <button ref={keep} type="button" className="button" data-variant="secondary" onClick={() => update({ confirming: false })}>Keep it running</button>
        </div>
      </div> : <button type="button" className="button" onClick={() => update({ confirming: true, note: null, refusal: null })}>{serveOwn ? "Stop this server" : "Stop deployment"}</button>)}
    {!halt.busy && halt.stopped === true && <button type="button" className="button" onClick={() => void act(false)}>{serveOwn ? "Resume this server" : "Resume deployment"}</button>}
  </div>;
}

export type DeployFailureCategory = "bundle_failed" | "image_build_failed" | "start_failed" | "health_check_failed" | "deploy_failed";

export interface DeployFailureInfo {
  readonly category: DeployFailureCategory;
  readonly label: string;
  readonly message: string;
}

const DEPLOY_PHASE_FAILURES: Readonly<Record<string, DeployFailureInfo>> = {
  "Bundling project": { category: "bundle_failed", label: "bundle failure", message: "The deployment did not finish. Failure category: bundle failure." },
  "Building image": { category: "image_build_failed", label: "image build failure", message: "The deployment did not finish. Failure category: image build failure." },
  "Starting deployment": { category: "start_failed", label: "startup failure", message: "The deployment did not finish. Failure category: startup failure." },
  "Checking health": { category: "health_check_failed", label: "health check failure", message: "The deployment did not finish. Failure category: health check failure." }
};

const DEFAULT_DEPLOY_FAILURE: DeployFailureInfo = {
  category: "deploy_failed",
  label: "deployment failure",
  message: "The deployment did not finish. Failure category: deployment failure."
};

/** Fixed failure category derived from the last recorded deploy phase when no structured refusal reason is present. */
export function deployFailureCategory(snapshot: { readonly logs: readonly string[] }): DeployFailureInfo {
  for (let index = snapshot.logs.length - 1; index >= 0; index -= 1) {
    const line = snapshot.logs[index];
    if (line !== undefined && Object.hasOwn(DEPLOY_PHASE_FAILURES, line)) {
      return DEPLOY_PHASE_FAILURES[line]!;
    }
  }
  return DEFAULT_DEPLOY_FAILURE;
}
