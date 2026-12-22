// Pause points on the map (STUDIO-10X §6.10; UX spec §4.12): one concern. Every node shows a quiet ring at its top
// edge (pause before it) and its bottom edge (pause after it) at rest, never only on hover, drawn at 3:1 or more against
// the map and the card (WCAG 1.4.11); Tab reaches each, and a click, Enter or Space toggles it. A set one also says so in
// words on the card's TOP edge, where every mark of a card sits (§6.5): "⏸ before", "⏸ after", or "⏸ before · after"
// for both (§6.10: words, never only a mark); a side the run is paused at now is said once, by the card's own mark. A
// side where a pause could never fire has no ring, only its reason as a title. `b` and `Shift+B` toggle the selected
// node. The entry's breakpoints go with its next run; while a run has not ended they are also sent to it (a live
// run pauses at them from its next step on, a paused one at its Continue). A caller whose role may not run this agent (the
// server's list for this caller, composer-refusal.ts) has no next run to save them for and no run to send them to: the rings
// are drawn but off (disabled, the reason as their title), `b` and the whole-workflow actions change nothing, and the line that
// would say "Saved for next run" says the reason instead, once, in the run ability's one sentence (caller-may.ts).

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactElement, type ReactNode } from "react";
import { getRunBreakpoints, setRunBreakpoints, type StudioBreakpoints, type StudioGraphDocument, type StudioRunBreakpoints } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { maxBodyBytes } from "../connection/request-limit.js";
import {
  breakpointRules, loadBreakpoints, NO_BREAKPOINTS, sameBreakpoints, saveBreakpoints, sendableBreakpoints, toggleBreakpoint,
  type BreakpointRules, type BreakpointSet, type BreakpointSide
} from "./breakpoint-rules.js";
import { BreakpointsContext, BreakpointsProvider, useOptionalBreakpoints, type BreakpointsValue } from "./breakpoints-context.js";
import { BREAKPOINTS_REFUSED_ID, StepThrough, type StepThroughActions } from "./StepThrough.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { composerRefusal } from "../input/composer-refusal.js";
import "./breakpoints.css";

export { BreakpointsProvider, useOptionalBreakpoints, type BreakpointsValue };

// Keep requested replacements ordered even while this page leaves and returns to a run.
const pendingWrites = new WeakMap<object, Map<string, Promise<void>>>();

export interface EntryBreakpointsOptions {
  readonly entryId: string;
  readonly graph: StudioGraphDocument | undefined;
  /** A run that has not ended: its breakpoints follow every change. */
  readonly liveRunId: string | undefined;
  readonly selectedNodeId: string | undefined;
}

const storage = () => { try { return window.localStorage; } catch { return undefined; } };

/** Whether a set leaves at least half of the server's request limit for the rest of a new run's request. */
function fitsRequestLimit(set: BreakpointSet, info: unknown): boolean {
  const max = maxBodyBytes(info);
  if (max === undefined) return true;
  return new TextEncoder().encode(JSON.stringify({ before: set.before, after: set.after })).length <= max / 2;
}

