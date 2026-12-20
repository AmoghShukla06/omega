/** A bounded, user-facing timing record for one foreground model request. */
export interface ChatRequestMetric {
  readonly turn: number;
  readonly latencyMs: number;
  readonly timeToFirstTokenMs?: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly outputTokensPerSecond?: number;
}

/** Keep `/stats` useful in long sessions without growing the TUI's in-memory receipt forever. */
export const CHAT_REQUEST_METRICS_LIMIT = 50;

export function appendChatRequestMetric(
  metrics: ChatRequestMetric[],
  metric: ChatRequestMetric,
  limit = CHAT_REQUEST_METRICS_LIMIT,
): void {
  metrics.push(metric);
  if (metrics.length > limit) {
    metrics.splice(0, metrics.length - limit);
  }
}

export function outputTokensPerSecond(outputTokens: number, latencyMs: number): number | undefined {
  if (outputTokens <= 0 || latencyMs <= 0) {
    return undefined;
  }
  return Number((outputTokens / (latencyMs / 1000)).toFixed(2));
}
