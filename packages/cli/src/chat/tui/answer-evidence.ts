import type { ToolResult } from "@omega/core";
import { ownField } from "../../own-fields.js";
import { toolCallNeverRan } from "./tool-output-preview.js";
import { deriveToolResultState } from "./tool-result-status.js";

type EvidenceResult = Pick<ToolResult, "name" | "ok" | "content" | "error" | "metadata">;

/** Why calls that never ran did not: the operator's own answer when there is one, else the rule on the card. */
function notRunNote(results: readonly EvidenceResult[]): string {
  const refusedBy = results.map(({ content }) => typeof content === "object" && content !== null ? ownField(content, "refusedBy") : undefined);
  if (refusedBy.includes("operator")) return "Tool not run · you declined it";
  if (refusedBy.includes("no_answer")) return "Tool not run · its approval got no answer";
  return "Tool not run · it was refused before it started";
}

/** Receipts come from this turn's runtime results, never tool-shaped text in a reply. */
export function answerEvidence(prompt: string, answer: string, results: readonly EvidenceResult[], changed: readonly string[]): string {
  const notes: string[] = [];
  // "one call per step" is not a request for a tool named "per".
  const request = /\b(?:use|run|call|invoke)\s+(?!(?:per|at|in|on|for|to|from|with|by|as|and|or|is|it|that)\b)(?:the\s+)?`?([\w.-]+)/iu.exec(prompt);
  const named = request?.[1]?.toLowerCase();
  const mcp = /\bmcp\b/iu.test(prompt);
  const explicit = /\b(?:tools?|mcp|web_fetch|web_search|shell|browser)\b/iu.test(prompt);
  if ((request && (explicit || named?.includes("_") || named === "fetch")) || /\b(?:fetch|browse)\s+https?:/iu.test(prompt)) {
    const specific = named && !/^(?:a|an|tools?|mcp|your)$/u.test(named) ? named : undefined;
    const relevant = results.filter(({ name }) => {
      const tool = name.toLowerCase();
      if (specific === "fetch") return tool === "fetch" || tool === "web_fetch" || tool === "fetch_url";
      if (specific) return tool.split(/[.:/]/u).includes(specific) || tool.endsWith("_" + specific) || tool.startsWith(specific + "_");
      if (mcp) return tool.includes("mcp");
      return explicit || /fetch|browser/iu.test(tool);
    });
    const ran = relevant.some((result) => deriveToolResultState(result) === "ok");
    notes.push(ran ? "Tool ran · result received"
      : relevant.length === 0 ? "Tool not run · no tool result"
      : relevant.every(toolCallNeverRan) ? notRunNote(relevant)
      : "Tool ran but failed · no tool result");
  }
  if (/^\s*(?:```|~~~|diff --git )/mu.test(answer)) {
    notes.push("Displayed code is a suggestion." + (changed.length ? ` Applied changes recorded in ${changed.length} file(s).` : " No applied edits recorded."));
  }
  return notes.join("\n");
}