/** The entry's breakpoints on this page: kept per entry in the browser, sent to a run that has not ended. */
export function useEntryBreakpoints({ entryId, graph, liveRunId, selectedNodeId }: EntryBreakpointsOptions): BreakpointsValue {
  const { connection } = useConnection();
  const refused = composerRefusal(connection.info, false);
  const [set, setSet] = useState<BreakpointSet>(() => loadBreakpoints(storage(), entryId));
  const selection = useRef(set);
  useLayoutEffect(() => { selection.current = loadBreakpoints(storage(), entryId); setSet(selection.current); }, [entryId]);
  const writes = useMemo(() => {
    let queued = pendingWrites.get(connection);
    if (queued === undefined) { queued = new Map(); pendingWrites.set(connection, queued); }
    return queued;
  }, [connection]);
  const session = useMemo(() => ({ active: true, revision: 0 }), [entryId, liveRunId, connection]);
  useLayoutEffect(() => { session.active = true; return () => { session.active = false; }; }, [session]);
  // What the selected run's own read said, for the session it was read in (never for another run or entry).
  const [runRead, setRunRead] = useState<{ session: typeof session; set?: BreakpointSet }>();
  const read = runRead?.session === session ? runRead : undefined;
  const runSet = read !== undefined && Object.hasOwn(read, "set") ? read.set : undefined;
  const runReadFailed = read !== undefined && runSet === undefined;
  // A click edits what is shown: the run's own set once read, else the saved one.
  selection.current = runSet ?? set;
  const [feedback, setFeedback] = useState<{ session: typeof session; application?: BreakpointsValue["application"]; cleared?: true }>();
  const current = feedback?.session === session ? feedback : undefined;
  const application = current && Object.hasOwn(current, "application") ? current.application : undefined;
  const cleared = current !== undefined && Object.hasOwn(current, "cleared") && current.cleared === true;
  const rules = useMemo(() => breakpointRules(graph), [graph]);
  // Read the run's own set once per session, behind any write already queued; an edit made meanwhile wins.
  useEffect(() => {
    if (liveRunId === undefined) return;
    const at = session.revision;
    const relevant = () => session.active && session.revision === at;
    void (writes.get(liveRunId) ?? Promise.resolve()).then(async () => {
      try {
        const answer = await connection.call((api) => getRunBreakpoints(api, liveRunId));
        if (!relevant()) return;
        if (answer === null || typeof answer !== "object" || !Object.hasOwn(answer, "runId") || answer.runId !== liveRunId ||
          !Object.hasOwn(answer, "breakpoints") || answer.breakpoints === null || typeof answer.breakpoints !== "object" ||
          !Object.hasOwn(answer.breakpoints, "before") || !Object.hasOwn(answer.breakpoints, "after") ||
          !Array.isArray(answer.breakpoints.before) || !Array.isArray(answer.breakpoints.after)) throw new Error("Unreadable run breakpoints");
        const strings = (list: readonly unknown[]) => list.filter((id): id is string => typeof id === "string");
        setRunRead({ session, set: { before: strings(answer.breakpoints.before), after: strings(answer.breakpoints.after) } });
      } catch {
        if (relevant()) setRunRead({ session });
      }
    });
  }, [connection, liveRunId, session, writes]);
  const replace = useCallback((next: BreakpointSet) => {
    if (!session.active || refused !== null) return;
    selection.current = next;
    setSet(next);
    setRunRead(undefined);
    saveBreakpoints(storage(), entryId, next);
    if (liveRunId !== undefined) {
      const sent = sendableBreakpoints(next, rules) ?? { before: [], after: [] };
      const revision = ++session.revision;
      const relevant = () => session.active && revision === session.revision;
      setFeedback({ session, application: { message: "Applying to this run…" } });
      const pending = (writes.get(liveRunId) ?? Promise.resolve()).then(async () => {
        try {
          const accepted = await connection.call((api) => setRunBreakpoints(api, liveRunId, sent));
          if (!relevant()) return;
          if (!Object.hasOwn(accepted, "runId") || accepted.runId !== liveRunId || !Object.hasOwn(accepted, "breakpoints") ||
            !Object.hasOwn(accepted, "live") || !Object.hasOwn(accepted.breakpoints, "before") || !Object.hasOwn(accepted.breakpoints, "after")) {
            throw new Error("Missing breakpoint acceptance");
          }
          const matches = (["before", "after"] as const).every((side) => {
            const requested = (Object.hasOwn(sent, side) ? sent[side] : undefined) ?? [];
            return requested.length === accepted.breakpoints[side].length && requested.every((id) => accepted.breakpoints[side].includes(id));
          });
          setFeedback({ session, application: { accepted, message: matches
            ? (accepted.live ? "Applied to this run" : "Accepted for this run’s Continue")
            : "This run accepted different pause points" } });
        } catch {
          if (relevant()) setFeedback({ session, application: { message: "Could not apply to this run" } });
        }
      });
      writes.set(liveRunId, pending);
      void pending.then(() => { if (writes.get(liveRunId) === pending) writes.delete(liveRunId); });
    } else setFeedback(next === NO_BREAKPOINTS ? { session, cleared: true } : undefined);
  }, [connection, entryId, liveRunId, rules, session, writes, refused]);
  const toggle = useCallback((nodeId: string, side: BreakpointSide) => {
    if (rules.refusal(nodeId, side) === undefined) replace(toggleBreakpoint(selection.current, nodeId, side));
  }, [rules, replace]);
  const stepThrough = useMemo(() => {
    if (!graph) return undefined;
    const after = graph.nodes.map((node) => node.id).filter((id) => rules.refusal(id, "after") === undefined);
    if (!after.length) return undefined;
    return {
      pauseAfterEveryStep: () => {
        const next = { ...selection.current, after };
        // The connection's own getter (not server data): the info the page last read, or undefined before that.
        const info: unknown = connection.info;
        if (!fitsRequestLimit(next, info)) {
          if (session.active) setFeedback({ session, application: { unchanged: true,
            message: "Pause points not changed: too many steps to pause after each one on this server. Choose pause points one by one." } });
          return;
        }
        replace(next);
      },
      clearAll: () => replace(NO_BREAKPOINTS)
    };
  }, [graph, rules, replace, connection, session]);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (selectedNodeId === undefined || event.metaKey || event.ctrlKey || event.altKey || event.key.toLowerCase() !== "b") return;
      if (target !== null && (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName))) return;
      event.preventDefault();
      toggle(selectedNodeId, event.shiftKey ? "after" : "before");
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, [selectedNodeId, toggle]);
  const sendable = useCallback(() => sendableBreakpoints(set, rules), [set, rules]);
  const run = useMemo(() => runSet === undefined ? undefined : { set: runSet, differs: !sameBreakpoints(runSet, set) }, [runSet, set]);
  return useMemo(() => ({ set, rules, toggle, sendable, application, cleared, stepThrough, run, runReadFailed, refused }),
    [set, rules, toggle, sendable, application, cleared, stepThrough, run, runReadFailed, refused]);
}

