// Inside an agent, the header's Deploy menu: one quiet "Deploy" control in the header's row from 900 px (the stylesheet draws it only
// inside an agent, and not below 900 px, where the ☰ menu already ends with the same items). Home keeps Deploy and Schedules as buttons
// of their own; inside an agent they leave the row (calm rule 14) and this one control stands in for them, so a desktop user deploys
// without going back Home. It opens a list under it with the header's deployment controls (ProjectsLink.tsx DeploymentItems): Deploy,
// Schedules when the server lists any, and Stop or resume behind omega serve. Each item opens the same panel as the header's own
// button (header-actions.ts); one the caller's list refuses is greyed with its reason on a line of its own under it. Escape, a click
// outside, a choice or browser Back closes the list, and focus goes back to the menu button.

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { Icon } from "../icons/icons.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { useBackCloses } from "../connection/use-back-closes.js";
import { DeploymentItems, deploymentItems } from "../projects/ProjectsLink.js";
import { openHeaderAction } from "./header-actions.js";

export const DEPLOY_MENU_LIST_ID = "header-deploy-menu-list";

export function DeployMenu(): ReactElement | null {
  const [open, setOpen] = useState(false);
  useBackCloses(open, () => setOpen(false));
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const info = useOptionalConnection()?.connection.info;
  // Whether the header has any deployment control to list, read once its buttons are in the page (after each render: the header's
  // Deploy and Schedules mount with the status beside this menu). With none, there is no menu (never a menu that opens empty).
  const [any, setAny] = useState(false);
  useLayoutEffect(() => {
    setAny(typeof document !== "undefined" && deploymentItems(info).length > 0);
  });
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  if (!any) return null;
  return (
    <span
      className="header-deploy-menu"
      ref={wrap}
      data-open={open}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          setOpen(false);
          button.current?.focus();
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="header-nav header-deploy-menu-button"
        data-testid="header-deploy-menu"
        aria-expanded={open}
        aria-controls={open ? DEPLOY_MENU_LIST_ID : undefined}
        title="Deploy, schedules and stop or resume"
        onClick={() => setOpen(!open)}
      >
        Deploy
        <Icon name="chevron" size={12} className="header-deploy-menu-chevron" />
      </button>
      {/* A choice closes the list (the click reaches it from the item). The panel it opens gives focus back to the menu button. */}
      {open && (
        <span
          className="header-deploy-menu-list"
          id={DEPLOY_MENU_LIST_ID}
          onClick={() => setOpen(false)}
        >
          <DeploymentItems
            prefix="header-deploy-menu"
            className="header-deploy-menu-group"
            choose={(action) => {
              button.current?.focus();
              openHeaderAction(action);
            }}
          />
        </span>
      )}
    </span>
  );
}
