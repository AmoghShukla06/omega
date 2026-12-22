/**
 * (chat S6): the recall line counts every source the turn drew on. A recap of earlier conversations is
 * built from `session_search`, so a line that counts only the recalled memories ("recalled 1 thing") contradicts a
 * reply that lists four facts from two past sessions. These helpers read the turn's own `session_search` results and
 * name session search once in the line, with the number of distinct earlier sessions it returned to the model.
 *
 * Pure over the run's tool results; the TUI (`tui/live-controller.ts`) and line mode (`turn-output.ts`) both render
 * from here, so the two surfaces count the same way.
 */
import type { ToolResult } from "@omega/core";
import { SESSION_SEARCH_PROTOCOL } from "./session-search.js";

/** What this turn's `session_search` calls returned: how many distinct earlier sessions reached the model. */
export interface SessionSearchRecall {
  readonly sessions: number;
}

/** A procedural playbook surfaced to this turn and, when verified, its empirical result. */
export interface PlaybookRecall {
  readonly name: string;
  readonly outcome?: "helped" | "failed";
}

/**
 * The distinct earlier sessions this turn's `session_search` calls returned (search hits that are not the live
 * session, and `recent: true` listings), or `undefined` when the turn made no `session_search` call. A refused or
 * failed call counts as a search that found no session.
 */
export function sessionSearchRecall(results: readonly Pick<ToolResult, "name" | "ok" | "content">[]): SessionSearchRecall | undefined {
  let ran = false;
  const sessionIds = new Set<string>();
  for (const result of results) {
    if (result.name !== "session_search") continue;
    ran = true;
    const content = parsedContent(result.content);
    if (result.ok === false || content === undefined || content.protocol !== SESSION_SEARCH_PROTOCOL || content.ok !== true) continue;
    for (const entry of [...records(content.hits), ...records(content.sessions)]) {
      if (entry.current === true) continue;
      if (typeof entry.sessionId === "string" && entry.sessionId.length > 0) sessionIds.add(entry.sessionId);
    }
  }
  return ran ? { sessions: sessionIds.size } : undefined;
}

/** The clause that names session search once: `session search found 2 earlier sessions`. */
export function formatSessionSearchClause(recall: SessionSearchRecall): string {
  if (recall.sessions === 0) return "session search found no earlier session";
  return `session search found ${recall.sessions} earlier ${recall.sessions === 1 ? "session" : "sessions"}`;
}

/**
 * The TUI's recall line for a turn that ran `session_search` or used a procedural playbook, e.g.
 * `◇ recalled 1 memory · session search found 2 earlier sessions`.
 * Verified playbooks name the external result that changed their trust score.
 */
export function formatTuiRecallSourcesLine(
  memories: number,
  recall?: SessionSearchRecall,
  playbooks: readonly PlaybookRecall[] = []
): string {
  const parts = memories > 0 ? [`recalled ${memories} ${memories === 1 ? "memory" : "memories"}`] : [];
  if (recall !== undefined) parts.push(formatSessionSearchClause(recall));
  for (const playbook of playbooks) {
    const name = playbook.name.trim();
    if (name.length === 0) continue;
    parts.push(`used playbook ${name}${playbook.outcome === undefined ? "" : ` · ${playbook.outcome}`}`);
  }
  return `◇ ${parts.join(" · ")}`;
}

function parsedContent(content: unknown): Record<string, unknown> | undefined {
  let value = content;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  return isRecord(value) ? value : undefined;
}

function records(value: unknown): readonly Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
