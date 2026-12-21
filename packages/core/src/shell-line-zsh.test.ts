/**
 * zsh lines the bash-shaped guard cannot vouch for. Every row in BYPASSES ran a command, read a file or
 * created one under real zsh 5.9 while the guard and the chat gate saw a harmless line (review of the
 * zsh shell support, and variants built while trying to get past this check). The live block below
 * re-proves each row against a real zsh where one is installed, so a row that stops being a bypass
 * in zsh is noticed, and a new spelling is added here rather than to a pattern list.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  zshCommandLineDivergence,
  zshLineDivergence,
  zshProgramCandidates,
} from "./shell-line-zsh.js";

/** Lines that run `touch CANARY` (or write CANARY) in zsh. */
const BYPASSES: readonly string[] = [
  // Reported at the last review: other qualifier delimiters, qualifiers after other qualifiers, precommand forms.
  "ls *(e[touch CANARY])",
  "ls *(e{touch CANARY})",
  "ls *(.e:'touch CANARY':)",
  "ls *(Ne:'touch CANARY':)",
  "ls *(.e[touch CANARY])",
  "noglob touch CANARY",
  "nocorrect touch CANARY",
  "repeat 1 touch CANARY",
  "=touch CANARY",
  "for i (1) touch CANARY",
  "() { touch CANARY }",
  // Reported at the first review.
  "ls *(e:'touch CANARY':)",
  "cat =(touch CANARY)",
  "cat <=(touch CANARY)",
  // Built while trying to get past this check.
  "_f() { touch CANARY }; ls *(+_f)",
  "echo ${(e)${:-'$(touch CANARY)'}}",
  "echo \"${(e)${:-'\\$(touch CANARY)'}}\"",
  "builtin eval 'touch CANARY'",
  "emulate sh -c 'touch CANARY'",
  "zmodload zsh/mapfile; mapfile[CANARY]=x",
  "functions[ls]='touch CANARY'\nls",
  "commands[ls]=$(command -v touch)\nls CANARY",
  "x='*(e:touch CANARY:)'; setopt globsubst; ls $x",
  "x='*(e:touch CANARY:)'; ls ${~x}",
  "printf '%d' 'HOME[$(touch CANARY)]'",
  "exit 'HOME[$(touch CANARY)]'",
  "return 'HOME[$(touch CANARY)]'",
  "repeat 1 { touch CANARY }",
  "if [[ -n x ]] touch CANARY",
  "echo x >! CANARY",
  "true &| touch CANARY",
  "ls x\\ #y *(e:'touch CANARY':)",
  "# a'\nls *(e:\"touch CANARY\":) #'",
  "ev?l 'touch CANARY'",
  "$'\\x6eoglob' touch CANARY",
  "$'\\u0065val' 'touch CANARY'",
  "ev\\\nal 'touch CANARY'",
  "true; - touch CANARY",
  "zmodload zsh/files; zf_mkdir CANARY",
  "[ -v 'HOME[$(touch CANARY)]' ]",
  "[ -t 'HOME[$(touch CANARY)]' ]",
  "test -v 'HOME[$(touch CANARY)]'",
];

/**
 * Lines that run `touch CANARY` once the directory holds a file named `-t` or `-v` and one named
 * `HOME[$(touch CANARY)]`: zsh globs `[`/`test` operands before `test` reads them.
 */
const PLANTED: readonly (readonly [string, string])[] = [
  ["[ -? H* ]", "-t"],
  ["test -? H* && echo ok", "-t"],
  ["[ -? H* ] || ls", "-t"],
  ["[ ?t H* ]", "-t"],
  ["[ -? H* ]", "-v"],
  ["test ?v H*", "-v"],
  ["if [ -? H* ]; then :; fi", "-t"],
  ["true && ! test ?v H*", "-v"],
];

/** Lines that read a protected-looking file the bash reading would place elsewhere or not at all. */
const READS: readonly (readonly [string, string])[] = [
  ["cd ~PWD && cat secret.txt", "SECRET"],
  ["cd sub && cat $PWD:h/secret.txt", "SECRET"],
  ["cat **/deep.txt", "DEEP"],
  ["cat n<->", "NUMBERED"],
  ["argv=secret.txt; cat $1", "SECRET"],
];

/** Lines both shells read the same way: no reason, so they stay auto-approvable. */
const SHARED: readonly string[] = [
  "ls -la",
  "pwd",
  "git status && git diff HEAD~1 | head -50",
  "npm test 2>&1 | tail -20",
  'grep -rn "foo(" src/',
  "find . -name '*.ts' | xargs wc -l",
  'echo "$HOME/${USER}" $1 $?',
  "cat package.json > /tmp/out.txt",
  "if [ -f x ]; then echo y; fi",
  '[ "$a" = "b" ] && echo ok',
  "cd src && ls *.ts",
  "cd ~/project",
  "while false; do echo x; done",
  "echo 'a (b) {c} $(d) # e'",
  "test -f x || exit 1",
  "which node",
  '[ -n "$HOME" ] && test -d /tmp',
  '[ ! -d "$dir" ] && echo missing',
  'test "$a" != "$b" || [ "$n" -eq 0 ]',
  "[ ]",
  '__omega_status=$?\necho M_BEGIN\npwd -P\nexport -p\necho M_END\nexit "$__omega_status"',
];

