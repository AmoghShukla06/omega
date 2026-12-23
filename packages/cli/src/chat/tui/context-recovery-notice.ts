import type { TraceEvent } from "@omega/core";

/** The user-facing recovery events emitted by the runtime context manager. */
export function formatContextRecoveryNotices(events: readonly TraceEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.kind === "context.fresh_start") {
      const attempt = nonNegativeInteger(event.data.attempt);
      return [
        `Context recovery: Omega started a fresh attempt${attempt === undefined ? "" : ` (${attempt})`} from a compressed brief. Files and task state were kept; the stuck conversation was reset.`,
      ];
    }
    if (event.kind === "context.escalated") {
      const reason =
        typeof event.data.reason === "string"
          ? event.data.reason
          : "the automatic fresh-start limit was reached";
      return [
        `Context recovery stopped this run: ${reason}`,
        "Next: review the last answer, then use /checkpoint-fresh to continue from a compact task brief, or /new to start over.",
      ];
    }
    return [];
  });
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
