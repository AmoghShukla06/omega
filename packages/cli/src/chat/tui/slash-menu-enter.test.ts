import { describe, expect, it } from "vitest";
import {
  SLASH_ENTER_GUARDED,
  describeSlashArgEnter,
  describeSlashMenuEnter,
  resolveSlashArgEnter,
  resolveSlashMenuEnter
} from "./slash-menu-enter.js";

const connect = { name: "/connect", aliases: [] as readonly string[] };

describe("slash menu Enter (OMEGA-QA-041)", () => {
  it("runs the token the user typed instead of the fuzzy neighbour the menu highlighted", () => {
    // `/connectors` ranks `/connect` first; Enter used to overwrite the composer with `/connect `.
    expect(resolveSlashMenuEnter({
      typed: "/connectors",
      picked: connect,
      fromEnter: true,
      navigated: false
    })).toEqual({ kind: "run", text: "/connectors" });

    expect(resolveSlashMenuEnter({
      typed: "/retry-start",
      picked: { name: "/retry" },
      fromEnter: true,
      navigated: false
    })).toEqual({ kind: "run", text: "/retry-start" });
  });

  it("runs an exactly typed command, normalized to the registered spelling", () => {
    expect(resolveSlashMenuEnter({ typed: "/connect", picked: connect, fromEnter: true, navigated: false }))
      .toEqual({ kind: "run", text: "/connect" });
    expect(resolveSlashMenuEnter({ typed: "  /CONNECT  ", picked: connect, fromEnter: true, navigated: false }))
      .toEqual({ kind: "run", text: "/connect" });
  });

  it("runs an alias the user typed in their own wording", () => {
    expect(resolveSlashMenuEnter({
      typed: "/reset",
      picked: { name: "/new", aliases: ["/reset"] },
      fromEnter: true,
      navigated: false
    })).toEqual({ kind: "run", text: "/reset" });
  });

  it("runs the highlighted row the user reached by typing part of its name — Tab completes, Enter runs", () => {
    // `/mo` is on its way to `/model`; `/connectors` is a finished word that merely shares a prefix.
    expect(resolveSlashMenuEnter({
      typed: "/mo", picked: { name: "/model" }, fromEnter: true, navigated: false
    })).toEqual({ kind: "run", text: "/model" });
    expect(resolveSlashMenuEnter({ typed: "/conn", picked: connect, fromEnter: true, navigated: false }))
      .toEqual({ kind: "run", text: "/connect" });
    // Reached by its letters (`/mdl`): the highlighted row is what runs.
    expect(resolveSlashMenuEnter({
      typed: "/mdl", picked: { name: "/model", matchKind: "fuzzy" }, fromEnter: true, navigated: false
    })).toEqual({ kind: "run", text: "/model" });
    // But a token LONGER than the command is not a half-typed name.
    expect(resolveSlashMenuEnter({
      typed: "/retry-start", picked: { name: "/retry" }, fromEnter: true, navigated: false
    })).toEqual({ kind: "run", text: "/retry-start" });
    // Nor is a row that only matched through its description.
    expect(resolveSlashMenuEnter({
      typed: "/connectors", picked: { name: "/connect", matchKind: "semantic" }, fromEnter: true, navigated: false
    })).toEqual({ kind: "run", text: "/connectors" });
  });

  it("from a partial query, Enter only fills a command that quits, discards work or stops a turn", () => {
    for (const name of ["/exit", "/stop", "/clear", "/new", "/undo"]) {
      expect(SLASH_ENTER_GUARDED.has(name)).toBe(true);
      expect(resolveSlashMenuEnter({ typed: name.slice(0, 3), picked: { name }, fromEnter: true, navigated: false }))
        .toEqual({ kind: "complete", name });
    }
    // A prefix of an ALIAS counts as reaching the row too (and `/new` is one of the guarded).
    expect(resolveSlashMenuEnter({
      typed: "/res", picked: { name: "/new", aliases: ["/reset"] }, fromEnter: true, navigated: false
    })).toEqual({ kind: "complete", name: "/new" });
    // Typed in full, or chosen with the arrows, it runs.
    expect(resolveSlashMenuEnter({ typed: "/exit", picked: { name: "/exit" }, fromEnter: true, navigated: false }))
      .toEqual({ kind: "run", text: "/exit" });
    expect(resolveSlashMenuEnter({ typed: "/ex", picked: { name: "/exit" }, fromEnter: true, navigated: true }))
      .toEqual({ kind: "run", text: "/exit" });
  });

  it("from a partial query, Enter only fills a command that runs a shell command or rewrites memory or the session", () => {
    // `/t` + Enter must not run the project's test script, nor `/dr` + Enter a memory consolidation cycle.
    for (const name of ["/test", "/lint", "/dream", "/init", "/fork"]) {
      expect(SLASH_ENTER_GUARDED.has(name)).toBe(true);
      expect(resolveSlashMenuEnter({ typed: name.slice(0, 2), picked: { name }, fromEnter: true, navigated: false }))
        .toEqual({ kind: "complete", name });
      expect(resolveSlashMenuEnter({ typed: name, picked: { name }, fromEnter: true, navigated: false }))
        .toEqual({ kind: "run", text: name });
    }
    expect(describeSlashMenuEnter({ typed: "/t", picked: { name: "/test" }, navigated: false })).toBe("⏎ fill /test");
  });

  it("from a partial query, Enter only fills /continue, which re-runs a turn the user cancelled", () => {
    // Recent use can rank /continue first for `/co`; Enter there must not restart cancelled work.
    expect(SLASH_ENTER_GUARDED.has("/continue")).toBe(true);
    expect(resolveSlashMenuEnter({ typed: "/co", picked: { name: "/continue", matchKind: "prefix" }, fromEnter: true, navigated: false }))
      .toEqual({ kind: "complete", name: "/continue" });
    expect(resolveSlashMenuEnter({ typed: "/continue", picked: { name: "/continue" }, fromEnter: true, navigated: false }))
      .toEqual({ kind: "run", text: "/continue" });
  });

  it("fills a command that needs an argument first, even after the arrows chose it", () => {
    for (const navigated of [false, true]) {
      expect(resolveSlashMenuEnter({ typed: "/back", picked: { name: "/background" }, fromEnter: true, navigated, wantsArgument: true }))
        .toEqual({ kind: "complete", name: "/background" });
    }
    // Typed in full it still runs on the first Enter (BLOCKER 2): the command answers with its usage.
    expect(resolveSlashMenuEnter({ typed: "/background", picked: { name: "/background" }, fromEnter: true, navigated: false, wantsArgument: true }))
      .toEqual({ kind: "run", text: "/background" });
  });

  it("runs the highlighted row once the user has moved the highlight", () => {
    expect(resolveSlashMenuEnter({ typed: "/conn", picked: connect, fromEnter: true, navigated: true }))
      .toEqual({ kind: "run", text: "/connect" });
    expect(resolveSlashMenuEnter({ typed: "/connectors", picked: connect, fromEnter: true, navigated: true }))
      .toEqual({ kind: "run", text: "/connect" });
  });

  it("from a partial name, a command that asks the AI or starts a workflow is filled, never run", () => {
    for (const turnEffect of ["model-turn", "model-workflow"]) {
      expect(resolveSlashMenuEnter({ typed: "/rev", picked: { name: "/review", turnEffect }, fromEnter: true, navigated: false }))
        .toEqual({ kind: "complete", name: "/review" });
      // Typed in full, or chosen with the arrows, it runs.
      expect(resolveSlashMenuEnter({ typed: "/review", picked: { name: "/review", turnEffect }, fromEnter: true, navigated: false }))
        .toEqual({ kind: "run", text: "/review" });
      expect(resolveSlashMenuEnter({ typed: "/rev", picked: { name: "/review", turnEffect }, fromEnter: true, navigated: true }))
        .toEqual({ kind: "run", text: "/review" });
    }
    expect(resolveSlashMenuEnter({ typed: "/stat", picked: { name: "/status", turnEffect: "command-only" }, fromEnter: true, navigated: false }))
      .toEqual({ kind: "run", text: "/status" });
  });

  it("on a bare / nothing is typed: Enter fills the highlighted row unless the arrows chose it", () => {
    expect(resolveSlashMenuEnter({ typed: "/", picked: { name: "/status", matchKind: "browse" }, fromEnter: true, navigated: false }))
      .toEqual({ kind: "complete", name: "/status" });
    expect(resolveSlashMenuEnter({ typed: "/", picked: { name: "/status", matchKind: "browse" }, fromEnter: true, navigated: true }))
      .toEqual({ kind: "run", text: "/status" });
  });

  it("names the outcome for the hint line in the same words", () => {
    expect(describeSlashMenuEnter({ typed: "/mo", picked: { name: "/model" }, navigated: false })).toBe("⏎ run /model");
    expect(describeSlashMenuEnter({ typed: "/ex", picked: { name: "/exit" }, navigated: false })).toBe("⏎ fill /exit");
    expect(describeSlashMenuEnter({ typed: "/back", picked: { name: "/background" }, navigated: false, wantsArgument: true }))
      .toBe("⏎ add arguments to /background");
    expect(describeSlashMenuEnter({ typed: "/connectors", picked: { name: "/connect", matchKind: "semantic" }, navigated: false }))
      .toBe("⏎ run typed");
  });

  it("completes on Tab and on a 1-9 quick-pick, which are explicit picks rather than Enter", () => {
    expect(resolveSlashMenuEnter({ typed: "/conn", picked: connect, fromEnter: false, navigated: false }))
      .toEqual({ kind: "complete", name: "/connect" });
    expect(resolveSlashMenuEnter({ typed: "/connectors", picked: connect, fromEnter: false, navigated: false }))
      .toEqual({ kind: "complete", name: "/connect" });
  });

  it("completes rather than submitting nothing when Enter arrives on an empty composer", () => {
    expect(resolveSlashMenuEnter({ typed: "   ", picked: connect, fromEnter: true, navigated: false }))
      .toEqual({ kind: "complete", name: "/connect" });
  });
});