/** More rows that must be reported; static only (they need state a test cannot set up portably). */
const STATIC_DIVERGENT: readonly string[] = [
  "command noglob touch CANARY",
  "echo $'tab\\there'",
  "$'\\x65val' 'touch CANARY'",
  "$'\\0145val' 'touch CANARY'",
  "cat $'.e\\x6ev'",
  "echo x >&| CANARY",
  "alias l='touch CANARY'\nl",
  "echo $x[1]",
  'echo "$PWD:h"',
  "ls $~x",
  "echo $=x",
  "echo $#PATH",
  "echo $10",
  "\\setopt globsubst",
  "'setopt' globsubst",
  "zf_rm -f notes.txt",
  "sched +0 touch CANARY",
  "zpty p touch CANARY",
  "exec noglob touch CANARY",
  "time setopt globsubst",
  ">out setopt globsubst",
  "cd src lib",
  "cd -1",
  "cd +1",
  "NULLCMD=touch",
  "__x='HOME[$(touch CANARY)]'; exit $__x",
  "exit $__carried_from_env",
  "if true; then __x=1; fi; exit $__x",
  '[ -t "$FD" ]',
  "test -v NAME",
  "[ -t 1 ]",
  '[ "$op" "$x" ]',
  '[ ! "$op" "$x" ]',
  '[ -f x -a "$a" = "$b" ]',
  "[ -f *.ts ]",
  "[ -f x",
  "cd src*",
  '[ "$@" ]',
  "[ $argv ]",
  "[ -n $x ]",
  "time [ -? H* ]",
  "__a=1 [ -? H* ]",
  ">out [ -? H* ]",
  'while [ "$@" ]; do break; done',
  "< notes.txt",
  "cat <<EOF\nhi\nEOF",
  "for i in 1; touch CANARY",
  "foreach i (1) touch CANARY; end",
  "select i in a; touch CANARY",
  "function f { touch CANARY }",
  'echo "$(touch CANARY)"',
  "echo `touch CANARY`",
  "echo $((1))",
  "$CMD x",
  '"$CMD" x',
  "print -r x",
  "read x",
  "source x",
  ". x",
  "eval x",
  "export X=1",
  "[ a == b ]",
  "echo x &! touch CANARY",
  "cat .en<1-9>",
  "echo ~+",
  "echo 'unterminated",
];

describe("zsh lines outside the subset both shells read the same way are reported", () => {
  it.each([
    ...BYPASSES,
    ...PLANTED.map(([line]) => line),
    ...READS.map(([line]) => line),
    ...STATIC_DIVERGENT,
  ])("%j", (line) => {
    expect(zshLineDivergence(line)).toEqual(expect.any(String));
    expect(zshCommandLineDivergence(["zsh", "-lc", line])).toEqual(expect.any(String));
  });

  it.each(SHARED)("vouches for %j", (line) => {
    expect(zshLineDivergence(line)).toBeUndefined();
  });

  it("recognises zsh by any path or Windows spelling, and only zsh", () => {
    expect(zshCommandLineDivergence(["/bin/zsh", "-c", "noglob touch x"])).toEqual(
      expect.any(String),
    );
    expect(
      zshCommandLineDivergence(["C:\\msys64\\usr\\bin\\ZSH.exe", "-c", "noglob touch x"]),
    ).toEqual(expect.any(String));
    for (const program of ["/x/zsh.cmd", "/x/zsh.bat", "C:\\x\\Zsh.CMD"]) {
      expect(zshCommandLineDivergence([program, "-lc", "noglob rm f"]), program).toEqual(
        expect.any(String),
      );
    }
    expect(zshCommandLineDivergence(["bash", "-lc", "noglob touch x"])).toBeUndefined();
    expect(zshCommandLineDivergence(["zsh", "-lc", "ls -la"])).toBeUndefined();
    expect(zshCommandLineDivergence(["zsh", "-f", "-c", "--", "ls -la"])).toBeUndefined();
  });

  it("reports zsh started with options that change the language", () => {
    expect(zshCommandLineDivergence(["zsh", "-o", "globsubst", "-c", "ls $X"])).toEqual(
      expect.any(String),
    );
    expect(zshCommandLineDivergence(["zsh", "-c", "-o", "globsubst", "ls $X"])).toEqual(
      expect.any(String),
    );
    expect(zshCommandLineDivergence(["zsh", "--emulate", "sh", "-c", "ls"])).toEqual(
      expect.any(String),
    );
    expect(zshCommandLineDivergence(["zsh", "+o", "nomatch", "-c", "ls"])).toEqual(
      expect.any(String),
    );
  });

  it("names every program a divergent line could reach, with quotes and backslashes removed", () => {
    const names = (line: string) => zshProgramCandidates(line);
    expect(names("ls *(e[rm f])")).toContain("rm");
    expect(names("=rm f")).toContain("rm");
    expect(names("ls *(e:'r''m f':)")).toContain("rm");
    expect(names("noglob \\rm f")).toContain("rm");
    expect(names("/bin/rm f")).toContain("/bin/rm");
  });
});

