// the Deployments sheet (its own chunk, deploymentssheet; registered in app/lazy-sheets.tsx and opened from the Deploy
// sheet's "Deployments…"). It lists this project's local Docker deployments as omega serve answers them (StudioClient's
// listLocalDeployments, GET /studio/v1/deployments): each row's name, state, current revision and loopback URL. A stopped row says
// who stopped it: "Stopped by <who> · <reason>". A Studio or token stop (the running server's stop state) is named by the list
// item's stoppedBy; a stop the record holds, by its newest deployment.stopped event (listLocalDeploymentEvents). The answers carry
// no stop text, so the reason part names the command that prints it. Opening a row lists its events newest first: kind,
// message, time, and "by <name>" where the event names who made the change. Under omega dev the routes are absent (404): one line
// says omega serve lists deployments. A row whose server answers links to its own Studio's Runs page with its run count
// (DeploymentRunsLink). A row that reads unknown because Docker answered that its container is gone says the container is not
// running and that a redeploy starts it again (DEPLOYMENT_CONTAINER_HINT). The rows are read on open, on Refresh, after a panel
// stop or resume (DEPLOYMENT_STOP_CHANGED), and every DEPLOYMENTS_REREAD_MS while the page is visible, so a CLI deploy, stop or
// resume shows too. Read-only: nothing here changes a deployment.

import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioLocalDeployment, StudioLocalDeploymentEvent } from "@omega/studio-protocol/client";
import { StudioClientError } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { served } from "../app/header-actions.js";
import {
  announceDeploymentStopChange, DEPLOYMENT_CONTAINER_HINT, deploymentContainerGone, DeploymentRunsLink, deploymentRunsHref, DeploymentsFrame, DeploymentsLine, DEPLOYMENT_STOP_CHANGED, DEPLOYMENTS_LOADING,
  DEPLOYMENTS_REREAD_MS, DEPLOYMENTS_SERVE_ONLY, openableDeploymentUrl as openable, STATE_WORDS
} from "./deployments-menu.js";

/** Events read per page of one deployment. */
const PAGE = 50;
/** How many of the newest events are read to find a stopped deployment's stop. */
const STOP_SCAN = 100;
/** The reason part of a stop line: the answers hold no stop text; the command line prints it. */
export const STOP_REASON_WORDS = "omega deploy status --local-docker shows the reason";

/** Who an event names, as a person reads it: its display name, "other" for free text, else undefined (no actor recorded). */
function actorWords(event: Pick<StudioLocalDeploymentEvent, "actor" | "actorDisplayName">): string | undefined {
  if (typeof event.actorDisplayName === "string" && event.actorDisplayName !== "") return event.actorDisplayName;
  if (event.actor !== undefined) return "other";
  return undefined;
}

/** A stopped deployment's line: who stopped it (the list item's stoppedBy, else its newest stop event) and where its reason is printed. */
export function stopLine(stop: Pick<StudioLocalDeploymentEvent, "actor" | "actorDisplayName"> | undefined): string {
  const who = stop === undefined ? undefined : actorWords(stop);
  return `Stopped by ${who ?? "an unrecorded operator"} · ${STOP_REASON_WORDS}`;
}

const when = (at: string): string => {
  const time = Date.parse(at);
  return Number.isNaN(time) ? at : new Date(time).toLocaleString();
};

type List =
  | { readonly kind: "loading" }
  | { readonly kind: "serve-only" }
  | { readonly kind: "failed"; readonly words: string }
  | { readonly kind: "ready"; readonly items: readonly StudioLocalDeployment[] };

type Events =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly words: string }
  | { readonly kind: "ready"; readonly events: readonly StudioLocalDeploymentEvent[]; readonly total: number; readonly next: number | null };

const failedWords = (error: unknown): string => `The deployments did not load: ${error instanceof Error ? error.message : String(error)}`;
const absent = (error: unknown): boolean => error instanceof StudioClientError && error.status === 404;

