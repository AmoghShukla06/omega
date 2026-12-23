import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { liveSessionsDir } from "./live-sessions.js";
import { mergeTranscript, type TranscriptSync } from "./transcript-merge.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  savedTexts,
  savedTranscripts,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

afterEach(cleanSessionSaveFixtures);

const synced = (rows: readonly string[]): TranscriptSync => ({
  mine: rows,
  at: rows.map((_, index) => index),
  disk: rows,
});
/** Rows starting with "u" are questions. */
const merge = (sync: TranscriptSync, disk: readonly string[], mine: readonly string[]) => {
  const merged = mergeTranscript(sync, disk, mine, (index) => disk[index]!.startsWith("u"));
  const rows = merged.rows.map((row) => ("disk" in row ? disk[row.disk]! : mine[row.mine]!));
  expect(merged.at.map((index) => (index === undefined ? undefined : rows[index]))).toEqual(
    mine.map((row, index) => (merged.at[index] === undefined ? undefined : row)),
  );
  return { ...merged, rows };
};

describe("mergeTranscript", () => {
  it("writes this window's rows as they are when nobody else saved", () => {
    expect(merge(synced(["u1", "a1"]), ["u1", "a1"], ["u1", "a1", "u2"]).rows).toEqual([
      "u1",
      "a1",
      "u2",
    ]);
    expect(
      merge(synced(["u1", "a1", "u2", "a2"]), ["u1", "a1", "u2", "a2"], ["u1", "a1"]).rows,
    ).toEqual(["u1", "a1"]);
    expect(
      merge(synced(["u1", "a1", "u2", "a2"]), ["u1", "a1", "u2", "a2"], ["usummary", "u2", "a2"])
        .rows,
    ).toEqual(["usummary", "u2", "a2"]);
    expect(merge(synced(["u1", "a1"]), ["u1", "a1"], []).rows).toEqual([]);
  });

  it("keeps the other window's rows and each question beside its answer", () => {
    const sync = synced(["u1", "a1", "uA"]);
    expect(merge(sync, ["u1", "a1", "uA", "uB"], ["u1", "a1", "uA", "aA"]).rows).toEqual([
      "u1",
      "a1",
      "uA",
      "aA",
      "uB",
    ]);
    expect(merge(sync, ["u1", "a1", "uA", "uB", "aB"], ["u1", "a1", "uA", "aA"])).toMatchObject({
      foreign: [3, 4],
      rewrittenElsewhere: false,
    });
    expect(merge(synced(["u1", "a1"]), ["u1", "a1", "uB", "aB"], ["u1", "a1", "uA"]).rows).toEqual([
      "u1",
      "a1",
      "uB",
      "aB",
      "uA",
    ]);
  });

  it("a rewind or a summary here leaves the other window's turn", () => {
    expect(
      merge(synced(["u1", "a1", "u2", "a2"]), ["u1", "a1", "u2", "a2", "uB", "aB"], ["u1", "a1"])
        .rows,
    ).toEqual(["u1", "a1", "uB", "aB"]);
    expect(
      merge(
        synced(["u1", "a1", "u2", "a2"]),
        ["u1", "a1", "u2", "a2", "uB", "aB"],
        ["usummary", "u2", "a2"],
      ).rows,
    ).toEqual(["usummary", "u2", "a2", "uB", "aB"]);
  });

  it("a summary in the other window is not undone by a new turn here", () => {
    expect(
      merge(
        synced(["u1", "a1", "u2", "a2"]),
        ["usummary", "u2", "a2"],
        ["u1", "a1", "u2", "a2", "u3"],
      ),
    ).toMatchObject({ rows: ["usummary", "u2", "a2", "u3"], rewrittenElsewhere: true });
    expect(merge(synced(["u1", "a1"]), [], ["u1", "a1", "u2"]).rows).toEqual(["u2"]);
  });
});

