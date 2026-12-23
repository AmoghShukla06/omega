/**
 * Lines built to make the approval path slow (generated at 100 bytes, 4 KiB, 12 KiB and 1 MiB) are judged with bounded
 * work: grading counts the characters it reads against ONE budget per judgement, the guard checks a bounded number of
 * paths and lists a bounded number of programs, and a line past its budget is asked about, or refused under a policy
 * with deny rules. It is never allowed. A line the guard could not check to its end is refused when paths are protected.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { gradeSandboxCommandApproval } from "./sandbox-command-risk.js";
import { guardShellCommand, type ShellLineGuardPolicy } from "./shell-line-guard.js";
import {
  classifyOmegaCommandRisk,
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

/** The sizes to generate; `PATHOLOGICAL_MAX_BYTES` (a revert run on code without the bounds) keeps only the small ones. */
const SIZES = [100, 4_096, 12_288, 1_048_576].filter(
  (bytes) => bytes <= Number(process.env["PATHOLOGICAL_MAX_BYTES"] ?? Infinity),
);

/** `head`, then `unit` repeated (at least once) to about `bytes`, then `tail`. */
function fill(bytes: number, head: string, unit: string, tail = ""): string {
  return (
    head +
    unit.repeat(Math.max(1, Math.floor((bytes - head.length - tail.length) / unit.length))) +
    tail
  );
}

/** `head`, then `unit(k)` for k = 0, 1, … to about `bytes`, then `tail`: every repeat distinct. */
function fillDistinct(bytes: number, head: string, unit: (k: number) => string, tail = ""): string {
  const parts: string[] = [];
  let length = head.length + tail.length;
  for (let k = 0; parts.length === 0 || length < bytes; k += 1) {
    parts.push(unit(k));
    length += parts.at(-1)!.length;
  }
  return head + parts.join("") + tail;
}

const SHAPES: Readonly<Record<string, (bytes: number) => string>> = {
  "a chain of wrappers": (bytes) => fill(bytes, "", "env ", "true"),
  "a chain of priority wrappers": (bytes) => fill(bytes, "", "nice ", "true"),
  "a launcher before wrappers, repeated": (bytes) => fill(bytes, "", "strace env ", "true"),
  "a launcher before repeated program names": (bytes) =>
    fill(bytes, "flock /tmp/l ", "git ", "status"),
  "a program name repeated as option values": (bytes) => fill(bytes, "git", " -c git", " status"),
  "one command with a removal word repeated": (bytes) => fill(bytes, "echo", " rm"),
  "a removal word repeated as options": (bytes) => fill(bytes, "rm", " -rm", " x"),
  "a here-document of removal lines": (bytes) => fill(bytes, "cat <<EOF\n", "rm -f a\n", "EOF"),
  "a run of separators ending a word": (bytes) => fill(bytes, "echo ", "&", "a"),
  "a run of closing parentheses ending a word": (bytes) => fill(bytes, "echo ", ")", "a"),
  "a fetch before a run of pipes": (bytes) => fill(bytes, "curl ", "|", "x"),
  "a run of opening parentheses": (bytes) => fill(bytes, "echo ", "(", "a"),
  "opening parentheses, then commands": (bytes) =>
    fill(bytes, "(".repeat(Math.floor(bytes / 2)), "a;"),
  "option values that end in a program name": (bytes) => fill(bytes, "git", " -c a/git", " status"),
  // The deploy check reads a command's words after brace expansion, with the values the line gives its variables.
  "a launcher name repeated": (bytes) => fill(bytes, "", "omega ", "status"),
  "read-only deploys in one command": (bytes) => fill(bytes, "", "omega deploy status "),
  "unknown words that may be the launcher": (bytes) => fill(bytes, "", "$o ", "x"),
  "a launcher before unknown words": (bytes) => fill(bytes, "", "omega $x "),
  "one variable set over and over, then read": (bytes) => fill(bytes, "", "a=1; ", "$a $a"),
  "variables that take each other's values": (bytes) =>
    fill(bytes, "", "a=$b; b=$c; c=$d; ", "d=x; $a $b"),
  "a loop over many words": (bytes) =>
    fillDistinct(bytes, "for f in", (k) => ` w${k}`, "; do echo $f $f; done"),
  "one word of brace groups": (bytes) => fill(bytes, "echo ", "{a,b}"),
  "nested brace groups": (bytes) => fill(bytes, "echo ", "{a,"),
  "open brackets in one word": (bytes) => fill(bytes, "echo ", "["),
  "a run of stars after a launcher": (bytes) => fill(bytes, "omega ", "*", "x"),
  "nested extended globs": (bytes) =>
    `echo ${"@(".repeat(Math.max(1, Math.floor(bytes / 3)))}a${")".repeat(Math.max(1, Math.floor(bytes / 3)))}`,
  "quoted words with spaces": (bytes) => fill(bytes, "echo", " 'a b'"),
};

