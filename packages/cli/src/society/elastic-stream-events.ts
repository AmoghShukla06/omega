import { randomUUID } from "node:crypto";
import {
  OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
  type JsonObject,
  type SocietyTreeStreamEvent,
} from "@omega/core";
import type { SocietyEvent } from "./contract.js";

/** What a member's event says in the canonical stream; undefined for an event that names no member. */
function streamPartOf(
  event: SocietyEvent,
):
  | {
      readonly kind: SocietyTreeStreamEvent["kind"];
      readonly nodeId: string;
      readonly metadata: JsonObject;
    }
  | undefined {
  switch (event.kind) {
    case "agent.start":
      return {
        kind: "agent.task.delegated",
        nodeId: event.nodeId,
        metadata: {
          memberId: event.agentId,
          role: event.label,
          objective: event.task ?? event.label,
        },
      };
    case "agent.delta":
      return {
        kind: "agent.task.progress",
        nodeId: event.nodeId,
        metadata: { memberId: event.agentId, text: event.text },
      };
    case "agent.tool":
      return {
        kind: "agent.task.progress",
        nodeId: event.nodeId,
        metadata: {
          memberId: event.agentId,
          text: `${event.toolName}${event.ok ? "" : " (failed)"}`,
        },
      };
    case "agent.end":
      return {
        kind: "agent.task.completed",
        nodeId: event.nodeId,
        metadata: {
          memberId: event.agentId,
          ok: event.ok,
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
        },
      };
    default:
      return undefined;
  }
}

/**
 * The canonical stream of one elastic turn, whose engine reports only `SocietyEvent`s: pass the result as the turn's
 * `onEvent`, and a society board folds the turn's members as it folds a society tree's.
 */
export function elasticStreamEvents(
  onStreamEvent: (event: SocietyTreeStreamEvent) => void,
): (event: SocietyEvent) => void {
  const runId = `elastic-${randomUUID()}`;
  let sequence = 0;
  return (event) => {
    const part = streamPartOf(event);
    if (part === undefined) return;
    const at = "at" in event && event.at !== undefined ? event.at : Date.now();
    onStreamEvent({
      protocol: OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
      runId,
      sequence: sequence++,
      timestamp: new Date(at).toISOString(),
      ...part,
    });
  };
}
