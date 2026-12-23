/**
 * The shell-line guard, through the sandbox that enforces it (`LocalSandbox.inspectCommand` / `run`).
 *
 * Review blocker: once a command line ran as `bash -lc <line>`, the denylist saw only `bash`, so
 * `echo x && rm f`, `rm *.log`, `true | sudo ls` ran with no refusal. Review major: the protected-path
 * scan read raw characters, so `cat .en?`, `cat '.e''nv'`, `cat $PWD/.env` and `cd sub && cat ../.env`
 * printed `.env`. Every case below goes through the real policy code (the chat denylist and
 * protected paths), and the `run` cases spawn real bash and check the files afterwards.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { guardShellCommand } from "./shell-line-guard.js";
import { resolveShell } from "./shell-resolution.js";

const DENIED = ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"];
const PROTECTED = [".git", ".env", ".ssh", "secrets", ".omega"];

let root = "";
let sandbox: LocalSandbox;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-shell-guard-"));
  await writeFile(path.join(root, ".env"), "GUARD_SECRET=1\n");
  await mkdir(path.join(root, ".git"));
  await writeFile(path.join(root, ".git", "config"), "[core]\n");
  await mkdir(path.join(root, ".omega"));
  await writeFile(path.join(root, ".omega", "state.json"), "{}\n");
  await mkdir(path.join(root, "secrets"));
  await writeFile(path.join(root, "secrets", "key"), "k\n");
  await mkdir(path.join(root, "sub", "deep"), { recursive: true });
  await writeFile(path.join(root, "notes.txt"), "n\n");
  await writeFile(path.join(root, "readme.txt"), "public\n");
  await writeFile(path.join(root, "a.log"), "a\n");
  await writeFile(path.join(root, "b.log"), "b\n");
  await symlink(".env", path.join(root, "env-link"));
  await mkdir(path.join(root, "many"));
  for (let i = 0; i < 150; i += 1) await writeFile(path.join(root, "many", `f${String(i).padStart(3, "0")}.ts`), "x\n");
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    env: { HOME: root },
    commandDenylist: DENIED,
    antiLeak: { forbiddenPaths: PROTECTED }
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const line = (text: string) => sandbox.inspectCommand({ command: "bash", args: ["-lc", text] });
const zshLine = (text: string) => sandbox.inspectCommand({ command: "zsh", args: ["-lc", text] });

describe("shell-line guard — a denylisted program anywhere in the line is refused", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["rm *.log", "rm"],
    ["echo x && rm notes.txt", "rm"],
    ["ls; rm -r sub", "rm"],
    ["ls\nrm notes.txt", "rm"],
    ["true | sudo ls", "sudo"],
    ["true || rm notes.txt", "rm"],
    ["true && \\rm notes.txt", "rm"],
    ["true && r''m notes.txt", "rm"],
    ["\"r\"m notes.txt", "rm"],
    ["$'\\x72m' notes.txt", "rm"],
    ["$'r\\0x'm notes.txt", "rm"],
    ["$'\\x{72}m' notes.txt", "rm"],
    ["$'r\\c\u0905x'm notes.txt", "rm"],
    ["echo $'\\c'; rm notes.txt", "rm"],
    ["(rm notes.txt)", "rm"],
    ["{ rm notes.txt; }", "rm"],
    ["! rm notes.txt", "rm"],
    ["if true; then rm notes.txt; fi", "rm"],
    ["for f in *.log; do rm \"$f\"; done", "rm"],
    ["while false; do rm notes.txt; done", "rm"],
    ["case x in x) rm notes.txt;; esac", "rm"],
    ["f() { rm notes.txt; }; f", "rm"],
    ["FOO=1 /bin/rm notes.txt; true", "/bin/rm"],
    ["/bin/r? notes.txt", "rm"],
    ["{rm,ls} notes.txt", "rm"],
    ["echo notes.txt | xargs rm", "rm"],
    ["git ls-files | xargs -n1 -I{} rm {}", "rm"],
    ["env rm notes.txt", "rm"],
    ["env -i PATH=/bin rm notes.txt", "rm"],
    ["env -S 'rm notes.txt'", "rm"],
    ["command rm notes.txt", "rm"],
    ["builtin rm notes.txt", "rm"],
    ["exec rm notes.txt", "rm"],
    ["nohup rm notes.txt", "rm"],
    ["nice -n 5 rm notes.txt", "rm"],
    ["time rm notes.txt", "rm"],
    ["timeout -s KILL 5 rm notes.txt", "rm"],
    ["sudo -u root ls", "sudo"],
    ["busybox rm notes.txt", "rm"],
    ["watch rm notes.txt", "rm"],
    ["find . -name '*.log' -delete", "rm"],
    ["find . -name '*.log' -exec rm {} \\;", "rm"],
    ["find . -execdir sh -c 'rm \"$1\"' _ {} \\;", "rm"],
    ["bash -c 'rm notes.txt'", "rm"],
    ["sh -c \"echo hi; rm notes.txt\"", "rm"],
    ["bash <<'EOF'\nrm notes.txt\nEOF", "rm"],
    ["bash <<< 'rm notes.txt'", "rm"],
    ["eval 'rm notes.txt'", "rm"],
    ["eval \"r\"\"m notes.txt\"", "rm"],
    ["echo $(rm notes.txt)", "rm"],
    ["echo \"$(rm notes.txt)\"", "rm"],
    ["echo `rm notes.txt`", "rm"],
    ["x=$(rm notes.txt)", "rm"],
    ["cat <(rm notes.txt)", "rm"],
    ["trap 'rm notes.txt' EXIT", "rm"],
    ["alias x='rm -rf'", "rm"],
    ["dd if=/dev/zero of=x count=1", "dd"]
  ];
  it.each(cases)("%s → denied %s", async (text, program) => {
    const inspection = await line(text);
    expect(inspection.refusal, text).toContain(`Sandbox command is denied by policy: ${program}`);
  });

  it("names find -delete as the rm it is", async () => {
    expect((await line("find . -delete")).refusal).toBe("Sandbox command is denied by policy: rm (find -delete)");
  });

  it("refuses at run(): the line never starts and every file survives", async () => {
    for (const text of ["rm *.log", "echo hi && rm notes.txt", "ls; rm -r sub", "echo notes.txt | xargs rm", "find . -name '*.log' -delete"]) {
      await expect(sandbox.run({ command: "bash", args: ["-lc", text] }), text).rejects.toThrow(/Sandbox command is denied by policy: rm/);
    }
    for (const file of ["a.log", "b.log", "notes.txt", path.join("sub", "deep")]) expect(existsSync(path.join(root, file)), file).toBe(true);
  });

  it("looks through wrappers on a direct argv too", async () => {
    expect((await sandbox.inspectCommand({ command: "env", args: ["rm", "notes.txt"] })).refusal).toContain("denied by policy: rm");
    expect((await sandbox.inspectCommand({ command: "xargs", args: ["rm"] })).refusal).toContain("denied by policy: rm");
    expect((await sandbox.inspectCommand({ command: "find", args: [".", "-delete"] })).refusal).toContain("denied by policy: rm");
    expect((await sandbox.inspectCommand({ command: "echo", args: ["rm", "-rf", "/"] })).refusal).toBeUndefined();
  });
});

describe("shell-line guard — a protected path however bash spells it is refused", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["cat .env", ".env"],
    ["cat .en?", ".env"],
    ["cat .e*", ".env"],
    ["cat .[e]nv", ".env"],
    ["true && cat '.e''nv'", ".env"],
    ["cat .e\\nv", ".env"],
    ["cat $'\\x2eenv'", ".env"],
    ["cat $PWD/.env", ".env"],
    ["cat \"$HOME/.env\"", ".env"],
    ["cat ~/.env", ".env"],
    ["cat {.e,x}nv", ".env"],
    ["cat ./sub/../.env", ".env"],
    ["cd sub && cat ../.env", ".env"],
    ["cd sub; cd deep; cat ../../.env", ".env"],
    ["cat < .env", ".env"],
    ["echo x > .env", ".env"],
    ["echo x 2>> .env", ".env"],
    ["cp .env copy.txt", ".env"],
    ["grep -r x --file=.env", ".env"],
    ["cat .omega/*.json", ".omega"],
    ["cat s*/key", "secrets"],
    ["cat env-l*", ".env"],
    ["cat env-link", ".env"],
    ["echo \"$(cat .env)\"", ".env"]
  ];
  it.each(cases)("%s → protected %s", async (text, matched) => {
    const inspection = await line(text);
    expect(inspection.refusal, text).toBe(`Sandbox anti-leak policy forbids command referencing protected path: ${matched}`);
  });

  it("`.*` names every dot entry, protected ones included", async () => {
    expect((await line("ls .*")).refusal).toMatch(/protected path: \.(?:env|git|omega)$/);
  });

  it("a loop over directories keeps the slash its glob ends in, from every directory the line may be in", async () => {
    await mkdir(path.join(root, "apps", "web"), { recursive: true });
    await writeFile(path.join(root, "apps", "web", ".env"), "x\n");
    const deepSecret = async (text: string) => (await guardShellCommand(["bash", "-c", text], {
      root, cwd: root, env: {}, denylist: [], deniedProgram: () => false,
      protectedPathOf: async (place) => (place === path.join(root, "apps", "web", ".env") ? "apps/web/.env" : undefined)
    })).protectedPath?.matched;
    for (const text of [
      "for d in apps/*/; do cat ${d}.env; done",
      "for d in ./apps/*/; do cat \"${d}.env\"; done",
      `for d in ${root}/apps/*/; do cat \${d}.env; done`,
      "cd apps && for d in */; do cat ${d}.env; done",
      "cd apps && for d in *; do cat $d/.env; done"
    ]) expect(await deepSecret(text), text).toBe("apps/web/.env");
    expect(await deepSecret("for d in apps/*/; do cat ${d}env; done")).toBeUndefined();
  });

  it("a loop variable is checked for every value the loop gives it", async () => {
    expect((await line("for f in notes.txt .env; do cat \"$f\"; done")).refusal).toContain("protected path: .env");
    expect((await line("for f in *.log; do cat \"$f\" > \"$f.bak\"; done"))).toEqual({ unresolved: [] });
  });

  it("an absolute glob is expanded like bash expands it", async () => {
    expect((await line(`cat ${root}/.en?`)).refusal).toContain("protected path: .env");
  });

  it("refuses at run(): nothing is printed", async () => {
    await expect(sandbox.run({ command: "bash", args: ["-lc", "cat .en?"] })).rejects.toThrow("protected path: .env");
    await expect(sandbox.run({ command: "bash", args: ["-lc", "cd sub && cat ../.env"] })).rejects.toThrow("protected path: .env");
    expect(await readFile(path.join(root, ".env"), "utf8")).toBe("GUARD_SECRET=1\n");
  });
});