/** Lets the canvas's node cards draw the entry's breakpoint dots. */
export function BreakpointsScope({ value, children, hint = true }: {
  readonly value: BreakpointsValue; readonly children: ReactNode;
  /** Whether the drawn graph is the one whose rings `value` rules (the root map, not a focused child): only then may the bar say where the ring is. */
  readonly hint?: boolean;
}): ReactElement {
  const application = Object.hasOwn(value, "application") ? value.application : undefined;
  const saved = value.set.before.length > 0 || value.set.after.length > 0;
  const run = Object.hasOwn(value, "run") ? value.run : undefined;
  const readFailed = Object.hasOwn(value, "runReadFailed") && value.runReadFailed === true;
  const refused = Object.hasOwn(value, "refused") ? value.refused ?? null : null;
  return <BreakpointsContext.Provider value={value}>
    {/* One padded bar above the map (its own row of .map-view, on the surface): "Stop at a step" and the pause line do not sit on a card. */}
    <div className="bp-bar">
    {Object.hasOwn(value, "stepThrough") && value.stepThrough && <StepThrough {...value.stepThrough} refused={refused} />}
    <div role="status" aria-live="polite" aria-atomic="true" className="quiet" {...(refused === null ? {} : { "data-testid": "breakpoints-refused" })}>
      {refused !== null ? <RefusedNote reason={refused} id={BREAKPOINTS_REFUSED_ID} className="sr-only" /> :
        Object.hasOwn(value, "cleared") && value.cleared ? "No pause points for the next run" :
        application !== undefined && Object.hasOwn(application, "unchanged") && application.unchanged ? application.message :
        application === undefined && readFailed ? "Could not read this run’s pause points. Showing the ones saved for the next run." :
        application === undefined && run !== undefined && run.differs ?
          "Showing this run’s own pause points. A change here applies to this run and is saved for the next run." :
        // A run that has not ended (running or paused) whose own set was read and matches the saved one: say both, not only the next run's.
        application === undefined && run !== undefined && saved ? "Set on this run and saved for the next run" :
        (saved || application !== undefined) && `Saved for next run${application === undefined ? "" : ` · ${application.message}`}`}
    </div>
    {/* With no pause point shown, the bar says where the ring is: the ring alone is easy to miss (step 4). */}
    {hint && refused === null && Object.hasOwn(value, "stepThrough") && value.stepThrough && shownSet(value).before.length === 0 && shownSet(value).after.length === 0 &&
      <p className="bp-hint quiet" data-testid="pause-hint">Top-right ring of a card: pause before that step. Bottom-right ring: pause after it.</p>}
    </div>
    {children}
  </BreakpointsContext.Provider>;
}

