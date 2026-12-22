import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { commandOutputShellPage, fitCommandOutputBytes, viewCommandOutput } from "./command-output-view.js";

/**
 * The text arithmetic behind an over-budget command output: where the head and tail are cut, how the omitted lines
 * are numbered, what a saved copy holds, and the `sed` page that continues. The pages are run with real bash.
 */

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Runs `command` with bash in a folder holding `text` as `out.txt`, and returns what it printed. */
function runPage(text: string, command: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-page-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "out.txt"), text);
  return execFileSync("bash", ["-c", command], { cwd: dir, encoding: "utf8" });
}

describe("viewCommandOutput: head and tail, numbered as file_read numbers lines", () => {
  it("leaves an output within budget whole, and one only a notice's length over it", () => {
    expect(viewCommandOutput("a".repeat(1_000), 1_000)).toBeUndefined();
    expect(viewCommandOutput("a\n".repeat(700), 1_000)).toBeUndefined();
  });

  it("cuts at line boundaries, 60% head and 40% tail, and names the omitted lines", () => {
    const lines = Array.from({ length: 200 }, (_, index) => `line ${String(index + 1).padStart(3, "0")} ${"x".repeat(40)}`);
    const text = `${lines.join("\n")}\n`;
    const view = viewCommandOutput(text, 2_000)!;
    expect(view.head).toBe(`${lines.slice(0, 24).join("\n")}\n`);
    expect(view.tail).toBe(`${lines.slice(184).join("\n")}\n`);
    expect(view).toMatchObject({ firstOmittedLine: 25, lastOmittedLine: 184, totalLines: 200, omittedChars: 8_000 });
    expect(view.head.length + view.tail.length).toBeLessThanOrEqual(2_000);
  });

  it("cuts inside a line when that line alone is longer than its share", () => {
    const view = viewCommandOutput("x".repeat(300_000), 1_000)!;
    expect(view).toMatchObject({ head: "x".repeat(600), tail: "x".repeat(400), firstOmittedLine: 1, lastOmittedLine: 1, totalLines: 1 });
    expect(view.omittedChars).toBe(299_000);
  });

  it("does not shrink the head to a short first line in front of a long one (curl -i: headers, then a JSON line)", () => {
    const text = `HTTP/1.1 200 OK\n${"y".repeat(100_000)}\n`;
    const view = viewCommandOutput(text, 1_000)!;
    expect(view.head).toBe(`HTTP/1.1 200 OK\n${"y".repeat(600 - 16)}`);
    expect(view.tail).toBe(`${"y".repeat(399)}\n`);
    expect(view).toMatchObject({ firstOmittedLine: 2, lastOmittedLine: 2, totalLines: 2 });
  });
});

describe("fitCommandOutputBytes: the saved copy's prefix", () => {
  it("returns the text when it fits, else ends at the last line boundary inside the cap", () => {
    expect(fitCommandOutputBytes("ab\ncd\n", 6)).toBe("ab\ncd\n");
    expect(fitCommandOutputBytes("ab\ncd\nef\n", 7)).toBe("ab\ncd\n");
  });

  it("never splits a multi-byte character when no line ends inside the cap", () => {
    expect(fitCommandOutputBytes("é".repeat(10), 5)).toBe("éé");
    expect(fitCommandOutputBytes("😀".repeat(4), 6)).toBe("😀");
  });
});

describe("commandOutputShellPage: the sed page from the first character not shown", () => {
  it("prints whole lines from the first one omitted, no more than a page", () => {
    const lines = Array.from({ length: 2_000 }, (_, index) => `row ${String(index + 1).padStart(5, "0")} ${"z".repeat(30)}`);
    const text = `${lines.join("\n")}\n`;
    const view = viewCommandOutput(text, 5_000)!;
    const command = commandOutputShellPage(text, view, "out.txt", 5_000);
    const printed = runPage(text, command);
    expect(command).toMatch(/^sed -n '\d+,\d+p' out\.txt$/u);
    expect(printed.startsWith(`${lines[view.firstOmittedLine - 1]}\n`)).toBe(true);
    expect(text.slice(view.omittedStart).startsWith(printed)).toBe(true);
    expect(printed.length).toBeLessThanOrEqual(5_000);
    expect(printed.length).toBeGreaterThan(5_000 - 41);
  });

  it("pages inside the line with cut when the head ended mid-line", () => {
    const text = `${"x".repeat(1_000)}${"w".repeat(299_000)}`;
    const view = viewCommandOutput(text, 1_000)!;
    const command = commandOutputShellPage(text, view, "out.txt", 1_000);
    expect(command).toBe("sed -n '1p' out.txt | cut -c 601-1600");
    expect(runPage(text, command)).toBe(`${text.slice(600, 1_600)}\n`);
  });

  it("quotes a path the shell would split", () => {
    const view = viewCommandOutput("x".repeat(3_000), 1_000)!;
    expect(commandOutputShellPage("x".repeat(3_000), view, "my out.txt", 1_000)).toBe("sed -n '1p' 'my out.txt' | cut -c 601-1600");
  });
});
