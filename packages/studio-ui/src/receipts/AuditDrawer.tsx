// The run record (UX spec §4.16; STUDIO-10X §4 words: the API's receipt chain is the run record, a receipt one of its
// entries, a thread a conversation), a drawer behind the answer's ⋯: the turn's entries as stored (or, with the
// toggle, its whole conversation's), newest first, under one "Started" line at the top that says who started the run
// and when (the run's own start entry). Each row says what was done in words, by whom, when and why. "How the
// check works", opened, says the limits of the check and shows every row's number, segment and hashes (no id: calm rule
// 9); the entry a decision's link opened on shows them by itself. The rows are the record, not controls: the drawer holds
// three controls however long it is (calm rule 14: close, how the check works, the whole conversation), and one
// more, with its docs link, when an entry shown withholds content (why some values are hidden). The top line is the chain check the server
// ran on the stored entries just now: "Chain verified" with how many entries the chain holds, how many show here and what
// the others belong to (another turn, a conversation, the rest of Studio), or, in the error colour, one banner: "The run record breaks
// between #k and #k+1: ..." for a chain-level break (no row marked), and "Chain broken at entry N" for an entry whose
// own record fails, the only kind of row marked (`chain-mark.ts`, which words each break); while the chain does not
// verify, every other row says "not checked". Entries written after a break carry their segment, and the first of a
// segment says where the chain broke. "How the check works" says the limits of an unkeyed chain and of what Studio
// repairs. One row per stored row, keyed by its row id, so an id copied onto another row hides neither. Every stored
// field is shown as text: an edited row may hold anything. Who acted reads as chat and Timing say it ("the access token", "you"). Where the server refuses the chain check for a scoped caller
// (403), the caller's own entries show with one line saying the chain was not checked, and no chain status.
// The title names the run (run-name.ts): the first line of its input and its local start time, no id.
// when an entry shown was written with content capture off, the record leads with one line on what this view
// hides ("Content capture is off, so this view hides ..."), then a closed "Why some values are hidden" with the longer
// explanation and the docs link, before the entries; a withheld entry reads "Instruction withheld (content capture off)"
// or names each edited argument with "Edited value withheld (content capture off)" (withheld-labels.ts).

import { Fragment, lazy, Suspense, useEffect, useRef, useState, type ReactElement } from "react";
import {
  listReceipts, StudioClientError, verifyReceipts, type StudioCaller, type StudioListedReceipt, type StudioReceipt, type StudioReceiptVerification, type StudioRunStarter
} from "@omega/studio-protocol/client";
import { drawerTab, useDrawerEscape, useRecordFocus } from "../app/chunk-frame.js";
import type { DrawerProps } from "../app/registry.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { When } from "../app/when-words.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { Icon } from "../icons/icons.js";
import { callerActorWords } from "../interrupts/decision-words.js";
import { GatewayEvidencePanel } from "../gateway-evidence/GatewayEvidence.js";
import { RunEvaluations } from "../evaluators/RunEvaluations.js";
import { ScoreRun } from "../evaluators/ScoreRun.js";
import { LazyRunProjectLink } from "../projects/ProjectScreens.js";
import { RunEventsPanel } from "./RunEventsPanel.js";
import { readRun, runName, type RunName } from "./run-name.js";
import { startedByWords } from "../run/StartedBy.js";
import type { RunModel } from "../run/run-model.js";
import { breaksByScope, breakWords, isBrokenReceipt, receiptCheck, segmentStartText } from "./chain-mark.js";
import { CAPTURE_OFF, chainCountWords, contentLines, decisionContentOf, hasWithheld, otherEntriesOf, type OtherEntries } from "./receipt-content.js";
import { CAPTURE_OFF_DOCS, EDITED_VALUE_WITHHELD, INSTRUCTION_WITHHELD, WHY_HIDDEN, captureOffLead } from "./withheld-labels.js";
import "./receipts.css";

// The feedback list loads when a run record is opened, not with the page.
const RunFeedback = lazy(() => import("../evaluators/RunFeedback.js").then((found) => ({ default: found.RunFeedback })));

/** Below 1024 px the run record takes the map's place over the whole window: a modal sheet there. From 1024 px it sits beside the story. */
const RECORD_MODAL_QUERY = "(max-width: 1023px)";

function narrowNow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(RECORD_MODAL_QUERY).matches;
}

