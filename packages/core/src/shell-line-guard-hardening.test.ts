/**
 * The shell-line guard read the way the programs read their words: a program that moves to another directory first
 * (`env -C`, `tar -C`), `--` that ends a wrapper's options but not its operands, launchers in front of git, find or a
 * shell, git option abbreviations, and git following a symlink with chdir(2).
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

let root = "";
const box = (extra: Partial<ConstructorParameters<typeof LocalSandbox>[0]> = {}): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    env: { HOME: root },
    commandDenylist: ["rm"],
    ...extra,
  });
const inspect = (sandbox: LocalSandbox, text: string) =>
  sandbox.inspectCommand({ command: "bash", args: ["-lc", text] });

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-shell-hardening-"));
  await mkdir(path.join(root, ".git"));
  await writeFile(path.join(root, ".git", "config"), "[core]\n");
  await mkdir(path.join(root, "config"));
  await writeFile(path.join(root, "config", "master.key"), "k\n");
  await mkdir(path.join(root, "sub"));
  await mkdir(path.join(root, "nested", ".git"), { recursive: true });
  await symlink(path.join(root, "sub"), path.join(root, "nested", "link"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("a program that changes directory before it opens its operands", () => {
  const guarded = (): LocalSandbox => box({ antiLeak: { forbiddenPaths: ["config/master.key"] } });
  it.each([
    "cat config/master.key",
    "env -C config cat master.key",
    "env --chdir=config cat master.key",
    "env --ch config cat master.key",
    "tar -C config -cf - master.key",
    "tar -xzCconfig master.key",
    "tar --directory config -cf - master.key",
    "make -C config -f master.key",
    "git -C config diff --no-index master.key other.txt",
    "git -C . -C config diff --no-index master.key other.txt",
    "flock /tmp/l env -C config cat master.key",
    "env -C nested/link/.. cat config/master.key",
    "tar -C nested/link/../config -cf - master.key",
    "env -C config cat /proc/self/cwd/master.key",
    "env -C config cat /proc/self/cwd/mast*",
    "env -C /proc/self/cwd/config cat master.key",
  ])("%s is refused", async (text) => {
    expect((await inspect(guarded(), text)).refusal).toContain("config/master.key");
  });

  it("is refused on a direct argv too", async () => {
    expect(
      (
        await guarded().inspectCommand({
          command: "tar",
          args: ["-C", "config", "-cf", "-", "master.key"],
        })
      ).refusal,
    ).toContain("config/master.key");
  });

  it("other files in the same directory still run", async () => {
    expect((await inspect(guarded(), "env -C config cat other.txt")).refusal).toBeUndefined();
    expect((await inspect(guarded(), "grep -C 3 key config/other.txt")).refusal).toBeUndefined();
  });
});

describe("`--` ends a wrapper's options, not its assignments or operands", () => {
  it.each([
    "env -- A=1 rm f",
    "timeout -- 5 rm f",
    "chroot -- /newroot rm f",
    "taskset -- 0x1 rm f",
    "sudo A=1 rm f",
    "eval -- rm f",
    "trap -- 'rm f' EXIT",
    "time -- rm f",
    "time -p -- rm f",
  ])("%s → denied rm", async (text) => {
    expect((await inspect(box(), text)).refusal).toContain("denied by policy: rm");
  });
});

describe("a shell under another name or version", () => {
  const unresolved = async (command: string) =>
    (await box().inspectCommand({ command, args: ["-c", "echo a"] })).unresolved ?? [];

  it.each(["bash", "rbash", "bash5.2", "/bin/dash", "sh"])(
    "%s reads the line as checked",
    async (shell) => {
      expect(await unresolved(shell)).toEqual([]);
    },
  );

  it.each(["pwsh", "nu", "zsh-5.9", "ksh93"])(
    "%s may not, so the line is asked about",
    async (shell) => {
      expect(JSON.stringify(await unresolved(shell))).toContain(
        "does not read command lines the way bash does",
      );
    },
  );

  it.each(["rbash", "bash5.2", "pwsh", "zsh-5.9"])(
    "a denied program in a %s line is refused",
    async (command) => {
      expect((await box().inspectCommand({ command, args: ["-c", "rm f"] })).refusal).toContain(
        "rm",
      );
    },
  );
});

describe("a launcher in front of a program with structure of its own", () => {
  it.each([
    ["strace -f find . -delete", "rm (find -delete)"],
    ["flock /tmp/l find . -delete", "rm (find -delete)"],
    ["rbash -c 'rm f'", "rm"],
    ["ksh93 -c 'rm f'", "rm"],
    ["bash5.2 -c 'rm f'", "rm"],
    ["flock /tmp/l env timeout 5 rm f", "rm"],
    ["eatmydata find . -delete", "rm (find -delete)"],
    ["prlimit -- rm f", "rm"],
    ["systemd-run --user rm f", "rm"],
  ])("%s → denied %s", async (text, program) => {
    expect((await inspect(box(), text)).refusal).toBe(
      `Sandbox command is denied by policy: ${program}`,
    );
  });

  it("git behind a launcher is the git it runs", async () => {
    expect(
      (
        await inspect(
          box({ antiLeak: { forbiddenPaths: [".git"] } }),
          "flock /tmp/l git commit -m x",
        )
      ).refusal,
    ).toContain("git commit writes .git");
    for (const text of ["eatmydata git commit -m x", "faketime x git commit -m x"]) {
      expect(
        (await inspect(box({ antiLeak: { forbiddenPaths: [".git"] } }), text)).refusal,
        text,
      ).toContain("git commit writes .git");
    }
    for (const text of [
      "flock /tmp/l git -c core.fsmonitor=x status",
      "unbuffer git -c core.sshCommand=x fetch",
    ]) {
      expect(
        (await inspect(box(), text)).unresolved.map((entry) => entry.detail),
        text,
      ).toContain("git -c sets configuration that can start a program");
    }
  });

  it("a long chain of launchers and wrappers is read in linear time", async () => {
    const chain = `${Array.from({ length: 40 }, (_, k) => (k % 2 === 0 ? "flock /tmp/l" : "env")).join(" ")} rm f`;
    const started = Date.now();
    expect((await inspect(box(), chain)).refusal).toContain("denied by policy: rm");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("git option spellings git's own parser accepts", () => {
  it.each([
    "git clone --conf=core.fsmonitor=x r",
    "git clone --co=core.sshCommand=x r",
    "git clone --co core.sshCommand=x r",
    "git config --fil cfg core.fsmonitor x",
    "git config --ed",
    "git config --fi cfg core.fsmonitor x",
    "git config tar.tgz.command x",
    "git config gc.recentObjectsHook x",
    "git config help.browser x",
  ])("%s is asked about", async (text) => {
    expect((await inspect(box(), text)).unresolved.length, text).toBeGreaterThan(0);
  });

  it("an abbreviated clone config value is analysed like the full spelling", async () => {
    expect(
      (await inspect(box(), "git clone --conf=core.fsmonitor='rm -rf .' r")).refusal,
    ).toContain("denied by policy: rm");
  });

  it("reads and ordinary writes stay quiet", async () => {
    for (const text of [
      "git config --get user.name",
      "git config --get-r user",
      "git config user.name Someone",
      "git clone r",
    ]) {
      expect((await inspect(box(), text)).unresolved, text).toEqual([]);
    }
  });
});

describe("git reaches its repository through symlinks physically", () => {
  const protectedGit = (): LocalSandbox => box({ antiLeak: { forbiddenPaths: [".git"] } });
  it.each([
    "git -C nested/link commit -m y",
    "cd nested/link && git commit -m y",
    "git -C nested/link/.. commit -m y",
    "git -C sub commit -m y",
  ])("%s writes the protected .git and is refused", async (text) => {
    expect((await inspect(protectedGit(), text)).refusal).toContain("git commit writes .git");
  });

  it("another repository still runs", async () => {
    expect((await inspect(protectedGit(), "git -C nested commit -m y")).refusal).toBeUndefined();
  });
});

describe("a cd does not take git away from the protected repository unless it certainly left it", () => {
  const protectedGit = (): LocalSandbox => box({ antiLeak: { forbiddenPaths: [".git"] } });
  it.each([
    "cd sub && git -C .. commit --allow-empty -m y",
    "cd sub; git -C .. commit --allow-empty -m y",
    "cd sub && cd .. && git commit --allow-empty -m y",
    "mkdir n && cd n && git -C .. commit --allow-empty -m y",
    "cd sub && git -C .. update-ref -d refs/heads/keep",
    "false && cd nested; git commit -m y",
    "(cd nested); git commit -m y",
    "cd nested | true; git commit -m y",
    "echo $(cd nested); git commit -m y",
    "cd nested; cd -; git commit -m y",
    "pushd nested; popd; git commit -m y",
    "pushd -n nested; git commit -m y",
    "cd nested x; git commit -m y",
    "D=.; false && D=nested; cd $D; git commit -m y",
    "cd() { :; }; cd nested; git commit -m y",
    "cd nested; git -C .. commit -m y",
    "mv nested gone; cd nested; git commit -m y",
    "cd nested </nonexistent; git commit -m y",
    "cd -x nested; git commit -m y",
    "cd nested; command -p cd ..; git commit -m y",
    "cd nested; builtin cd ..; git commit -m y",
    "cd nested; eval 'cd ..'; git commit -m y",
    "cd nested; trap 'cd ..' DEBUG; git commit -m y",
    "cd nested; . ./x.sh; git commit -m y",
    "cd nested; env -C .. git commit -m y",
    "cd nested; find .. -maxdepth 0 -execdir git commit -m y ';'",
  ])("%s is refused before it runs", async (text) => {
    expect((await inspect(protectedGit(), text)).refusal).toMatch(/git \S+ writes \.git/);
  });

  it.each([
    "cd nested && git commit -m y",
    "cd nested; git commit -m y",
    "cd -- nested && git add .",
    "cd sub && git -C ../nested commit -m y",
  ])("%s writes another repository and runs", async (text) => {
    expect((await inspect(protectedGit(), text)).refusal).toBeUndefined();
  });

  it("a git write after a cd the guard cannot follow is asked about", async () => {
    const inspection = await inspect(protectedGit(), 'cd "$NOPE" && git commit -m y');
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.factor)).toContain("unresolvable_path_shape");
  });

  it("with a real repository, its refs are what they were", async () => {
    const repo = await mkdtemp(path.join(tmpdir(), "omega-cd-git-"));
    const git = (...args: string[]): string =>
      execFileSync("git", ["-c", "user.name=Ada", "-c", "user.email=ada@example.com", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    try {
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "first");
      git("branch", "keep");
      await mkdir(path.join(repo, "sub"));
      const refs = git("show-ref");
      const sandbox = new LocalSandbox({
        mode: "local",
        root: repo,
        inheritEnv: false,
        env: {
          HOME: repo,
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          GIT_AUTHOR_NAME: "Ada",
          GIT_AUTHOR_EMAIL: "ada@example.com",
          GIT_COMMITTER_NAME: "Ada",
          GIT_COMMITTER_EMAIL: "ada@example.com",
        },
        antiLeak: { forbiddenPaths: [".git"] },
      });
      for (const text of [
        "cd sub && git -C .. commit --allow-empty -m y",
        "cd sub; git -C .. commit --allow-empty -m y",
        "cd sub && cd .. && git commit --allow-empty -m y",
        "mkdir n && cd n && git -C .. commit --allow-empty -m y",
        "cd sub && git -C .. update-ref -d refs/heads/keep",
      ]) {
        await expect(sandbox.run({ command: "bash", args: ["-lc", text] }), text).rejects.toThrow(
          /writes \.git, which this sandbox protects/,
        );
        expect(git("show-ref"), text).toBe(refs);
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