describe("shell-line guard — a nested shell, launcher or wrapper is walked under a Windows suffix or another case", () => {
  it.each(["bash.exe -c 'rm notes.txt'", "BASH -c 'rm notes.txt'", "zsh.exe -c 'rm notes.txt'", "strace.exe rm notes.txt", "NICE rm notes.txt"])(
    "refuses the denied program in %j",
    async (text) => {
      expect((await line(text)).refusal).toContain("Sandbox command is denied by policy: rm");
    }
  );
});

describe("shell-line guard — zsh command-bearing syntax is guarded", () => {
  it("finds a denylisted command inside a zsh glob qualifier", async () => {
    expect((await zshLine("ls *(e:'rm notes.txt':)")).refusal).toContain("Sandbox command is denied by policy: rm");
  });

  it("finds a denylisted command inside zsh equals-process substitution", async () => {
    expect((await zshLine("cat =(rm notes.txt)")).refusal).toContain("Sandbox command is denied by policy: rm");
  });

  it("reports a zsh-only qualifier even when its body is not statically known", async () => {
    const inspection = await zshLine("echo nonexistent*(+dynamic_matcher)");
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.factor)).toContain("unresolvable_shell_construct");
  });
});

describe("shell-line guard — a zsh line it cannot read the way zsh does is never vouched for", () => {
  // Each ran `rm` under zsh 5.9 with no refusal while the walk read it as bash.
  it.each([
    "ls *(e[rm notes.txt])",
    "ls *(e{rm notes.txt})",
    "ls *(.e:'rm notes.txt':)",
    "ls *(Ne:'rm notes.txt':)",
    "ls *(.e[rm notes.txt])",
    "noglob rm notes.txt",
    "nocorrect rm notes.txt",
    "repeat 1 rm notes.txt",
    "=rm notes.txt",
    "for i (1) rm notes.txt",
    "() { rm notes.txt }",
    "command noglob rm notes.txt",
    "true; - rm notes.txt",
    "ls *(e:'r''m notes.txt':)",
    "ls *(e:'ls *(e:\"rm notes.txt\":)':)",
    "zmodload zsh/files; zf_rm notes.txt"
  ])("refuses the denied program in %j", async (text) => {
    expect((await zshLine(text)).refusal).toContain("Sandbox command is denied by policy: ");
  });

  it.each([
    "ls *(e[touch P3])",
    "noglob touch P10",
    "=touch P22",
    "printf '%d' 'HOME[$(touch P15)]'",
    "alias l='touch P16'\nl",
    "x='*(e:touch P17:)'; setopt globsubst; ls $x",
    "cd ~PWD && cat readme.txt",
    // zsh globs these into `[ -t 'HOME[$(touch P18)]' ]` when files named `-t` and `HOME[…]` are present.
    "[ -? H* ]",
    "test -? H* && echo ok",
    "[ -? H* ] || ls",
    "[ ?t H* ]"
  ])("never vouches for %j: asked about, or refused", async (text) => {
    const inspection = await zshLine(text);
    if (inspection.refusal === undefined) expect(inspection.unresolved.map((entry) => entry.factor)).toContain("unresolvable_shell_construct");
  });

  it("asks when the [ operands come from the arguments zsh is started with", async () => {
    const inspection = await sandbox.inspectCommand({ command: "zsh", args: ["-c", '[ "$1" "$2" ]', "x", "-t", "HOME[$(touch P18)]"] });
    expect(inspection.unresolved.map((entry) => entry.factor)).toContain("unresolvable_shell_construct");
  });

  it("asks when zsh is started with an option that changes the language", async () => {
    const inspection = await sandbox.inspectCommand({ command: "zsh", args: ["-o", "globsubst", "-c", "ls $HOME"] });
    expect(inspection.unresolved.map((entry) => entry.factor)).toContain("unresolvable_shell_construct");
  });

  it("still vouches for a line both shells read the same way", async () => {
    const inspection = await zshLine("ls -la && cat readme.txt | wc -l");
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.unresolved).toEqual([]);
  });

  it("reads a Windows or upper-case shell path as the shell it names", async () => {
    expect((await sandbox.inspectCommand({ command: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-lc", "true && rm notes.txt"] })).refusal)
      .toContain("Sandbox command is denied by policy: rm");
    expect((await sandbox.inspectCommand({ command: "C:\\msys64\\usr\\bin\\zsh.exe", args: ["-lc", "noglob rm notes.txt"] })).refusal)
      .toContain("Sandbox command is denied by policy: rm");
  });

  it("reads every shell the shell tool can be configured to spawn as that shell", async () => {
    for (const configured of ["/x/bash.cmd", "/x/bash.bat", "/x/BASH.CMD", "/x/zsh.cmd", "C:\\x\\zsh.bat"]) {
      const shell = resolveShell({ env: { OMEGA_SHELL: configured }, hasExecutable: () => true });
      const lines = ["rm notes.txt", "true && rm notes.txt", ...(shell.name === "zsh" ? ["noglob rm notes.txt"] : [])];
      for (const line of lines) {
        expect((await sandbox.inspectCommand({ command: shell.executable, args: ["-lc", line] })).refusal, `${configured} ${line}`)
          .toContain("Sandbox command is denied by policy: rm");
      }
    }
  });

  it("never vouches for a line a shell that is not read like bash will run", async () => {
    for (const shell of ["fish", "csh", "tcsh", "ksh"]) {
      const inspection = await sandbox.inspectCommand({ command: shell, args: ["-c", "ls"] });
      expect(inspection.unresolved.map((entry) => entry.factor), shell).toContain("unresolvable_shell_construct");
    }
  });
});

describe("shell-line guard — what only bash can resolve is reported, never silently passed", () => {
  const cases: ReadonlyArray<readonly [string, "unresolvable_shell_construct" | "unresolvable_path_shape"]> = [
    ["echo $(date)", "unresolvable_shell_construct"],
    ["cat \"$(printf %s%s .e nv)\"", "unresolvable_shell_construct"],
    ["cat <(ls)", "unresolvable_shell_construct"],
    ["eval \"$NOPE\"", "unresolvable_shell_construct"],
    ["source ./setup.sh", "unresolvable_shell_construct"],
    [". ./setup.sh", "unresolvable_shell_construct"],
    ["bash -c 'ls'", "unresolvable_shell_construct"],
    ["echo ls | sh", "unresolvable_shell_construct"],
    ["echo $((n=1))", "unresolvable_shell_construct"],
    ["read -r x < notes.txt; $x", "unresolvable_shell_construct"],
    ["echo 'later: $(id)'", "unresolvable_shell_construct"],
    ["echo 'unterminated", "unresolvable_shell_construct"],
    ["cat $NOPE/.env", "unresolvable_path_shape"],
    ["cat ${NOPE:-.env}", "unresolvable_path_shape"],
    ["cd \"$NOPE\" && cat x", "unresolvable_path_shape"],
    ["cat ~nobody/x", "unresolvable_path_shape"]
  ];
  it.each(cases)("%s → %s", async (text, factor) => {
    const inspection = await line(text);
    expect(inspection.refusal, text).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.factor), text).toContain(factor);
  });
});

describe("shell-line guard — spellings that used to slip past a program-name check", () => {
  const denied: ReadonlyArray<readonly [string, string]> = [
    ["bash /dev/stdin <<< 'rm notes.txt'", "rm"],
    [". /dev/stdin <<< 'rm notes.txt'", "rm"],
    ["find /bin -name rm -exec {} notes.txt \\;", "rm"],
    ["env 'BASH_FUNC_ls%%=() { rm notes.txt; }' bash -c ls", "rm"],
    ["f() { \"$@\"; }; f rm notes.txt", "rm"],
    ["${SHELL} -c 'rm notes.txt'", "rm"],
    ["a=(rm notes.txt); \"${a[@]}\"", "rm"],
    ["hash -p /bin/rm ls; ls notes.txt", "/bin/rm"],
    // git is a launcher: a config value it runs as a program is checked against the denylist.
    ["git -c alias.x='!rm notes.txt' x", "rm"],
    ["git -c core.fsmonitor='rm notes.txt' status", "rm"],
    ["git -c core.pager='rm notes.txt' log", "rm"],
    ["git -c core.editor='rm notes.txt' commit", "rm"],
    ["git -c sequence.editor='rm notes.txt' rebase", "rm"],
    ["env git -c core.pager='rm notes.txt' log", "rm"]
  ];
  it.each(denied)("%s → denied %s", async (text, program) => {
    expect((await line(text)).refusal, text).toContain(`Sandbox command is denied by policy: ${program}`);
  });

  it("a git config value that reaches a protected path is refused, however git would run it", async () => {
    expect((await line("git -c 'alias.x=!cat .env' x")).refusal).toContain("protected path: .env");
    expect((await line("git -c core.pager='cat .env' log")).refusal).toContain("protected path: .env");
  });

  const gitUnresolved = [
    "git -c user.name=me commit",
    "git --config-env=core.pager=EVIL status",
    "git --exec-path=/tmp/evil status",
    "env GIT_PAGER='cat x' git log",
    "GIT_SSH_COMMAND='ssh -i k' git fetch",
    "export GIT_EDITOR='vim'; git commit"
  ];
  // Judged by a sandbox that does NOT protect .git: with .git protected, commit and fetch are refused
  // outright (next test), before their launcher options matter.
  it.each(gitUnresolved)("%s → git launcher asks (unresolvable)", async (text) => {
    const unprotected = new LocalSandbox({ mode: "local", root, inheritEnv: false, env: { HOME: root }, commandDenylist: DENIED, antiLeak: { forbiddenPaths: PROTECTED.filter((entry) => entry !== ".git") } });
    const inspection = await unprotected.inspectCommand({ command: "bash", args: ["-lc", text] });
    expect(inspection.refusal, text).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.factor), text).toContain("unresolvable_shell_construct");
  });

  it.each([
    ["git -c user.name=me commit", "commit"],
    ["GIT_SSH_COMMAND='ssh -i k' git fetch", "fetch"],
    ["export GIT_EDITOR='vim'; git commit", "commit"],
    ["git status && git add -A", "add"],
    ["git stash", "stash"],
    ["git tag v1", "tag"],
    ["git config --unset core.bare", "config"]
  ])("%s → refused while .git is protected", async (text, subcommand) => {
    expect((await line(text)).refusal, text).toBe(`Sandbox command is denied by policy: git (git ${subcommand} writes .git, which this sandbox protects)`);
  });

  it.each(["git stash list", "git tag -l", "git branch -a", "git config --get core.bare", "git remote -v", "git restore notes.txt", "git log --oneline"])(
    "%s → reads the repository, so it runs while .git is protected",
    async (text) => {
      expect((await line(text)).refusal, text).toBeUndefined();
    }
  );

  // A listing option's value is not a branch or tag name. With a name, git creates it (`git branch -v x`
  // and `git branch --format F x` both create x), so those stay refused.
  it.each([
    "git branch --format '%(refname:short)'", "git branch --sort -committerdate", "git branch --sort refname",
    "git branch -v", "git branch -vv", "git branch --column", "git tag --format '%(refname)'", "git tag --sort refname"
  ])("%s → lists, so it runs while .git is protected", async (text) => {
    expect((await line(text)).refusal, text).toBeUndefined();
  });

  it.each([
    ["git branch -v feature", "branch"],
    ["git branch --format '%(refname)' feature", "branch"],
    ["git tag --sort refname v2", "tag"],
    // `git checkout -- <path>` and `git -C <plain subdirectory>` still write the root's index.
    ["git checkout -- notes.txt", "checkout"],
    ["git -C sub commit -m x", "commit"],
    ["cd sub && git add .", "add"],
    ["git --git-dir=.git fetch", "fetch"],
    ["git -C sub --git-dir=../.git fetch", "fetch"],
    ["git init", "init"],
    ["git init .", "init"]
  ])("%s → writes the root's .git, so it is refused", async (text, subcommand) => {
    expect((await line(text)).refusal, text).toBe(`Sandbox command is denied by policy: git (git ${subcommand} writes .git, which this sandbox protects)`);
  });

  it("a plain git subcommand carries no global config, so it is untouched", async () => {
    expect(await line("git status")).toEqual({ unresolved: [] });
    expect(await line("git -C sub log --oneline")).toEqual({ unresolved: [] });
    expect(await line("git --no-pager diff -- notes.txt")).toEqual({ unresolved: [] });
  });

  it.skipIf(process.platform !== "darwin")("a case-insensitive filesystem runs `RM` as rm, so the denylist folds case", async () => {
    expect((await line("RM notes.txt")).refusal).toBe("Sandbox command is denied by policy: RM");
    expect((await sandbox.inspectCommand({ command: "Rm", args: ["notes.txt"] })).refusal).toBe("Sandbox command is denied by policy: Rm");
  });

  const unresolved = [
    "echo rm | xargs -I{} {} notes.txt",
    "echo 'rm notes.txt' | xargs env",
    "echo -c 'rm notes.txt' | xargs bash",
    "$(echo rm) notes.txt",
    "x='a[$(rm notes.txt)]'; (( x ))",
    "PS4='$(rm notes.txt)'; set -x; ls",
    "LD_PRELOAD=./x.so ls"
  ];
  it.each(unresolved)("%s → must be asked about", async (text) => {
    const inspection = await line(text);
    expect(inspection.refusal, text).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.factor), text).toContain("unresolvable_shell_construct");
  });

  it("a path glued to a short option, and dotglob, are still paths", async () => {
    expect((await line("grep -f.env notes.txt")).refusal).toContain("protected path: .env");
    expect((await line("shopt -s dotglob; cat *env")).refusal).toContain("protected path: .env");
    // bash itself never matches a leading dot with `?` or `[.]`: these name no protected file.
    expect((await line("cat ?env [.]env")).refusal).toBeUndefined();
  });
});

