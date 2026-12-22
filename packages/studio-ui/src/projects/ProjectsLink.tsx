// The header's way to the tracing projects and the runs list: three quiet links beside the other header controls, on every screen
// the page can reach the server from. Runs opens the Runs page (#/runs) with every run; a row opens its run on its conversation.
// Review opens the review queues. Closing the Review sheet returns focus to its control. Below 900 px (a phone or a narrow window) the three
// are one menu button (the stylesheet draws the button only there): it opens them as a list under the header, and Escape, a tap
// outside, a choice or browser Back closes it (the open list keeps one history entry, taken back off however it closes: use-back-closes.ts). Inside an agent on a phone the list starts with Home, the Studio mark's way there on a wider screen. The
// header's own Deploy, Schedules and Stop or resume leave its row there too, so the list ends with them under a "Deployment" heading: each
// opens the same panel as the header's button, and one the caller's list refuses is greyed with its reason on its own line under it
// (out of the item's name: the item is "Deploy", described by its reason). The menu button's accessible name says Deployment too
// ("Projects, Runs, Review and Deployment") where the group shows, so a screen reader hears it is there.

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { Icon } from "../icons/icons.js";
import { reviewDrawer } from "../annotation-queues/registrations.js";
import { runHref } from "./project-words.js";
import { headerHas, openHeaderAction, served, serveOwnStop, type HeaderAction } from "../app/header-actions.js";
import { useCallerRefusal } from "../connection/caller-may.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { useBackCloses } from "../connection/use-back-closes.js";

/** Opens a run from the runs list when no entry's page is under it: on its conversation, else on its agent. */
export function openRunHref(run: { readonly id: string; readonly threadId: string | null; readonly entryId: string | null }): void {
  const href = runHref(run);
  if (href !== undefined) location.hash = href;
}

/** `control` when it is on screen, else the menu button it sits behind on a phone. */
const shownOr = (control: HTMLElement | null, menu: HTMLElement | null) => (control !== null && control.getClientRects().length > 0 ? control : menu);

/** The header's deployment controls the menu lists: only those the header has now (Schedules when the server lists any). */
export const deploymentItems = (info: unknown) => {
  const serving = served(info);
  const stopWords = serveOwnStop(info) ? "Stop or resume this server" : "Stop or resume the deployment";
  return ([["deploy", "Deploy"], ["schedules", "Schedules"], ["stop", stopWords]] as const)
    .filter(([action]) => headerHas(action) && (action !== "stop" || serving));
};

/**
 * Whether the stylesheet draws the menu's Deployment group (studio.css, below 900 px): on every page with the header, since a phone's
 * or narrow window's header leaves Deploy, Schedules and Stop or resume out of its one row.
 */
function deploymentDrawn(): boolean {
  return document.querySelector('[data-testid="header"]') !== null;
}

/**
 * The header's deployment controls as a menu's items: the phone's ☰ list (`header-menu`, the default) and, inside an agent on a
 * wider screen, the header's own Deploy menu (app/DeployMenu.tsx, `header-deploy-menu`). `prefix` names each item's testid and
 * ids, so the two lists never share one; `className` is the group's look in that list.
 */
export function DeploymentItems({ choose, prefix = "header-menu", className = "header-places-deployment" }: {
  readonly choose: (action: HeaderAction) => void; readonly prefix?: string; readonly className?: string;
}): ReactElement | null {
  const refusals = { deploy: useCallerRefusal("deployment:deploy"), schedules: null, stop: useCallerRefusal("deployment:stop") };
  const items = deploymentItems(useOptionalConnection()?.connection.info);
  if (items.length === 0) return null;
  const head = prefix === "header-menu" ? "header-deployment-head" : `${prefix}-head`;
  return <span className={className} role="group" aria-labelledby={head} data-testid={`${prefix}-deployment`}>
    <span className="header-places-head" id={head}>Deployment</span>
    {items.map(([action, words]) => {
      const reason = refusals[action];
      if (reason === null) {
        return <button key={action} type="button" data-testid={`${prefix}-${action}`} className="link-button header-place" onClick={() => choose(action)}>{words}</button>;
      }
      // A refused item stays in the list, greyed, and a tap on it or its reason does nothing (the list stays open, so the reason can be
      // read). The reason is its own line under the item, outside the button, so the item's name stays its words and the reason describes it.
      const note = `${prefix}-${action}-refused`;
      return <span key={action} className="refused-control" style={{ paddingLeft: 12, paddingBottom: 4 }} onClick={(event) => event.stopPropagation()}>
        <button type="button" data-testid={`${prefix}-${action}`} className="link-button header-place menu-refused" style={{ paddingLeft: 0 }}
          aria-disabled={true} data-refused="true" title={reason} aria-describedby={note}>{words}</button>
        <RefusedNote reason={reason} id={note} className="refused-line" />
      </span>;
    })}
  </span>;
}

/** `home`: inside an agent, where a phone's header has no Studio mark, the list starts with Home. */
export function ProjectsLinks({ home = false }: { readonly home?: boolean } = {}): ReactElement {
  const [menu, setMenu] = useState(false);
  useBackCloses(menu, () => setMenu(false));
  const wrap = useRef<HTMLSpanElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState(false);
  const reviewOpener = useRef<HTMLButtonElement>(null);
  const closeReview = () => { setReview(false); shownOr(reviewOpener.current, menuButton.current)?.focus(); };
  // Whether the list will hold the Deployment group, read once the header's buttons are in the page (after each render of this; a
  // render with no page, as on a server, has none).
  const info = useOptionalConnection()?.connection.info;
  const [deployment, setDeployment] = useState(false);
  useLayoutEffect(() => { setDeployment(typeof document !== "undefined" && deploymentDrawn() && deploymentItems(info).length > 0); });
  useEffect(() => {
    if (!menu) return;
    const away = (event: Event) => { if (!wrap.current?.contains(event.target as Node)) setMenu(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [menu]);
  const ReviewDrawer = reviewDrawer.Drawer;
  return (
    <span className="header-places" ref={wrap} data-open={menu}
      onKeyDown={(event) => { if (event.key === "Escape" && menu) { event.stopPropagation(); setMenu(false); menuButton.current?.focus(); } }}>
      <button ref={menuButton} type="button" className="icon-button header-menu" data-testid="header-menu" aria-expanded={menu} aria-controls="header-places-list"
        aria-label={deployment ? "Projects, Runs, Review and Deployment" : "Projects, Runs and Review"} onClick={() => setMenu(!menu)}>
        <Icon name="menu" />
      </button>
      {/* A choice closes the list (the click reaches it from the item). */}
      <span className="header-places-list" id="header-places-list" onClick={() => setMenu(false)}>
        {/* Inside an agent on a phone the Studio mark gives its place to the theme (calm rule 14): Home is the menu's first item there. */}
        {home && <a className="link-button header-place header-menu-home" href="#/" data-testid="header-menu-home">Home</a>}
        <a className="header-nav header-place" href="#/projects" data-testid="projects-link">Projects</a>
        <a className="header-nav header-place" href="#/runs" data-testid="runs-open">Runs</a>
        <button ref={reviewOpener} type="button" className="header-nav header-place" data-testid="review-open" onClick={() => setReview(true)}>Review</button>
        {/* The panel's own focus goes back to the menu button when it closes: the item it was opened from is gone. */}
        {menu && <DeploymentItems choose={(action) => { menuButton.current?.focus(); openHeaderAction(action); }} />}
      </span>
      {review && <ReviewDrawer close={closeReview} entryId="" runId={undefined} run={undefined} threadId={undefined} focus={undefined} />}
    </span>
  );
}
