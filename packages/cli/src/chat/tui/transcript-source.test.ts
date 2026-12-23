import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTranscriptEntries,
  sideBySideRows,
  centerOn,
  clampTop,
  clipboardWriteCommands,
  copyReceiptJson,
  copyReceiptLine,
  firstMatchAtOrAfter,
  osc52Sequence,
  OSC52_MAX_TEXT_BYTES,
  pagerFooterHint,
  pagerHeaderLine,
  pagerLineSlice,
  pagerLines,
  pagerPositionLine,
  parsePagerCommand,
  rawModeJson,
  rawModeReceipt,
  rawModeStatusLine,
  resolveCopyTarget,
  searchMatches,
  stepMatch,
  type TranscriptEntry,
  wrapPagerLines,
} from "./transcript-source.js";
import type { TuiMessage } from "./types.js";
import { previewToolResult } from "./tool-output-preview.js";
import type { ToolResult } from "@omega/core";

let seq = 0;
function msg(role: TuiMessage["role"], text: string, tool?: TuiMessage["tool"]): TuiMessage {
  seq += 1;
  return { id: `m${seq}`, role, text, ...(tool !== undefined ? { tool } : {}) };
}

describe("buildTranscriptEntries — durable record + live view merge", () => {
  it("live-only view (no durable record): numbered entries, full tool output, durableBacked false", () => {
    const output = Array.from({ length: 15 }, (_, i) => `out line ${i + 1}`).join("\n");
    const live = [
      msg("user", "run the suite"),
      msg("tool", "", { name: "bash", state: "ok", detail: "pnpm test", output, elapsedMs: 2100 }),
      msg("assistant", "done — all green"),
    ];
    const source = buildTranscriptEntries(live, undefined);
    expect(source.durableBacked).toBe(false);
    expect(source.entries.map((e) => e.n)).toEqual([1, 2, 3]);
    expect(source.entries[1]!.rawText).toBe(output); // FULL output — the retro-expand source
    expect(source.entries[1]!.title).toContain("bash");
    expect(source.entries[1]!.title).toContain("✓");
    expect(source.entries[1]!.title).toContain("2.1s");
    expect(source.entries[2]!.source).toBe("live");
  });

  it("re-expands a saved long tool body instead of copying the card preview", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "omega-tool-output-"));
    try {
      // The shape the TUI writes: <store>/tool-output/<session>/<artifact>.txt.
      mkdirSync(path.join(directory, "tool-output", "session"), { recursive: true });
      const outputPath = path.join(directory, "tool-output", "session", "tool.txt");
      const fullOutput = `${"first line\n".repeat(2_000)}last line`;
      writeFileSync(outputPath, fullOutput, "utf8");
      expect(readFileSync(outputPath, "utf8")).toBe(fullOutput);
      const source = buildTranscriptEntries(
        [
          msg("tool", "", {
            name: "bash",
            state: "ok",
            output: "first line\n…(truncated)",
            outputPath,
          }),
        ],
        undefined,
      );
      expect(source.entries[0]!.rawText).toBe(fullOutput);
      expect(source.entries[0]!.rawText).toContain("last line");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("exports a grouped exploration run as one titled entry with one line per tool", () => {
    const grouped: TuiMessage = {
      id: "tool-group",
      role: "tool",
      text: "",
      toolGroup: [
        { name: "file_read", state: "ok", detail: "src/a.ts", summary: "12 lines" },
        { name: "web_search", state: "ok", summary: "3 results" },
        { name: "file_read", state: "ok", detail: "src/b.ts" },
      ],
    };

    const source = buildTranscriptEntries([grouped], undefined);
    expect(source.entries).toHaveLength(1);
    expect(source.entries[0]).toMatchObject({
      role: "tool",
      title: "tool ✓ Explored · 3 tools",
      rawText: "file_read src/a.ts · 12 lines\nweb_search · 3 results\nfile_read src/b.ts",
      source: "live",
    });
  });

  it("numbers editable user turns while leaving slash commands unnumbered", () => {
    const source = buildTranscriptEntries(
      [
        msg("user", "first question"),
        msg("assistant", "first answer"),
        msg("user", "/status"),
        msg("user", "second question"),
      ],
      undefined,
    );
    expect(source.entries.map((entry) => entry.turn)).toEqual([1, undefined, undefined, 2]);
  });

  it("overlays the durable record's EXPANDED payload onto a collapsed paste echo", () => {
    const live = [msg("user", "[pasted 3 lines — sent in full]"), msg("assistant", "got it")];
    const durable = [msg("user", "line1\nline2\nline3"), msg("assistant", "got it")];
    const source = buildTranscriptEntries(live, durable);
    expect(source.durableBacked).toBe(true);
    expect(source.entries[0]!.rawText).toBe("line1\nline2\nline3"); // exact saved source
    expect(source.entries[0]!.source).toBe("record");
    expect(source.entries[1]!.source).toBe("record");
  });

  it("keeps settled reasoning on the assistant entry and exposes it to pager search", () => {
    const assistant: TuiMessage = {
      ...msg("assistant", "answer"),
      reasoning: "I checked the config before answering.",
      reasoningDurationMs: 1800,
    };
    const source = buildTranscriptEntries([assistant], undefined);
    expect(source.entries[0]).toMatchObject({
      rawText: "answer",
      reasoning: "I checked the config before answering.",
      reasoningDurationMs: 1800,
    });
    const lines = pagerLines(source.entries, false);
    expect(lines.map((line) => line.text)).toContain("Thought for 1.8s");
    expect(searchMatches(lines, "checked the config")).toHaveLength(1);
  });

  it("preserves live reasoning when the answer source is overlaid from the durable record", () => {
    const liveAssistant: TuiMessage = {
      ...msg("assistant", "answer"),
      reasoning: "live reasoning survives the record overlay",
      reasoningDurationMs: 2300,
    };
    const source = buildTranscriptEntries([liveAssistant], [msg("assistant", "answer")]);
    expect(source.entries[0]).toMatchObject({
      rawText: "answer",
      source: "record",
      reasoning: "live reasoning survives the record overlay",
    });
  });

  it("slash/! echoes never consume a durable turn (they are not persisted turns)", () => {
    const live = [msg("user", "/theme nebula"), msg("user", "hi"), msg("assistant", "yo")];
    const durable = [msg("user", "hi"), msg("assistant", "yo")];
    const source = buildTranscriptEntries(live, durable);
    expect(source.entries).toHaveLength(3);
    expect(source.entries[0]!.source).toBe("live"); // the slash echo stays a live entry
    expect(source.entries[1]!.source).toBe("record");
    expect(source.entries[2]!.source).toBe("record");
  });

  it("prepends saved turns that are no longer on screen (the record outlives a cleared screen)", () => {
    const durable = [
      msg("user", "old q"),
      msg("assistant", "old a"),
      msg("user", "new q"),
      msg("assistant", "new a"),
    ];
    const live = [msg("user", "new q"), msg("assistant", "new a")];
    const source = buildTranscriptEntries(live, durable);
    expect(source.entries.map((e) => e.rawText)).toEqual(["old q", "old a", "new q", "new a"]);
    expect(source.entries.map((e) => e.source)).toEqual(["record", "record", "record", "record"]);
    expect(source.entries.map((e) => e.n)).toEqual([1, 2, 3, 4]);
  });

  it("a fully cleared screen still shows the whole saved record", () => {
    const durable = [msg("user", "q"), msg("assistant", "a")];
    const source = buildTranscriptEntries([], durable);
    expect(source.entries).toHaveLength(2);
    expect(source.durableBacked).toBe(true);
  });

  it("role misalignment stops the overlay instead of guessing", () => {
    const durable = [msg("user", "orphaned")];
    const live = [msg("assistant", "reply with no saved user turn")];
    const source = buildTranscriptEntries(live, durable);
    // the assistant entry keeps its live text; the unmatched saved turn is still shown (prepended)
    expect(source.entries.map((e) => [e.rawText, e.source])).toEqual([
      ["orphaned", "record"],
      ["reply with no saved user turn", "live"],
    ]);
  });

  it("an empty durable record is not claimed as backing", () => {
    expect(buildTranscriptEntries([msg("user", "hi")], []).durableBacked).toBe(false);
    expect(buildTranscriptEntries([msg("user", "hi")], undefined).durableBacked).toBe(false);
  });
});

