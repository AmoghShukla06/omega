// The header (STUDIO-10X §6.2): the Studio mark (Home), the project and its framework ("support-desk · Omega"),
// where you are (agent, conversation), and on the right only what applies now: quiet status words, "N waiting for
// you" when something waits, a view's own control (the Story / Map toggle below 1280 px, put in `slot` by the
// workspace), and the theme (system, light, dark). Inside an agent the project's name is words, not a link: the
// Studio mark already goes Home (calm rule 14 counts every control). Search and Settings join it in their slice; until
// then they are absent, never greyed (calm rule 5). While the page cannot reach omega dev, the places are words, not
// links (a view opened then could read nothing); the theme still works, so it stays. Framed by a host (omega-embed/1),
// the host carries the brand, so the header starts at the project, and inside an agent the project's crumb is the way
// Home (the mark that went there is the host's now): a link while the page can reach omega dev, kept on a narrow screen.

import type { ReactElement, ReactNode } from "react";
import type { StudioInfo } from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { isEmbedded } from "../connection/embed.js";
import { CallerChip } from "./CallerChip.js";
import { Icon, StudioMark } from "../icons/icons.js";
import { ProjectsLinks } from "../projects/ProjectsLink.js";
import { WaitingBadge } from "../interrupts/WaitingBadge.js";
import type { ThemeChoice } from "../theme/theme.js";

export const STUDIO_HEADER_NAME = "Studio";
/** Every project `omega dev` opens today is an Omega project (manifest, fallback file or one module). */
export const STUDIO_FRAMEWORK = "Omega";

export interface HeaderProps {
  readonly project: string | undefined;
  /** The agent shown: its id for the link, its label for the words (undefined until read: then no crumb, never the id). */
  readonly entry: { readonly id: string; readonly label: string | undefined } | undefined;
  /** The thread shown, by name. */
  readonly thread?: string | undefined;
  /** The turn shown, once the thread has more than one ("Turn 2 beta": its number and input), so the crumb follows a new turn. */
  readonly turn?: string | undefined;
  /** The branch shown in the thread, by name (fork/fork-name.ts branchName); none when its turn has no branches. */
  readonly run?: string | undefined;
  readonly waiting: number;
  /** The page can reach omega dev: the places link. */
  readonly live: boolean;
  readonly theme: ThemeChoice;
  readonly onTheme: () => void;
  /** Opens the in-product Help, quickstart orientation and keyboard shortcuts sheet. */
  readonly onHelp?: () => void;
  /** Quiet words in the status position (the worker reloading). */
  readonly status?: ReactNode;
  /** A card is over the page (the key is old or missing): the header is behind it, so it takes no focus or clicks. */
  readonly inert?: boolean;
  /** Where a view puts its own header control (app/header-slot.ts). */
  readonly slot?: (element: HTMLElement | null) => void;
}

const THEME_ICON = { system: "monitor", light: "sun", dark: "moon" } as const;
const THEME_WORD = { system: "System", light: "Light", dark: "Dark" } as const;

function useHeaderInfo(): StudioInfo | undefined {
  // The standalone header can name a project without a connection provider.
  return useOptionalConnection()?.connection.info;
}

export function Header({ project, entry, thread, turn, run, waiting, live, theme, onTheme, onHelp, status, inert = false, slot }: HeaderProps): ReactElement {
  const info = useHeaderInfo();
  const server = info !== undefined && Object.hasOwn(info, "server") ? info.server : undefined;
  const stamp = server !== undefined && Object.hasOwn(server, "name") && server.name === "omega serve"
    && info !== undefined && Object.hasOwn(info, "deployment") ? info.deployment : undefined;
  const deployment = stamp != null && Object.hasOwn(stamp, "name") && Object.hasOwn(stamp, "revision") ? stamp : undefined;
  const brand = <><StudioMark /><span className="brand-name">{STUDIO_HEADER_NAME}</span></>;
  // A crumb cut to fit keeps its full text one hover away (calm rule 15). On a narrow screen the header is one row: the
  // project's name stays, cut to fit, beside the nearest crumb (on a conversation the agent's gives way to the conversation's).
  const deeper = entry?.label !== undefined;
  const projectWords = entry === undefined ? `${project} · ${STUDIO_FRAMEWORK}` : project;
  const framedHome = isEmbedded() && live && entry !== undefined;
  return (
    <header className="header" data-testid="header" data-workspace={entry !== undefined} data-embedded={isEmbedded() ? "true" : undefined} {...(inert ? { inert: "", "aria-hidden": true } : {})}>
      {!isEmbedded() && (live ? <a className="brand" href="#/" data-testid="brand" title="Home">{brand}</a> : <span className="brand" data-testid="brand">{brand}</span>)}
      {project !== undefined && (
        <nav className="crumbs" aria-label="Breadcrumb">
          {framedHome
            ? <a className="crumb-project" href="#/" data-testid="header-home" data-deeper={deeper} title={projectWords}>{project}</a>
            : (
              <span className="crumb-project" data-testid="header-project" data-deeper={deeper} title={projectWords}>
                {project}{entry === undefined && <span className="crumb-framework"> · {STUDIO_FRAMEWORK}</span>}
              </span>
            )}
          {entry?.label !== undefined && (
            <>
              <span className="crumb-sep crumb-sep-project" aria-hidden="true">/</span>
              {thread === undefined || !live
                ? <span className="crumb-entry" aria-current={thread === undefined ? "page" : undefined} data-deeper={thread !== undefined} title={entry.label}>
                  {entry.label}
                </span>
                : (
                  <a className="crumb-entry" href={`#/e/${encodeURIComponent(entry.id)}`} data-testid="header-entry" data-deeper="true" title={entry.label}>
                    {entry.label}
                  </a>
                )}
            </>
          )}
          {entry?.label !== undefined && thread !== undefined && (
            <><span className="crumb-sep crumb-sep-entry" aria-hidden="true">/</span><span className="crumb-thread" aria-current="page" title={[thread, turn, run].filter((part) => part !== undefined).join(" · ")}>
              {thread}{turn !== undefined && <span className="crumb-turn" data-testid="header-turn"> · {turn}</span>}
              {run !== undefined && <span className="crumb-run" data-testid="header-run"> · {run}</span>}</span></>
          )}
        </nav>
      )}
      {deployment !== undefined && (
        <span className="muted header-deployment"
          title={`Deployment ${deployment.name}, revision ${deployment.revision}`}>
          {deployment.name} · revision {deployment.revision}
        </span>
      )}
      <div className="header-side">
        {status}
        {live && <ProjectsLinks home={entry !== undefined} />}
        {waiting > 0 && <WaitingBadge />}
        <span className="header-slot" ref={slot} data-testid="header-slot" />
        <CallerChip />
        {onHelp !== undefined && (
          <button
            type="button" className="icon-button header-help" onClick={onHelp} data-testid="header-help"
            aria-label="Help and keyboard shortcuts (?)" title="Help and keyboard shortcuts (?)"
          >
            <Icon name="help" />
          </button>
        )}
        <button
          type="button" className="icon-button" onClick={onTheme} data-testid="theme-toggle" data-theme-choice={theme}
          aria-label={`Theme: ${THEME_WORD[theme]}. Change theme`} title={`Theme: ${THEME_WORD[theme]}`}
        >
          <Icon name={THEME_ICON[theme]} />
        </button>
      </div>
    </header>
  );
}