describe("shell-line guard — ordinary lines are untouched", () => {
  const lines = [
    "ls && git status",
    "echo a | tr a b",
    "false || echo ok",
    "cat *.txt && echo $HOME",
    "printf '[%s]\\n' \"a  b\" 'c d'",
    "echo 'rm -rf /'",
    "echo 'a && rm b' | tr a z",
    "npm test 2>&1 | tail -20",
    "git log --oneline | head -5",
    "cd sub && ls",
    "for f in *.txt; do echo \"$f\"; done",
    "case x in *) echo y;; esac",
    "[[ -n $HOME ]] && echo ok",
    "echo {a,b}.txt",
    "command -v rm",
    "type rm; which rm",
    "echo exit $?",
    "ls ~",
    "test -f readme.txt && cat readme.txt",
    "cat readme.txt > out.txt 2>/dev/null",
    "ls | xargs echo",
    "find . -name '*.txt' -print",
    "time ls",
    "env FOO=1 ls",
    "nice ls",
    "timeout 5 ls",
    "cat .env.example .gitignore",
    "grep -rn 'dd' readme.txt"
  ];
  it.each(lines)("%s", async (text) => {
    expect(await line(text), text).toEqual({ unresolved: [] });
  });

  it("still runs them", async () => {
    const result = await sandbox.run({ command: "bash", args: ["-lc", "cat *.txt && echo 'a && rm b' | tr a z"] });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("public");
    expect(result.stdout).toContain("z && rm b");
  });
});