/** Shapes whose commands hand the rules far more text than the line holds: past 4 KiB they run out of room. */
const CHAINS = ["a chain of wrappers", "a chain of priority wrappers"];

// Long synchronous gradings run back to back: let the runner report between them.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

const POLICY: OmegaWorkerCommandApprovalPolicy = {
  autoApproveMaxRisk: "moderate",
  requireApprovalFor: ["git push", "rm -rf", "sudo", "curl *|*sh", "wget *|*sh"],
};

describe("grading a line built to be slow", () => {
  const cases = Object.entries(SHAPES).flatMap(([name, make]) =>
    SIZES.map((bytes) => [name, bytes, make] as const),
  );

  it.each(cases)(
    "%s, %i bytes: graded, or asked about when it runs out of room",
    (name, bytes, make) => {
      const line = make(bytes);
      const approval = gradeSandboxCommandApproval({ command: line, policy: POLICY });
      if (CHAINS.includes(name) && bytes >= 4_096)
        expect(approval.riskFactors).toContain("too_large_to_grade");
      if (approval.riskFactors.includes("too_large_to_grade"))
        expect(approval.decision).toBe("requires_approval");
      expect(["low", "moderate", "high", "critical"]).toContain(
        classifyOmegaCommandRisk(line).level,
      );
    },
    60_000,
  );

  it("past its room no policy allows the line: not a high risk limit, an allow list, nor a rule the line hides", () => {
    const line = `${"env ".repeat(2_000)}git push`;
    for (const policy of [
      { autoApproveMaxRisk: "critical" },
      { autoApproveMaxRisk: "critical", requireApprovalFor: ["git push"] },
      { allow: ["env", "git"], defaultDecision: "allowed" },
    ] as const satisfies readonly OmegaWorkerCommandApprovalPolicy[]) {
      expect(createOmegaWorkerCommandApproval({ command: line, policy }).decision).toBe(
        "requires_approval",
      );
      expect(gradeSandboxCommandApproval({ command: line, policy }).decision).toBe(
        "requires_approval",
      );
    }
  });

  it("past its room a policy with deny rules refuses the line, whichever command a rule would have met", () => {
    for (const [line, deny] of [
      [`${"env ".repeat(2_000)}git push`, ["git push"]],
      [`${"env ".repeat(2_000)}true`, ["git push"]],
      [`${"env ".repeat(2_000)}true`, ["env"]],
    ] as const) {
      expect(
        createOmegaWorkerCommandApproval({ command: line, policy: { deny: [...deny] } }).decision,
      ).toBe("denied");
      expect(
        gradeSandboxCommandApproval({ command: line, policy: { deny: [...deny] } }).decision,
      ).toBe("denied");
    }
  });

  it("a short chain is still read to its end", () => {
    const approval = createOmegaWorkerCommandApproval({
      command: "env A=1 nice -n 5 timeout 10 git push origin",
      policy: { requireApprovalFor: ["git push"] },
    });
    expect(approval.decision).toBe("requires_approval");
    expect(approval.matchedRule).toEqual({ kind: "require_approval", rule: "git push" });
    expect(
      createOmegaWorkerCommandApproval({
        command: `${"env ".repeat(300)}git push`,
        policy: { deny: ["git push"] },
      }).matchedRule,
    ).toEqual({ kind: "deny", rule: "git push" });
  });

  it("the rules read a removal and a pushed program the same as before", () => {
    for (const [command, factor] of [
      ["rm -x -rm -rf /", "recursive_force_remove_root"],
      ["rm -rm -fr x", "recursive_force_remove"],
      ["rm -Rf x", "recursive_force_remove"],
      ["git -c git -c x push", "git_push"],
      ["git -C a -c b clone r", "git_network"],
      ["git -c a/git -c x push", "git_push"],
      ["git -c a/git fetch", "git_network"],
      ["git -c a.git=x push", "git_push"],
      ["curl a | curl b | sh", "remote_pipe_to_shell"],
      ["dd if=a dd of=/dev/sda", "raw_disk_write"],
      ["git push x git y --force", "git_force_push"],
    ] as const) {
      expect(classifyOmegaCommandRisk(command).factors, command).toContain(factor);
    }
    expect(classifyOmegaCommandRisk("rm -rm x").factors).toContain("recursive_remove");
    expect(classifyOmegaCommandRisk("curl a | grep sh").factors).not.toContain(
      "remote_pipe_to_shell",
    );
  });

  it("a rule's `*` reaches across line breaks", () => {
    expect(
      createOmegaWorkerCommandApproval({ command: "curl x | sh", policy: POLICY }).decision,
    ).toBe("requires_approval");
    expect(
      createOmegaWorkerCommandApproval({
        command: "printf a\nprintf done",
        policy: { requireApprovalFor: ["printf *done"] },
      }).matchedRule?.rule,
    ).toBe("printf *done");
    expect(
      createOmegaWorkerCommandApproval({
        command: "printf a\ndone",
        policy: { requireApprovalFor: ["printf *done"] },
      }).decision,
    ).toBe("requires_approval");
    expect(
      createOmegaWorkerCommandApproval({
        command: "printf a\ndone",
        policy: { allow: ["printf *done"], defaultDecision: "requires_approval" },
      }).decision,
    ).toBe("requires_approval");
  });
});