describe("pagerLines — display lines, raw vs formatted", () => {
  const entries = buildTranscriptEntries(
    [msg("assistant", "# Title\n```js\nconst x = 1;\n```\n- item\n> quote\nplain")],
    undefined,
  ).entries;

  it("numbers entry headers and separates entries with a blank line", () => {
    const two = buildTranscriptEntries(
      [msg("user", "q"), msg("assistant", "a")],
      undefined,
    ).entries;
    const lines = pagerLines(two, false);
    expect(lines[0]!.kind).toBe("header");
    expect(lines[0]!.text).toContain("1 · user");
    expect(lines.some((l) => l.kind === "blank" && l.entryN === undefined)).toBe(true);
    expect(lines.filter((l) => l.kind === "header")).toHaveLength(2);
  });

  it("formatted mode classifies headings, fenced code, bullets and quotes", () => {
    const lines = pagerLines(entries, false);
    const kinds = new Map(lines.map((l) => [l.text, l.kind]));
    expect(kinds.get("# Title")).toBe("heading");
    expect(kinds.get("const x = 1;")).toBe("code");
    expect(kinds.get("```js")).toBe("code");
    expect(kinds.get("- item")).toBe("bullet");
    expect(kinds.get("> quote")).toBe("quote");
    expect(kinds.get("plain")).toBe("body");
  });

  it("raw mode renders every body line verbatim and unclassified", () => {
    const lines = pagerLines(entries, true);
    for (const line of lines) {
      if (line.kind !== "header" && line.kind !== "blank") {
        expect(line.kind).toBe("body");
      }
    }
    expect(lines.map((l) => l.text)).toContain("# Title");
    expect(lines.map((l) => l.text)).toContain("const x = 1;");
  });

  it("pretty-prints JSON-lines tool output by default while `/raw` keeps the source", () => {
    const raw = Array.from({ length: 50 }, (_, index) => JSON.stringify({ index, ok: true })).join(
      "\n",
    );
    const entry: TranscriptEntry = {
      n: 1,
      role: "tool",
      title: "tool ✓ Shell",
      rawText: raw,
      source: "live",
    };

    const formatted = pagerLines([entry], false)
      .map((line) => line.text)
      .join("\n");
    expect(formatted).toContain('"index": 0');
    expect(formatted).toContain('"index": 49');
    expect(formatted).not.toContain('{"index":0,"ok":true}');

    const rawLines = pagerLines([entry], true)
      .slice(1)
      .map((line) => line.text)
      .join("\n");
    expect(rawLines).toBe(raw);
  });

  it("marks record-sourced entries as saved in the header", () => {
    const src = buildTranscriptEntries([msg("user", "hi")], [msg("user", "hi")]);
    const lines = pagerLines(src.entries, false);
    expect(lines[0]!.text).toContain("· saved");
  });

  it("wraps long lines into scrollable physical rows without losing any text", () => {
    const text = "abcdefghijKLMNOPQRSTtail";
    const wrapped = wrapPagerLines([{ text, kind: "body" }], 10);
    expect(wrapped.map((line) => line.text).join("")).toBe(text);
    expect(wrapped.every((line) => line.text.length <= 10)).toBe(true);
  });

  it("slices no-wrap lines by terminal cells for horizontal scrolling", () => {
    expect(pagerLineSlice("0123456789tail", 10, 4)).toBe("tail");
  });
});