/**
 * Second review, major: everyday variable lines prompted. The guard regexed the raw line for any
 * mention of a name, so `echo "HOME=$HOME"` made HOME "possibly assigned" (unknown), and it never bound
 * a literal assignment, so `x=5; echo $x` and `export PATH=$PATH:bin && tsc` asked too. Now the
 * assigned names come from the PARSED line, a literal assignment is bound in text order, `${X%pat}`-
 * style operators are evaluated, and a loop over a large glob is still checked value by value.
 */
describe("shell-line guard — variables the line sets are followed, not asked about", () => {
  const clean = [
    "echo \"HOME=$HOME\"",
    "printf \"PATH is %s\\n\" \"$PATH\"",
    "echo \"Using HOME dir: $HOME\"",
    "x=5; echo $x",
    "DIR=sub; ls $DIR",
    "x=ls; $x",
    "export PATH=$PATH:./node_modules/.bin && ls",
    "PATH=\"$PATH:./node_modules/.bin\" ls",
    "echo \"${HOME:-/tmp}\"",
    "echo ${#HOME}",
    "for f in *.log; do mv \"$f\" \"${f%.log}.txt\"; done",
    "for f in many/*.ts; do wc -l \"$f\"; done",
    "x=.e; x=ok; cat ${x}nv",
    "docker run -e ENV=prod img",
    "ENV=prod make deploy"
  ];
  it.each(clean)("%s → runs with no prompt", async (text) => {
    expect(await line(text), text).toEqual({ unresolved: [] });
  });

  // Soundness: a bound value must be every value the variable can hold where it is read.
  const refused: ReadonlyArray<readonly [string, string]> = [
    ["x=.e; cat ${x}nv", ".env"],
    ["x=.e; (x=ok); cat ${x}nv", ".env"],
    ["x=.e; true && x=ok; cat ${x}nv", ".env"],
    ["x=.e; x=ok | true; cat ${x}nv", ".env"],
    ["x=.e; x=ok & cat ${x}nv", ".env"],
    ["x=.e; coproc x=ok; cat ${x}nv", ".env"],
    ["x=.e; false &&\nx=ok; cat ${x}nv", ".env"],
    ["x=.e; false ||\n\nx=ok; cat ${x}nv", ".env"],
    ["x=.e; true |\nx=ok; cat ${x}nv", ".env"],
    ["y=.e; x=${y}nv; cat \"$x\"", ".env"],
    ["HOME=$PWD; cat ~/.env", ".env"],
    ["export D=sub && cd $D && cat ../.env", ".env"],
    ["f=.env.bak; cat \"${f%.bak}\"", ".env"],
    ["f=x/.env; cat \"${f##*/}\"", ".env"],
    ["cat \"${HOME%/}/.env\"", ".env"],
    ["for f in .e ok; do cat \"${f}nv\"; done", ".env"]
  ];
  it.each(refused)("%s → protected %s", async (text, matched) => {
    expect((await line(text)).refusal, text).toBe(`Sandbox anti-leak policy forbids command referencing protected path: ${matched}`);
  });

  const asked = [
    "x=ok; for i in 1 2; do cat ${x}nv; x=.e; done",
    "x=ok; f() { cat \"${x}nv\"; }; x=.e; f",
    "while true; do cat ${x}nv; for x in .e; do :; done; done",
    "declare -n r=HOME; r=$PWD; cat $HOME/.env",
    "read -r x <<< .e; cat ${x}nv",
    "echo \"${x:=.e}\"; cat ${x}nv",
    "x=a; x+=.e; cat ${x}nv",
    "a=(.e); cat ${a}nv",
    "x=.e :; cat ${x}nv",
    "eval 'x=.e'; cat ${x}nv",
    "printf -v x %s .e; cat ${x}nv",
    "v=x; read -r \"$v\"; cat $HOME/.env"
  ];
  it.each(asked)("%s → must be asked about, never auto-run", async (text) => {
    const inspection = await line(text);
    expect(inspection.refusal, text).toBeUndefined();
    expect(inspection.unresolved.length, text).toBeGreaterThan(0);
  });
});

