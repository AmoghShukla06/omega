import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fileTuiInputHistoryStore,
  INPUT_HISTORY_CAP,
  INPUT_HISTORY_MAX_ENTRY_BYTES,
  INPUT_HISTORY_MAX_FILE_BYTES,
  memoryTuiInputHistoryStore,
  parseInputHistoryJsonl,
  tuiInputHistoryFilePath,
} from "./input-history-store.js";

describe("tuiInputHistoryFilePath (W1-13)", () => {
  it("lives in the Omega home dir and honors OMEGA_HOME", () => {
    expect(tuiInputHistoryFilePath({ OMEGA_HOME: "/tmp/omega-hist-home" } as NodeJS.ProcessEnv)).toBe(
      path.resolve("/tmp/omega-hist-home", "chat-input-history.jsonl"),
    );
    expect(
      tuiInputHistoryFilePath({} as NodeJS.ProcessEnv).endsWith(path.join(".omega", "chat-input-history.jsonl")),
    ).toBe(true);
  });
});

describe("parseInputHistoryJsonl", () => {
  it("parses {text} lines oldest→newest", () => {
    const raw = `${JSON.stringify({ at: "2026-07-04T00:00:00Z", text: "a" })}\n${JSON.stringify({ text: "b" })}\n`;
    expect(parseInputHistoryJsonl(raw)).toEqual(["a", "b"]);
  });

  it("a corrupt line loses ONE entry, never the whole history", () => {
    expect(parseInputHistoryJsonl('{"text":"a"}\nnot json at all\n{"text":"b"}\n')).toEqual(["a", "b"]);
    expect(parseInputHistoryJsonl('{"text":42}\n{"text":"ok"}\n')).toEqual(["ok"]);
  });

  it("collapses consecutive duplicates and applies the cap (newest win)", () => {
    expect(parseInputHistoryJsonl('{"text":"x"}\n{"text":"x"}\n{"text":"y"}\n')).toEqual(["x", "y"]);
    const raw = Array.from({ length: 12 }, (_, i) => JSON.stringify({ text: `t${i}` })).join("\n");
    expect(parseInputHistoryJsonl(raw, 5)).toEqual(["t7", "t8", "t9", "t10", "t11"]);
  });

  it("finding 17 — skips entries over the per-entry byte cap (pre-cap giant pastes never reach the composer)", () => {
    const giant = "y".repeat(INPUT_HISTORY_MAX_ENTRY_BYTES + 1);
    const raw = `${JSON.stringify({ text: "small" })}\n${JSON.stringify({ text: giant })}\n${JSON.stringify({ text: "recent" })}\n`;
    expect(parseInputHistoryJsonl(raw)).toEqual(["small", "recent"]);
  });
});

