/** The one line that says a society's model calls are waiting to be sent again. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ModelProviderHttpError, type ModelRequest } from "@omega/core";
import { SocietyWaitLine } from "./components/SocietyWaitLine.js";
import { createSocietyRetryWait, type SocietyRetryWait } from "./society-retry-wait.js";
import { defaultTuiTheme } from "./theme.js";

const refused = new ModelProviderHttpError("rate limited", 429);
const call = (signal?: AbortSignal): ModelRequest =>
  ({
    agent: { id: "m" },
    messages: [],
    ...(signal !== undefined ? { signal } : {}),
  }) as unknown as ModelRequest;

describe("the society calls waiting to be sent again", () => {
  let shown: (SocietyRetryWait | undefined)[];
  let wait: ReturnType<typeof createSocietyRetryWait>;
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000 });
    shown = [];
    wait = createSocietyRetryWait((value) => shown.push(value));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("forty calls refused together are one update: how many wait and when the first is sent", () => {
    const requests = Array.from({ length: 40 }, () => call());
    requests.forEach((request, i) =>
      wait.onRetry({ attempt: 1, delayMs: 4_000 + i, error: refused, request }),
    );
    vi.advanceTimersByTime(200);
    expect(shown).toEqual([{ calls: 40, reason: "rate limited", nextAtMs: 5_000 }]);
  });

  it("a call that is sent, or waits again, is counted once, and the last one takes the line down at once", () => {
    const [first, second] = [call(), call()];
    wait.onRetry({ attempt: 1, delayMs: 1_000, error: refused, request: first });
    wait.onRetry({ attempt: 1, delayMs: 3_000, error: refused, request: second });
    wait.onRetryResume({ attempt: 1, request: first });
    wait.onRetry({ attempt: 2, delayMs: 5_000, error: refused, request: first });
    vi.advanceTimersByTime(200);
    expect(shown.at(-1)).toEqual({ calls: 2, reason: "rate limited", nextAtMs: 4_000 });
    wait.onRetryResume({ attempt: 1, request: second });
    wait.onRetryResume({ attempt: 2, request: first });
    expect(shown.at(-1)).toBeUndefined();
    const updates = shown.length;
    vi.advanceTimersByTime(10_000);
    expect(shown).toHaveLength(updates);
  });

  it("a canceled call stops waiting, although it is never sent", () => {
    const stop = new AbortController();
    wait.onRetry({ attempt: 1, delayMs: 60_000, error: refused, request: call(stop.signal) });
    vi.advanceTimersByTime(200);
    expect(shown.at(-1)?.calls).toBe(1);
    stop.abort();
    expect(shown.at(-1)).toBeUndefined();
    wait.onRetry({ attempt: 1, delayMs: 60_000, error: refused, request: call(stop.signal) });
    vi.advanceTimersByTime(200);
    expect(shown.at(-1)).toBeUndefined();
  });
});

describe("SocietyWaitLine", () => {
  const line = (wait: SocietyRetryWait | undefined, motion: "full" | "off" = "full"): string =>
    (
      render(<SocietyWaitLine theme={defaultTuiTheme} wait={wait} motion={motion} />).lastFrame() ??
      ""
    ).trim();

  it("says how many calls wait, why, and for how long", () => {
    const nextAtMs = Date.now() + 3_900;
    expect(line({ calls: 3, reason: "rate limited", nextAtMs })).toBe(
      "↻ 3 society calls waiting · rate limited, next try in 4s",
    );
    expect(line({ calls: 1, reason: "network error", nextAtMs })).toContain(
      "↻ 1 society call waiting · network error",
    );
  });

  it("shows nothing while no call waits, and no frozen countdown with motion off", () => {
    expect(line(undefined)).toBe("");
    expect(line({ calls: 3, reason: "rate limited", nextAtMs: Date.now() + 3_900 }, "off")).toBe(
      "↻ 3 society calls waiting · rate limited, sent again soon",
    );
  });
});
