import { afterEach, describe, expect, it, vi } from "vitest";
import { activeResourceNames, armHeadlessExit, isHeadlessChatLaunch } from "./cli-headless-exit.js";

describe("headless exit guard", () => {
  afterEach(() => {
    vi.useRealTimers();
    process.exitCode = undefined;
  });

  it("names open handles and requests", () => {
    expect(
      activeResourceNames(
        [{ constructor: { name: "ChildProcess" } }, { constructor: { name: "Socket" } }],
        [{ constructor: { name: "FSReqCallback" } }],
      ),
    ).toEqual(["handle:ChildProcess", "handle:Socket", "request:FSReqCallback"]);
  });

  it("forces the existing exit code when a completed headless run still has resources", () => {
    vi.useFakeTimers();
    process.exitCode = 7;
    const exit = vi.fn();
    const write = vi.fn();
    armHeadlessExit({
      enabled: true,
      delayMs: 10,
      getActiveHandles: () => [{ constructor: { name: "ChildProcess" } }],
      getActiveRequests: () => [],
      exit,
      write,
    });
    vi.advanceTimersByTime(10);
    expect(write).toHaveBeenCalledWith(
      "omega: headless chat completed with open resources: handle:ChildProcess\n",
    );
    expect(exit).toHaveBeenCalledWith(7);
  });

  it("does not arm for interactive chat", () => {
    expect(isHeadlessChatLaunch(["chat", "--json"])).toBe(true);
    expect(isHeadlessChatLaunch(["chat", "--backend", "echo", "hello"])).toBe(true);
    expect(isHeadlessChatLaunch(["chat", "--tui"])).toBe(false);
    expect(isHeadlessChatLaunch(["run", "--json"])).toBe(false);
  });
});