describe("search + scroll helpers", () => {
  const lines = pagerLines(
    buildTranscriptEntries([msg("assistant", "alpha\nbeta\nGAMMA\nbeta again")], undefined).entries,
    true,
  );

  it("searchMatches is case-insensitive and ordered", () => {
    expect(searchMatches(lines, "beta")).toHaveLength(2);
    expect(searchMatches(lines, "gamma")).toHaveLength(1);
    expect(searchMatches(lines, "")).toEqual([]);
    expect(searchMatches(lines, "   ")).toEqual([]);
  });

  it("stepMatch wraps in both directions", () => {
    const matches = [3, 7, 12];
    expect(stepMatch(matches, undefined, 1)).toBe(0);
    expect(stepMatch(matches, 2, 1)).toBe(0); // wrap forward
    expect(stepMatch(matches, 0, -1)).toBe(2); // wrap backward
    expect(stepMatch([], undefined, 1)).toBeUndefined();
  });

  it("firstMatchAtOrAfter finds the next match, wrapping to the first", () => {
    const matches = [3, 7, 12];
    expect(firstMatchAtOrAfter(matches, 0)).toBe(0);
    expect(firstMatchAtOrAfter(matches, 8)).toBe(2);
    expect(firstMatchAtOrAfter(matches, 20)).toBe(0);
    expect(firstMatchAtOrAfter([], 0)).toBeUndefined();
  });

  it("clampTop and centerOn stay in bounds", () => {
    expect(clampTop(-5, 100, 10)).toBe(0);
    expect(clampTop(500, 100, 10)).toBe(90);
    expect(clampTop(5, 3, 10)).toBe(0); // fewer lines than the viewport
    expect(centerOn(50, 100, 10)).toBe(45);
    expect(centerOn(0, 100, 10)).toBe(0);
    expect(centerOn(99, 100, 10)).toBe(90);
  });
});

