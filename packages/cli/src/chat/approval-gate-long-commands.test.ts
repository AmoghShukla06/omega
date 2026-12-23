import { describe, expect, it, vi } from "vitest";

import {
  looksOpaqueOrEgressCapable,
  looksUnclassifiedDestructive,
  looksUntrustedArtifactExecution,
  terminalCommandEscalation,
} from "./approval-gate.js";

// The tests compare how the time grows; the limit only leaves room for a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const LENGTH = 20_000;

/** In step with the text, four times the text takes 4 times as long; with its square, 16 times. */
function growsWithTheText(read: (text: string) => unknown, unit: string): void {
  const best = (length: number): number => {
    const text = unit.repeat(Math.ceil(length / unit.length));
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run += 1) {
      const start = performance.now();
      read(text);
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  };
  let seen = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const short = best(LENGTH);
    const long = best(LENGTH * 4);
    if (long <= Math.max(8 * short, 25)) return;
    seen += ` ${short.toFixed(1)} -> ${long.toFixed(1)} ms;`;
  }
  expect.fail(`the time grew faster than the command:${seen}`);
}

describe("the chat's checks of a very long command", () => {
  it.each(["find ", "dd ", "truncate ", "git clean "])(
    "it is checked for mass deletes at the pace of its length, case %#",
    (unit) => {
      growsWithTheText((command) => terminalCommandEscalation(command), unit);
    },
  );

  it.each([
    "php ",
    "ssh ",
    "git -c ",
    "sqlite3 ",
    "awk ",
    "sed ",
    "npm ",
    "env ",
    "sudo ",
    "exec ",
    "xargs ",
  ])("it is checked for code and network use at the same pace, case %#", (unit) => {
    growsWithTheText((command) => terminalCommandEscalation(command), unit);
  });

  it("it is checked for downloaded files at the same pace", () => {
    growsWithTheText(
      (command) => terminalCommandEscalation(`ls ".omega-artifacts" ${command}`),
      ";",
    );
  });
});

describe("what the chat's checks find", () => {
  it.each([
    "find . -name x -delete",
    "find a; find b -exec rm {} +",
    "dd if=a of=b",
    "truncate -s 0 f",
    "git clean -xfd",
  ])("%j deletes", (command) => {
    expect(looksUnclassifiedDestructive(command)).toBe(true);
  });

  it.each([
    "python3.11 -Ic x",
    "python2 -m http.server",
    "perl -nE x",
    "php -r x",
    "rsync a h:b",
    "rsync h rsync:b",
    "ssh a@b",
    "git -C git push",
    "git -c a=b -C c fetch",
    "git -c core.pager=x log",
    "sqlite3 f .shell",
    "gawk '{ print | \"x\" }' f",
    "sed -e 3,4w f",
    "ruby3.2.1 <<EOF",
    "npm --x exec y",
  ])("%j runs code or reaches the network", (command) => {
    expect(looksOpaqueOrEgressCapable(command)).toBe(true);
  });

  it.each(["ls; .omega-artifacts/web/x", "true && ./a/.omega-artifacts/x"])(
    "%j runs a downloaded file",
    (command) => {
      expect(looksUntrustedArtifactExecution(command)).toBe(true);
    },
  );

  it.each(["ls -la", "git status", "node server.js", "python3 test.py", "npm run exec-tests"])(
    "%j is none of these",
    (command) => {
      expect(looksUnclassifiedDestructive(command)).toBe(false);
      expect(looksOpaqueOrEgressCapable(command)).toBe(false);
      expect(looksUntrustedArtifactExecution(command)).toBe(false);
    },
  );
});
