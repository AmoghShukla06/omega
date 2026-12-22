// Where a fork or replay starts (UX spec §4.10): a node panel's "Edit output and fork" (at the step the node finished
// in) and "Replay from here" (from the step before it ran), and a step panel's "Replay from here" and "Edit <node>" for
// each node that finished in that step. A Wait or Approval step that finished has no Edit: where it would be, a short
// line says why, naming the kind as the map does ("A Wait step's answer can't be edited. Replay from here to answer it
// again."). Offered only for a run that is not executing, in a window wide enough for run
// actions, and never from a step that cannot be forked ("Can't fork: …", which the step's chip says). A node that ran
// more than once is edited and replayed at the run of it shown (its record at the selected step), never another run.
// A fork or a replay starts a run (POST .../fork, its Preview the same request with ?dryRun=1, decided as runs:create; the
// fork panel says a refusal of it in the run ability's words): a caller whose list refuses either finds each of these off in
// the one refused look (aria-disabled, so it keeps focus), its click opens no fork panel (so no Preview is asked), and the
// entry says why once, in a line every control in it points at.

import { useState, type MouseEvent, type ReactElement } from "react";
import { refusedReason } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { StudioCheckpoint, StudioGraphDocument } from "@omega/studio-protocol/client";
import { useRunDrift } from "../drift/useRunDrift.js";
import { nodeRecord } from "../node-panel/node-record.js";
import { stepCheckpoints, type RunModel } from "../run/run-model.js";
import { isRunExecuting } from "../run/status.js";
import { answerNotEditable, DECISION_KINDS } from "./fork-words.js";

interface Common {
  readonly run: RunModel | undefined;
  readonly graph: StudioGraphDocument | undefined;
  readonly readOnly: boolean;
  readonly openFork: ((index: number, nodeId: string | undefined) => void) | undefined;
}

function useBlocked(run: RunModel | undefined): (checkpointId: string) => boolean {
  const drift = useRunDrift(run?.runId, run?.status);
  return (checkpointId) => drift?.runId === run?.runId && drift?.checkpoints.find((item) => item.checkpointId === checkpointId)?.forkable === "blocked";
}

let refusalLines = 0;

/** A fork entry's refusal: the reason (null while the caller may fork), the props of each control in it, and its one line. */
function useForkRefusal(menu = false): {
  readonly reason: string | null; readonly props: Record<string, string>; readonly line: ReactElement | null;
  /** A click in a refused entry stays in it: a menu around it (a step's ⋯ menu closes on a click inside) keeps open, the reason in view. */
  readonly keepOpen: ((event: MouseEvent) => void) | undefined;
} {
  // As useCallerRefusals("run", "runs:create"), from the connection the drift read already uses.
  const info = useConnection().connection.info;
  const reason = refusedReason(info, "run") ?? refusedReason(info, "runs:create");
  const [id] = useState(() => `fork-refused-${++refusalLines}`);
  if (reason === null) return { reason, props: {}, line: null, keepOpen: undefined };
  return {
    reason, keepOpen: (event) => event.stopPropagation(),
    props: { "aria-disabled": "true", title: reason, "aria-describedby": id, "data-refused": "true" },
    line: <span id={id} className={`refused-note quiet${menu ? " fork-refused-menu" : ""}`} data-testid="fork-refused">{reason}</span>
  };
}

function usable(props: Common): props is Common & { readonly run: RunModel; readonly openFork: (index: number, nodeId: string | undefined) => void } {
  return !props.readOnly && props.openFork !== undefined && props.run?.view !== undefined && !isRunExecuting(props.run.status);
}

/**
 * Where a node's two actions start, for the run of it shown (its record at `checkpoint`'s step, else its newest), as
 * strip indexes; -1 when one is not offered. Edit output: the step that run finished in (a run that failed, waits or was
 * cancelled gave no output to edit; a decision's is never edited). Replay from here: the last step before that run that
 * was to run the node (before the selected step when the node had not run by then). Never another run's.
 */
export function nodeForkPoints(
  run: Pick<RunModel, "view" | "checkpoints">, nodeId: string, kind: string | undefined, checkpoint: StudioCheckpoint | undefined
): { readonly edit: number; readonly replay: number } {
  const steps = stepCheckpoints(run);
  const shown = nodeRecord(run.view, nodeId, checkpoint);
  const edit = shown === undefined || shown.status !== "succeeded" || (kind !== undefined && DECISION_KINDS.has(kind)) ? -1
    : steps.findIndex((item) => item.phase === "after_superstep" && item.superstep === shown.superstep);
  const before = shown?.superstep ?? (checkpoint === undefined ? Number.POSITIVE_INFINITY : checkpoint.superstep + 1);
  const replay = steps.map((item, index) => ({ item, index })).reverse()
    .find(({ item }) => item.superstep < before && item.nextNodeIds.includes(nodeId))?.index ?? -1;
  return { edit, replay };
}

