import { describe, expect, it } from "vitest";
import { buildFocusItems, focusMessages } from "./focus-view.js";
import { resolveTuiSlash } from "./slash.js";
import type { TuiMessage } from "./types.js";

const message = (
  id: string,
  role: TuiMessage["role"],
  text: string,
  tool?: TuiMessage["tool"],
): TuiMessage => ({
  id,
  role,
  text,
  ...(tool !== undefined ? { tool } : {}),
});

describe("focus view", () => {
  it("collapses earlier turns and keeps the latest answer, failed tools, and edited files", () => {
    const messages: TuiMessage[] = [
      message("u1", "user", "first question"),
      message("a1", "assistant", "first answer"),
      message("u2", "user", "please edit the config"),
      message("fail", "tool", "", { name: "bash", state: "failed", output: "permission denied" }),
      message("edit", "tool", "", {
        name: "edit_file",
        state: "ok",
        diffSummary: {
          files: [{ path: "config.json", state: "edited", added: 1, removed: 1 }],
          totalAdded: 1,
          totalRemoved: 1,
        },
      }),
      message("a2", "assistant", "updated config.json"),
    ];

    const items = buildFocusItems(messages);
    expect(items[0]).toMatchObject({
      kind: "collapsed",
      text: expect.stringContaining("first question"),
    });
    expect(
      items
        .filter((item) => item.kind === "message")
        .map((item) => (item.kind === "message" ? item.message.id : "")),
    ).toEqual(["u2", "fail", "a2"]);
    expect(items).toContainEqual({
      kind: "files",
      id: "focus-edited-files",
      files: ["config.json"],
    });
    expect(focusMessages(messages).map((item) => item.id)).toEqual([
      "focus-earlier-0",
      "u2",
      "fail",
      "a2",
      "focus-edited-files",
    ]);
  });

  it("does not treat slash commands as a conversation turn", () => {
    const items = buildFocusItems([
      message("u1", "user", "question"),
      message("a1", "assistant", "answer"),
      message("slash", "user", "/focus"),
    ]);
    expect(
      items
        .filter((item) => item.kind === "message")
        .map((item) => (item.kind === "message" ? item.message.id : "")),
    ).toEqual(["u1", "a1"]);
  });

  it("routes /focus as a local toggle with explicit setters", () => {
    expect(resolveTuiSlash("/focus")).toEqual({ kind: "focus", mode: "toggle" });
    expect(resolveTuiSlash("/focus on")).toEqual({ kind: "focus", mode: "on" });
    expect(resolveTuiSlash("/focus off")).toEqual({ kind: "focus", mode: "off" });
    expect(resolveTuiSlash("/focus status")).toEqual({ kind: "focus", mode: "status" });
  });
});
