import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closedTerminalEndsProcess,
  endOnClosedTerminal,
  watchTerminalInput,
} from "./closed-terminal.js";

const failed = (code: string) => Object.assign(new Error(`write ${code}`), { code });

describe("a closed terminal", () => {
  afterEach(() => endOnClosedTerminal(undefined));

  it("ends the program that asked for it when a write fails, and is no crash", () => {
    const end = vi.fn();
    endOnClosedTerminal(end);
    expect(closedTerminalEndsProcess({ isTTY: true }, failed("EIO"))).toBe(true);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("stays an error for a file, for another code, and when nobody asked", () => {
    const end = vi.fn();
    expect(closedTerminalEndsProcess({ isTTY: true }, failed("EIO"))).toBe(false);
    endOnClosedTerminal(end);
    expect(closedTerminalEndsProcess({}, failed("EIO"))).toBe(false);
    expect(closedTerminalEndsProcess({ isTTY: true }, failed("EPIPE"))).toBe(false);
    expect(end).not.toHaveBeenCalled();
  });

  it("ends it when the terminal's input ends or can no longer be read, but not for a pipe", () => {
    const end = vi.fn();
    endOnClosedTerminal(end);
    const terminal = Object.assign(new EventEmitter(), { isTTY: true });
    watchTerminalInput(terminal);
    watchTerminalInput(terminal);
    terminal.emit("end");
    expect(end).toHaveBeenCalledTimes(1);
    terminal.emit("error", failed("EIO"));
    expect(end).toHaveBeenCalledTimes(2);
    expect(() => terminal.emit("error", failed("EBADF"))).toThrow("EBADF");
    const pipe = new EventEmitter();
    watchTerminalInput(pipe);
    expect(pipe.eventNames()).toEqual([]);
  });
});
