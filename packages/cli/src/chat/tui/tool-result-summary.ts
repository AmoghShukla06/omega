/**
 * summarizeToolResult — a SHORT, human result summary for a completed tool call, shown on the compact
 * one-line tool row (`✓ Find "pyproject.toml" · 9 files · 11s`). The whole point is to NEVER dump raw
 * JSON: read the structured result content and report the salient count/outcome the way a polished
 * agent CLI does. Pure; content-shape-defensive; falls back to a short first-line or "done" (never JSON).
 *
 * Called at the controller where the STRUCTURED `result.content` is still available (before it is
 * stringified into the card's `output`), keyed on the tool NAME so each family gets its natural unit
 * (files / lines / matches / exit code / results / items).
 */

import type { JsonObject } from "@omega/core";
import { taskTreeResultPresentation } from "./task-tree-result-presentation.js";
import { forgeToolCardSummary } from "../forge-surface.js";
import { isRefusedLookup } from "./tool-result-status.js";
import { orchestrationScriptGateRefusal, orchestrationScriptOutcomeLines } from "../orchestration-script-outcome.js";
import { releasedWorktreeContinuation } from "../background-continue-presentation.js";

/** Pluralize a count noun: `count(1,"file") → "1 file"`, `count(9,"file") → "9 files"`,
 *  `count(5,"match") → "5 matches"` (sibilant endings take -es). */