describe("parsePagerCommand — /copy [n] + /raw", () => {
  it("parses /copy variants", () => {
    expect(parsePagerCommand("/copy")).toEqual({ kind: "copy" });
    expect(parsePagerCommand("/copy 3")).toEqual({ kind: "copy", ordinal: 3 });
    expect(parsePagerCommand("  /COPY 12 ")).toEqual({ kind: "copy", ordinal: 12 });
    expect(parsePagerCommand("/copy 0")).toEqual({ kind: "copy-invalid", args: "0" });
    expect(parsePagerCommand("/copy abc")).toEqual({ kind: "copy-invalid", args: "abc" });
    expect(parsePagerCommand("/copy 2 3")).toEqual({ kind: "copy-invalid", args: "2 3" });
  });

  it("accepts the documented /copy --json flag (f0003 flow-copy-share)", () => {
    // `/copy --json` and `/copy 2 --json` are the backend's documented examples; the TUI intercept
    // used to answer them with a usage error.
    expect(parsePagerCommand("/copy --json")).toEqual({ kind: "copy", json: true });
    expect(parsePagerCommand("/copy 2 --json")).toEqual({ kind: "copy", ordinal: 2, json: true });
    expect(parsePagerCommand("/copy --json 2")).toEqual({ kind: "copy", ordinal: 2, json: true });
    expect(parsePagerCommand("/copy --json abc")).toEqual({
      kind: "copy-invalid",
      args: "--json abc",
    });
  });

  it("parses /raw variants", () => {
    expect(parsePagerCommand("/raw")).toEqual({ kind: "raw", mode: "toggle" });
    expect(parsePagerCommand("/raw on")).toEqual({ kind: "raw", mode: "on" });
    expect(parsePagerCommand("/raw OFF")).toEqual({ kind: "raw", mode: "off" });
    expect(parsePagerCommand("/raw status")).toEqual({ kind: "raw", mode: "status" });
    expect(parsePagerCommand("/raw on --json")).toEqual({ kind: "raw", mode: "on", json: true });
  });

  it("/raw --json only reports, and an unknown /raw argument is refused (f0009 flow-mz-operator-steering)", () => {
    // Any argument other than on|off used to TOGGLE raw mode — `/raw --json` turned it on.
    expect(parsePagerCommand("/raw --json")).toEqual({ kind: "raw", mode: "status", json: true });
    expect(parsePagerCommand("/raw maybe")).toEqual({ kind: "raw-invalid", args: "maybe" });
    expect(parsePagerCommand("/raw on off")).toEqual({ kind: "raw-invalid", args: "on off" });
    expect(parsePagerCommand("/raw --verbose")).toEqual({ kind: "raw-invalid", args: "--verbose" });
  });

  it("renders /raw and /copy JSON receipts that describe the pager state, never a flip", () => {
    expect(JSON.parse(rawModeJson(false, false))).toEqual({
      raw: { on: false, changed: false, surface: "transcript-pager", command: "/raw --json" },
    });
    expect(JSON.parse(rawModeJson(true, true))).toMatchObject({ raw: { on: true, changed: true } });
    expect(rawModeStatusLine(false)).toContain("raw mode is off");
    expect(rawModeStatusLine(false)).not.toMatch(
      /raw\s+mode\s+(ON|off)\s+—\s+the\s+transcript\s+pager/,
    );
    const entry: TranscriptEntry = {
      n: 4,
      role: "assistant",
      title: "assistant",
      rawText: "hello",
      source: "record",
    };
    expect(JSON.parse(copyReceiptJson({ ok: true, entry }, "clipboard", 4))).toEqual({
      copy: {
        protocol: "omega-chat-copy/v0",
        command: "/copy 4 --json",
        ok: true,
        status: "copied",
        target: "transcript_entry",
        entry: 4,
        role: "assistant",
        chars: 5,
        delivery: "clipboard",
        copiedToClipboard: true,
        fallbackReady: false,
        modelTurn: false,
      },
    });
    expect(JSON.parse(copyReceiptJson({ ok: true, entry }, "osc52", undefined))).toMatchObject({
      copy: {
        command: "/copy --json",
        target: "assistant_reply",
        ok: true,
        delivery: "osc52",
        copiedToClipboard: false,
      },
    });
    expect(JSON.parse(copyReceiptJson({ ok: true, entry }, "none", undefined))).toMatchObject({
      copy: {
        ok: false,
        status: "failed",
        reason: "clipboard_unavailable",
        copiedToClipboard: false,
      },
    });
    expect(
      JSON.parse(
        copyReceiptJson({ ok: false, reason: "nothing to copy yet" }, undefined, undefined),
      ),
    ).toMatchObject({
      copy: {
        ok: false,
        status: "empty",
        reason: "nothing to copy yet",
        copiedToClipboard: false,
        modelTurn: false,
      },
    });
  });

  it("leaves every other line to the normal router", () => {
    expect(parsePagerCommand("/copyx")).toBeUndefined();
    expect(parsePagerCommand("/copy-context")).toBeUndefined();
    expect(parsePagerCommand("copy this for me")).toBeUndefined();
    expect(parsePagerCommand("/help")).toBeUndefined();
  });
});