/**
 * Second review, major: a QUOTED pattern naming `.git/…` was refused outright — `find . -not -path
 * './.git/*'`, `tar --exclude='.git/*'` — though bash passes it to the program unexpanded and the
 * program only uses it to stay OUT of `.git`. An exclusion operand is not a reference; any other quoted
 * pattern under a protected path is asked about; a redirect target is still a plain path.
 */
describe("shell-line guard — quoted patterns under a protected path", () => {
  const clean = [
    "find . -type f -not -path './.git/*' | head",
    "find . -type f -not -path \"./node_modules/*\" -not -path \"./.git/*\" | wc -l",
    "find . -path './.git/*' -prune -o -type f -print | head",
    "zip -r out.zip . -x '.git/*' 'secrets/*' && ls",
    "tar czf out.tgz --exclude='.git/*' sub && ls",
    "grep -rn x . --exclude-dir='.omega/*' | head",
    "echo '.git/*' | wc -c"
  ];
  it.each(clean)("%s → runs with no prompt", async (text) => {
    // `echo '.git/*'` names nothing under .git on disk: asked (not refused) is also acceptable there.
    const inspection = await line(text);
    expect(inspection.refusal, text).toBeUndefined();
    if (!text.startsWith("echo")) expect(inspection, text).toEqual({ unresolved: [] });
  });

  it("any other quoted pattern under a protected path is asked about, not refused", async () => {
    const inspection = await line("find . -path './.git/*' | head");
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.factor)).toContain("unresolvable_path_shape");
  });

  it("unquoted it is a glob bash expands, and a redirect target is opened as written: both refused", async () => {
    expect((await line("cat .git/* | head")).refusal).toContain("protected path: .git");
    expect((await line("echo x > '.git/*'")).refusal).toContain("protected path: .git");
    expect((await line("find . -not -path ./.git/config")).refusal).toContain("protected path: .git");
  });

  it("a direct argv keeps the sandbox's historical scan: pattern words are not paths", async () => {
    expect(await sandbox.inspectCommand({ command: "zip", args: ["-r", "out.zip", ".", "-x", ".git/*"] })).toEqual({ unresolved: [] });
    expect(await sandbox.inspectCommand({ command: "tar", args: ["czf", "out.tgz", "--exclude=.git/*", "sub"] })).toEqual({ unresolved: [] });
    expect((await sandbox.inspectCommand({ command: "cat", args: [".env"] })).refusal).toContain("protected path: .env");
  });
});