/** Whether the run record is a modal sheet (below 1024 px); a page with no matchMedia reads as wide. */
function useRecordModal(): boolean {
  const [narrow, setNarrow] = useState(narrowNow);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(RECORD_MODAL_QUERY);
    const follow = () => setNarrow(list.matches);
    follow();
    list.addEventListener("change", follow);
    return () => list.removeEventListener("change", follow);
  }, []);
  return narrow;
}

type Loaded = { readonly state: "loading" } | { readonly state: "failed"; readonly message: string } |
  { readonly state: "ready"; readonly receipts: readonly StudioListedReceipt[]; readonly check: StudioReceiptVerification | null; readonly others?: OtherEntries };

/** The run the record is about, named for its title: from the shown run's view when it is that run, else read once. */
function useRunName(runId: string | undefined, run: DrawerProps["run"]): RunName | undefined {
  const { connection, epoch, gate } = useConnection();
  const ready = gate?.kind === "ready";
  const shown = run?.runId === runId ? run?.view : undefined;
  const [read, setRead] = useState<{ readonly runId: string; readonly name: RunName | undefined }>();
  useEffect(() => {
    if (runId === undefined || shown !== undefined || !ready) return;
    let live = true;
    readRun(connection, runId, epoch).then(
      (view) => { if (live) setRead({ runId, name: runName(view) }); },
      () => undefined
    );
    return () => { live = false; };
  }, [connection, runId, shown, ready, epoch]);
  return shown !== undefined ? runName(shown) : read !== undefined && read.runId === runId ? read.name : undefined;
}

