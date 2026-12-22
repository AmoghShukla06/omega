/**
 * Redirects found the way bash finds them: glued to a word, a closing quote or a parenthesis, never inside quotes, with
 * the whole target word. Each case names what bash really opens; the proof of "writes nothing" must agree with it.
 */
import { describe, expect, it } from "vitest";
import { shellLineWritesNothing } from "./baseline-bash-permission-guard.js";
import { shellCommandWriteTargets, shellWriteEffectsAreKnown } from "./shell-file-writes.js";
import { shellLineRedirects } from "./shell-redirects.js";

describe("write targets of a shell line, however the redirect is glued", () => {
  const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['echo "1">hello.txt', ["hello.txt"]],
    ["echo '1'>>notes.md", ["notes.md"]],
    ['tee "1">out.txt', ["out.txt", "1"]],
    ["echo hi>out.txt", ["out.txt"]],
    ["(echo hi)>out.txt", ["out.txt"]],
    ["{ echo hi; }>out.txt", ["out.txt"]],
    ["cat <>out.txt", ["out.txt"]],
    ["echo hi >&out.txt", ["out.txt"]],
    ["echo hi &>>out.txt", ["out.txt"]],
    ['echo hi >"a"b', ["ab"]],
    ["echo hi > 'my file.txt'", ["my file.txt"]],
    ["echo x>a.txt; echo y>b.txt", ["a.txt", "b.txt"]],
    ["echo $(echo hi>inner.txt)", ["inner.txt"]],
    ['echo "$(printf \'"\')" >out.txt', ["out.txt"]],
    ["echo $'\\''>out.txt", ["out.txt"]],
    ["echo one # it's a note\necho two>out.txt", ["out.txt"]],
    ["cat <<EOF\nit's\nEOF\necho two>out.txt", ["out.txt"]],
    ["cat <<EOF\n$(echo hi>inner.txt)\nEOF", ["inner.txt"]],
  ];
  it.each(cases)("%s writes %j", (line, targets) => {
    // The earlier spacing-based reading may add a target too (over-reading only makes a gate ask).
    expect(shellCommandWriteTargets(line).slice(0, targets.length)).toEqual(targets);
    expect(shellLineWritesNothing(line)).toBe(false);
  });

  it("descriptor copies, standard sinks, process substitutions and quoted text open no file", () => {
    for (const line of [
      "ls 2>&1",
      "ls 2>&-",
      "ls >/dev/null 2>&1",
      "tee >(wc -l)",
      "echo 'a>b'",
      'echo "a > b" | wc',
      "cat <<'EOF'\na>b\nEOF",
    ]) {
      expect(
        shellLineRedirects(line).filter(
          ({ op, target }) => op.includes(">") && !/^(?:\d+-?|-|\/dev\/null)$/u.test(target),
        ),
        line,
      ).toEqual([]);
    }
  });

  it("a quoted digit before > is an argument, so the line's writes are not proven known", () => {
    expect(shellWriteEffectsAreKnown('echo "1">hello.txt')).toBe(false);
    expect(shellWriteEffectsAreKnown("echo '1'>>notes.md")).toBe(false);
    expect(shellWriteEffectsAreKnown('tee "1">out.txt')).toBe(false);
    // An unquoted descriptor stays provable, and its target is found.
    expect(shellWriteEffectsAreKnown("echo 1>ctrl.txt")).toBe(true);
    expect(shellCommandWriteTargets("echo 1>ctrl.txt")).toEqual(["ctrl.txt"]);
  });
});