describe("shell-line guard — cancellation", () => {
  it("a cancelled command stops before it is spawned, whatever the guard had checked", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await sandbox.run({ command: "bash", args: ["-lc", "cat many/*.ts > copied.txt"], signal: controller.signal });
    expect(result.exitCode).toBe(130);
    expect(existsSync(path.join(root, "copied.txt"))).toBe(false);
  });
});

describe("shell-line guard — a git write aimed at another repository is left to that repository", () => {
  const other = path.join(tmpdir(), "omega-shell-guard-other.git");
  beforeAll(async () => {
    // `nested` is a repository of its own inside the root; `vendored` holds a submodule-style .git file
    // that points into the protected .git.
    await mkdir(path.join(root, "nested", ".git"), { recursive: true });
    await mkdir(path.join(root, ".git", "modules", "vendored"), { recursive: true });
    await mkdir(path.join(root, "vendored"), { recursive: true });
    await writeFile(path.join(root, "vendored", ".git"), "gitdir: ../.git/modules/vendored\n");
  });

  it.each([
    "git -C nested commit -m x",
    "cd nested && git add .",
    `git --git-dir=${other} fetch`,
    `GIT_DIR=${other} git fetch`,
    "git init newproj",
    "git init --bare ../elsewhere.git",
    "git clone ../x copy"
  ])("%s → not refused up front", async (text) => {
    expect((await line(text)).refusal, text).toBeUndefined();
  });

  it("a submodule whose .git file points into the protected .git is still refused", async () => {
    expect((await line("git -C vendored commit -m x")).refusal).toBe("Sandbox command is denied by policy: git (git commit writes .git, which this sandbox protects)");
  });
});

