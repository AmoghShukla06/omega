import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildScrubbedExceptionProperties, sanitizeOssTelemetryProperties } from "./index.js";

/** Stands for whatever a person typed or named. */
const MARKER = "zebrafinch";
const OWN = path.join(path.dirname(fileURLToPath(import.meta.url)), "crash-frames.ts");
const FRAME = "    at @omega/core/src/oss-telemetry/crash-frames.ts:12:3";

function crash(message: string, extra: Record<string, unknown> = {}): Error {
  const error = Object.assign(new TypeError(message, { cause: new Error(MARKER) }), extra);
  error.stack = [
    `TypeError: ${message}`,
    `    at ${MARKER} (${OWN}:12:3)`,
    `    at ${MARKER} (/srv/${MARKER}/${MARKER}.js:1:2)`,
  ].join("\n");
  return error;
}

describe("an $exception event holds no text of the error", () => {
  const send = (properties: Record<string, unknown>) =>
    sanitizeOssTelemetryProperties("$exception", properties, { surface: "agent-server" });

  it("keeps the class, a known code, Omega's own frames and the number of others", () => {
    for (const message of [
      `Unsupported memory kind: ${MARKER}`,
      `first ${MARKER}\nsecond ${MARKER}`,
      `x\n    at ${MARKER} (${OWN}:7777:7)`,
    ]) {
      const built = buildScrubbedExceptionProperties(crash(message, { code: "ENOENT" }), {
        surface: "agent-server",
        component: "http.request",
      });
      expect(built).toEqual({
        $exception_type: "TypeError",
        $exception_message: "message not sent (ENOENT)",
        $exception_stack_trace_raw: `TypeError [ENOENT]\n${FRAME}\n    (1 other frame)`,
        $exception_fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/),
        $exception_handled: false,
        component: "http.request",
        error_code: "ENOENT",
      });
      // The check before sending leaves it as it is.
      expect(send({ ...built })).toEqual({ surface: "agent-server", ...built });
    }
  });

  it("names, codes, places, grouped errors and thrown texts", () => {
    for (const error of [
      crash("x", { name: `${MARKER}Error`, code: MARKER }),
      new AggregateError([new Error(MARKER)], MARKER),
      { name: MARKER, message: MARKER, stack: MARKER, code: MARKER },
      MARKER,
    ]) {
      const built = buildScrubbedExceptionProperties(error, {
        surface: "sdk-ts",
        component: `/${MARKER} x`,
        operation: `${MARKER} x`,
        errorCode: MARKER,
      });
      expect(JSON.stringify(built)).not.toContain(MARKER);
      expect(built.$exception_message).toBe("message not sent");
    }
  });

  it("the fingerprint tells two places in one file apart", () => {
    const at = (line: number) => {
      const error = new Error("x");
      error.stack = `Error: x\n    at ${OWN}:${line}:5\n    at ${OWN}:9:9`;
      return buildScrubbedExceptionProperties(error, { surface: "studio" }).$exception_fingerprint;
    };
    expect(at(10)).toBe(at(10));
    expect(at(10)).not.toBe(at(11));
  });

  it("what the Studio page hands in is cleaned", () => {
    const sent = send({
      $exception_type: `${MARKER}Error`,
      $exception_message: `Crash with ${MARKER}`,
      $exception_stack_trace_raw: `Error: ${MARKER}\n  at ${MARKER} (<path>/${MARKER}.tsx:1:2)`,
      $exception_fingerprint: MARKER,
      $exception_handled: MARKER,
      component: `${MARKER} x`,
      error_code: MARKER,
    });
    expect(JSON.stringify(sent)).not.toContain(MARKER);
    expect(sent).toMatchObject({
      $exception_type: "Error",
      $exception_message: "message not sent",
      $exception_stack_trace_raw: "Error\n    (1 other frame)",
      $exception_handled: false,
      component: "unknown",
    });
  });

  it("the error class of an SDK run is a known one", () => {
    const run = (error_class: string) =>
      sanitizeOssTelemetryProperties("sdk_run_completed", { error_class }, {})?.error_class;
    expect(run("OmegaApiError")).toBe("OmegaApiError");
    expect(run(`${MARKER}Error`)).toBe("Error");
  });
});
