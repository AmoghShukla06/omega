import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  ESC_SPLIT_CHAR_DELAY_MS,
  PASTE_STALE_MS,
  asConsentKey,
  createTerminalInputGuard,
  crashesInkKeyParser,
  installTerminalInputGuard,
  decodeWin32InputRecord,
  isCtrlCEvent,
  isKittyKeyReleaseEvent,
  metaPunctuationAsKitty,
  modifyOtherKeysAsKitty,
  normalizeKittyKeypadEnter,
  splitCoalescedEscape,
} from "./terminal-input-guard.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";

const ESC = "\u001b";

function guardAt(clock: { t: number }, onExit = vi.fn(), onArmed = vi.fn(), takesText = true) {
  return {
    guard: createTerminalInputGuard({ exitWindowMs: 1_500, onExit, onArmed, now: () => clock.t, takesText: () => takesText }),
    onExit,
    onArmed,
  };
}

describe("crashesInkKeyParser — the Ink 6.8 `input.startsWith` crash", () => {
  it.each([
    [`${ESC}[0m`],
    [`${ESC}[31m`],
    [`${ESC}[32m`],
    [`${ESC}[1;31m`],
    [`${ESC}[6n`],
    [`${ESC}[1;5P`], // Ctrl-F1 on xterm: a REAL key Ink cannot name
  ])("flags %j (ctrl bit set, no key name)", (sequence) => {
    expect(crashesInkKeyParser(sequence)).toBe(true);
  });

  it.each([
    [`${ESC}[A`],
    [`${ESC}[1;5D`], // Ctrl-Left: named, safe
    [`${ESC}[3;5~`], // Ctrl-Delete: named, safe
    [`${ESC}[200~`],
    [`${ESC}[201~`],
    [`${ESC}[1m`], // modifier 0 → no ctrl bit → no crash (dropped for another reason)
    [`${ESC}[<65;10;5M`], // SGR mouse wheel
    [`${ESC}[99;5u`], // kitty Ctrl-C
    [`${ESC}b`], // meta-b
    ["plain text"],
    ["\r"],
  ])("does not flag %j", (sequence) => {
    expect(crashesInkKeyParser(sequence)).toBe(false);
  });
});

