// The way on from a turn's Finished point in History (JOURNEY-STUDIO step 7): the run ended there, so nothing
// can be edited or forked at its end; the step before it is one click away, found as Edit output and fork at the run's
// last step finds it (fork-words.ts stepBefore): Edit Support at step 2, else Replay from step 2. The run is the map's
// when History shows that one, else read once for the point.

import { useEffect, useState, type ReactElement } from "react";
import type { StudioGraphNode, StudioRunView } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { stepCheckpoints } from "../run/run-model.js";
import { stepBefore, stepBeforeWords, type StepBefore } from "../fork/fork-words.js";

/** The step before the one a finished run ended at, as a place to fork from; undefined when it ended at its first step. */
export function endedStepBefore(view: Pick<StudioRunView, "steps" | "checkpoints">, kindOf: (nodeId: string) => StudioGraphNode["kind"] | "unknown"): StepBefore | undefined {
  const steps = stepCheckpoints(view);
  return stepBefore(view, steps, steps.length - 1, "fork", kindOf);
}

export function EndedStepBefore({ runId, shown, kindOf, nameOf, open }: {
  readonly runId: string;
  /** The run as the map shows it, when it is this one. */
  readonly shown: StudioRunView | undefined;
  readonly kindOf: (nodeId: string) => StudioGraphNode["kind"] | "unknown";
  readonly nameOf: (nodeId: string) => string;
  readonly open: (before: StepBefore) => void;
}): ReactElement | null {
  const { connection, epoch } = useConnection();
  const [read, setRead] = useState<{ readonly runId: string; readonly view: StudioRunView }>();
  useEffect(() => {
    if (shown !== undefined) return undefined;
    let live = true;
    Promise.resolve().then(() => connection.call((api) => api.getRun(runId)))
      .then((view) => { if (live) setRead({ runId, view }); }, () => undefined);
    return () => { live = false; };
  }, [connection, epoch, runId, shown]);
  const view = shown ?? (read?.runId === runId ? read.view : undefined);
  if (view === undefined || !Array.isArray(view.steps) || !Array.isArray(view.checkpoints)) return null;
  const before = endedStepBefore(view, kindOf);
  if (before === undefined) return null;
  return <>{" "}<button type="button" className="link-button" data-testid="history-step-before" onClick={() => open(before)}>{stepBeforeWords(before, nameOf)}</button></>;
}
