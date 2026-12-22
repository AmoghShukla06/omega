/**
 * What the secret screen counts per span: the detector of each `[REDACTED:<detector>]` marker it writes, so
 * `tool.result.redacted` can say how many spans were replaced and which detectors named them, with no value.
 */

/** What the span pass counts: changed leaves, and the detector of each span it (or the injection screen) replaced. */
export interface LeafCounter {
  count: number;
  readonly detectors: string[];
  /** Each string the injection screen redacted while neutralising, with how many leaves of it are left to count. */
  readonly preRedacted?: Map<string, number>;
}

const REDACTED_MARKER = /\[REDACTED:([A-Za-z0-9._-]+)\]/g;

/** The detector id of each `[REDACTED:<detector>]` marker in `text`, in order. */
export function markerDetectors(text: string): string[] {
  return [...text.matchAll(REDACTED_MARKER)].map((match) => match[1]!);
}

/**
 * The detector of each region `redactFindings` (packages/memory/src/guards/secret-scan.ts) replaces for `findings`:
 * spans sorted by start then end, and spans that overlap or touch merged into one region labelled by its first
 * detector, as `redactFindings` merges them. One entry per marker it writes.
 */
export function mergedRegionDetectors(findings: readonly { readonly detector: string; readonly span?: { readonly start: number; readonly end: number } }[]): string[] {
  const spans = findings
    .filter((finding) => finding.span !== undefined && finding.span.end > finding.span.start)
    .map((finding) => ({ start: finding.span!.start, end: finding.span!.end, detector: finding.detector }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number; detector: string }[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged.map((region) => region.detector);
}