function count(n: number, noun: string): string {
  if (n === 1) return `${n} ${noun}`;
  const plural = /(?:ch|sh|s|x|z)$/.test(noun) ? `${noun}es` : `${noun}s`;
  return `${n} ${plural}`;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** First non-empty line of a string, whitespace-collapsed and capped — used for the generic fallback. */
function firstLine(s: string, max = 60): string {
  const line = s.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  const one = line.replace(/\s+/g, " ");
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Length of an array-valued field if present (paths/matches/results/items/…), else undefined. */
function arrayLen(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (Array.isArray(v)) return v.length;
  }
  return undefined;
}

/** A numeric count-ish field if present, else undefined. */
function numField(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

/** Normalize a tool name for family matching (lowercase; strip a leading MCP `server__` / `server:` prefix). */
function normalizeName(name: string): string {
  const n = name.toLowerCase();
  const stripped = n.includes("__") ? (n.split("__").pop() ?? n) : n.includes(":") ? (n.split(":").pop() ?? n) : n;
  return stripped;
}

/**
 * Human summary of a completed tool result. `content` is the raw structured result content (object,
 * string, array, …). `ok=false` → the caller renders the error instead, but we still return a terse
 * "failed" so a summary always exists. Returns undefined only when there is genuinely nothing to say
 * (the caller then shows just the name), never raw JSON.
 */
export function summarizeToolResult(name: string, content: unknown, ok = true): string | undefined {
  const n = normalizeName(name);
  if (ok && releasedWorktreeContinuation(name, content) !== undefined) return "not delivered (worktree_released)";
  const taskTree = taskTreeResultPresentation(name, content, ok);
  if (taskTree !== undefined) return taskTree.summary;
  const forgeCard = ok ? forgeToolCardSummary(name, content) : undefined; if (forgeCard !== undefined) return forgeCard; // forge-surface.ts

  // Preserve the process exit code even when the runtime marks the overall tool result failed.
  // The card renders the error separately, but `exit N` is still the most useful compact outcome.
  if (/(?:^|_)(?:terminal_exec|bash|shell|exec|run|sh)$/.test(n)) {
    if (isObj(content)) {
      const code = numField(content, ["exitCode", "code", "status"]);
      const termination = shellTerminationLabel(content);
      const stdout = typeof content.stdout === "string" ? content.stdout : typeof content.output === "string" ? content.output : "";
      const head = stdout.length > 0 ? firstLine(stdout, 40) : "";
      if (code !== undefined && (ok || code !== 0)) {
        const detail = termination ?? head;
        return detail.length > 0 ? `exit ${code} · ${detail}` : `exit ${code}`;
      }
      if (ok && head.length > 0) return head;
    }
    if (ok && typeof content === "string" && content.length > 0) return firstLine(content, 50);
  }

  if (ok === false) {
    // A script the approval gate refused records `{ approval: "rejected", reason: "<code>: <reason>" }`.
    const refusal = orchestrationScriptGateRefusal(name, content);
    return refusal !== undefined ? `refused · ${refusal.code}` : "failed";
  }

  // A script run that returned without `done`: its outcome word and reason code, not the bare status.
  if (isObj(content)) {
    const outcome = orchestrationScriptOutcomeLines(name, content as JsonObject)[0];
    if (outcome !== undefined) return outcome;
  }

  // A refused session_search / recall lookup names its reason (`refused · query too broad`), not "done".
  if (isRefusedLookup(name, content) && isObj(content) && typeof content.reason === "string") {
    return `refused · ${content.reason.replace(/_/gu, " ")}`;
  }

  // The call returned, but its own receipt says the work failed: never "done" or "wrote <path>" on a failed card.
  // The summary names the reason and nothing else, because an edit can fail after its bytes were written.
  if (isObj(content) && content.ok === false) {
    const reason = contentFailureReason(content)
      ?? ["message", "reason", "summary", "status"].map((key) => (Object.hasOwn(content, key) ? content[key] : undefined))
        .find((value): value is string => typeof value === "string" && value.trim().length > 0);
    return reason === undefined ? "failed" : `failed · ${firstLine(safeTuiText(reason), 60)}`;
  }

  if (n === "browser_dom_query" && isObj(content)) {
    const returned = numField(content, ["returnedRows"]) ?? arrayLen(content, ["rows"]);
    const matched = numField(content, ["matchedRows"]);
    if (returned !== undefined) {
      const rows = matched !== undefined && matched > returned
        ? `${returned}/${matched} rows`
        : count(returned, "row");
      return `${rows} · ${content.complete === true ? "complete" : "partial"}`;
    }
  }

  if (n === "browser_table_aggregate" && isObj(content)) {
    const rows = numField(content, ["rowsScanned", "totalRows"]);
    const pages = numField(content, ["pagesScanned"]);
    const parts = [
      ...(rows !== undefined ? [count(rows, "row")] : []),
      ...(pages !== undefined ? [count(pages, "page")] : []),
      content.complete === true ? "complete" : "partial",
    ];
    return parts.join(" · ");
  }

  // Find / glob: number of paths.
  if (/(?:^|_)(?:find_files|find|glob)$/.test(n) || n === "glob") {
    if (isObj(content)) {
      const len = arrayLen(content, ["paths", "files", "results", "matches", "entries"]) ?? numField(content, ["count", "total"]);
      if (len !== undefined) return count(len, "file");
    }
    if (Array.isArray(content)) return count(content.length, "file");
  }

  // Web search: number of results. Checked BEFORE grep/search so `web_search` isn't caught by `_search$`.
  if (/(?:^|_)(?:web_search|search_web|websearch)$/.test(n)) {
    if (isObj(content)) {
      const r = arrayLen(content, ["results", "items"]) ?? numField(content, ["count", "total"]);
      if (r !== undefined) return count(r, "result");
    }
    if (Array.isArray(content)) return count(content.length, "result");
  }

  // Search / grep: number of matches (+ files when the shape carries both).
  if (/(?:^|_)(?:grep|file_search|search|ripgrep|rg)$/.test(n)) {
    if (isObj(content)) {
      const matches = arrayLen(content, ["matches", "results", "hits"]) ?? numField(content, ["count", "total", "matchCount"]);
      const files = numField(content, ["fileCount", "files"]) ?? (Array.isArray(content.files) ? content.files.length : undefined);
      if (matches !== undefined) return files !== undefined ? `${count(matches, "match")} in ${count(files, "file")}` : count(matches, "match");
    }
    if (Array.isArray(content)) return count(content.length, "match");
  }

  // Read / cat: number of lines.
  if (/(?:^|_)(?:read_file|file_read|read|cat|view)$/.test(n)) {
    const text = typeof content === "string" ? content : isObj(content) && typeof content.content === "string" ? content.content : undefined;
    const start = isObj(content) ? numField(content, ["startLine"]) : undefined, end = isObj(content) ? numField(content, ["endLine"]) : undefined;
    if (start !== undefined && end !== undefined) return count(Math.max(0, end - start + 1), "line");
    if (typeof text === "string") return count(text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0), "line");
    if (isObj(content)) {
      const lines = numField(content, ["lines", "lineCount"]);
      if (lines !== undefined) return count(lines, "line");
    }
  }

  // Write / edit: the path written (a diff summary is handled separately by the card).
  if (/(?:^|_)(?:file_write|write_file|write|edit|apply_patch|create_file)$/.test(n)) {
    if (isObj(content)) {
      const path = typeof content.path === "string" ? content.path : typeof content.file === "string" ? content.file : undefined;
      if (path !== undefined) return `wrote ${firstLine(path, 48)}`;
      if (content.ok === true || content.written === true) return "written";
    }
    return "written";
  }

  // ── Generic shapes (any tool, incl. MCP) — a count is far better than JSON ──
  if (Array.isArray(content)) return count(content.length, "item");
  if (isObj(content)) {
    const listLen = arrayLen(content, ["results", "items", "data", "entries", "rows", "matches", "paths", "messages", "chats"]);
    if (listLen !== undefined) return count(listLen, "item");
    const c = numField(content, ["count", "total", "length"]);
    if (c !== undefined) return count(c, "item");
    // An object with no obvious count: prefer a short human field over JSON.
    const msg = typeof content.message === "string" ? content.message : typeof content.summary === "string" ? content.summary : typeof content.status === "string" ? content.status : undefined;
    if (msg !== undefined) return firstLine(msg, 60);
    return "done"; // never the raw object
  }
  if (typeof content === "string") {
    const s = content.trim();
    return s.length === 0 ? "done" : firstLine(s, 60);
  }
  return undefined;
}

/**
 * How a shell command ended, when it did not exit on its own. A timeout is reported before the signal:
 * the sandbox stops a timed-out command with SIGTERM (then SIGKILL), and "timed out" is the cue to
 * raise timeoutMs.
 */
export function shellTerminationLabel(result: {
  readonly cancelled?: unknown;
  readonly timedOut?: unknown;
  readonly signal?: unknown;
}): string | undefined {
  if (result.cancelled === true) return "cancelled";
  if (result.timedOut === true) return "timed out";
  return typeof result.signal === "string" ? `killed by ${result.signal}` : undefined;
}

// Imported last (imports are hoisted) so the lines above keep their numbers.
import { contentFailureReason } from "./tool-card-body.js";
import { safeTuiText } from "./error-safety.js";
