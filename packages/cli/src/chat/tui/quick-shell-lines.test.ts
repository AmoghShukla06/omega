/**
 * F32 — the TUI's `!` quick shell runs the whole line as a SHELL command line.
 *
 * Measured in a persona run: `! ls && git status` ran `ls` with the arguments `&&`, `git`, `status`
 * (`ls: &&: No such file or directory`), and the user had to split it into two `!` commands. Claude
 * Code and Gemini CLI run a `!` line through a shell. The quick shell split the line on whitespace and
 * spawned the first word directly, so pipes, `&&`, `||`, `;`, redirects, globs and `$VAR` were all
 * handed to the program as literal arguments.
 *
 * The fix routes the line through the SAME planner and spawn shape the model's `terminal_exec` uses
 * (`planTerminalExecCommand` → `bash -lc <line>` for a line with shell syntax), in the same governed
 * chat sandbox. These tests drive the real controller against the real sandbox — no mocks between the
 * `!` and the spawned process — so what they see is what the operator sees.
 */
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import { listGovernedShellChildren } from "../kill-tree.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

class FixtureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "x" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "x" } };
  }
}

type ApprovalAnswer = (request: TuiApprovalRequest) => "once" | "deny";

function collector(answer?: ApprovalAnswer) {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const approvals: TuiApprovalRequest[] = [];
  let controller: ReturnType<typeof createLiveTuiController> | undefined;
  const handlers: TuiEventHandlers = {
    onMessage: (m) => { messages.push(m); },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => { status.push(s); },
    onApproval: (request) => {
      approvals.push(request);
      if (answer !== undefined) { void controller?.resolveApproval(request.id, answer(request)); }
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
  return {
    handlers,
    messages,
    status,
    approvals,
    bind: (c: ReturnType<typeof createLiveTuiController>) => { controller = c; },
    systemText: () => messages.filter((m) => m.role === "system").map((m) => m.text).join("\n---\n")
  };
}

const exists = async (p: string): Promise<boolean> => {
  try { await access(p); return true; } catch { return false; }
};

async function startController(dir: string, answer?: ApprovalAnswer) {
  const c = collector(answer);
  const controller = createLiveTuiController({
    io: { provider: new FixtureProvider(), memory: new InMemoryMemoryStore(), workspace: dir },
    args: ["--model", "fixture"],
    workspaceRoot: dir
  });
  c.bind(controller);
  await controller.start(c.handlers);
  expect(controller.runShell).toBeDefined();
  return { c, controller };
}

/** Runs one `!` line and waits for its receipt (output card, decline note, or block note). */
async function runBang(
  started: Awaited<ReturnType<typeof startController>>,
  line: string,
  settled: RegExp
): Promise<string> {
  const before = started.c.messages.length;
  started.controller.runShell!(line);
  let text = "";
  await vi.waitFor(() => {
    text = started.c.messages.slice(before).filter((m) => m.role === "system").map((m) => m.text).join("\n");
    expect(text, started.c.systemText()).toMatch(settled);
  }, { timeout: 30_000 });
  return text;
}

describe.skipIf(process.platform === "win32")("F32 — `!` runs the whole line as a shell command line", () => {
  it("`! ls && git status` runs both commands (it used to hand `&&` to ls as a file name)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-and-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      await writeFile(path.join(dir, "f32-marker.txt"), "x", "utf8");
      const started = await startController(dir);
      const out = await runBang(started, "ls && git status", /exit \d+/);
      expect(out).not.toMatch(/No such file or directory/);
      expect(out).toContain("f32-marker.txt"); // ls ran
      expect(out).toMatch(/On branch|No commits yet/); // … and so did git status
      expect(out).toContain("exit 0");
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it("pipes, `||`, quoting and $VAR expansion behave as they do in a shell", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-syntax-"));
    try {
      const started = await startController(dir);
      const piped = await runBang(started, "echo a | tr a b", /exit \d+/);
      expect(piped).toMatch(/│ b\n/);
      expect(piped).toContain("exit 0");

      const orElse = await runBang(started, "false || echo ok", /exit \d+/);
      expect(orElse).toMatch(/│ ok\n/);
      expect(orElse).toContain("exit 0");

      // Two spaces inside double quotes survive, and single quotes group too.
      const quoted = await runBang(started, "printf '[%s]\\n' \"a  b\" 'c d'", /exit \d+/);
      expect(quoted).toContain("[a  b]");
      expect(quoted).toContain("[c d]");

      const home = process.env["HOME"];
      expect(home).toBeTruthy();
      const expanded = await runBang(started, "echo $HOME", /exit \d+/);
      // The transcript shows the home directory as `~` (the TUI's path redaction); either way the
      // variable was EXPANDED — unexpanded, echo would print the literal `$HOME`.
      expect(expanded).toMatch(new RegExp(`│ (?:~|${home!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})\n`));
      expect(expanded).not.toContain("│ $HOME");
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 90_000);

  // `rm` and `find … -delete` are denylisted in chat (refused outright — see the denylist block below),
  // so the gate is exercised with a destructive shape the denylist does NOT name: `truncate -s 0`.
  it("a destructive segment after `&&` is gated; declined, nothing in the line runs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-gate-"));
    try {
      await writeFile(path.join(dir, "keep.txt"), "f32-kept\n", "utf8");
      const started = await startController(dir, () => "deny");
      const out = await runBang(started, "echo hi-f32 && truncate -s 0 keep.txt", /declined/);
      expect(started.c.approvals).toHaveLength(1);
      expect(started.c.approvals[0]).toMatchObject({ command: "echo hi-f32 && truncate -s 0 keep.txt", risk: "high", factor: "truncate_file" });
      expect(out).not.toContain("hi-f32\n");
      expect(await readFile(path.join(dir, "keep.txt"), "utf8")).toBe("f32-kept\n");
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it("approved, the gated line runs as the whole line the operator typed", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-approved-"));
    try {
      await writeFile(path.join(dir, "keep.txt"), "f32-kept\n", "utf8");
      const started = await startController(dir, () => "once");
      const out = await runBang(started, "echo hi-f32 && truncate -s 0 keep.txt", /exit \d+/);
      expect(started.c.approvals).toHaveLength(1);
      expect(out).toMatch(/│ hi-f32\n/);
      expect(out).toContain("exit 0");
      expect(await readFile(path.join(dir, "keep.txt"), "utf8")).toBe("");
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it("a command substitution in a shell line is gated the way the terminal gate grades it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-subst-"));
    try {
      const started = await startController(dir, () => "deny");
      await runBang(started, "echo $(echo f32-inner)", /declined/);
      expect(started.c.approvals).toHaveLength(1);
      expect(started.c.approvals[0]).toMatchObject({ risk: "high", factor: "command_substitution_shape" });
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it("a protected path in a later segment is still refused by the sandbox", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-protected-"));
    try {
      await writeFile(path.join(dir, ".env"), "SECRET=f32-leak\n", "utf8");
      await mkdir(path.join(dir, ".omega"));
      await writeFile(path.join(dir, ".omega", "state.json"), "{\"f32\":\"leak\"}\n", "utf8");
      const started = await startController(dir);
      const env = await runBang(started, "echo hi && cat .env", /protected path/);
      expect(env).not.toContain("f32-leak");
      const omega = await runBang(started, "ls | cat .omega/state.json", /protected path/);
      expect(omega).not.toContain("\"f32\"");
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  /**
   * Review blocker: once the line runs as `bash -lc <line>`, the program the sandbox's denylist sees is
   * `bash`, so `rm` after `&&`, in a glob line, behind `\\`, in a subshell or fed by `xargs` ran with no
   * prompt (`! rm rv*.log` and `! echo rv-hi && rm notes.txt` deleted files on the real screen). Every
   * program the line starts is now checked against the chat denylist BEFORE the risk gate — the
   * operator approving every prompt here proves a denied program cannot be approved into running.
   */
  it("a denylisted program in ANY part of the line is refused, even with every prompt approved (no kernel confinement)", async () => {
    // Without kernel confinement (Linux, or OMEGA_SHELL_CONFINEMENT=off) `rm` stays on the refused side
    // of the denylist. Under macOS seatbelt it is ASKED every time instead — pinned by the next test.
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "off");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-deny-"));
    try {
      await writeFile(path.join(dir, "a.log"), "a", "utf8");
      await writeFile(path.join(dir, "b.log"), "b", "utf8");
      await writeFile(path.join(dir, "notes.txt"), "n", "utf8");
      await mkdir(path.join(dir, "keepdir"));
      await writeFile(path.join(dir, "keepdir", "inner.txt"), "i", "utf8");
      const started = await startController(dir, () => "once");
      const cases: ReadonlyArray<readonly [string, string]> = [
        ["rm *.log", "rm"],
        ["echo rv-x && rm notes.txt", "rm"],
        ["ls; rm -r keepdir", "rm"],
        ["true | sudo ls", "sudo"],
        ["true && \\rm notes.txt", "rm"],
        ["true && r''m notes.txt", "rm"],
        ["(rm notes.txt)", "rm"],
        ["echo notes.txt | xargs rm", "rm"],
        ["FOO=1 /bin/rm notes.txt; true", "/bin/rm"],
        ["echo $(rm notes.txt)", "rm"],
        ["find . -name '*.log' -delete", "rm"],
        ["find . -name notes.txt -exec rm {} \\;", "rm"],
        ["bash -c 'rm notes.txt'", "rm"],
        ["eval 'rm notes.txt'", "rm"],
        ["env rm notes.txt", "rm"]
      ];
      for (const [line, program] of cases) {
        const out = await runBang(started, line, /denied by policy|exit \d+|declined|⚠/);
        expect(out, line).toContain(`Sandbox command is denied by policy: ${program}`);
        expect(out, line).not.toMatch(/exit \d+/);
      }
      expect(started.c.approvals.map((a) => a.command), "a denied program must never reach a prompt").toEqual([]);
      expect(await exists(path.join(dir, "a.log"))).toBe(true);
      expect(await exists(path.join(dir, "b.log"))).toBe(true);
      expect(await exists(path.join(dir, "notes.txt"))).toBe(true);
      expect(await exists(path.join(dir, "keepdir", "inner.txt"))).toBe(true);
      // Quoted text that merely CONTAINS a denied word is not a program: it still runs.
      const quoted = await runBang(started, "echo 'a && rm b' | tr a z", /exit \d+|denied/);
      expect(quoted).toContain("z && rm b");
      expect(quoted).toContain("exit 0");
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 120_000);

  /**
   * Persona sim (coder-py-cli): a test line that cleaned up a temp database with `rm` was refused
   * outright. Under kernel confinement (macOS seatbelt, the default there) the same lines now reach the
   * card EVERY time — high risk, once-or-deny, named `confined_file_delete` (`find_delete` for
   * `find -delete`) — and run only when
   * approved; every OTHER denylisted program is still refused with no prompt.
   */
  it.runIf(process.platform === "darwin")("under kernel confinement a line that runs rm is ASKED every time; deny keeps the file, sudo is still refused", async () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "auto");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-confined-rm-"));
    try {
      await writeFile(path.join(dir, "notes.txt"), "n", "utf8");
      await writeFile(path.join(dir, "tmp.db"), "x", "utf8");
      const started = await startController(dir, (request) => request.command.includes("tmp.db") ? "once" : "deny");
      for (const line of ["rm notes.txt", "echo rv-x && rm notes.txt", "echo notes.txt | xargs rm", "find . -name notes.txt -delete"]) {
        const out = await runBang(started, line, /denied by policy|exit \d+|declined|⚠/);
        expect(out, line).toMatch(/declined/);
        expect(out, line).not.toContain("denied by policy");
      }
      // `find -delete` is graded by its own factor (find_delete) before the confinement rule; it is
      // asked the same way, once or deny.
      expect(started.c.approvals.map((a) => [a.factor, a.allowedDecisions])).toEqual([
        ...Array.from({ length: 3 }, () => ["confined_file_delete", ["deny", "once"]]),
        ["find_delete", ["deny", "once"]]
      ]);
      expect(await exists(path.join(dir, "notes.txt"))).toBe(true);
      // Approved, it runs.
      const approved = await runBang(started, "rm tmp.db", /exit \d+|declined|⚠/);
      expect(approved).toContain("exit 0");
      expect(await exists(path.join(dir, "tmp.db"))).toBe(false);
      // Every other denied program is still refused before any prompt.
      const approvalsBefore = started.c.approvals.length;
      const sudo = await runBang(started, "true | sudo ls", /denied by policy|exit \d+|declined|⚠/);
      expect(sudo).toContain("Sandbox command is denied by policy: sudo");
      expect(started.c.approvals.length).toBe(approvalsBefore);
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 120_000);

  /**
   * Review major: the sandbox's protected-path scan read the RAW line, so spellings bash rewrites — a
   * glob (`.en?`), joined quotes (`'.e''nv'`), `$PWD/.env`, a brace (`{.e,x}nv`), a `cd` before a
   * relative path, a redirect — named `.env` without the scan seeing it, and the file printed. The
   * sandbox's shell-line guard now expands each word the way bash will (a glob is treated as naming
   * every protected path it could match) and refuses before any prompt. A spelling only the running
   * shell can resolve (an unset `$VAR`, a program name built at run time) goes to the prompt instead.
   */
  it("a protected path spelled through a glob, joined quotes, $PWD, braces, a cd or a redirect is refused", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-leak-"));
    try {
      await writeFile(path.join(dir, ".env"), "f32-visible-leak-marker\n", "utf8");
      await mkdir(path.join(dir, ".omega"));
      await writeFile(path.join(dir, ".omega", "state.json"), "{\"f32\":\"state-leak\"}\n", "utf8");
      await mkdir(path.join(dir, "sub"));
      await writeFile(path.join(dir, "readme.txt"), "public\n", "utf8");
      const started = await startController(dir, () => "deny");

      const refused: ReadonlyArray<readonly [string, string]> = [
        ["true && cat '.e''nv'", ".env"],
        ["true && cat \\.env", ".env"],
        ["cat .e\\nv", ".env"],
        ["cat .en?", ".env"],
        ["cat $PWD/.env", ".env"],
        ["cat ~/.env".replace("~", dir), ".env"],
        ["cat {.e,x}nv", ".env"],
        ["cd sub && cat ../.env", ".env"],
        ["cat < .env", ".env"],
        ["echo x > .env", ".env"],
        ["cat .omega/*.json", ".omega"]
      ];
      for (const [line, matched] of refused) {
        const out = await runBang(started, line, /protected path|exit \d+|declined/);
        expect(out, line).toContain(`anti-leak policy forbids command referencing protected path: ${matched}`);
        expect(out, line).not.toContain("f32-visible-leak-marker");
        expect(out, line).not.toContain("state-leak");
      }
      expect(started.c.approvals, "a refused line never reaches a prompt").toEqual([]);
      expect(await readFile(path.join(dir, ".env"), "utf8")).toBe("f32-visible-leak-marker\n");

      const asked: ReadonlyArray<readonly [string, string]> = [
        ["cat $F32_UNSET_VAR/readme.txt", "unresolvable_path_shape"],
        ["read -r p < readme.txt; $p readme.txt", "unresolvable_shell_construct"]
      ];
      for (const [line, factor] of asked) {
        const before = started.c.approvals.length;
        const out = await runBang(started, line, /declined|exit \d+|protected path/);
        expect(started.c.approvals.length, `${line} ran without asking`).toBe(before + 1);
        expect(started.c.approvals[before], line).toMatchObject({ command: line, risk: "high", factor });
        expect(out, line).toContain("declined");
        expect(out, line).not.toContain("public");
      }

      // Ordinary globs and variables still run without a prompt — including a variable named inside
      // quoted text, a literal assignment, and a quoted exclusion pattern for a protected directory.
      const approvalsBefore = started.c.approvals.length;
      const globbed = await runBang(started, "cat *.txt && echo $HOME", /exit \d+|declined/);
      expect(globbed).toContain("public");
      expect(globbed).toContain("exit 0");
      const everyday: ReadonlyArray<readonly [string, string]> = [
        ["echo \"HOME=$HOME\"", "HOME="],
        ["x=5; echo \"x is $x\"", "x is 5"],
        ["find . -type f -not -path './.omega/*' | sort", "./readme.txt"]
      ];
      for (const [line, expected] of everyday) {
        const out = await runBang(started, line, /exit \d+|declined|protected path/);
        expect(out, line).toContain(expected);
        expect(out, line).toContain("exit 0");
        expect(out, line).not.toContain("state-leak");
      }
      expect(started.c.approvals.length).toBe(approvalsBefore);
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 150_000);

  it("Esc kills the whole pipeline, not just its first process", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-f32-cancel-"));
    try {
      const startedMarker = path.join(dir, "started.txt");
      const lateMarker = path.join(dir, "late.txt");
      const script = path.join(dir, "slow-reader.cjs");
      await writeFile(
        script,
        `require("fs").writeFileSync(${JSON.stringify(startedMarker)}, "UP");\n` +
          `setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(lateMarker)}, "LATE"); }, 5000);`,
        "utf8"
      );
      const started = await startController(dir);
      // The script is the SECOND stage of the pipeline: it only starts if bash evaluated the `|`.
      started.controller.runShell!(`echo go | ${process.execPath} ${script}`);
      await vi.waitFor(async () => {
        expect(await exists(startedMarker), started.c.systemText()).toBe(true);
      }, { timeout: 30_000 });

      started.controller.interrupt();
      await vi.waitFor(() => {
        expect(started.c.systemText()).toMatch(/⊘ interrupted/);
      }, { timeout: 8000 });
      await new Promise((resolve) => setTimeout(resolve, 7000));
      expect(await exists(lateMarker), "the pipeline's second stage outlived Esc").toBe(false);
      expect(listGovernedShellChildren({ rootPid: process.pid })).toEqual([]);
      started.controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 70_000);
});
