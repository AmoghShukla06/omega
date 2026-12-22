import { describe, expect, it, vi } from "vitest";
import { osc9, setTitle, bell, notifyTerminal, resetTerminalTitle } from "./notify.js";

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
