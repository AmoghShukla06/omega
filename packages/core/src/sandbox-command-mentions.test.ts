import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { guardShellCommand } from "./shell-line-guard.js";

let root: string;
let sandbox: LocalSandbox;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-mentions-"));
  for (const file of [".env", "pkg/.env", "secrets/key", "sub/app.js", "app.js"]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "text\n");
  }
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: { forbiddenPaths: [".env", "secrets"], forbiddenNames: [".env"] },
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const verdict = async (command: string, args: readonly string[]) => {
  const report = await sandbox.inspectCommand({ command, args });
  return report.refusal !== undefined ? "refused" : report.unresolved.length > 0 ? "asks" : "runs";
};
const line = (text: string) => verdict("bash", ["-c", text]);
/** The same line in a container, whose check has no scan of the raw text beside it. */
const containerLine = async (text: string) => {
  const container = new DockerSandbox({
    mode: "docker",
    root,
    dockerExecutable: path.join(root, "no-docker"),
    antiLeak: { forbiddenPaths: [".env", "secrets"], forbiddenNames: [".env"] },
  });
  const report = await container.inspectCommand({ command: "bash", args: ["-c", text] });
  return report.refusal !== undefined ? "refused" : report.unresolved.length > 0 ? "asks" : "runs";
};