export function AuditDrawer({ close, runId, threadId, focus, run }: DrawerProps): ReactElement {
  const title = "Run record";
  const root = useRef<HTMLElement>(null);
  // The drawer host restores the opener on dismissal, not when the loading frame is replaced. Open, it takes focus on
  // its Close at every width.
  useRecordFocus(root, close, "loaded");
  // Escape with focus beside the record (in the story) closes it too, as before it took focus.
  useDrawerEscape(close);
  // Below 1024 px a modal sheet: Tab stays inside and Esc closes it (once: the drawer's own Escape skips a handled key).
  const modal = useRecordModal();
  useModalFocus(root, close, undefined, modal);
  const { connection, gate } = useConnection();
  const caller = gate?.kind === "ready" ? gate.info?.caller ?? null : null;
  // The server says content-lane-off while it runs with capture off (routes/capabilities.ts); Try this call also needs a
  // run store, so it does not say the mode.
  const captureOn = !(connection.info?.capabilities ?? []).includes("content-lane-off");
  const [wholeThread, setWholeThread] = useState(false);
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [hashes, setHashes] = useState(false);
  const [scored, setScored] = useState(0);
  const isOpen = (receipt: StudioListedReceipt): boolean => hashes || receipt.id === focus;
  const focused = useRef<HTMLLIElement>(null);
  const named = useRunName(runId, run);
  useEffect(() => {
    let live = true;
    const filter = wholeThread && threadId !== undefined ? { threadId } : runId === undefined ? {} : { runId };
    // A scoping auth handler refuses the whole-chain check (403) and still answers the list: show the caller's own
    // entries without a chain verdict. Any other failure of either call fails the drawer, as before.
    const check = connection.call((api) => verifyReceipts(api)).then(
      (verified): StudioReceiptVerification | null => verified,
      (error: unknown) => {
        if (error instanceof StudioClientError && Object.hasOwn(error, "status") && error.status === 403) return null;
        throw error;
      }
    );
    // When the chain holds more entries than this drawer shows, the whole list says what the others belong to; best effort.
    const othersOf = (verdict: StudioReceiptVerification | null, shown: readonly StudioListedReceipt[]): Promise<OtherEntries | undefined> =>
      verdict?.ok !== true || verdict.length <= shown.length || Object.keys(filter).length === 0 ? Promise.resolve(undefined)
        : connection.call((api) => listReceipts(api, {})).then((all) => otherEntriesOf(all.receipts, shown), () => undefined);
    Promise.all([check, connection.call((api) => listReceipts(api, filter))]).then(
      async ([verdict, list]) => {
        const others = await othersOf(verdict, list.receipts);
        if (live) setLoaded({ state: "ready", check: verdict, receipts: list.receipts, ...(others === undefined ? {} : { others }) });
      },
      (error: unknown) => { if (live) setLoaded({ state: "failed", message: error instanceof Error ? error.message : String(error) }); }
    );
    return () => { live = false; };
  }, [connection, runId, threadId, wholeThread]);
  useEffect(() => { focused.current?.scrollIntoView({ block: "nearest" }); }, [loaded]);
  const start = loaded.state === "ready" ? startOf(loaded.receipts, runId) : undefined;
  const starter = useRunStarter(runId, run, start !== undefined);
  return (
    <aside ref={root} className="drawer" role="dialog" aria-label={title} aria-modal={modal ? "true" : undefined} data-testid="audit-drawer" onKeyDown={drawerTab}>
      <header className="drawer-head">
        <h2 className="panel-title">{title}{named !== undefined && <span className="run-record-name">
          {" · "}{named.input !== undefined && `${named.input} · `}<time dateTime={named.at} title={named.full}>{named.time}</time></span>}</h2>
        <button type="button" className="icon-button" aria-label="Close the run record" onClick={close} data-testid="drawer-close">
          <Icon name="cross" />
        </button>
      </header>
      <div className="drawer-body">
        {start !== undefined && starter === undefined && (
          <p className="run-started" data-testid="run-started">
            <strong>Started</strong> · {actorText(start, caller)} · {time(start.at)} · {text(start.summary)}
          </p>
        )}
        {starter !== undefined && (
          // The run's own stamp names who started it (an API client, a schedule): the entry's actor is this Studio's.
          <p className="run-started" data-testid="run-started">
            <strong>{startedByWords(starter)}</strong>{start === undefined ? null : <> · {time(start.at)} · {text(start.summary)}</>}
          </p>
        )}
        {runId !== undefined && <LazyRunProjectLink runId={runId} />}
        {loaded.state === "loading" && <p className="muted">Checking the chain…</p>}
        {loaded.state === "failed" && <p className="problem" role="alert">Something went wrong: {loaded.message}</p>}
        {loaded.state === "ready" && loaded.check !== null && <ChainLine check={loaded.check} shown={loaded.receipts.length} others={loaded.others} />}
        {loaded.state === "ready" && hasWithheld(loaded.receipts) && <>
          <p className="capture-off-lead" data-testid="capture-off-lead">{captureOffLead(captureOn)}</p>
          <details className="audit-help" data-testid="capture-off-why">
            <summary>{WHY_HIDDEN}</summary>
            <p>{CAPTURE_OFF}</p>
            <p>More in the docs: <a href={CAPTURE_OFF_DOCS} target="_blank" rel="noreferrer" data-testid="capture-off-docs">Studio content capture off</a></p>
          </details>
        </>}
        {loaded.state === "ready" && contentLines(loaded.receipts, captureOn).length > 0 && (
          <div className="chain-content quiet" data-testid="chain-content">
            {contentLines(loaded.receipts, captureOn).map((line) => <p key={line}>{line}</p>)}
          </div>
        )}
        {loaded.state === "ready" && loaded.check === null && (
          <p className="muted" data-testid="chain-skipped">
            These are your entries only. The chain check reads every user&apos;s entries, so this deployment does not run it for you; ask its owner if you need the chain checked.
          </p>
        )}
        {loaded.state === "ready" && <CheckHelp open={hashes} toggle={setHashes} />}
        {threadId !== undefined && (
          <label className="audit-scope">
            <input type="checkbox" checked={wholeThread} onChange={(event) => setWholeThread(event.target.checked)} data-testid="audit-thread" />
            Whole conversation
          </label>
        )}
        {loaded.state === "ready" && loaded.receipts.length === 0 && <p className="muted">Nothing recorded yet.</p>}
        {loaded.state === "ready" && (
          <ol className="receipts" data-testid="receipts">
            {loaded.receipts.map((receipt) => {
              const state = loaded.check === null ? "skipped" : receiptCheck(loaded.check, receipt);
              const opens = receipt.opens as unknown;
              const reason = (receipt.detail as unknown as Record<string, unknown> | null)?.reason;
              const content = decisionContentOf(receipt);
              return (
                <li key={receipt.rowId} ref={receipt.id === focus ? focused : undefined} className="receipt" data-testid="receipt"
                  data-receipt-id={receipt.id} data-row-id={receipt.rowId}
                  data-seq={text(receipt.seq)} data-segment={segmentOf(receipt)} data-focused={receipt.id === focus}
                  data-broken={loaded.check === null ? false : isBrokenReceipt(loaded.check, receipt)} data-check={state}>
                  <div className="receipt-head">
                    <span className="receipt-what">{text(receipt.summary)}</span>
                    <span className="receipt-who">
                      {entryActor(receipt, caller, runId, starter)} · {time(receipt.at)}{segmentOf(receipt) > 1 ? ` · segment ${segmentOf(receipt)}` : ""}
                      {state === "unchecked" && <span className="receipt-unchecked" data-testid="receipt-unchecked"
                        title="The chain does not verify, so no entry can be shown as checked"> · not checked</span>}
                    </span>
                  </div>
                  {typeof opens === "object" && opens !== null && (
                    <p className="receipt-segment" data-testid="receipt-segment">
                      {segmentStartText(segmentOf(receipt), (opens as { afterSeq?: unknown }).afterSeq)}
                    </p>
                  )}
                  {typeof reason === "string" && <p className="receipt-why">{reason}</p>}
                  {content.instruction !== undefined && (
                    <p className="receipt-why" data-testid="receipt-instruction" data-recorded={content.instruction.recorded}>
                      {content.instruction.recorded ? <>Instruction: “{content.instruction.value}”</>
                        : `${INSTRUCTION_WITHHELD}: the entry records that one was sent.`}
                    </p>
                  )}
                  {content.edits !== undefined && (
                    <p className="receipt-why" data-testid="receipt-edits" data-recorded={content.edits.recorded}>
                      {content.edits.recorded ? <>Edited arguments: <code>{text(content.edits.value)}</code></>
                        : content.edits.names === undefined ? `Edited arguments — ${EDITED_VALUE_WITHHELD}; the entry records that they were edited.`
                        : `Edited arguments — ${content.edits.names.map((name) => `${name}: ${EDITED_VALUE_WITHHELD}`).join("; ")}.`}
                    </p>
                  )}
                  {isOpen(receipt) && (
                    <dl className="receipt-chain">
                      <dt>Entry</dt><dd>{text(receipt.seq)} · segment {segmentOf(receipt)}</dd>
                      <dt>Before</dt>
                      <dd><code>{receipt.previousHash === null ? "none (the first of its segment)" : text(receipt.previousHash)}</code></dd>
                      <dt>Hash</dt><dd><code>{text(receipt.hash)}</code></dd>
                    </dl>
                  )}
                </li>
              );
            })}
          </ol>
        )}
        {/* The record's own panels follow its entries: the evaluations, scoring, feedback and the run's notifications. */}
        {runId !== undefined && <GatewayEvidencePanel runId={runId} />}
        {runId !== undefined && <RunEvaluations runId={runId} revision={scored} />}
        {runId !== undefined && <ScoreRun runId={runId} onScored={() => setScored((value) => value + 1)} />}
        {runId !== undefined && <Suspense fallback={null}><RunFeedback runId={runId} /></Suspense>}
        {runId !== undefined && <RunEventsPanel runId={runId} />}
      </div>
    </aside>
  );
}

