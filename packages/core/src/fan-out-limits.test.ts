/**
 * The fan-out contract is ONE source with a protective default and a real ceiling — these tests pin
 * the numbers themselves (so a casual edit is a loud, reviewed failure), the parsing/bounds every
 * surface shares, and the fail-closed rule that a bad knob is a loud error naming the exact source,
 * never a silent clamp.
 */
import { describe, expect, it } from "vitest";

import {
  OMEGA_FAN_OUT_DEFAULT_CONCURRENCY,
  OMEGA_FAN_OUT_MAX_ADMITTED_CHILDREN,
  OMEGA_FAN_OUT_MAX_CONCURRENCY,
  OMEGA_REMOTE_FAN_OUT_DEFAULT_CONCURRENCY,
  OMEGA_REMOTE_FAN_OUT_MAX_CONCURRENCY,
  OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV,
  resolveFanOutConcurrency,
  resolveRemoteFanOutConcurrency,
  resolveRemoteSocietyFanOutConcurrency,
  resolveSocietyFanOutConcurrency
} from "./fan-out-limits.js";

describe("fan-out limit constants", () => {
  it("pins the owner-approved numbers: protective default 4, ceiling 32, admission width 8", () => {
    expect(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY).toBe(4);
    expect(OMEGA_FAN_OUT_MAX_CONCURRENCY).toBe(32);
    expect(OMEGA_FAN_OUT_MAX_ADMITTED_CHILDREN).toBe(8);
    // The ceiling must swallow the default many times over, and the admission width must remain
    // runnable inside it — a contract whose parts cannot coexist is a lie by construction.
    expect(OMEGA_FAN_OUT_MAX_CONCURRENCY).toBeGreaterThanOrEqual(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY);
    expect(OMEGA_FAN_OUT_MAX_ADMITTED_CHILDREN).toBeLessThanOrEqual(OMEGA_FAN_OUT_MAX_CONCURRENCY);
  });
});

describe("resolveFanOutConcurrency", () => {
  it("returns the protective default when the knob is absent", () => {
    expect(resolveFanOutConcurrency(undefined, "SOME_KNOB")).toBe(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY);
  });

  it.each([1, 2, 4, 8, 31, 32])("accepts an in-range integer %i", (value) => {
    expect(resolveFanOutConcurrency(value, "SOME_KNOB")).toBe(value);
    expect(resolveFanOutConcurrency(String(value), "SOME_KNOB")).toBe(value);
  });

  it.each([0, -3, 33, 64, 100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "abc", "", "4x", null])(
    "rejects %s out of range or unparseable, naming the source knob",
    (value) => {
      const bad = value as string | number | undefined;
      expect(() => resolveFanOutConcurrency(bad, "OMEGA_TEST_KNOB")).toThrowError(RangeError);
      expect(() => resolveFanOutConcurrency(bad, "OMEGA_TEST_KNOB")).toThrowError(
        /OMEGA_TEST_KNOB must be an integer between 1 and 32/u
      );
    }
  );

  it("never clamps silently: 33 is an error, not a quiet 32", () => {
    expect(() => resolveFanOutConcurrency(33, "OMEGA_TEST_KNOB")).toThrowError(RangeError);
  });
});

describe("resolveSocietyFanOutConcurrency", () => {
  it("uses the shared default when the TUI env knob is unset or the bag is absent", () => {
    expect(resolveSocietyFanOutConcurrency(undefined)).toBe(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY);
    expect(resolveSocietyFanOutConcurrency({})).toBe(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY);
  });

  it("honours an operator override inside the shared ceiling", () => {
    expect(resolveSocietyFanOutConcurrency({ [OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV]: "1" })).toBe(1);
    expect(resolveSocietyFanOutConcurrency({ [OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV]: "16" })).toBe(16);
    expect(resolveSocietyFanOutConcurrency({ [OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV]: "32" })).toBe(32);
  });

  it("fails closed on an invalid override and names the TUI knob", () => {
    expect(() =>
      resolveSocietyFanOutConcurrency({ [OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV]: "33" })
    ).toThrowError(/OMEGA_SOCIETY_FAN_OUT_CONCURRENCY must be an integer between 1 and 32/u);
    expect(() =>
      resolveSocietyFanOutConcurrency({ [OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV]: "wide" })
    ).toThrowError(RangeError);
  });
});

describe("the remote (--swarm) profile", () => {
  it("defaults to 256, accepts up to 10,000, and leaves the in-process numbers alone", () => {
    expect(OMEGA_REMOTE_FAN_OUT_DEFAULT_CONCURRENCY).toBe(256);
    expect(OMEGA_REMOTE_FAN_OUT_MAX_CONCURRENCY).toBe(10_000);
    expect(resolveRemoteSocietyFanOutConcurrency({})).toBe(256);
    expect(resolveRemoteSocietyFanOutConcurrency({ OMEGA_REMOTE_SOCIETY_FAN_OUT_CONCURRENCY: "10000" })).toBe(10_000);
    // The remote knob never widens an in-process lane, and the in-process ceiling still throws above 32.
    expect(resolveSocietyFanOutConcurrency({ OMEGA_REMOTE_SOCIETY_FAN_OUT_CONCURRENCY: "512" })).toBe(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY);
    expect(OMEGA_FAN_OUT_MAX_CONCURRENCY).toBe(32);
    expect(() => resolveFanOutConcurrency(33, "in-process")).toThrowError(RangeError);
  });

  it("fails closed above 10,000 and on a value that is not a whole number, naming the knob", () => {
    expect(() => resolveRemoteSocietyFanOutConcurrency({ OMEGA_REMOTE_SOCIETY_FAN_OUT_CONCURRENCY: "10001" })).toThrowError(
      /OMEGA_REMOTE_SOCIETY_FAN_OUT_CONCURRENCY must be an integer between 1 and 10000/u
    );
    expect(() => resolveRemoteFanOutConcurrency("wide", "swarm width")).toThrowError(RangeError);
  });
});