describe("F15 — a command typed in full runs, even when it prefixes the highlighted row", () => {
  const known = new Set(["/stop", "/cancel", "/cancel-task", "/todo", "/todos"]);
  it("runs the typed alias/stub instead of completing to the longer neighbour", () => {
    expect(resolveSlashMenuEnter({ typed: "/cancel", picked: { name: "/cancel-task" }, fromEnter: true, navigated: false, knownTokens: known }))
      .toEqual({ kind: "run", text: "/cancel" });
    expect(resolveSlashMenuEnter({ typed: "/todo", picked: { name: "/todos" }, fromEnter: true, navigated: false, knownTokens: known }))
      .toEqual({ kind: "run", text: "/todo" });
  });
  it("a half-typed guarded name only fills, and an explicit pick of it runs", () => {
    expect(resolveSlashMenuEnter({ typed: "/canc", picked: { name: "/cancel-task" }, fromEnter: true, navigated: false, knownTokens: known }))
      .toEqual({ kind: "complete", name: "/cancel-task" });
    expect(resolveSlashMenuEnter({ typed: "/cancel", picked: { name: "/cancel-task" }, fromEnter: true, navigated: true, knownTokens: known }))
      .toEqual({ kind: "run", text: "/cancel-task" });
  });
});

describe("value picker Enter (resolveSlashArgEnter)", () => {
  const base = { command: "/effort", picked: "low", navigated: false } as const;
  it("an untouched Enter runs the bare command — never the highlighted row 0", () => {
    expect(resolveSlashArgEnter({ ...base, partial: "", via: "enter" })).toEqual({ kind: "run", text: "/effort" });
  });
  it("once part of a value is typed, Enter runs the highlighted value (the one the hint line names)", () => {
    expect(resolveSlashArgEnter({ ...base, partial: "LOW", via: "enter" })).toEqual({ kind: "run", text: "/effort low" });
    expect(resolveSlashArgEnter({ ...base, partial: "lo", via: "enter" })).toEqual({ kind: "run", text: "/effort low" });
    expect(describeSlashArgEnter({ ...base, partial: "lo" })).toBe("⏎ run /effort low");
    expect(describeSlashArgEnter({ ...base, partial: "" })).toBe("⏎ run /effort");
  });
  it("in an open list (`/model`), un-navigated Enter runs exactly what was typed; the arrows pick a listed value", () => {
    const model = { command: "/model", picked: "o3-mini", openSet: true } as const;
    expect(resolveSlashArgEnter({ ...model, partial: "o3", via: "enter", navigated: false })).toEqual({ kind: "run", text: "/model o3" });
    expect(resolveSlashArgEnter({ ...model, partial: "o3", via: "enter", navigated: true })).toEqual({ kind: "run", text: "/model o3-mini" });
    expect(resolveSlashArgEnter({ ...model, partial: "o3", via: "tab", navigated: false })).toEqual({ kind: "fill", text: "/model o3-mini" });
    expect(describeSlashArgEnter({ ...model, partial: "o3", navigated: false })).toBe("⏎ run /model o3");
  });
  it("a value that widens what Omega may do is filled first from a partial value, and runs once whole or chosen", () => {
    const mode = { command: "/mode", picked: "full-access", pickedFillFirst: true } as const;
    expect(resolveSlashArgEnter({ ...mode, partial: "f", via: "enter", navigated: false })).toEqual({ kind: "fill", text: "/mode full-access" });
    expect(resolveSlashArgEnter({ ...mode, partial: "full-access", via: "enter", navigated: false })).toEqual({ kind: "run", text: "/mode full-access" });
    expect(resolveSlashArgEnter({ ...mode, partial: "f", via: "enter", navigated: true })).toEqual({ kind: "run", text: "/mode full-access" });
  });
  it("a value that needs more after it is filled with a trailing space, never run half-formed", () => {
    const revoke = { command: "/permissions", picked: "revoke", navigated: false, pickedTakesMore: true } as const;
    expect(resolveSlashArgEnter({ ...revoke, partial: "rev", via: "enter" })).toEqual({ kind: "fill", text: "/permissions revoke " });
    expect(resolveSlashArgEnter({ ...revoke, partial: "", via: "tab" })).toEqual({ kind: "fill", text: "/permissions revoke " });
    expect(describeSlashArgEnter({ ...revoke, partial: "rev" })).toBe("⏎ fill /permissions revoke");
  });
  it("a digit fills a value that widens what Omega may do or discards something; Enter then runs it", () => {
    const clear = { command: "/clear", picked: "context", navigated: false, pickedFillFirst: true } as const;
    expect(resolveSlashArgEnter({ ...clear, partial: "", via: "digit" })).toEqual({ kind: "fill", text: "/clear context" });
    expect(resolveSlashArgEnter({ ...clear, partial: "context", via: "enter" })).toEqual({ kind: "run", text: "/clear context" });
  });
  it("a chosen value runs (↑↓ then Enter, or a digit); Tab only fills", () => {
    expect(resolveSlashArgEnter({ ...base, partial: "", via: "enter", navigated: true })).toEqual({ kind: "run", text: "/effort low" });
    expect(resolveSlashArgEnter({ ...base, partial: "", via: "digit" })).toEqual({ kind: "run", text: "/effort low" });
    expect(resolveSlashArgEnter({ ...base, partial: "", via: "tab" })).toEqual({ kind: "fill", text: "/effort low" });
  });
});