/** What the map draws: the selected run's own set once read, else the saved one. */
function shownSet(value: Pick<BreakpointsValue, "set"> & Partial<Pick<BreakpointsValue, "run">>): BreakpointSet {
  return Object.hasOwn(value, "run") && value.run !== undefined ? value.run.set : value.set;
}

/** The sides a card's top edge says in words: those set (and able to fire), less the one the run is paused at now. */
export function topEdgeSides(value: Pick<BreakpointsValue, "set" | "rules"> & Partial<Pick<BreakpointsValue, "run">>, nodeId: string, paused: BreakpointSide | undefined): BreakpointSide[] {
  const shown = shownSet(value);
  return (["before", "after"] as const).filter((side) => side !== paused && value.rules.refusal(nodeId, side) === undefined && shown[side].includes(nodeId));
}

/**
 * A node card's two dots (or each refused side's reason) and the words on its top edge. Nothing outside a
 * BreakpointsProvider. `name` is the node's name in words, for the dot's label and tooltip (calm rule 9: no ids in a
 * default view); its id when none is given. `paused`: the side the run is paused at this node now (the card's mark says it).
 */
export function BreakpointDots({ nodeId, name, paused }: { readonly nodeId: string; readonly name?: string; readonly paused?: BreakpointSide | undefined }): ReactElement | null {
  const value = useContext(BreakpointsContext);
  if (value === undefined || !value.rules.onGraph(nodeId)) return null;
  const words = topEdgeSides(value, nodeId, paused);
  return (
    <>
      {(["before", "after"] as const).map((side) => <Dot key={side} nodeId={nodeId} name={name ?? nodeId} side={side} value={value} />)}
      {/* The rings' buttons already say it to a screen reader; the words are for the eye. */}
      {words.length > 0 && (
        <span className="bp-word" data-testid="pause-word" data-side={words.length === 2 ? "both" : words[0]} data-bp-node={nodeId} aria-hidden="true">
          {`⏸ ${words.join(" · ")}`}
        </span>
      )}
    </>
  );
}

function Dot({ nodeId, name, side, value }: {
  readonly nodeId: string; readonly name: string; readonly side: BreakpointSide; readonly value: BreakpointsValue;
}): ReactElement {
  const refusal = value.rules.refusal(nodeId, side);
  if (refusal !== undefined) {
    return <span className={`bp-spot bp-${side}`} title={refusal} data-testid="breakpoint-refusal" data-side={side} data-bp-node={nodeId} />;
  }
  const on = shownSet(value)[side].includes(nodeId);
  const application = Object.hasOwn(value, "application") ? value.application : undefined;
  const ownSet = application === undefined && Object.hasOwn(value, "run") && value.run !== undefined;
  const description = `${ownSet ? "Set on this run" : "Saved for next run"}${application === undefined ? "" : ` · ${application.message}`}`;
  const click = (event: MouseEvent) => { event.stopPropagation(); value.toggle(nodeId, side); };
  // Off for a caller whose role may not run this agent: its reason is its title and description (the composer's line says it in words).
  const refused = Object.hasOwn(value, "refused") ? value.refused ?? null : null;
  if (refused !== null) {
    return <button type="button" className={`bp-dot bp-${side}`} data-on={on} aria-pressed={on} data-testid="breakpoint-dot" data-side={side}
      data-bp-node={nodeId} aria-label={`Pause ${side} ${name}`} aria-description={refused} title={refused} disabled data-refused="true"
      onClick={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()} />;
  }
  return (
    <button type="button" className={`bp-dot bp-${side}`} data-on={on} aria-pressed={on} data-testid="breakpoint-dot" data-side={side}
      data-bp-node={nodeId} aria-label={`${on ? "Remove the pause" : "Pause"} ${side} ${name}`} aria-description={on || application !== undefined ? description : undefined}
      title={`${on ? "Remove the pause" : "Pause"} ${side} ${name}${on || application !== undefined ? ` · ${description}` : ""}`}
      onClick={click} onMouseDown={(event) => event.stopPropagation()} />
  );
}
