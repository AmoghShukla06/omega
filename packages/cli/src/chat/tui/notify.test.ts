import { describe, expect, it, vi } from "vitest";
import {
  osc9,
  setTitle,
  bell,
  notifyTerminal,
  resetTerminalTitle,
  supportsOsc9,
  createTerminalFocusTracker,
  TERMINAL_FOCUS_IN,
  TERMINAL_FOCUS_OUT
} from "./notify.js";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

describe("notify escape builders", () => {
  it("osc9 wraps the message in an OSC-9 sequence", () => {
    expect(osc9("done")).toBe(`${ESC}]9;done${BEL}`);
  });
  it("setTitle builds an OSC-0 title sequence", () => {
    expect(setTitle("● action required")).toBe(`${ESC}]0;● action required${BEL}`);
  });
  it("bell is the BEL char", () => {
    expect(bell()).toBe(BEL);
  });
  it("sanitizes embedded control chars (no escape injection)", () => {
    const evil = `x${ESC}]0;pwned${BEL}y`;
    expect(osc9(evil)).toBe(`${ESC}]9;x ]0;pwned y${BEL}`); // control chars → spaces
  });
});

describe("notifyTerminal", () => {
  it("writes OSC-9 + title + bell in one write", () => {
    const write = vi.fn();
    notifyTerminal({ message: "needs approval", title: "● Omega" }, write);
    const out = write.mock.calls[0]![0] as string;
    expect(out).toContain(`${ESC}]9;needs approval${BEL}`);
    expect(out).toContain(`${ESC}]0;● Omega${BEL}`);
    expect(out.endsWith(BEL)).toBe(true);
  });
  it("can omit the bell", () => {
    const write = vi.fn();
    notifyTerminal({ message: "x", bell: false }, write);
    const out = write.mock.calls[0]![0] as string;
    expect(out).toBe(`${ESC}]9;x${BEL}`);
  });
  it("no-ops on an empty message", () => {
    const write = vi.fn();
    notifyTerminal({ message: "" }, write);
    expect(write).not.toHaveBeenCalled();
  });
});

describe("resetTerminalTitle (W1-04)", () => {
  it("writes an empty OSC-0 title so the terminal falls back to its default", () => {
    const write = vi.fn();
    resetTerminalTitle(write);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toBe(`${ESC}]0;${BEL}`);
  });
});

describe("supportsOsc9 and BEL fallback", () => {
  it("recognizes OSC-9 terminals and falls back for unsupported ones", () => {
    expect(supportsOsc9({ TERM_PROGRAM: "ghostty" })).toBe(true);
    expect(supportsOsc9({ TERM_PROGRAM: "iTerm.app" })).toBe(true);
    expect(supportsOsc9({ TERM_PROGRAM: "WezTerm" })).toBe(true);
    expect(supportsOsc9({ KITTY_WINDOW_ID: "1" })).toBe(true);
    expect(supportsOsc9({ WT_SESSION: "win-term" })).toBe(true);
    expect(supportsOsc9({ TERM_PROGRAM: "Apple_Terminal", TERM: "xterm-256color" })).toBe(false);
    expect(supportsOsc9({ TERM: "dumb" })).toBe(false);
    expect(supportsOsc9({ TERM: "xterm-256color" })).toBe(false);
  });

  it("falls back to BEL when OSC-9 is unsupported even when bell is false", () => {
    const write = vi.fn();
    notifyTerminal({ message: "turn done", bell: false, env: { TERM_PROGRAM: "Apple_Terminal" } }, write);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toBe(BEL);
  });

  it("emits OSC-9 without BEL when OSC-9 is supported and bell is false", () => {
    const write = vi.fn();
    notifyTerminal({ message: "turn done", bell: false, env: { TERM_PROGRAM: "ghostty" } }, write);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toBe(`${ESC}]9;turn done${BEL}`);
  });

  it("suppresses terminal notifications while focused is true", () => {
    const write = vi.fn();
    notifyTerminal({ message: "turn done", title: "✶ Omega — done", bell: true, focused: true }, write);
    expect(write).not.toHaveBeenCalled();
  });
});

describe("createTerminalFocusTracker", () => {
  it("tracks DECSET 1004 focus-in and focus-out sequences and strips them from chunks", () => {
    const tracker = createTerminalFocusTracker();
    expect(tracker.isFocused()).toBe(false);
    expect(tracker.observe(`hello${TERMINAL_FOCUS_IN}world`)).toBe("helloworld");
    expect(tracker.isFocused()).toBe(true);
    expect(tracker.observe(`${TERMINAL_FOCUS_OUT}bye`)).toBe("bye");
    expect(tracker.isFocused()).toBe(false);
  });
});