function ChainLine({ check, shown, others }: {
  readonly check: StudioReceiptVerification; readonly shown: number; readonly others: OtherEntries | undefined
}): ReactElement {
  if (check.ok) {
    return <p className="chain-line" data-testid="chain-status" data-ok="true" data-shown={shown}><Icon name="check" /> {chainCountWords(check.length, shown, others)}</p>;
  }
  const first = check.break!;
  const { chain, receipts } = breaksByScope(check);
  return (
    <div className="chain-line chain-broken" data-testid="chain-status" data-ok="false" data-scope={first.scope} data-seq={first.seq}
      data-after-seq={first.afterSeq} data-receipt-id={first.receiptId ?? ""} role="alert">
      {chain.map((item) => <p key={`chain-${item.segment}`}><Icon name="warning" /> {breakWords(item)}</p>)}
      {chain.length > 0 && check.segments > 1 && <p className="chain-why">Entries written after a break start a new segment.</p>}
      {receipts.map((item) => (
        <Fragment key={`receipt-${item.receiptId ?? item.seq}`}>
          <p><Icon name="warning" /> Chain broken at entry {item.seq}</p>
          <p className="chain-why">{breakWords(item)}</p>
        </Fragment>
      ))}
    </div>
  );
}

/** How the check works, folded away: what an unkeyed local chain can and cannot tell; opened, every row's hashes show. */
function CheckHelp({ open, toggle }: { readonly open: boolean; readonly toggle: (open: boolean) => void }): ReactElement {
  return (
    <details className="audit-help" data-testid="audit-help" open={open} onToggle={(event) => toggle(event.currentTarget.open)}>
      <summary>How the check works</summary>
      <p>Open, each entry below shows its number, its segment and the hashes that chain it to the one before.</p>
      <p>
        The run record&apos;s entries form a hash chain in a file on this machine, with no key. The check shows that
        entries were edited, removed or reordered; it cannot say who did it. Anyone who can write the file can rewrite
        every entry and the chain&apos;s head together, and that verifies, as does deleting every entry and the head while
        omega dev is stopped.
      </p>
      <p>
        An entry is marked only when its own record fails its hash. A break between two entries cannot tell which
        side was edited, so neither is named, and while the chain does not verify no entry is shown as checked.
        Studio keeps writing entries after a break, in a new segment.
      </p>
      <p>
        The chain makes edits to its entries and to its head evident, and Studio stays usable after them: before every
        write it puts its head table and trigger back and drops any other trigger on its tables, such as one that
        refuses entries or freezes the head. It is not a security boundary against someone who can change the
        file&apos;s schema. If the table of entries itself is dropped while omega dev runs, writes still happen but answer
        with an error and leave no entry, and the run record cannot load, until omega dev restarts; the chain then breaks
        at its start and the next write starts a new segment.
      </p>
    </details>
  );
}