describe("parsePagerCommand — /config raw=on|off is /raw on|off (OT-FIX-TUI-2)", () => {
  it("reads one raw= assignment with an on/off word as the /raw switch", () => {
    expect(parsePagerCommand("/config raw=on")).toEqual({ kind: "raw", mode: "on" });
    expect(parsePagerCommand("/settings raw=off")).toEqual({ kind: "raw", mode: "off" });
    expect(parsePagerCommand("/config RAW=true --json")).toEqual({
      kind: "raw",
      mode: "on",
      json: true,
    });
  });
  it("leaves every other /config line to the slash router", () => {
    expect(parsePagerCommand("/config raw=maybe")).toBeUndefined();
    expect(parsePagerCommand("/config raw=on theme=dark")).toBeUndefined();
    expect(parsePagerCommand("/config theme=dark")).toBeUndefined();
    expect(parsePagerCommand("/config")).toBeUndefined();
  });
});

describe("resolveCopyTarget", () => {
  const entries = buildTranscriptEntries(
    [
      msg("user", "question"),
      msg("assistant", "first answer"),
      msg("tool", "", { name: "bash", state: "ok", output: "tool out" }),
      msg("assistant", "final answer"),
      msg("system", "receipt line"),
    ],
    undefined,
  ).entries;

  it("bare /copy takes the newest non-empty assistant reply (skipping trailing cards)", () => {
    const target = resolveCopyTarget(entries);
    expect(target.ok).toBe(true);
    expect(target.ok && target.entry.rawText).toBe("final answer");
  });

  it("/copy <n> takes exactly that pager entry — tool output included", () => {
    const target = resolveCopyTarget(entries, 3);
    expect(target.ok && target.entry.rawText).toBe("tool out");
  });

  it("out-of-range n fails with the real range", () => {
    const target = resolveCopyTarget(entries, 9);
    expect(target.ok).toBe(false);
    expect(!target.ok && target.reason).toContain("entries run 1–5");
  });

  it("an empty transcript and an empty entry both fail honestly", () => {
    expect(resolveCopyTarget([])).toEqual({
      ok: false,
      reason: "nothing to copy yet — no assistant reply in this transcript",
    });
    const empty = resolveCopyTarget(
      buildTranscriptEntries([msg("tool", "", { name: "x", state: "ok" })], undefined).entries,
      1,
    );
    expect(empty.ok).toBe(false);
    expect(!empty.ok && empty.reason).toContain("empty");
  });
});

