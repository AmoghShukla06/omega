import { describe, expect, it } from "vitest";
import type { TraceEvent } from "@omega/core";
import { formatServedModelReceipt, servedModelFromTrace } from "./served-model.js";

function response(data: Record<string, unknown>): TraceEvent {
  return {
    id: "response",
    traceId: "trace",
    runId: "run",
    kind: "model.responded",
    timestamp: "2026-01-01T00:00:00.000Z",
    data,
  } as TraceEvent;
}

describe("served model receipts", () => {
  it("uses the physical response identity and fallback metadata", () => {
    const info = servedModelFromTrace([
      response({ responseModel: "configured-model", providerName: "gateway" }),
      response({
        responseModel: "primary-model",
        providerName: "openrouter",
        fallbackFrom: "primary-model",
        fallbackTo: "served-model",
      }),
      response({ responseModel: "served-model", providerName: "openrouter" }),
    ]);

    expect(info).toEqual({
      model: "served-model",
      provider: "openrouter",
      fallbackFrom: "primary-model",
      fallbackTo: "served-model",
    });
    expect(formatServedModelReceipt(info)).toBe(
      "served model: served-model via openrouter · fallback: primary-model → served-model",
    );
  });

  it("does not expose unsafe provider values", () => {
    const info = servedModelFromTrace([
      response({ responseModel: "https://secret.example/model", providerName: "openai" }),
    ]);

    expect(info).toEqual({ provider: "openai" });
    expect(formatServedModelReceipt(info)).toBe("served model: openai");
  });
});
