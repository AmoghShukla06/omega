// An agent step's output in words a person reads, one concern, pure. A run writes an agent step's output with
// its answer (`content`), the list of tool results it got (`toolResults`), and what it learned and wrote to memory
// (`learningItems`, `memoriesWritten`: counts, or lists in some outputs). The state form names those fields by these
// words; any other object keeps its keys as its fields' names.

import { isRecord } from "../util/shared-guards.js";

/** The words for each field of an agent step's output, by the key the run writes. */
export const AGENT_OUTPUT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  content: "Answer", toolResults: "Tool results", learningItems: "Things it learned", memoriesWritten: "Memories it wrote"
});

const countOrList = (value: unknown) => typeof value === "number" || Array.isArray(value);

/**
 * Whether `value` reads as an agent step's output: an object with its own answer, its own list of tool results, and its
 * own counts (or lists) of what it learned and wrote to memory. The record's ids are not asked for: the fork's editor
 * leaves them out first.
 */
export function isAgentStepOutput(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const own = (key: string) => Object.hasOwn(value, key);
  return own("content") && own("toolResults") && Array.isArray(value["toolResults"])
    && own("learningItems") && countOrList(value["learningItems"]) && own("memoriesWritten") && countOrList(value["memoriesWritten"]);
}