describe("copy delivery — OSC-52, bridges, TRUE receipts", () => {
  it("osc52Sequence encodes the text and respects the size cap", () => {
    const seqText = osc52Sequence("hello");
    expect(seqText).toBe(`\u001b]52;c;${Buffer.from("hello", "utf8").toString("base64")}\u0007`);
    expect(osc52Sequence("x".repeat(OSC52_MAX_TEXT_BYTES))).toBeDefined();
    expect(osc52Sequence("x".repeat(OSC52_MAX_TEXT_BYTES + 1))).toBeUndefined();
  });

  it("clipboardWriteCommands per platform", () => {
    expect(clipboardWriteCommands("darwin")).toEqual([{ cmd: "pbcopy", args: [] }]);
    expect(clipboardWriteCommands("win32")).toEqual([{ cmd: "clip", args: [] }]);
    expect(clipboardWriteCommands("linux").map((c) => c.cmd)).toEqual(["wl-copy", "xclip", "xsel"]);
  });

  it("wraps OSC-52 for tmux and honors a configured payload cap", () => {
    const plain = osc52Sequence("hello");
    const tmux = osc52Sequence("hello", { env: { TMUX: "/tmp/tmux" } });
    expect(tmux).toBe(`\u001bPtmux;\u001b${plain}\u001b\\`);
    expect(osc52Sequence("hello", { env: { OMEGA_OSC52_MAX_TEXT_BYTES: "4" } })).toBeUndefined();
  });

  it("receipts claim exactly what landed", () => {
    const entry: TranscriptEntry = {
      n: 4,
      role: "assistant",
      title: "assistant",
      rawText: "abc",
      source: "record",
    };
    expect(copyReceiptLine(entry, "clipboard")).toContain("✓ copied entry 4");
    expect(copyReceiptLine(entry, "clipboard")).toContain("to the clipboard");
    expect(copyReceiptLine(entry, "clipboard")).toContain("exact saved source");
    const liveEntry: TranscriptEntry = { ...entry, source: "live" };
    expect(copyReceiptLine(liveEntry, "clipboard")).not.toContain("exact saved source");
    const osc = copyReceiptLine(entry, "osc52");
    expect(osc).toContain("OSC-52");
    expect(osc).not.toContain("✓ copied"); // never claims the clipboard landed
    const none = copyReceiptLine(entry, "none");
    expect(none).toContain("couldn't copy");
  });

  it("rawModeReceipt names the surface it changes", () => {
    expect(rawModeReceipt(true)).toContain("raw mode ON");
    expect(rawModeReceipt(true)).toContain("Ctrl-T");
    expect(rawModeReceipt(false)).toContain("raw mode off");
  });
});