export function DeploymentsSheet({ close }: { readonly close: () => void }): ReactElement {
  const { connection } = useConnection();
  const [list, setList] = useState<List>({ kind: "loading" });
  const [stops, setStops] = useState<ReadonlyMap<string, StudioLocalDeploymentEvent | undefined>>(new Map());
  const [open, setOpen] = useState<string>();
  const [events, setEvents] = useState<Events>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [controlBusy, setControlBusy] = useState<string | null>(null);
  const [controlAlert, setControlAlert] = useState<string | null>(null);
  const pending = useRef(false);
  const quiet = useRef(false);
  const serveOnly = list.kind === "serve-only";
  const allowDevControl = !served(connection.info);

  const controlDeployment = useCallback(async (item: StudioLocalDeployment, action: "stop" | "resume") => {
    setControlBusy(item.name);
    setControlAlert(null);
    try {
      const updated = await connection.call((api) =>
        api.send<StudioLocalDeployment>("POST", `/studio/v1/deployments/${encodeURIComponent(item.name)}/${action}`, {})
      );
      setList((before) => before.kind === "ready"
        ? { kind: "ready", items: before.items.map((entry) => entry.name === item.name ? updated : entry) }
        : before);
      announceDeploymentStopChange();
      setAttempt((count) => count + 1);
    } catch (error) {
      setControlAlert(error instanceof StudioClientError
        ? `Could not ${action} ${item.name}: ${error.message}`
        : `Could not ${action} ${item.name}. Check the connection and try again.`);
      setAttempt((count) => count + 1);
    } finally {
      setControlBusy(null);
    }
  }, [connection]);

  // Re-read on a panel stop or resume, every DEPLOYMENTS_REREAD_MS while visible (skipping overlapping ticks; no ticks while serve-only), and once when visible again.
  useEffect(() => {
    const again = () => setAttempt((count) => count + 1);
    const tick = () => { if (document.visibilityState === "visible" && !pending.current) { quiet.current = true; again(); } };
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => { if (timer !== undefined) { clearInterval(timer); timer = undefined; } };
    const arm = () => { stop(); if (!serveOnly && document.visibilityState === "visible") timer = setInterval(tick, DEPLOYMENTS_REREAD_MS); };
    const visibility = () => { arm(); if (document.visibilityState === "visible") again(); };
    arm(); window.addEventListener(DEPLOYMENT_STOP_CHANGED, again); document.addEventListener("visibilitychange", visibility);
    return () => { stop(); window.removeEventListener(DEPLOYMENT_STOP_CHANGED, again); document.removeEventListener("visibilitychange", visibility); };
  }, [serveOnly]);

  useEffect(() => {
    let live = true;
    pending.current = true;
    const silent = quiet.current;
    quiet.current = false;
    // A re-read keeps the rows on screen while it reads; a quiet tick keeps a failed line steady too.
    // Its stop lines stay too: each stopped row's line is replaced when its stop event is read again.
    if (!silent) setList((before) => before.kind === "ready" || before.kind === "serve-only" ? before : { kind: "loading" });
    connection.call((api) => api.listLocalDeployments()).then((items) => {
      if (!live) return;
      setList({ kind: "ready", items });
      // A stopped deployment the list names no stopper for: its newest stop event names who stopped it.
      // The read is in flight until its stop lookups settle too, so a tick does not cancel them.
      const scans = items.filter((entry) => entry.status === "stopped" && entry.stoppedBy === undefined).map((item) =>
        connection.call((api) => api.listLocalDeploymentEvents(item.name, { limit: STOP_SCAN })).then((page) => {
          if (live) setStops((before) => new Map(before).set(item.name, page.events.find((event) => event.kind === "deployment.stopped")));
        }, () => { if (live) setStops((before) => new Map(before).set(item.name, undefined)); }));
      void Promise.allSettled(scans).then(() => { if (live) pending.current = false; });
    }, (error: unknown) => {
      if (!live) return;
      pending.current = false;
      setList((before) => silent && before.kind === "ready" ? before : absent(error) ? { kind: "serve-only" } : { kind: "failed", words: failedWords(error) });
    });
    return () => { live = false; };
  }, [connection, attempt]);

  // Each opened deployment is one reading: an answer for a reading the sheet has left (another row, or the list) is dropped, so a
  // page of one deployment's events does not show under another's name, and a page of older events is asked for once at a time.
  const reading = useRef(0);
  const [more, setMore] = useState(false);
  const read = useCallback((name: string, offset: number) => {
    if (offset === 0) { reading.current += 1; setEvents({ kind: "loading" }); }
    const ticket = reading.current;
    setMore(offset > 0);
    connection.call((api) => api.listLocalDeploymentEvents(name, { limit: PAGE, offset })).then((page) => {
      if (ticket !== reading.current) return;
      setMore(false);
      setEvents((before) => ({
        kind: "ready", total: page.total, next: page.nextOffset,
        events: offset > 0 && before.kind === "ready" ? [...before.events, ...page.events] : page.events
      }));
    }, (error: unknown) => {
      if (ticket !== reading.current) return;
      setMore(false);
      setEvents({ kind: "failed", words: `The events did not load: ${error instanceof Error ? error.message : String(error)}` });
    });
  }, [connection]);

  useEffect(() => {
    if (open !== undefined) read(open, 0);
    else reading.current += 1;
  }, [open, read]);

  const busy = list.kind === "loading";
  if (list.kind === "serve-only") {
    return <DeploymentsFrame close={close} busy={false}><p className="muted" data-testid="deployments-serve-only">{DEPLOYMENTS_SERVE_ONLY}</p></DeploymentsFrame>;
  }
  if (list.kind === "loading") return <DeploymentsFrame close={close} busy={busy}><DeploymentsLine text={DEPLOYMENTS_LOADING} /></DeploymentsFrame>;
  if (list.kind === "failed") {
    return <DeploymentsFrame close={close} busy={false}>
      <p role="status">{list.words}</p>
      <button type="button" className="button" onClick={() => setAttempt((count) => count + 1)}>Try again</button>
    </DeploymentsFrame>;
  }
  const shown = open === undefined ? undefined : list.items.find((item) => item.name === open);
  if (shown !== undefined) {
    return <DeploymentsFrame close={close} busy={events.kind === "loading"}>
      <button type="button" className="link-button" data-testid="deployments-back" onClick={() => setOpen(undefined)}>All deployments</button>
      <h3 className="panel-title" data-testid="deployment-events-title">{shown.name} · events</h3>
      {events.kind === "loading" && <DeploymentsLine text="Reading its events…" />}
      {events.kind === "failed" && <p role="status">{events.words}</p>}
      {events.kind === "ready" && (events.events.length === 0
        ? <p className="muted">No events are recorded for {shown.name}.</p>
        : <>
          <p className="sr-only" role="status">{`${events.total} ${events.total === 1 ? "event" : "events"}, newest first`}</p>
          <ol className="preset-list deployment-events" data-testid="deployment-events" aria-label={`${shown.name} events, newest first`}>
            {events.events.map((event, index) => {
              const by = actorWords(event);
              return <li key={`${event.at}-${index}`} className="preset-row" data-testid="deployment-event">
                <span className="preset-row-name"><code data-testid="deployment-event-kind">{event.kind}</code></span>
                <span className="preset-row-detail" data-testid="deployment-event-message">{event.message}</span>
                <span className="quiet preset-row-detail"><time dateTime={event.at}>{when(event.at)}</time>
                  {by !== undefined && <> <span data-testid="deployment-event-by">{`by ${by}`}</span></>}</span>
              </li>;
            })}
          </ol>
          {events.next !== null && <button type="button" className="button" disabled={more} onClick={() => read(shown.name, events.next!)}>Show older events</button>}
        </>)}
    </DeploymentsFrame>;
  }
  return <DeploymentsFrame close={close} busy={false}>
    <button type="button" className="button" data-testid="deployments-refresh" onClick={() => setAttempt((count) => count + 1)}>Refresh</button>
    {controlAlert !== null && <p role="alert">{controlAlert}</p>}
    {list.items.length === 0
      ? <p className="muted" data-testid="deployments-none">This project has no local deployments. omega deploy --local-docker makes one.</p>
      : <ul className="preset-list deployments-list" data-testid="deployments-list" aria-label="Local deployments">
        {list.items.map((item) => {
          const url = openable(item.url);
          const isBusy = controlBusy === item.name;
          return <li key={item.name} className="preset-row" data-testid="deployment-row" data-name={item.name}>
            <span className="preset-row-name">
              <button type="button" className="link-button" data-testid="deployment-open" onClick={() => setOpen(item.name)} aria-label={`${item.name}: show its events`}>
                <span data-testid="deployment-name">{item.name}</span></button>
              {" · "}<span data-testid="deployment-state">{STATE_WORDS[item.status]}</span>
            </span>
            <span className="quiet preset-row-detail">
              <span data-testid="deployment-revision">{item.currentRevision === null ? "No current revision" : `Revision ${item.currentRevision}`}</span>
              {" · "}{url === null
                ? <span data-testid="deployment-url">No address recorded</span>
                : <a data-testid="deployment-url" href={url} target="_blank" rel="noopener noreferrer">{url}</a>}
              {deploymentRunsHref(item) !== null && <>{" · "}<DeploymentRunsLink item={item} /></>}
            </span>
            {item.status === "stopped" && (item.stoppedBy !== undefined || stops.has(item.name)) &&
              <span className="preset-row-detail" data-testid="deployment-stopped">{stopLine(item.stoppedBy ?? stops.get(item.name))}</span>}
            {deploymentContainerGone(item) && <span data-testid="deployment-container-hint">{DEPLOYMENT_CONTAINER_HINT}</span>}
            {allowDevControl && (item.status === "live" || item.status === "stopped") && <div className="deploy-actions">
              {isBusy ? <span role="status">{item.status === "stopped" ? "Resuming…" : "Stopping…"}</span>
                : item.status === "live"
                  ? <button type="button" className="button" data-variant="danger" data-testid="deployment-stop" onClick={() => void controlDeployment(item, "stop")}>Stop</button>
                  : <button type="button" className="button" data-testid="deployment-resume" onClick={() => void controlDeployment(item, "resume")}>Resume</button>}
            </div>}
          </li>;
        })}
      </ul>}
  </DeploymentsFrame>;
}