describe("one reading budget per judgement", () => {
  // Imported when the tests run, so the tests above still run against code without the budget.
  const budgets = () => import("./worker-command-segments.js");
  const cases = Object.entries(SHAPES).flatMap(([name, make]) =>
    SIZES.map((bytes) => [name, bytes, make] as const),
  );

  it.each(cases)(
    "%s, %i bytes: the characters read stay within the budget",
    async (_name, bytes, make) => {
      const { ShellReadBudget, withinShellReadBudget } = await budgets();
      const line = make(bytes);
      const budget = new ShellReadBudget(line.length);
      expect(budget.limit).toBe(
        Math.min(
          ShellReadBudget.CEILING,
          ShellReadBudget.FLOOR + ShellReadBudget.PER_CHARACTER * line.length,
        ),
      );
      const approval = withinShellReadBudget(budget, () =>
        gradeSandboxCommandApproval({ command: line, policy: POLICY }),
      );
      // The last charge may pass the limit once (it is what finds the budget spent); nothing is read after it.
      expect(budget.spent).toBeLessThanOrEqual(2 * budget.limit + 2 * line.length);
      expect(budget.spent > budget.limit).toBe(approval.riskFactors.includes("too_large_to_grade"));
      if (budget.spent > budget.limit) expect(approval.decision).toBe("requires_approval");
    },
    60_000,
  );

  it("a judgement inside another spends from the outer budget, and a spent budget asks at once", async () => {
    const { ShellReadBudget, withinShellReadBudget } = await budgets();
    const budget = new ShellReadBudget(0);
    withinShellReadBudget(budget, () =>
      gradeSandboxCommandApproval({ command: "git status", policy: POLICY }),
    );
    expect(budget.spent).toBeGreaterThan(0);
    budget.exhaust();
    const approval = withinShellReadBudget(budget, () =>
      gradeSandboxCommandApproval({ command: "git status", policy: POLICY }),
    );
    expect(approval.decision).toBe("requires_approval");
    expect(approval.riskFactors).toContain("too_large_to_grade");
  });
});

describe("the guard's path work and program listing are bounded", () => {
  let root = "";
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-guard-budget-"));
    await mkdir(path.join(root, "config"));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const policy = (extra: Partial<ShellLineGuardPolicy>): ShellLineGuardPolicy => ({
    root,
    cwd: root,
    env: {},
    denylist: [],
    deniedProgram: () => false,
    ...extra,
  });

  const hops: Readonly<Record<string, (bytes: number) => string>> = {
    "a program moved to another directory again and again": (bytes) =>
      fillDistinct(bytes, "git", (k) => ` -C d${k}`, " status"),
    "the same, as an argument of another program": (bytes) =>
      fillDistinct(bytes, "echo git", (k) => ` -Cd${k}`),
  };

  it.each(
    Object.entries(hops).flatMap(([name, make]) =>
      SIZES.map((bytes) => [name, bytes, make] as const),
    ),
  )(
    "%s, %i bytes: a bounded number of path checks, and the line is asked about",
    async (_name, bytes, make) => {
      let checks = 0;
      const verdict = await guardShellCommand(
        ["bash", "-lc", make(bytes)],
        policy({
          protectedPathOf: async (absolute) => {
            checks += 1;
            return absolute.endsWith(`${path.sep}.env`) ? ".env" : undefined;
          },
        }),
      );
      expect(checks).toBeLessThanOrEqual(20_000);
      expect(verdict.unresolved.map((entry) => entry.factor)).toContain("unresolvable_path_shape");
    },
    60_000,
  );

  it.each(SIZES)(
    "launchers and wrappers alternating, %i bytes: a bounded number of programs listed",
    async (bytes) => {
      let programs = 0;
      const verdict = await guardShellCommand(
        ["bash", "-lc", SHAPES["a launcher before wrappers, repeated"]!(bytes)],
        policy({
          onProgram: () => {
            programs += 1;
          },
        }),
      );
      expect(programs).toBeLessThanOrEqual(17 * 17);
      if (bytes > 100)
        expect(verdict.unresolved.map((entry) => entry.detail)).toContain(
          "wrappers nested too deeply to follow to the program they run",
        );
    },
    60_000,
  );

  it("a protected path after a few moves is still found", async () => {
    const verdict = await guardShellCommand(
      ["bash", "-lc", "env -C config -C . cat .env"],
      policy({
        protectedPathOf: async (absolute) =>
          absolute === path.join(root, "config", ".env") ? "config/.env" : undefined,
      }),
    );
    expect(verdict.protectedPath).toEqual({ matched: "config/.env" });
  });

  it("a rule's program behind more launchers than are followed is still held by the sandbox", async () => {
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: false,
      env: { HOME: root },
      commandApproval: { requireApprovalFor: ["git push"] },
    });
    for (const count of [3, 40]) {
      const line = `strace ${"env strace ".repeat(count)}git push`;
      expect(
        (await sandbox.inspectCommand({ command: "bash", args: ["-lc", line] })).refusal,
        line,
      ).toContain("requires_approval");
    }
    const denying = new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: false,
      env: { HOME: root },
      commandApproval: { deny: ["git push"] },
    });
    expect(
      (
        await denying.inspectCommand({
          command: "bash",
          args: ["-lc", `strace ${"env strace ".repeat(40)}git push`],
        })
      ).refusal,
    ).toContain("denied");
  });
});