describe("pager chrome copy", () => {
  it("header claims the record only when the record contributed", () => {
    const backed = buildTranscriptEntries([msg("user", "hi")], [msg("user", "hi")]);
    expect(pagerHeaderLine(backed, false)).toContain("from the saved session record");
    const liveOnly = buildTranscriptEntries([msg("user", "hi")], undefined);
    expect(pagerHeaderLine(liveOnly, false)).toContain("nothing in the saved record yet");
    expect(pagerHeaderLine(liveOnly, true)).toContain("· RAW");
    expect(pagerHeaderLine(liveOnly, false)).not.toContain("RAW");
  });

  it("position line + footer", () => {
    expect(pagerPositionLine(0, 10, 100)).toBe("lines 1–10 of 100");
    expect(pagerPositionLine(95, 10, 100)).toBe("lines 96–100 of 100");
    expect(pagerPositionLine(0, 10, 0)).toBe("empty");
    expect(pagerFooterHint()).toContain("/copy <n>");
    expect(pagerFooterHint()).toContain("/ search");
  });
});

describe("sideBySideRows", () => {
  it("keeps context aligned and pairs removed/added lines", () => {
    const lines = pagerLines(
      [
        {
          n: 1,
          role: "assistant",
          title: "assistant",
          source: "live",
          rawText: ["@@ -1,4 +1,4 @@", " keep", "-old", "+new", " tail"].join("\n"),
        },
      ],
      true,
    );
    const rows = sideBySideRows(lines);
    expect(rows.map((row) => [row.left, row.right])).toContainEqual(["old", "new"]);
    expect(rows.map((row) => [row.left, row.right])).toContainEqual(["keep", "keep"]);
    expect(rows.map((row) => [row.left, row.right])).toContainEqual(["tail", "tail"]);
  });

  it("returns no split rows for ordinary transcript text", () => {
    expect(
      sideBySideRows(
        pagerLines(
          [{ n: 1, role: "assistant", title: "assistant", source: "live", rawText: "hello" }],
          true,
        ),
      ),
    ).toEqual([]);
  });
});

describe("DX8-CORE-05 group inspection", () => {
  it("includes each member body in the pager and numbered copy target", () => {
    const group: TuiMessage = {
      id: "group-full",
      role: "tool",
      text: "",
      toolGroup: ["ALPHA", "BETA", "GAMMA"].map((id) => ({
        name: "file_read",
        state: "ok",
        detail: `${id}.txt`,
        summary: "1 line",
        output: `BODY_${id}`,
      })),
    };
    const { entries } = buildTranscriptEntries([group], undefined);
    expect(entries).toHaveLength(1);
    for (const id of ["ALPHA", "BETA", "GAMMA"])
      expect.soft(entries[0]!.rawText).toContain(`BODY_${id}`);
    const copy = resolveCopyTarget(entries, 1);
    expect(copy.ok && copy.entry.rawText).toBe(entries[0]!.rawText);
  });
});

describe("DX8-CORE-04 pager source", () => {
  it.each(["plain", "object", "envelope"])(
    "retains the %s tail through preview and numbered copy",
    (shape) => {
      const text = "body line\n".repeat(600) + "TAIL_DX8_COPY";
      const receipt = { exitCode: 0, timedOut: false, stdout: text, stderr: "" };
      const content =
        shape === "plain" ? text : shape === "object" ? receipt : JSON.stringify(receipt);
      const preview = previewToolResult({
        name: "shell",
        callId: "long",
        ok: true,
        content,
      } as unknown as ToolResult);
      const { entries } = buildTranscriptEntries(
        [msg("tool", "", { name: "shell", state: "ok", ...preview })],
        undefined,
      );
      const copy = resolveCopyTarget(entries, 1);
      expect(copy.ok && copy.entry.rawText).toContain("TAIL_DX8_COPY");
    },
  );
});