describe("fileTuiInputHistoryStore", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-input-history-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const file = (): string => path.join(dir, "chat-input-history.jsonl");

  it("append → load round-trips across store instances (cross-session recall)", () => {
    const store = fileTuiInputHistoryStore(file());
    store.append("first prompt");
    store.append("/help");
    store.append("!ls -la");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["first prompt", "/help", "!ls -la"]);
    expect(store.persistent).toBe(true);
  });

  it("masks secret-shaped input and removes one selected entry across store instances", () => {
    const store = fileTuiInputHistoryStore(file());
    store.append("keep this");
    store.append("password=hunter22");
    store.append("keep that");
    expect(store.load()).toEqual(["keep this", "password=[redacted]", "keep that"]);
    expect(store.removeAt(1)).toBe(true);
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["keep this", "keep that"]);
  });

  it("removes the selected prompt by text when the session list and the file no longer line up", () => {
    const store = fileTuiInputHistoryStore(file(), 3);
    const session: string[] = [];
    const submit = (line: string): void => {
      session.push(line);
      store.append(line);
    };
    submit("x".repeat(INPUT_HISTORY_MAX_ENTRY_BYTES + 1)); // kept in the session, never in the file
    for (const line of ["one", "two", "three", "four"]) submit(line); // the file keeps the newest 3
    submit("my password is hunter2");
    submit("ok");
    const selected = session.indexOf("my password is hunter2");
    expect(store.removeLast(session[selected]!)).toBe(true);
    const saved = fileTuiInputHistoryStore(file()).load();
    expect(saved).toContain("ok");
    expect(saved.some((line) => line.includes("hunter2"))).toBe(false);
    expect(store.removeLast("never stored")).toBe(false);
  });

  it("clears atomically and a different store does not write its stale snapshot back", () => {
    const first = fileTuiInputHistoryStore(file());
    first.append("old secret");
    const second = fileTuiInputHistoryStore(file());
    expect(second.load()).toEqual(["old secret"]);
    expect(first.clear()).toBe(true);
    second.append("new prompt");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["new prompt"]);
  });

  it("supports off, count, and age retention settings", () => {
    const off = fileTuiInputHistoryStore(file(), 5, INPUT_HISTORY_MAX_ENTRY_BYTES, INPUT_HISTORY_MAX_FILE_BYTES, { retention: { mode: "off" } });
    off.append("not saved");
    expect(off.load()).toEqual([]);

    const count = fileTuiInputHistoryStore(path.join(dir, "count.jsonl"), 5, INPUT_HISTORY_MAX_ENTRY_BYTES, INPUT_HISTORY_MAX_FILE_BYTES, { retention: { mode: "count", value: 2 } });
    count.append("one"); count.append("two"); count.append("three");
    expect(count.load()).toEqual(["two", "three"]);

    let now = Date.parse("2026-07-04T00:00:00Z");
    const days = fileTuiInputHistoryStore(path.join(dir, "days.jsonl"), 5, INPUT_HISTORY_MAX_ENTRY_BYTES, INPUT_HISTORY_MAX_FILE_BYTES, {
      retention: { mode: "days", value: 1 }, now: () => now
    });
    days.append("recent");
    now += 2 * 24 * 60 * 60 * 1000;
    expect(days.load()).toEqual([]);
  });

  it("skips consecutive duplicates — including against the previous session's newest entry", () => {
    const first = fileTuiInputHistoryStore(file());
    first.append("same");
    first.append("same");
    const second = fileTuiInputHistoryStore(file()); // fresh process, no load() yet
    second.append("same");
    second.append("other");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["same", "other"]);
  });

  it("skips empty lines", () => {
    const store = fileTuiInputHistoryStore(file());
    store.append("");
    store.append("real");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["real"]);
  });

  it("creates the file owner-only", () => {
    fileTuiInputHistoryStore(file()).append("secretish");
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  it("missing file → empty history; corrupt lines are skipped on load", () => {
    expect(fileTuiInputHistoryStore(file()).load()).toEqual([]);
    writeFileSync(file(), 'garbage\n{"text":"kept"}\n');
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["kept"]);
  });

  it("compacts the file back down to the cap once it overflows the slack", () => {
    const cap = 5;
    const store = fileTuiInputHistoryStore(file(), cap);
    for (let i = 0; i < cap + 64 + 1; i += 1) {
      store.append(`entry ${i}`); // all unique — every append lands
    }
    const rawLines = readFileSync(file(), "utf8").split("\n").filter((l) => l.trim().length > 0);
    expect(rawLines.length).toBe(cap);
    expect(fileTuiInputHistoryStore(file(), cap).load()).toEqual(
      Array.from({ length: cap }, (_, i) => `entry ${64 + 1 + i}`),
    );
  });

  it("exports the advertised cap of 1000", () => {
    expect(INPUT_HISTORY_CAP).toBe(1000);
  });

  // Finding 17 — the exact scenario: a user pastes a huge log ('[pasted N lines]'), submits, and
  // App appends the EXPANDED payload. The multi-megabyte text must never persist to ~/.omega —
  // one ↑ press would dump it back into the composer, and the file would balloon unbounded.
  it("finding 17 — a >64KiB expanded paste payload is never persisted, and ↑ recall never returns it", () => {
    const store = fileTuiInputHistoryStore(file());
    const expandedPaste = "x".repeat(INPUT_HISTORY_MAX_ENTRY_BYTES + 1); // what "[pasted N lines]" expands to
    store.append("before paste");
    store.append(expandedPaste); // paste submitted while the fix skips the oversized payload
    store.append("after paste");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["before paste", "after paste"]);
    expect(statSync(file()).size).toBeLessThan(1024); // the payload never reached the disk
  });

  it("finding 17 — a rewrite bounds the whole FILE by bytes, keeping the newest entries", () => {
    // Every append record (`{"at":"<24-char ISO>","text":"eN"}\n` = 46 bytes) exceeds a 45-byte
    // budget, so every append triggers a byte-cap rewrite; compact lines (`{"text":"eN"}\n` = 14
    // bytes) then fit 3 to the budget. Deterministic: the newest 3 always survive, file ≤ 45 bytes.
    const maxFileBytes = 45;
    const store = fileTuiInputHistoryStore(file(), 5, INPUT_HISTORY_MAX_ENTRY_BYTES, maxFileBytes);
    for (let i = 0; i < 10; i += 1) {
      store.append(`e${i}`);
    }
    expect(statSync(file()).size).toBeLessThanOrEqual(maxFileBytes);
    expect(fileTuiInputHistoryStore(file(), 5, INPUT_HISTORY_MAX_ENTRY_BYTES, maxFileBytes).load()).toEqual([
      "e7",
      "e8",
      "e9",
    ]);
  });

  it("removes deleted session prompts without touching unrelated history", () => {
    const store = fileTuiInputHistoryStore(file());
    store.append("keep");
    store.append("private prompt");
    store.append("keep too");
    expect(store.remove(["private prompt"])).toBe(1);
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["keep", "keep too"]);
  });

  it("exports the byte bounds: 64 KiB per entry · 4 MiB per file", () => {
    expect(INPUT_HISTORY_MAX_ENTRY_BYTES).toBe(64 * 1024);
    expect(INPUT_HISTORY_MAX_FILE_BYTES).toBe(4 * 1024 * 1024);
  });
});

describe("memoryTuiInputHistoryStore", () => {
  it("is session-only and never claims durability", () => {
    const store = memoryTuiInputHistoryStore();
    expect(store.persistent).toBe(false);
    store.append("a");
    store.append("a");
    store.append("b");
    expect(store.load()).toEqual(["a", "b"]);
  });

  it("sanitizes its initial entries (empties out, consecutive dups collapsed, cap applied)", () => {
    const store = memoryTuiInputHistoryStore(["", "x", "x", "y", "z"], 2);
    expect(store.load()).toEqual(["y", "z"]);
  });

  it("finding 17 — skips oversized entries like the file store (same contract)", () => {
    const giant = "g".repeat(INPUT_HISTORY_MAX_ENTRY_BYTES + 1);
    const store = memoryTuiInputHistoryStore([giant, "kept"]);
    store.append(giant);
    store.append("also kept");
    expect(store.load()).toEqual(["kept", "also kept"]);
  });

  it("removes selected prompts from in-memory recall", () => {
    const store = memoryTuiInputHistoryStore(["keep", "private", "keep too"]);
    expect(store.remove(["private"])).toBe(1);
    expect(store.load()).toEqual(["keep", "keep too"]);
  });
});
