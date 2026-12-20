import type { JsonObject, TraceEvent } from "@omega/core";

export const SERVED_MODEL_METADATA_KEY = "omegaServedModel" as const;

export interface ServedModelInfo {
  readonly model?: string;
  readonly provider?: string;
  readonly fallbackFrom?: string;
  readonly fallbackTo?: string;
}

const SAFE_ROUTE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/@+\-]{0,199}$/;

function routeToken(value: unknown): string | undefined {
  if (typeof value !== "string" || !SAFE_ROUTE_TOKEN.test(value) || value.includes("://"))
    return undefined;
  return value;
}

function responseData(event: TraceEvent): Record<string, unknown> | undefined {
  if (
    event.kind !== "model.responded" ||
    event.data === null ||
    typeof event.data !== "object" ||
    Array.isArray(event.data)
  ) {
    return undefined;
  }
  return event.data as Record<string, unknown>;
}

/** Return the last physical model identity captured for a turn, not the configured route. */
export function servedModelFromTrace(events: readonly TraceEvent[]): ServedModelInfo | undefined {
  let model: string | undefined;
  let provider: string | undefined;
  let fallbackFrom: string | undefined;
  let fallbackTo: string | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const data = responseData(events[index]!);
    if (data === undefined) continue;
    model ??= routeToken(data.responseModel);
    provider ??= routeToken(data.providerName) ?? routeToken(data.selectedProviderId);
    fallbackFrom ??= routeToken(data.fallbackFrom);
    fallbackTo ??= routeToken(data.fallbackTo);
  }
  if (
    model === undefined &&
    provider === undefined &&
    fallbackFrom === undefined &&
    fallbackTo === undefined
  )
    return undefined;
  return {
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(fallbackFrom !== undefined ? { fallbackFrom } : {}),
    ...(fallbackTo !== undefined ? { fallbackTo } : {}),
  };
}

/** A compact detail line safe to place in the transcript after an assistant reply. */
export function formatServedModelReceipt(info: ServedModelInfo | undefined): string | undefined {
  if (info === undefined) return undefined;
  const identity =
    info.model !== undefined && info.provider !== undefined
      ? `${info.model} via ${info.provider}`
      : (info.model ?? info.provider);
  const fallback =
    info.fallbackFrom !== undefined && info.fallbackTo !== undefined
      ? ` · fallback: ${info.fallbackFrom} → ${info.fallbackTo}`
      : info.fallbackFrom !== undefined
        ? ` · fallback from: ${info.fallbackFrom}`
        : info.fallbackTo !== undefined
          ? ` · fallback to: ${info.fallbackTo}`
          : "";
  return identity === undefined
    ? `served model${fallback}`
    : `served model: ${identity}${fallback}`;
}

/** Persist the response identity without adding it to the next model prompt. */
export function servedModelMessageMetadata(
  info: ServedModelInfo | undefined,
): JsonObject | undefined {
  if (info === undefined) return undefined;
  const identity: JsonObject = {};
  for (const [key, value] of Object.entries(info)) {
    if (value !== undefined) identity[key] = value;
  }
  return { [SERVED_MODEL_METADATA_KEY]: identity };
}

export function servedModelFromMessageMetadata(metadata: unknown): ServedModelInfo | undefined {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))
    return undefined;
  const raw = (metadata as Record<string, unknown>)[SERVED_MODEL_METADATA_KEY];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const info: { model?: string; provider?: string; fallbackFrom?: string; fallbackTo?: string } =
    {};
  const model = routeToken(record.model);
  const provider = routeToken(record.provider);
  const fallbackFrom = routeToken(record.fallbackFrom);
  const fallbackTo = routeToken(record.fallbackTo);
  if (model !== undefined) info.model = model;
  if (provider !== undefined) info.provider = provider;
  if (fallbackFrom !== undefined) info.fallbackFrom = fallbackFrom;
  if (fallbackTo !== undefined) info.fallbackTo = fallbackTo;
  return Object.keys(info).length === 0 ? undefined : info;
}
