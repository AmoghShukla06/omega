// An entry's handoff routes and a run's delegations: one concern, reading. The routes come from
// `GET .../entries/{entryId}/handoffs` (read again when a new worker loaded the code). The delegations come from the
// run's `events` stream from the start (the stored part replays from the run's durable log, then live events follow):
// each valid `studio.handoff` event is kept once, by its task id. Nothing is ever synthesised.

import {
  studioHandoffDelegationOfFrame, type StudioHandoffDelegation, type StudioHandoffGraph
} from "@omega/studio-protocol/client";
import { useLoad } from "../app/hooks.js";
import { useDevState } from "../drift/DevEvents.js";
import { useFrameItems } from "../tree/useFrameItems.js";

export function useHandoffGraph(entryId: string, enabled: boolean) {
  const { generation } = useDevState();
  return useLoad<StudioHandoffGraph | undefined>(enabled ? `handoffs:${entryId}:${generation}` : "handoffs:off",
    (api) => enabled ? api.entryHandoffs(entryId) : Promise.resolve(undefined));
}

/** The delegations `runId` has made so far, in the order they were stored; empty while `enabled` is false. */
export function useHandoffDelegations(runId: string | undefined, enabled: boolean): readonly StudioHandoffDelegation[] {
  return useFrameItems({
    runId,
    enabled,
    mode: "events",
    read: studioHandoffDelegationOfFrame,
    key: (item) => item.taskId,
    same: (a, b) => a.taskId === b.taskId,
  }).items;
}
