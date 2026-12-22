/**
 * Society Watch's board for one turn. A turn can run several societies, one after another or side by side (task-tree
 * lanes, several `delegate_to_society` calls), and their events interleave. They share one board, as they share the
 * watch ledger. Member and team ids repeat from run to run, so those of the second and later runs carry their run's
 * number; task ids stay as they are, because the controls take them.
 */
import { SocietyBoardModel, type SocietyBoardEvent } from "@omega/studio-protocol";

export class SocietyTurnBoard {
  readonly model = new SocietyBoardModel();
  private readonly runs = new Map<string, number>();

  apply(event: SocietyBoardEvent): void {
    const run = this.runs.get(event.runId) ?? this.runs.size + 1;
    this.runs.set(event.runId, run);
    this.model.apply(run === 1 ? event : ofRun(event, run));
  }
}

function ofRun(event: SocietyBoardEvent, run: number): SocietyBoardEvent {
  const named = (id: string): string => `${id} (run ${run})`;
  const { memberId, agentId } = event.metadata ?? {};
  return {
    ...event,
    nodeId: named(event.nodeId),
    metadata: {
      ...event.metadata,
      ...(typeof memberId === "string" ? { memberId: named(memberId) } : {}),
      ...(typeof agentId === "string" ? { agentId: named(agentId) } : {}),
    },
  };
}
