// The fork takeover's Preview stage (UX spec §4.10): the server's dry run as plain lines, one sentence each, built
// only from what it answered (nothing is created yet). Changed code is the amber line "`slow` changed since this run"
// with the required "Run with the current code" box; a refusal is a notice box, with the step to move to when the
// server named one. A fork that runs nothing where the run ended is refused here too, with the step before it.

import { useEffect, useState, type ReactElement } from "react";
import type { StudioForkPlan } from "@omega/studio-protocol/client";
import { previewLines, stepBeforeWords, type NodeNamer, type StepBefore } from "./fork-words.js";
import { ThreadBusyNote, type ThreadBusy } from "./ThreadBusyNote.js";

export interface ForkRefusal {
  readonly text: string;
  readonly step?: number;
  /** What to do after a Can't fork (fork-words.ts refusalWords), said after the refusal. */
  readonly next?: string;
  /** Another run holds the conversation (409 thread_busy): said with Open run, Stop it and Copy reference. */
  readonly busy?: ThreadBusy;
  /** The step before to fork from instead (a fork that runs nothing where the run ended): its Edit, else its Replay. */
  readonly before?: StepBefore;
}

export interface ForkPreviewProps {
  readonly preview:
    | { readonly state: "loading" }
    | { readonly state: "ready"; readonly plan: StudioForkPlan }
    | { readonly state: "drift"; readonly nodeIds: readonly string[]; readonly reason: string }
    | { readonly state: "refused"; readonly refusal: ForkRefusal };
  readonly acknowledged: boolean;
  readonly acknowledge: (on: boolean) => void;
  readonly moveTo: (step: number) => void;
  /** A node's name on the map, so the lines name steps as the map does (never by id). */
  readonly nameOf?: NodeNamer;
  /** Opens a run on its conversation (a busy refusal's Open run). */
  readonly openRun?: (runId: string, threadId: string) => void;
  /** Reads the preview again (after a busy refusal's Stop it). */
  readonly retry?: () => void;
  /** Opens the takeover at a strip step: editing `nodeId` there, or a replay from it (a refusal's step before). */
  readonly openStep?: (step: number, nodeId: string | undefined) => void;
  /** ARIA role of the refusal notice: `"alert"` after Preview, `"status"` when refused on open. */
  readonly refusalRole?: "alert" | "status" | undefined;
  /** The editor's current text, offered as Copy your edit beside an after-Preview refusal. */
  readonly copyEdit?: string | undefined;
}

export function ForkPreview({ preview, acknowledged, acknowledge, moveTo, nameOf = (id) => id, openRun, retry, openStep, refusalRole = "alert", copyEdit }: ForkPreviewProps): ReactElement {
  return (
    <section className="fork-stage" aria-label="Preview" data-testid="fork-preview-lines" data-state={preview.state}>
      {preview.state === "loading" && <p className="muted" aria-busy="true">Working out what would run…</p>}
      {preview.state === "ready" && (
        <ul className="fork-lines">
          {previewLines(preview.plan, nameOf).map((line) => (
            <li key={line.id} className={line.tone === "warn" ? "fork-line tone-warning" : "fork-line"} data-line={line.id}>
              {line.pieces.map((piece, at) => piece.code === true
                ? <code key={at}>{piece.strong === true ? <strong>{piece.text}</strong> : piece.text}</code>
                : <span key={at}>{piece.text}</span>)}
            </li>
          ))}
        </ul>
      )}
      {(preview.state === "drift" || (preview.state === "ready" && preview.plan.drift.status === "warn")) && (
        <>
          {preview.state === "drift" && (
            <p className="fork-line tone-warning" data-line="drift">
              {preview.nodeIds.length === 0 ? preview.reason : <><Names ids={preview.nodeIds.map(nameOf)} /> changed since this turn</>}
            </p>
          )}
          <label className="fork-check">
            <input type="checkbox" checked={acknowledged} onChange={(event) => acknowledge(event.target.checked)} data-testid="fork-acknowledge" />
            Run with the current code
          </label>
        </>
      )}
      {preview.state === "refused" && preview.refusal.busy !== undefined && (
        <ThreadBusyNote busy={preview.refusal.busy} open={(runId, threadId) => openRun?.(runId, threadId)} stopped={() => retry?.()} />
      )}
      {preview.state === "refused" && preview.refusal.busy === undefined && (
        <p className="fork-refusal fork-notice" role={refusalRole} data-testid="fork-refusal">
          {preview.refusal.text}
          {preview.refusal.next !== undefined && <>{" "}<span data-testid="fork-refusal-next">{preview.refusal.next}</span></>}
          {preview.refusal.step !== undefined && (
            <>{" "}
              <button type="button" className="link-button" onClick={() => moveTo(preview.refusal.step!)} data-testid="fork-move">
                Go to step {preview.refusal.step}
              </button>
            </>
          )}
          {preview.refusal.before !== undefined && <StepBeforeLink before={preview.refusal.before} nameOf={nameOf} open={openStep} />}
          {copyEdit !== undefined && <CopyEditButton text={copyEdit} />}
        </p>
      )}
    </section>
  );
}

/** "Edit the step before it: Edit Support at step 2", or a replay from that step where no output there can be edited. */
function StepBeforeLink({ before, nameOf, open }: {
  readonly before: StepBefore; readonly nameOf: NodeNamer; readonly open: ((step: number, nodeId: string | undefined) => void) | undefined;
}): ReactElement {
  return <>{" "}{before.nodeId === undefined ? "Replay from the step before it:" : "Edit the step before it:"}{" "}
    <button type="button" className="link-button" onClick={() => open?.(before.step, before.nodeId)} data-testid="fork-step-before">
      {stepBeforeWords(before, nameOf)}
    </button>
  </>;
}

/** Copies the editor's current text to the clipboard beside an after-Preview refusal. */
function CopyEditButton({ text }: { readonly text: string }): ReactElement {
  const [copied, setCopied] = useState<string | undefined>();
  useEffect(() => { setCopied(undefined); }, [text]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied("Copied your edit"); } catch { setCopied("Copy is not allowed here: select your edit above to copy it"); }
  };
  return <>{" "}<button type="button" className="text-button" data-testid="fork-copy-edit" onClick={() => { void copy(); }}>{copied ?? "Copy your edit"}</button></>;
}

function Names({ ids }: { readonly ids: readonly string[] }): ReactElement {
  return <>{ids.map((id, at) => <span key={id}>{at > 0 && ", "}<code>{id}</code></span>)}</>;
}
