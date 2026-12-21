/** Process-local counters for the optional OTLP structured-log signal. */
let logsExported = 0;
let logsDropped = 0;

export function recordOtelLogsExported(count: number): void {
  if (Number.isSafeInteger(count) && count > 0) logsExported += count;
}

export function recordOtelLogsDropped(count: number): void {
  if (Number.isSafeInteger(count) && count > 0) logsDropped += count;
}

/** OTLP structured log records this process has exported and dropped so far. */
export function otelLogsStats(): { readonly exported: number; readonly dropped: number } {
  return { exported: logsExported, dropped: logsDropped };
}
