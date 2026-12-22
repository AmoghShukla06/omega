import { describe, it, expect } from "vitest";
import { shellLineWritesNothing } from "./baseline-bash-permission-guard.js";

/** The rule `permissionController` uses to let a `shell` line run without a grant. One case per rule. */
describe("shellLineWritesNothing: one case per rule", () => {
  it("a simple read command of literal words writes nothing", () => {
    expect(shellLineWritesNothing("grep -n draft report.md")).toBe(true);
  });
  it("a final redirect into a standard sink, or reading a file, writes nothing", () => {
    expect(shellLineWritesNothing("ls -la 2> /dev/null")).toBe(true);
    expect(shellLineWritesNothing("cat < report.md")).toBe(true);
  });
  it("a redirect into a file writes", () => {
    expect(shellLineWritesNothing("printf 'x' > report.md")).toBe(false);
  });
  it("tee naming a file writes", () => {
    expect(shellLineWritesNothing("tee copy.md")).toBe(false);
  });
  it("a pipe, an expansion or another program cannot be proven write-free", () => {
    expect(shellLineWritesNothing("cat report.md | wc -l")).toBe(false);
    expect(shellLineWritesNothing("cat $FILE")).toBe(false);
    expect(shellLineWritesNothing("mkdir made")).toBe(false);
  });
});

describe("shellLineWritesNothing: a redirect is read the way bash reads it", () => {
  it("a redirect glued to a word or a closing quote writes", () => {
    expect(shellLineWritesNothing('echo "1">hello.txt')).toBe(false);
    expect(shellLineWritesNothing("echo '1'>>notes.md")).toBe(false);
    expect(shellLineWritesNothing("echo hi>out.txt")).toBe(false);
  });
});