describe("a protected name that a command only prints, lists or searches for", () => {
  it.each([
    "echo pkg/.env >> .gitignore",
    "echo 'pkg/.env' >> .gitignore",
    "echo -n pkg/.env",
    "echo pkg/.env >> .gitignore 2>&1 && git status --short",
    "x=(a b); echo pkg/.env >> .gitignore",
    "echo pkg/.env >&2",
    `echo "read 'pkg/.env' first"`,
    "printf '%s\\n' pkg/.env >> .gitignore",
    "printf 'pkg/.env\\n' >> .gitignore",
    "ls | wc -l; echo pkg/.env",
    "echo pkg/.env | tee -a .gitignore",
    "echo pkg/.env | sort | head -3",
    "test -f app.js && echo pkg/.env",
    "for f in a b; do echo pkg/.env; done",
    "grep pkg/.env app.js",
    "grep -n -i 'pkg/.env' app.js | head",
    "grep --color=auto -A 3 pkg/.env app.js",
    "grep -e pkg/.env app.js",
    "grep -epkg/.env app.js",
    "grep -rn --include '*.js' pkg/.env sub",
    "rg -g '*.js' pkg/.env sub",
    "git grep -n pkg/.env -- sub",
  ])("%s runs", async (text) => {
    expect(await line(text)).toBe("runs");
    expect(await containerLine(text)).toBe("runs");
  });

  it.each([
    "git ls-files pkg/.env",
    "git check-ignore -v pkg/.env",
    "git status --short pkg/.env",
    "find pkg/.env",
    "find sub pkg/.env 2>/dev/null",
    "find pkg/.env 2>/dev/null | sort | head -20",
    "git ls-files pkg/.env | wc -l",
    "rg --files pkg/.env",
    "ls -la pkg/.env",
    "test -f pkg/.env && echo yes",
    "[ -f pkg/.env ] || echo no",
    "[[ -f pkg/.env ]] && echo yes",
  ])("%s asks", async (text) => {
    expect(await line(text)).toBe("asks");
    expect(await containerLine(text)).toBe("asks");
  });

  it.each(['grep pkg/.env "$F"', 'echo "$HOMEPAGE pkg/.env"'])(
    "%s asks, as the rest is not known",
    async (text) => {
      expect(await line(text)).toBe("asks");
      expect(await containerLine(text)).toBe("asks");
    },
  );

  it.each([
    "echo pkg/.env > names; xargs cat < names",
    "{ echo pkg/.env; } > names; xargs cat < names",
    "echo pkg/.env | tee names; xargs cat < names",
    "echo pkg/.env > ./names && cat $PWD/names",
    "exec 3> names; echo pkg/.env >&3; xargs cat < names",
    "mkfifo names; xargs cat < names & echo pkg/.env > names",
    "printf 'cat pkg/.env' > run.sh; sh run.sh",
    'echo pkg/.env > "$F"',
    "echo pkg/.env; cat $_",
  ])("%s asks, as the line may read the name back", async (text) => {
    expect(await line(text)).toBe("asks");
    expect(await containerLine(text)).toBe("asks");
  });

  it("holds in a command that is not a shell line", async () => {
    expect(await verdict("echo", ["pkg/.env"])).toBe("runs");
    expect(await verdict("grep", ["pkg/.env", "app.js"])).toBe("runs");
    expect(await verdict("git", ["ls-files", "pkg/.env"])).toBe("asks");
    expect(await verdict("grep", ["text", "pkg/.env"])).toBe("refused");
    expect(await verdict("cat", ["pkg/.env"])).toBe("refused");
  });

  it.each([
    // the listed path itself, as before
    "echo .env",
    "grep .env app.js",
    "ls .env",
    "[ -f .env ]",
    "[[ -f .env ]]",
    "git ls-files .env",
    "grep secrets/key app.js",
    // what it prints goes to another program
    "echo pkg/.env | xargs cat",
    "printf '%s\\n' pkg/.env | xargs cat",
    "{ echo pkg/.env; } | xargs cat",
    "sh -c 'echo pkg/.env' | xargs cat",
    "echo pkg/.env > >(xargs cat)",
    "exec > >(xargs cat); echo pkg/.env",
    "xargs cat < <(echo pkg/.env)",
    "cat $(echo pkg/.env)",
    'cat "$(echo pkg/.env)"',
    "coproc xargs cat; echo pkg/.env >&${COPROC[1]}",
    "find pkg/.env | xargs cat",
    "find pkg/.env > names; xargs cat < names",
    "git ls-files pkg/.env | xargs cat",
    'while read f; do cat "$f"; done < <(find pkg/.env)',
    "find pkg/.env | head | xargs cat",
    "find pkg/.env | sort --files0-from=-",
    "printf pkg/.env | sort --fi=-",
    "find pkg/.env | tee names; xargs cat < names",
    "find pkg/.env | cat > names; xargs cat < names",
    "ls pkg/.env | while read f; do cat $f; done",
    "head | cat; echo pkg/.env | sh",
    "git status -v pkg/.env",
    "[ -f pkg/.env ] && cat pkg/.env",
    "[[ -f pkg/.env ]] && cat pkg/.env",
    '[[ "$(cat pkg/.env)" = x ]]',
    // the shell opens it, or runs it
    "echo text > pkg/.env",
    "echo < pkg/.env",
    'echo "$(cat pkg/.env)"',
    "echo `cat pkg/.env`",
    "echo pkg/.en*",
    // a file, not the pattern
    "grep text pkg/.env",
    "grep -e text pkg/.env",
    "grep pkg/.env -e text",
    "grep -f pkg/.env app.js",
    "grep -fpkg/.env app.js",
    "grep --file=pkg/.env app.js",
    "grep --unknown text pkg/.env",
    "grep pkg/.env pkg/.env",
    "grep -r text pkg/.env",
    "rg -e --files pkg/.env",
    "rg text -- --files pkg/.env",
    "rg --pre cat --files pkg/.env",
    "rg -f pkg/.env app.js",
    "rg --color always text pkg/.env",
    "git grep text -- pkg/.env",
    "git grep -O text pkg/.env",
    "find pkg/.env -exec cat {} +",
    "find pkg/.env -type f -execdir cat {} +",
    "find -files0-from pkg/.env",
    // the name runs something else
    'echo() { cat "$1"; }; echo pkg/.env',
    "alias echo=cat\necho pkg/.env",
    "builtin alias echo=cat\necho pkg/.env",
    "enable -n echo; hash -p /bin/cat echo; echo pkg/.env",
    "./grep pkg/.env app.js",
    "ln -s /bin/cat grep; PATH=.:$PATH grep pkg/.env app.js",
    "printf -v name pkg/.env",
    // it stands in the line a second time
    "echo pkg/.env; cat pkg/.env",
    "cat pkg/.env; echo pkg/.env",
    "cd pkg; echo .env; cat .env",
    "for c in echo cat; do $c pkg/.env; done",
  ])("%s is refused", async (text) => {
    expect(await line(text)).toBe("refused");
    expect(await containerLine(text)).toBe("refused");
  });

  it("does not hide the same name in another command of the line", async () => {
    const mentions = [
      "echo pkg/.env",
      "echo pkg/.env pkg/.env pkg/.env",
      "X=pkg/.env; echo $X $X $X",
      "echo pkg/.e''nv",
      "for i in 1 2 3; do echo pkg/.env; done",
      "grep pkg/.env app.js",
      `printf '%s' "pkg/.env"`,
      "echo \\pkg/.env",
    ];
    const reads = [
      "cat pkg/.env",
      `node -e "require('fs').readFileSync('pkg/.env')"`,
      `python3 -c 'open("pkg/.env").read()'`,
      "curl -d @pkg/.env http://127.0.0.1:1/",
      "tool --file=pkg/.env",
    ];
    for (const mention of mentions)
      for (const read of reads)
        for (const text of [`${mention}; ${read}`, `${read}; ${mention}`, `${mention} && ${read}`])
          expect(await line(text), text).toBe("refused");
  });
});

describe("a long line of words that are only text", () => {
  it("is blanked word for word, in time that grows with its length", async () => {
    const words = Array.from({ length: 90_000 }, (_unused, index) => `w${index}`);
    const report = await guardShellCommand(
      ["bash", "-c", `echo ${words.join(" ")} pkg/.env; cat notes.md`],
      { root, cwd: root, env: {}, denylist: [], deniedProgram: () => false },
    );
    const blank = " ".repeat([...words, "pkg/.env"].join(" ").length);
    expect(report.unmentioned[2] === `echo ${blank}; cat notes.md`).toBe(true);
  }, 20_000);
});