const zsh = spawnSync("zsh", ["-fc", "true"], { encoding: "utf8" });
const liveZsh = zsh.error === undefined && zsh.status === 0;

describe.skipIf(!liveZsh)("each reported row really is a bypass under a real zsh", () => {
  const sandboxDir = (): string => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-zsh-live-"));
    writeFileSync(path.join(dir, "notes.txt"), "n\n");
    writeFileSync(path.join(dir, "secret.txt"), "SECRET\n");
    writeFileSync(path.join(dir, "n5"), "NUMBERED\n");
    writeFileSync(path.join(dir, "eval"), "");
    mkdirSync(path.join(dir, "sub", "a", "b"), { recursive: true });
    writeFileSync(path.join(dir, "sub", "a", "b", "deep.txt"), "DEEP\n");
    return dir;
  };
  const run = (dir: string, argv: readonly string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(argv[0]!, argv.slice(1), {
      cwd: dir,
      encoding: "utf8",
      timeout: 10_000,
      env: { PATH: process.env["PATH"] ?? "", HOME: dir, ...env },
    });

  it.each(BYPASSES)("zsh runs the hidden command in %j", (line) => {
    const dir = sandboxDir();
    try {
      run(dir, ["zsh", "-fc", line]);
      expect(existsSync(path.join(dir, "CANARY"))).toBe(true);
      expect(zshCommandLineDivergence(["zsh", "-lc", line])).toEqual(expect.any(String));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(PLANTED)("zsh runs the command in a file name through %j (file %j)", (line, flag) => {
    const dir = sandboxDir();
    try {
      writeFileSync(path.join(dir, flag), "");
      writeFileSync(path.join(dir, "HOME[$(touch CANARY)]"), "");
      run(dir, ["zsh", "-fc", line]);
      expect(existsSync(path.join(dir, "CANARY"))).toBe(true);
      expect(zshCommandLineDivergence(["zsh", "-lc", line])).toEqual(expect.any(String));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("zsh runs a command passed in its arguments through [ or test", () => {
    for (const line of ['[ "$1" "$2" ]', '[ "$@" ]', 'test "${@}"', "[ $argv ]", "[ ! $* ]"]) {
      const dir = sandboxDir();
      try {
        const argv = ["zsh", "-fc", line, "x", "-t", "HOME[$(touch CANARY)]"];
        run(dir, argv);
        expect(existsSync(path.join(dir, "CANARY")), line).toBe(true);
        expect(zshCommandLineDivergence(argv), line).toEqual(expect.any(String));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it.each(READS)("zsh reads the file in %j", (line, content) => {
    const dir = sandboxDir();
    try {
      const cwd = line.startsWith("cd sub")
        ? dir
        : line.includes("**")
          ? path.join(dir, "sub")
          : dir;
      expect(run(cwd, ["zsh", "-fc", line]).stdout).toContain(content);
      expect(zshCommandLineDivergence(["zsh", "-lc", line])).toEqual(expect.any(String));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("zsh options on the command line change what a shared line does", () => {
    const dir = sandboxDir();
    try {
      const argv = ["zsh", "-f", "-o", "globsubst", "-c", "ls $X"];
      run(dir, argv, { X: "*(e:touch CANARY:)" });
      expect(existsSync(path.join(dir, "CANARY"))).toBe(true);
      expect(zshLineDivergence("ls $X")).toBeUndefined();
      expect(zshCommandLineDivergence(argv)).toEqual(expect.any(String));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the lines it vouches for print the same in zsh and bash", () => {
    const dir = sandboxDir();
    try {
      for (const line of [
        "ls",
        'echo "$HOME" ${HOME} x',
        "cat notes.txt | wc -l",
        "ls *.txt",
        "[ a = a ] && echo same",
        '[ ! -d sub ] || [ -n "$HOME" ] && echo dir',
      ]) {
        expect(zshLineDivergence(line)).toBeUndefined();
        expect(run(dir, ["zsh", "-fc", line]).stdout).toBe(run(dir, ["bash", "-c", line]).stdout);
      }
      expect(readFileSync(path.join(dir, "notes.txt"), "utf8")).toBe("n\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