export function NodeForkActions(props: Common & {
  readonly nodeId: string; readonly replay?: boolean; readonly edit?: boolean; readonly menu?: boolean;
  /**
   * The step view: its panel shows Replay from here, beside the reason for a Wait or Approval step that finished,
   * after Edit for any other step, with its own test id (node-replay-visible); its ⋯ menu keeps Replay from here as a
   * menu item (node-fork-replay).
   */
  readonly stepView?: boolean;
  /** The step view's ⋯ menu is open: its menu item is the one Replay from here in view, so the panel shows none then. */
  readonly menuOpen?: boolean;
  /** The selected step's checkpoint (the run of the node shown there), else the newest. */
  readonly checkpoint?: StudioCheckpoint | undefined;
}): ReactElement | null {
  const blocked = useBlocked(props.run);
  const refusal = useForkRefusal(props.menu === true);
  if (!usable(props)) return null;
  const { run, nodeId } = props;
  const openFork = refusal.reason === null ? props.openFork : () => undefined;
  const refused = refusal.reason === null ? "" : " menu-refused";
  const steps = stepCheckpoints(run);
  const kind = props.graph?.nodes.find((node) => node.id === nodeId)?.kind;
  const { edit, replay } = nodeForkPoints(run, nodeId, kind, props.checkpoint);
  const canEdit = props.edit !== false && edit >= 0 && !blocked(steps[edit]!.id);
  const replayable = replay >= 0 && !blocked(steps[replay]!.id);
  // A Wait or Approval step that finished: where its Edit would be, why there is none, as text.
  const decided = kind !== undefined && DECISION_KINDS.has(kind) && nodeRecord(run.view, nodeId, props.checkpoint)?.status === "succeeded";
  const answered = props.edit !== false && decided;
  // The way out the reason names, beside it: in the step view's panel, or where Replay from here is otherwise only in a menu.
  // One visible Replay from here at a time: while the step view's ⋯ menu is open, its menu item is the one.
  const covered = props.stepView === true && !props.menu && props.menuOpen === true;
  const besideReason = answered && replayable && !props.menu && (props.replay === false || props.stepView === true) && !covered;
  // The step view's panel holds Replay from here (beside a reason or after Edit), and its ⋯ keeps it as a menu item too.
  const canReplay = props.replay !== false && replayable && !besideReason && !covered;
  const replayId = props.stepView === true && !props.menu ? "node-replay-visible" : "node-fork-replay";
  if (!canEdit && !canReplay && !answered) return null;
  return (
    <p className={props.menu ? undefined : "fork-entry"} data-testid="node-fork-actions" onClick={refusal.keepOpen}>
      {canEdit && (
        <button type="button" className={`button${refused}`} data-variant="secondary" onClick={() => openFork(edit, nodeId)} data-testid="node-fork-edit" {...refusal.props}>Edit output and fork</button>
      )}
      {answered && <span className="quiet" data-testid="node-fork-edit-reason">{answerNotEditable(kind, replayable ? "here" : "none")}</span>}
      {besideReason && <>
        {" "}<button type="button" className={`link-button${refused}`} onClick={() => openFork(replay, undefined)} data-testid="node-fork-replay-answer"
          title="Replay runs the steps again. It is not a recording; results can differ." {...refusal.props}>Replay from here</button>
      </>}
      {(canEdit || answered) && canReplay && <span aria-hidden="true"> · </span>}
      {canReplay && (
        <button type="button" role={props.menu ? "menuitem" : undefined} className={`${props.menu ? "turn-menu-item" : "link-button"}${refused}`} onClick={() => openFork(replay, undefined)} data-testid={replayId}
          title="Replay runs the steps again. It is not a recording; results can differ." {...refusal.props}>Replay from here</button>
      )}
      {refusal.line !== null && <>{" "}{refusal.line}</>}
    </p>
  );
}

export function StepForkActions(props: Common & { readonly index: number }): ReactElement | null {
  const blocked = useBlocked(props.run);
  const refusal = useForkRefusal();
  if (!usable(props)) return null;
  const { run, index } = props;
  const openFork = refusal.reason === null ? props.openFork : () => undefined;
  const refused = refusal.reason === null ? "" : " menu-refused";
  const checkpoint = stepCheckpoints(run)[index];
  if (checkpoint === undefined || blocked(checkpoint.id)) return null;
  const finished = checkpoint.phase !== "after_superstep" ? [] : run.view!.steps
    .filter((step) => step.superstep === checkpoint.superstep && step.status === "succeeded")
    .map((step) => ({ nodeId: step.nodeId, kind: props.graph?.nodes.find((node) => node.id === step.nodeId)?.kind ?? "" }));
  const editable = finished.filter(({ kind }) => !DECISION_KINDS.has(kind)).map(({ nodeId }) => nodeId);
  // A Wait or Approval step that finished here: why it has no Edit, where its Edit would be.
  const answered = [...new Map(finished.filter(({ kind }) => DECISION_KINDS.has(kind)).map((item) => [item.nodeId, item.kind])).entries()];
  return (
    <p className="fork-entry" data-testid="step-fork-actions" onClick={refusal.keepOpen}>
      <button type="button" className={`link-button${refused}`} onClick={() => openFork(index, undefined)} data-testid="step-fork-replay"
        title="Replay runs the steps again. It is not a recording; results can differ." {...refusal.props}>Replay from here</button>
      {[...new Set(editable)].map((nodeId) => (
        <span key={nodeId}>
          <span aria-hidden="true"> · </span>
          <button type="button" className={`link-button${refused}`} onClick={() => openFork(index, nodeId)} data-testid="step-fork-edit" data-fork-node={nodeId} {...refusal.props}>
            Edit <code>{nodeId}</code>
          </button>
        </span>
      ))}
      {answered.map(([nodeId, kind]) => (
        <span key={`answered:${nodeId}`}>
          <span aria-hidden="true"> · </span>
          <span className="quiet" data-testid="step-fork-edit-reason" data-fork-node={nodeId}><code>{nodeId}</code>: {answerNotEditable(kind, "before")}</span>
        </span>
      ))}
      {refusal.line !== null && <>{" "}{refusal.line}</>}
    </p>
  );
}