describe("one session open in two windows", () => {
  const echo = () =>
    new ScriptedModel(
      (request) =>
        `reply to ${String(request.messages.filter((message) => message.role === "user").at(-1)?.content)}`,
    );

  it("keeps every turn of both, in the full-screen chat", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const first = await openWindow(workspace, echo(), ["--session", "shared"]);
    const second = await openWindow(workspace, echo(), ["--session", "shared"]);
    await first.ask("first-1");
    await second.ask("second-1");
    await first.ask("first-2");
    await second.ask("second-2");
    await first.controller.shutdown?.();
    await second.controller.shutdown?.();
    const texts = savedTexts(workspace, "shared");
    expect(texts.filter((_, index) => index % 2 === 0)).toEqual([
      "seed",
      "first-1",
      "second-1",
      "first-2",
      "second-2",
    ]);
    expect(texts).toHaveLength(10);
    expect(printed(second.seen)).toContain("Another window is also saving to this session.");
    expect(printed(first.seen).split("Another window is also saving")).toHaveLength(2);
    const reopened = await runLineChat(workspace, echo(), ["/exit"], ["--session", "shared"]);
    expect(reopened.out).toContain("5 turns restored");
  });

  it("keeps turns that overlap, and each question beside its answer", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    await Promise.all([
      runLineChat(workspace, echo(), ["one", "two", "/exit"], ["--session", "shared"]),
      runLineChat(workspace, echo(), ["three", "four", "/exit"], ["--session", "shared"]),
    ]);
    const texts = savedTexts(workspace, "shared");
    expect(texts.filter((_, index) => index % 2 === 0).sort()).toEqual([
      "four",
      "one",
      "seed",
      "three",
      "two",
    ]);
    for (let index = 0; index < texts.length; index += 2)
      expect(texts[index + 1]).toContain(texts[index]!);
  });

  it("a masked value in a saved message does not repeat the message", async () => {
    const workspace = sessionWorkspace();
    const key = `sk-${"a1B2c3D4".repeat(5)}`;
    await runLineChat(
      workspace,
      new ScriptedModel(() => "ok"),
      [`my key is ${key}`, "next", "/exit"],
      ["--session", "shared"],
    );
    const texts = savedTexts(workspace, "shared");
    expect(texts).toHaveLength(4);
    expect(texts[0]).not.toContain(key);
  });

  it("/delete confirm still empties the record", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(
      workspace,
      echo(),
      ["seed", "/delete confirm", "/exit"],
      ["--session", "shared"],
    );
    expect(savedTranscripts(workspace)[0]!.rows).toEqual([]);
  });

  it("says at the start that another running chat has the session open", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(workspace, echo(), ["seed", "/exit"], ["--session", "shared"]);
    const dir = liveSessionsDir();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${process.ppid}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        protocol: "omega-live-session/v1",
        pid: process.ppid,
        sessionId: "shared",
        workspace,
        surface: "line",
        startedAt: "",
        updatedAt: "",
        state: "idle",
      }),
    );
    chmodSync(file, 0o600);
    const line = await runLineChat(workspace, echo(), ["/exit"], ["--session", "shared"]);
    expect(line.out).toContain(
      `This session is also open in another window (process ${process.ppid}).`,
    );
    // The checkout warning names that window only to a chat that does not open its session.
    expect(line.out).not.toContain("already running in this checkout");
    const beside = await runLineChat(workspace, echo(), ["/exit"], ["--session", "own"]);
    expect(beside.out).toContain(
      `another Omega chat session is already running in this checkout (PID ${process.ppid})`,
    );
    const window = await openWindow(workspace, echo(), ["--session", "shared"]);
    expect(printed(window.seen)).toContain(
      `This session is also open in another window (process ${process.ppid}).`,
    );
    const other = await runLineChat(workspace, echo(), ["/resume shared", "/exit"]);
    expect(other.out).toContain(
      `This session is also open in another window (process ${process.ppid}).`,
    );
  });
});
