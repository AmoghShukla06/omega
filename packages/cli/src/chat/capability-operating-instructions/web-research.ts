import type { CapabilityInstructionInput } from "./types.js";

/** Operating guidance for evidence-efficient open-web discovery and reading. */
export function webResearchCapabilityInstructions(
  input: CapabilityInstructionInput,
): readonly string[] {
  const hasSearch = input.names.has("web_search");
  const hasBrowser = input.names.has("browser_open");
  const fetchTool = input.names.has("web_fetch")
    ? "web_fetch"
    : input.names.has("fetch_url")
      ? "fetch_url"
      : undefined;
  const batchFetchTool = input.names.has("web_fetch_many") ? "web_fetch_many" : undefined;
  const transcriptTool = input.names.has("video_transcript") ? "video_transcript" : undefined;
  if (!hasSearch && fetchTool === undefined && transcriptTool === undefined) return [];

  const lines: string[] = [
    "Before retrieval, reduce the request to a compact answer contract: entity, measure, time/edition, unit, inclusion rule, and output count/order. For time-sensitive claims, accept only evidence explicitly tied to the requested cutoff or edition.",
    "For totals or multi-item results, establish the expected denominator and keep one compact covered/unresolved ledger. Batch independent reads, preserve full precision, and apply rounding only at the requested final step. Check count, order, units, and coverage from existing evidence; it is not a reason for open-ended browsing.",
    "If a named source is blocked, try at most one equivalent authoritative export/API, official mirror, or dated archive for that record/version. A mismatched substitute or access failure is not evidence for an answer; preserve the gap instead of guessing.",
  ];
  if (hasSearch) {
    lines.push(
      "Treat `web_search` results as a ranked candidate set, not as opened-source evidence. " +
      "Make each search answer one explicit missing evidence need, request enough candidates in that call, " +
      "and inspect the best unvisited candidate before reformulating. If another search returns no materially " +
      "new candidates, reuse or read the candidates already present; search again only for a distinct missing fact.",
    );
  }
  if (fetchTool !== undefined) {
    lines.push(hasBrowser
      ? `Use \`${fetchTool}\` first for ordinary read-only web pages, documents, and PDFs. ` +
        "Use the interactive browser only when programmatic reading fails or is incomplete, or when the task " +
        "actually needs JavaScript-rendered state, authentication, or interaction. When `web_fetch` returns a " +
        "structured browser hint, follow its `nextAction` and inspect the browser result; the fetch may already " +
        "have switched to the browser automatically. A failed or blocked candidate " +
        "justifies one alternate candidate, not an open-ended search-and-browser loop."
      : `Use \`${fetchTool}\` for ordinary read-only web pages, documents, and PDFs. ` +
        "A failed or blocked candidate justifies one alternate programmatic candidate or source; if that also fails, " +
        "preserve the gap as unresolved instead of entering an open-ended retrieval loop.");
  }
  if (batchFetchTool !== undefined) {
    lines.push(
      `For a finite collection of known URLs or structured API requests, validate one representative request, then use \`${batchFetchTool}\` once for the ordered collection instead of a model-authored fetch loop. Read the returned complete artifacts locally for aggregation and require every per-request receipt to succeed; the batch tool does not invent pagination or retry failed items.`,
    );
  }
  if (transcriptTool !== undefined) {
    lines.push(
      `When a user supplies a YouTube or public audio URL and asks for its spoken content, use \`${transcriptTool}\` before summarizing. It returns timestamped text when captions or speech transcription are available; if it reports no captions, state that gap rather than inferring the spoken content from metadata.`,
    );
  }
  if (hasSearch && fetchTool !== undefined) {
    lines.push(
      "When several independent searches are already known before any result is needed, request them together " +
      "in one tool-call plan so the read-only searches can run concurrently. Once candidate URLs are known, " +
      "request independent page reads in one plan to avoid extra model round trips; " +
      (hasBrowser ? "browser/session and artifact reads" : "artifact-producing reads") +
      " may still execute serially. Keep dependent steps sequential: never invent a page URL before its " +
      "search result supplies it.",
    );
  }
  return lines;
}