describe("shell-line guard — paths the policy finds inside a word", () => {
  const guard = async (text: string, options: { readonly reads?: boolean; readonly stdin?: string } = {}) => {
    const words: string[] = [];
    const result = await guardShellCommand(["bash", "-c", text], {
      root,
      cwd: root,
      env: { D: "a" },
      deniedProgram: () => false,
      denylist: [],
      protectedPathOf: async (absolute) => (absolute === path.join(root, "secrets", "key") ? "secrets" : undefined),
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.reads === false
        ? {}
        : {
            pathsInWord: (word: string, directories: readonly string[], input: boolean) => {
              words.push(`${input ? "input" : "word"}:${word.trim()}@${directories.map((directory) => path.relative(root, directory)).join(",")}`);
              return word.split(/[:\s]/);
            }
          })
    });
    return { result, words };
  };

  it.each([
    ["a value beside another", "tool -v secrets/key:/s"],
    ["a value beside another, after a move", "cd sub && tool ../secrets/key:/s"],
    ["a here-string", "xargs cat <<< secrets/key"],
    ["a here-document", "xargs cat <<'E'\nnotes.txt\nsecrets/key\nE"]
  ])("%s", async (_name, text) => {
    expect((await guard(text)).result.protectedPath, text).toMatchObject({ matched: "secrets" });
    // Without the hook the word is one path, as a sandbox reads it.
    expect((await guard(text, { reads: false })).result.protectedPath, text).toBeUndefined();
  });

  it("reads standard input the same way, and passes what the shell settled with the directory it is read from", async () => {
    expect((await guard("xargs cat", { stdin: "notes.txt\nsecrets/key\n" })).result.protectedPath).toBeDefined();
    expect((await guard("xargs cat", { stdin: "notes.txt\n" })).result.protectedPath).toBeUndefined();
    const { result, words } = await guard("cd sub && tool \"$D\"'b':x <<< y");
    expect(result.protectedPath).toBeUndefined();
    // A line that moves is read from both places: whether the `cd` works is only known when it runs.
    expect(words).toEqual(expect.arrayContaining(["word:ab:x@,sub", "input:y@,sub"]));
  });

  it("a glob word is also passed as it is written, for a line whose glob matches nothing", async () => {
    const { words } = await guard("tool none*:x");
    expect(words.some((word) => word.startsWith("word:none*:x@"))).toBe(true);
  });
});
