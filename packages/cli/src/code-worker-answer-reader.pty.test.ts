/**
 * The shared answer reader's approval cards in a real pseudo-terminal: what was sent before a card could be read, in one
 * block of lines, or as a paste the terminal marks, never answers it. The driver asks two cards on the built reader and answers the second by typing.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const READER = path.resolve(here, "../dist/code-worker-answer-reader.js");
const DRIVER = path.resolve(here, "../scripts/tui-e2e/answer_card_pty.py");
const invalid = { line: "", ending: "answer" };
const typed = { line: "typed", ending: "answer" };

describe("approval cards on the shared answer reader (real PTY)", { timeout: 90_000 }, () => {
  it.each([
    ["a 12 KB paste of answer lines", "paste-answers", invalid],
    ["a 22 KB paste of text", "paste-text", invalid],
    ["a two-line paste with CRLF line ends", "paste-crlf", invalid],
    [
      "an answer sent before the card's first byte",
      "before-first-byte",
      { line: "d", ending: "answer" },
    ],
    ["one typed answer that ends with CRLF", "typed", { line: "o", ending: "answer" }],
    [
      "a slow paste of answer lines in a terminal that marks pastes",
      "slow-marked-paste",
      { line: "first", ending: "answer" },
    ],
    ["a line begun before the card was ready", "begun-early", { line: "d", ending: "answer" }],
    ["a 50 KB line", "long-line", { line: "first", ending: "answer" }],
  ])("%s does not answer the next card", async (_what, scenario, first) => {
    const { stdout } = await promisify(execFile)("python3", ["-I", DRIVER, READER, scenario], {
      timeout: 80_000,
    });
    expect(JSON.parse(stdout)).toEqual({ answers: [first, typed], typed: true, marks: "off" });
  });
  it("a process that is terminated at a card leaves the terminal as it was", async () => {
    const { stdout } = await promisify(execFile)("python3", ["-I", DRIVER, READER, "sigterm"], {
      timeout: 80_000,
    });
    expect(JSON.parse(stdout)).toEqual({ marks: "off", signal: 15, "line mode": true });
  });
});