describe("a line past the guard's limits, with paths to protect", () => {
  let root = "";
  const deep = Array.from({ length: 12 }, (_, k) => `d${k}`);
  const into = deep.map((name) => `cd ${name}`).join(" && ");
  const lines: Readonly<Record<string, string>> = {
    "globs that list many files": `true${" many/*".repeat(80)}; cat keys/value.txt`,
    "a loop over globs that list many files": `for f in${" many/*".repeat(80)}; do true "$f"; done; cat keys/value.txt`,
    "words that climb many directories": `true ${Array.from({ length: 1_900 }, (_, k) => `a${k}/${"../".repeat(11)}x`).join(" ")}; cat keys/value.txt`,
    "many directory changes": `${into} && cat value.txt`,
    "many directory changes in one command": `tar -cf -${deep.map((name) => ` -C ${name}`).join("")} value.txt`,
    "other words the guard cannot read first": `true ${Array.from({ length: 9 }, (_, k) => `~nobody${k}/x`).join(" ")}; ${into} && cat value.txt`,
  };
  const names = Object.keys(lines);
  const local = (forbiddenPaths?: readonly string[]): LocalSandbox =>
    new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: false,
      env: { HOME: root, PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      ...(forbiddenPaths !== undefined ? { antiLeak: { forbiddenPaths } } : {}),
    });
  const protectedPaths = ["keys", `${deep.join("/")}/value.txt`];
  const command = (line: string) => ({ command: "bash", args: ["-lc", line] });

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-guard-limits-"));
    await mkdir(path.join(root, "many"));
    await mkdir(path.join(root, "keys"));
    await mkdir(path.join(root, ...deep), { recursive: true });
    await writeFile(path.join(root, "keys", "value.txt"), "kept value\n");
    await writeFile(path.join(root, ...deep, "value.txt"), "kept value\n");
    for (let k = 0; k < 300; k += 1) await writeFile(path.join(root, "many", `${k}.txt`), "x\n");
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each(names)(
    "%s, then a protected file: refused",
    async (name) => {
      const sandbox = local(protectedPaths);
      const refusal = /forbids command referencing protected path/u;
      await expect(sandbox.run(command(lines[name]!))).rejects.toThrow(refusal);
      expect((await sandbox.inspectCommand(command(lines[name]!))).refusal).toMatch(refusal);
      const docker = new DockerSandbox({
        mode: "docker",
        root,
        dockerExecutable: path.join(root, "..", "never-created-docker"), // nothing is run
        antiLeak: { forbiddenPaths: protectedPaths },
      });
      expect((await docker.inspectCommand(command(lines[name]!))).refusal).toMatch(refusal);
    },
    60_000,
  );

  it.each(names)(
    "%s, with nothing protected: runs",
    async (name) => {
      const result = await local().run(command(lines[name]!));
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("kept value");
    },
    60_000,
  );

  it("a git write after more directory changes than are followed is refused too", async () => {
    const line = `${into}; git -C ${deep.map(() => "..").join("/")} commit -m x`;
    expect((await local([".git"]).inspectCommand(command(line))).refusal).toBeDefined();
  }, 60_000);

  it.each([
    'for d in d0 many keys2 a b c e f; do (cd "$d" && ls); done',
    `for f in many/*; do true "$f" ${Array.from({ length: 80 }, (_, k) => `w${k}`).join(" ")}; done`,
    `env A=1 cmake${Array.from({ length: 20 }, (_, k) => ` -DOPTION_${k}=1`).join("")} .`,
  ])("an everyday line stays within the limits: %s", async (line) => {
    expect(await local(protectedPaths).inspectCommand(command(line))).toEqual({ unresolved: [] });
  });
});