/**
 * Who started the run, from its stamp: the page's own run model when it is this run, else one read of the run once the
 * record holds its start entry. A run without a stamp, or a read that fails, gives undefined: the Started line keeps the
 * start entry's actor.
 */
function useRunStarter(runId: string | undefined, run: RunModel | undefined, wanted: boolean): StudioRunStarter | undefined {
  const { connection } = useConnection();
  const own = run !== undefined && run.runId === runId ? run.view?.startedBy : undefined;
  const known = run !== undefined && run.runId === runId && run.view !== undefined;
  const [read, setRead] = useState<{ readonly runId: string; readonly starter: StudioRunStarter | undefined } | undefined>(undefined);
  useEffect(() => {
    if (runId === undefined || known || !wanted) return undefined;
    let live = true;
    Promise.resolve().then(() => connection.call((api) => api.getRun(runId))).then(
      (view) => { if (live) setRead({ runId, starter: view?.startedBy }); },
      () => { if (live) setRead({ runId, starter: undefined }); });
    return () => { live = false; };
  }, [connection, runId, known, wanted]);
  if (known) return own;
  return read !== undefined && read.runId === runId ? read.starter : undefined;
}

/** Entries written before segments existed carry no segment: they are in the first. */
function segmentOf(receipt: StudioReceipt): number {
  return typeof receipt.segment === "number" ? receipt.segment : 1;
}

/** The entries that start a run: a run start, a replay or a fork, and a chat send, edit or retry filed under its new run. */
const START_ACTIONS: ReadonlySet<string> = new Set(["run.start", "run.replay", "run.fork"]);
const CHAT_STARTS: ReadonlySet<string> = new Set(["sendChatMessage", "editChatMessage", "retryChatReply"]);

/** The run's own start entry: the oldest entry of the run that started it (the list is newest first). */
function startOf(receipts: readonly StudioListedReceipt[], runId: string | undefined): StudioListedReceipt | undefined {
  if (runId === undefined) return undefined;
  for (let index = receipts.length - 1; index >= 0; index -= 1) {
    const receipt = receipts[index]!;
    if (receipt.runId === runId && (START_ACTIONS.has(text(receipt.action)) || CHAT_STARTS.has(text(receipt.operationId)))) return receipt;
  }
  return undefined;
}

/**
 * Who wrote the entry, in words: the person using this Studio "You", a schedule "a schedule", the access token "the
 * access token", the signed-in caller "Name (id)", another user by the bare id; any other actor as stored.
 */
function actorText(receipt: StudioListedReceipt, caller: StudioCaller | null): string {
  const actor: unknown = receipt.actor;
  if (typeof actor !== "string") return text(actor);
  if (actor === "local") return "You";
  return callerActorWords(actor, caller);
}

/**
 * An entry's actor, where the run's stamp knows better: under omega dev every entry is filed under the local actor, so
 * this run's local entries name the API client or schedule that started it ("API client", "Schedule 0 6 * * * (deleted)").
 */
function entryActor(receipt: StudioListedReceipt, caller: StudioCaller | null, runId: string | undefined, starter: StudioRunStarter | undefined): string {
  if (starter === undefined || starter.kind === "person" || receipt.actor !== "local" || receipt.runId !== runId) return actorText(receipt, caller);
  const words = startedByWords(starter).replace(/^Started by /u, "");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A stored field as text: an edited row may carry any JSON in it. */
function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value) ?? String(value);
}

/** When an entry was written, in house style ("11:04 AM" today, "Nov 20, 10:00 AM" otherwise) in a <time>; a stored value that is no date as text. */
function time(at: unknown): ReactElement {
  return <When at={text(at)} />;
}