describe("createTerminalInputGuard", () => {
  it("drops the sequences that crash Ink and SGR colour codes, and passes real keys", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}[31m`)).toBeUndefined();
    expect(guard.filter(`${ESC}[1m`)).toBeUndefined();
    expect(guard.filter(`${ESC}[6n`)).toBeUndefined();
    expect(guard.filter(`${ESC}[A`)).toBe(`${ESC}[A`);
    expect(guard.filter(`${ESC}[<0;10;5m`)).toBe(`${ESC}[<0;10;5m`); // SGR mouse release is input
    expect(guard.filter("hello")).toBe("hello");
  });

  it("inside a bracketed paste drops EVERY escape sequence but keeps the text and both markers", () => {
    const clock = { t: 1_000 };
    const { guard } = guardAt(clock);
    const events = [`${ESC}[200~`, "red ", `${ESC}[31m`, "text", `${ESC}[0m`, " done", `${ESC}[A`, `${ESC}[201~`];
    const kept = events.map((event) => guard.filter(event)).filter((event) => event !== undefined);
    expect(kept).toEqual([`${ESC}[200~`, "red ", "text", " done", `${ESC}[201~`]);
    // After the paste, keys are keys again.
    expect(guard.filter(`${ESC}[A`)).toBe(`${ESC}[A`);
  });

  it("a paste whose end marker never arrives stops swallowing keys once the burst is over", () => {
    const clock = { t: 1_000 };
    const { guard } = guardAt(clock);
    guard.filter(`${ESC}[200~`);
    expect(guard.filter(`${ESC}[A`)).toBeUndefined(); // still inside the burst
    clock.t += PASTE_STALE_MS + 1;
    expect(guard.filter(`${ESC}[A`)).toBe(`${ESC}[A`);
  });

  it("the first Ctrl-C passes through and arms; a second inside the window is consumed and exits", () => {
    const clock = { t: 1_000 };
    const { guard, onExit, onArmed } = guardAt(clock);
    expect(guard.filter("\u0003")).toBe("\u0003");
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    clock.t += 400;
    expect(guard.filter("\u0003")).toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("disarm() turns the next Ctrl-C back into a first press (a handler used the last one to clear a draft)", () => {
    const clock = { t: 1_000 };
    const { guard, onExit, onArmed } = guardAt(clock);
    expect(guard.filter("\u0003")).toBe("\u0003");
    guard.disarm();
    clock.t += 300;
    expect(guard.filter("\u0003")).toBe("\u0003"); // arms again, reaches the handlers
    expect(onExit).not.toHaveBeenCalled();
    expect(onArmed).toHaveBeenCalledTimes(2);
    clock.t += 300;
    expect(guard.filter("\u0003")).toBeUndefined(); // a real second press still exits
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("counts a first Ctrl-C that an earlier screen took, inside the same window only", () => {
    for (const [age, exits] of [[1_499, 1], [1_500, 0]] as const) {
      const onExit = vi.fn();
      const guard = createTerminalInputGuard({ exitWindowMs: 1_500, firstCtrlCAt: 1_000, onExit, now: () => 1_000 + age });
      guard.filter("\u0003");
      expect(onExit).toHaveBeenCalledTimes(exits);
    }
  });

  it("two Ctrl-C presses further apart than the window each only arm", () => {
    const clock = { t: 1_000 };
    const { guard, onExit, onArmed } = guardAt(clock);
    guard.filter("\u0003");
    clock.t += 1_600;
    expect(guard.filter("\u0003")).toBe("\u0003");
    expect(onExit).not.toHaveBeenCalled();
    expect(onArmed).toHaveBeenCalledTimes(2);
  });

  it("offers mouse reports to onMouse; a consumed report reaches no handler, an unclaimed one passes", () => {
    const seen: string[] = [];
    let claim = true;
    const guard = createTerminalInputGuard({
      exitWindowMs: 1_500,
      onExit: vi.fn(),
      onMouse: (event) => { seen.push(event); return claim; },
      now: () => 1,
    });
    expect(guard.filter(`${ESC}[<64;10;5M`)).toBeUndefined();
    claim = false;
    expect(guard.filter(`${ESC}[<65;10;5M`)).toBe(`${ESC}[<65;10;5M`);
    expect(seen).toEqual([`${ESC}[<64;10;5M`, `${ESC}[<65;10;5M`]);
  });

  it("recognises the kitty-keyboard Ctrl-C report as Ctrl-C (incl. lock keys, excl. release and Ctrl+Shift+C)", () => {
    expect(isCtrlCEvent(`${ESC}[99;5u`)).toBe(true);
    expect(isCtrlCEvent(`${ESC}[99;5:1u`)).toBe(true);
    expect(isCtrlCEvent(`${ESC}[99;5:2u`)).toBe(true);
    expect(isCtrlCEvent(`${ESC}[99;69u`)).toBe(true);  // Ctrl + CapsLock
    expect(isCtrlCEvent(`${ESC}[99;133u`)).toBe(true); // Ctrl + NumLock
    expect(isCtrlCEvent(`${ESC}[99;5:3u`)).toBe(false); // key release
    expect(isCtrlCEvent(`${ESC}[99;6u`)).toBe(false);   // Ctrl+Shift+C
    expect(isCtrlCEvent("c")).toBe(false);
  });

  it("drops Kitty key-release events (:3) before handlers and before Ctrl-C counting", () => {
    const clock = { t: 1_000 };
    const { guard, onExit, onArmed } = guardAt(clock);
    for (const rel of [
      `${ESC}[13;2:3u`,
      `${ESC}[99;5:3u`,
      `${ESC}[1;1:3A`,
      `${ESC}[3;1:3~`,
      `${ESC}[57414;2:3u`,
    ]) {
      expect(isKittyKeyReleaseEvent(rel), JSON.stringify(rel)).toBe(true);
      expect(guard.filter(rel), JSON.stringify(rel)).toBeUndefined();
    }
    // Single Ctrl-C press + release arms ONCE and never triggers exit.
    expect(guard.filter(`${ESC}[99;5:1u`)).toBe(`${ESC}[99;5:1u`);
    clock.t += 50;
    expect(guard.filter(`${ESC}[99;5:3u`)).toBeUndefined();
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    // A second actual press inside the window exits.
    clock.t += 200;
    expect(guard.filter(`${ESC}[99;5:1u`)).toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("decodes ConPTY Win32 input records without leaking protocol bytes", () => {
    const record = (vk: number, sc: number, unicode: number, down = 1, state = 0, repeat = 1) =>
      `${ESC}[${vk};${sc};${unicode};${down};${state};${repeat}_`;

    expect(decodeWin32InputRecord(record(65, 30, 97))).toBe("a");
    expect(decodeWin32InputRecord(record(65, 30, 65, 1, 16))).toBe("A");
    expect(decodeWin32InputRecord(record(13, 28, 13))).toBe("\r");
    expect(decodeWin32InputRecord(record(37, 75, 0))).toBe(`${ESC}[D`);
    expect(decodeWin32InputRecord(record(65, 30, 97, 0))).toBeUndefined();
    expect(decodeWin32InputRecord(record(17, 29, 0, 1, 8))).toBeUndefined();
    expect(decodeWin32InputRecord(record(65, 30, 0, 1, 10))).toBe(`${ESC}[65;7u`); // Ctrl+Alt+A
    expect(decodeWin32InputRecord(record(67, 46, 0, 1, 8))).toBe("\u0003"); // Ctrl+C
    expect(decodeWin32InputRecord(`${ESC}[65;30;97;1_`)).toBe("a");
    expect(decodeWin32InputRecord(`${ESC}[65;30;97;1`)).toBeUndefined();
  });

  it("reassembles a split ConPTY record before dispatching it", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}[65;30;`)).toBeUndefined();
    expect(guard.filter("97;1_")).toBe("a");
    expect(guard.filter(`${ESC}[65;30;97;0;0;1_`)).toBeUndefined();
  });

  it("never decodes or buffers Win32-looking text inside a bracketed paste", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}[65;30;97;1;0;1_`)).toBe("a"); // a real Win32 session
    expect(guard.filter(`${ESC}[200~`)).toBe(`${ESC}[200~`);
    expect(guard.filter("[2024_Q3] report")).toBe("[2024_Q3] report");
    expect(guard.filter("[13;28;13;1_")).toBe("[13;28;13;1_");
    expect(guard.filter("[12")).toBe("[12");
    expect(guard.filter(`${ESC}[201~`)).toBe(`${ESC}[201~`);
  });

  it("passes typed brackets through when they turn out not to be a Win32 record", () => {
    const plain = guardAt({ t: 1_000 }).guard;
    expect(plain.filter("[1")).toBe("[1");
    expect(plain.filter("]")).toBe("]");
    const win32 = guardAt({ t: 1_000 }).guard;
    expect(win32.filter(`${ESC}[65;30;97;1;0;1_`)).toBe("a");
    expect(win32.filter("[1")).toBeUndefined();
    expect(win32.filter("]")).toBe("[1]");
    expect(win32.filter(`${ESC}[65;30;`)).toBeUndefined();
    expect(win32.filter(`${ESC}[200~`)).toBe(`${ESC}[200~`); // a paste marker is never absorbed
  });

  it("does not enable win32 input mode, so ordinary CSI input remains unchanged", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}[?9001h`)).toBeUndefined();
    expect(guard.filter(`${ESC}[A`)).toBe(`${ESC}[A`);
  });

  it("normalizes xterm modifyOtherKeys and Kitty keypad Enter to Kitty CSI-u so Ink parses all modified keys", () => {
    expect(modifyOtherKeysAsKitty(`${ESC}[27;2;13~`)).toBe(`${ESC}[13;2u`);
    expect(modifyOtherKeysAsKitty(`${ESC}[27;2;32~`)).toBe(`${ESC}[32;2u`);   // Shift+Space
    expect(modifyOtherKeysAsKitty(`${ESC}[27;2;127~`)).toBe(`${ESC}[127;2u`); // Shift+Backspace
    expect(modifyOtherKeysAsKitty(`${ESC}[27;2;9~`)).toBe(`${ESC}[9;2u`);     // Shift+Tab
    expect(modifyOtherKeysAsKitty(`${ESC}[27;5;99~`)).toBe(`${ESC}[99;5u`);   // Ctrl+C
    expect(normalizeKittyKeypadEnter(`${ESC}[57414u`)).toBe(`${ESC}[13u`);
    expect(normalizeKittyKeypadEnter(`${ESC}[57414;2u`)).toBe(`${ESC}[13;2u`);
    expect(normalizeKittyKeypadEnter(`${ESC}[57414;130u`)).toBe(`${ESC}[13;130u`);

    const clock = { t: 1_000 };
    const { guard, onExit } = guardAt(clock);
    expect(guard.filter(`${ESC}[27;2;13~`)).toBe(`${ESC}[13;2u`);
    expect(guard.filter(`${ESC}[27;2;32~`)).toBe(`${ESC}[32;2u`);
    expect(guard.filter(`${ESC}[57414;130u`)).toBe(`${ESC}[13;130u`);
    // Normalized modifyOtherKeys Ctrl-C participates in double-press exit too.
    expect(guard.filter(`${ESC}[27;5;99~`)).toBe(`${ESC}[99;5u`);
    clock.t += 200;
    expect(guard.filter(`${ESC}[27;5;99~`)).toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});

describe("Option-as-Meta punctuation (⌥, ⌥. on an ESC-prefix terminal)", () => {
  it.each([
    [`${ESC}.`, `${ESC}[46;3u`],
    [`${ESC},`, `${ESC}[44;3u`],
    [`${ESC}<`, `${ESC}[60;3u`],
    [`${ESC}/`, `${ESC}[47;3u`],
  ])("rewrites %j to the kitty Alt report %j, which Ink reads as meta + the character", (event, kitty) => {
    expect(metaPunctuationAsKitty(event)).toBe(kitty);
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(event)).toBe(kitty);
  });

  it.each([
    [`${ESC}[`], // CSI introducer
    [`${ESC}]`], // OSC introducer
    [`${ESC}\\`], // string terminator
    [`${ESC}_`],
    [`${ESC}^`],
    [`${ESC}b`], // already meta in Ink (word motion)
    [`${ESC}1`],
    [`${ESC} `],
    [`${ESC}`],
    ["."],
    [`${ESC}[A`],
    [`${ESC}.x`],
  ])("leaves %j alone", (event) => {
    expect(metaPunctuationAsKitty(event)).toBeUndefined();
  });

  it("inside a bracketed paste the chord is clipboard content like any escape, and is dropped", () => {
    const { guard } = guardAt({ t: 1_000 });
    guard.filter(`${ESC}[200~`);
    expect(guard.filter(`${ESC}.`)).toBeUndefined();
  });
});

describe("installTerminalInputGuard", () => {
  it("filters input events, contains a throwing listener, and still runs the listeners after it", () => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    const errors: unknown[] = [];
    emitter.on("input", () => { throw new TypeError("Cannot read properties of undefined (reading 'startsWith')"); });
    emitter.on("input", (value: string) => { seen.push(value); });
    const uninstall = installTerminalInputGuard(emitter, guardAt({ t: 1 }).guard, (error) => errors.push(error));

    expect(() => emitter.emit("input", "a")).not.toThrow();
    emitter.emit("input", `${ESC}[31m`); // dropped before any listener
    expect(seen).toEqual(["a"]);
    expect(errors).toHaveLength(1);

    uninstall();
    expect(() => emitter.emit("input", "b")).toThrow(TypeError);
  });

  it("gives each Ctrl-C of one read to the listeners alone, and the second one exits", () => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const { guard, onExit, onArmed } = guardAt({ t: 1 });
    installTerminalInputGuard(emitter, guard, () => {});

    emitter.emit("input", "\u0003\u0003");
    expect(seen).toEqual(["\u0003"]);
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it.each([
    [true, ["abc", "\u0003", "y"]],
    [false, ["\u0003"]],
  ])("cuts a Ctrl-C out of the text read with it; the text goes only to a draft (draft: %s)", (takesText, delivered) => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const { guard, onExit, onArmed } = guardAt({ t: 1 }, undefined, undefined, takesText);
    installTerminalInputGuard(emitter, guard, () => {});

    emitter.emit("input", "abc\u0003y");
    expect(seen).toEqual(delivered);
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    emitter.emit("input", "y"); // alone it is a key like any other
    expect(seen.at(-1)).toBe("y");
  });

  it.each(["\r", "\n", "\t", "\u007f", "\r\r"])("drops a control key read together with a Ctrl-C (%j)", (key) => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const { guard, onExit, onArmed } = guardAt({ t: 1 });
    installTerminalInputGuard(emitter, guard, () => {});

    emitter.emit("input", `${key}\u0003${key}`);
    expect(seen).toEqual(["\u0003"]);
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    emitter.emit("input", key); // alone it is a key like any other
    expect(seen).toEqual(["\u0003", key]);
  });

  it("counts nothing for Ctrl-C bytes inside a paste, however many", () => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const { guard, onExit, onArmed } = guardAt({ t: 1 });
    installTerminalInputGuard(emitter, guard, () => {});

    const paste = [`${ESC}[200~`, "\u0003\u0003", "\u0003", "a\u0003\u0003", `${ESC}[201~`];
    for (const event of paste) emitter.emit("input", event);
    expect(seen).toEqual(paste);
    expect(onArmed).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it("leaves non-input events untouched", () => {
    const emitter = new EventEmitter();
    const other = vi.fn();
    emitter.on("other", other);
    installTerminalInputGuard(emitter, guardAt({ t: 1 }).guard, () => undefined);
    emitter.emit("other", `${ESC}[31m`);
    expect(other).toHaveBeenCalledWith(`${ESC}[31m`);
  });
});

describe("X12 — the guard drops a late OSC 11 / DA1 answer before any handler (rule 5)", () => {
  it("swallows the answer's events and delivers the typing around them", () => {
    const clock = { t: 0 };
    const { guard } = guardAt(clock);
    clock.t = 700; // the answer of a slow link, after the launch query gave up waiting
    const delivered = ["h", `${ESC}]`, "11;rgb:ffff/ffff/ffff", `${ESC}\\`, `${ESC}[?62;22c`, "i"]
      .map((event) => guard.filter(event))
      .filter((kept): kept is string => kept !== undefined);
    expect(delivered).toEqual(["h", "i"]);
  });
  it("never drops pasted text, even text shaped like an answer", () => {
    const clock = { t: 0 };
    const { guard } = guardAt(clock);
    const delivered = [`${ESC}[200~`, "]11;rgb:ffff/ffff/ffff", `${ESC}[201~`]
      .map((event) => guard.filter(event))
      .filter((kept): kept is string => kept !== undefined);
    expect(delivered).toEqual([`${ESC}[200~`, "]11;rgb:ffff/ffff/ffff", `${ESC}[201~`]);
  });
  it("leaves Ctrl-C counting intact around a swallowed answer", () => {
    const clock = { t: 0 };
    const { guard, onExit } = guardAt(clock);
    expect(guard.filter("\u0003")).toBe("\u0003");
    expect(guard.filter(`${ESC}[?62;22c`)).toBeUndefined();
    clock.t = 100;
    expect(guard.filter("\u0003")).toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});

describe("rule 6 — Esc read together with the next key", () => {
  const live = (chords: string) => (ch: string) => chords.includes(ch);
  const guardWith = (metaChordIsLive: (ch: string) => boolean, clock = { t: 1_000 }) =>
    createTerminalInputGuard({ exitWindowMs: 1_500, onExit: vi.fn(), metaChordIsLive, now: () => clock.t });

  it("picks out only the legacy ESC + printable ASCII form, never a control-string or CSI/SS3 opener", () => {
    expect(splitCoalescedEscape(`${ESC}f`)).toBe("f");
    expect(splitCoalescedEscape(`${ESC}F`)).toBe("F");
    expect(splitCoalescedEscape(`${ESC}7`)).toBe("7");
    expect(splitCoalescedEscape(`${ESC} `)).toBe(" ");
    expect(splitCoalescedEscape(`${ESC},`)).toBe(",");
    for (const opener of ["[", "O", "]", "\\", "P", "X", "^", "_"]) {
      expect(splitCoalescedEscape(`${ESC}${opener}`)).toBeUndefined();
    }
    for (const other of [`${ESC}\r`, `${ESC}\u007f`, `${ESC}\b`, `${ESC}${ESC}`, `${ESC}[27u`, `${ESC}[102;3u`, `${ESC}[A`, `${ESC}OA`, `${ESC}é`, "f", ESC, `${ESC}fo`]) {
      expect(splitCoalescedEscape(other)).toBeUndefined();
    }
  });

  it("splits an unlive chord into Esc then the key, and keeps a live chord as Alt+key", () => {
    const guard = guardWith(live("bf,."));
    expect(guard.filter(`${ESC}x`)).toEqual({ kind: "split-escape", char: "x" });
    expect(guard.filter(`${ESC}f`)).toBe(`${ESC}f`);
    expect(guard.filter(`${ESC}b`)).toBe(`${ESC}b`);
  });

  it("asks before the punctuation rewrite: a live ⌥. is still the kitty Alt+. report, an unlive ⌥, splits", () => {
    const guard = guardWith(live("."));
    expect(guard.filter(`${ESC}.`)).toBe(`${ESC}[46;3u`);
    expect(guard.filter(`${ESC},`)).toEqual({ kind: "split-escape", char: "," });
  });

  it("without metaChordIsLive every event passes exactly as before", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}f`)).toBe(`${ESC}f`);
    expect(guard.filter(`${ESC}x`)).toBe(`${ESC}x`);
    expect(guard.filter(`${ESC}.`)).toBe(`${ESC}[46;3u`);
  });

  it("never splits inside a bracketed paste, ESC+CR (⌥⏎), ESC+DEL, ESC+ESC, kitty reports, or a CSI opener", () => {
    const guard = guardWith(() => false);
    expect(guard.filter(`${ESC}\r`)).toBe(`${ESC}\r`);
    expect(guard.filter(`${ESC}\u007f`)).toBe(`${ESC}\u007f`);
    expect(guard.filter(`${ESC}${ESC}`)).toBe(`${ESC}${ESC}`);
    expect(guard.filter(`${ESC}[27u`)).toBe(`${ESC}[27u`);
    expect(guard.filter("f")).toBe("f");
    expect(guard.filter(`${ESC}[102;3u`)).toBe(`${ESC}[102;3u`);
    expect(guard.filter(`${ESC}[`)).toBe(`${ESC}[`);
    expect(guard.filter(`${ESC}[200~`)).toBe(`${ESC}[200~`);
    expect(guard.filter(`${ESC}x`)).toBeUndefined(); // clipboard content: an escape is dropped, never split
    expect(guard.filter("text")).toBe("text");
    expect(guard.filter(`${ESC}[201~`)).toBe(`${ESC}[201~`);
  });

  it("the hold outlasts the App's Esc deferral", () => {
    expect(ESC_SPLIT_CHAR_DELAY_MS).toBeGreaterThan(COMPOSER_ALT_ENTER_MS);
  });

  describe("installTerminalInputGuard with a split", () => {
    const setup = (metaChordIsLive: (ch: string) => boolean) => {
      const emitter = new EventEmitter();
      const seen: string[] = [];
      emitter.on("input", (value: string) => { seen.push(value); });
      const uninstall = installTerminalInputGuard(emitter, guardWith(metaChordIsLive, { t: 1_000 }), () => undefined);
      return { emitter, seen, uninstall };
    };

    it("delivers Esc at once, then the key and everything after it in order once the hold ends", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen } = setup(() => false);
        emitter.emit("input", "\r");
        emitter.emit("input", `${ESC}f`);
        emitter.emit("input", "ollow");
        emitter.emit("input", "\u0003");
        expect(seen).toEqual(["\r", ESC]);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS - 1);
        expect(seen).toEqual(["\r", ESC]);
        vi.advanceTimersByTime(1);
        expect(seen).toEqual(["\r", ESC, "f", "ollow", "\u0003"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a queued event that splits again holds the rest behind its own key", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen } = setup(() => false);
        emitter.emit("input", `${ESC}f`);
        emitter.emit("input", `${ESC}x`);
        emitter.emit("input", "y");
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        expect(seen).toEqual([ESC, "f", ESC]);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        expect(seen).toEqual([ESC, "f", ESC, "x", "y"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a bracketed paste intact behind a held key", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen } = setup(() => false);
        emitter.emit("input", `${ESC}q`);
        for (const event of [`${ESC}[200~`, "pasted", `${ESC}[31m`, `${ESC}x`, `${ESC}[201~`]) emitter.emit("input", event);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        expect(seen).toEqual([ESC, "q", `${ESC}[200~`, "pasted", `${ESC}[201~`]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a live chord is delivered as one Alt+key event with no hold", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen } = setup(live("f"));
        emitter.emit("input", `${ESC}f`);
        emitter.emit("input", "x");
        expect(seen).toEqual([`${ESC}f`, "x"]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a consent surface reads ONLY the held key as Alt+key, so it can never decide a card", () => {
      vi.useFakeTimers();
      try {
        const emitter = new EventEmitter();
        const judged: Array<[string, boolean | undefined]> = [];
        emitter.on("input", (value: string) => { judged.push([value, asConsentKey({ meta: false }).meta]); });
        installTerminalInputGuard(emitter, guardWith(() => false, { t: 1_000 }), () => undefined);
        emitter.emit("input", `${ESC}1`);
        emitter.emit("input", "2");
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        emitter.emit("input", "3");
        expect(judged).toEqual([[ESC, false], ["1", true], ["2", false], ["3", false]]);
        expect(asConsentKey({ meta: false }).meta).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("the held-key flag is cleared even when a listener throws", () => {
      vi.useFakeTimers();
      try {
        const emitter = new EventEmitter();
        const errors: unknown[] = [];
        emitter.on("input", (value: string) => { if (value === "1") throw new Error("boom"); });
        installTerminalInputGuard(emitter, guardWith(() => false, { t: 1_000 }), (error) => errors.push(error));
        emitter.emit("input", `${ESC}1`);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        expect(errors).toHaveLength(1);
        expect(asConsentKey({ meta: false }).meta).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("uninstall clears the hold: no timer, no late key, and the queue is dropped", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen, uninstall } = setup(() => false);
        emitter.emit("input", `${ESC}f`);
        emitter.emit("input", "ollow");
        expect(vi.getTimerCount()).toBe(1);
        expect(() => uninstall()).not.toThrow();
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS * 2);
        expect(seen).toEqual([ESC]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
