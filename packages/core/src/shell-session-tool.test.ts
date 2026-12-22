import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { InMemoryPermissionStore, PermissionController, ToolPermissionRequiredError } from "./permissions.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject, Sandbox, SandboxCommandResult, SandboxRunCommand, ToolDefinition, ToolExecutionContext } from "./types.js";

/**
 * createShellSessionTool: cwd and env carry across the calls of one run, and every call stays one `sandbox.run`
 * of the baseline `shell`, so the sandbox's own guards and the grant check still apply. Each test imports the
 * module on its own so a missing module fails that test by name.
 */
let root: string;
const originalOmegaShell = process.env.OMEGA_SHELL;

beforeAll(() => {
  process.env.OMEGA_SHELL = "bash";
});
afterAll(() => {
  if (originalOmegaShell === undefined) delete process.env.OMEGA_SHELL;
  else process.env.OMEGA_SHELL = originalOmegaShell;
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-shell-session-"));
  mkdirSync(join(root, "sub"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const load = () => import("./shell-session-tool.js");

interface Fake extends Sandbox {
  readonly events: string[];
}

/** A real local sandbox whose `run` is asynchronous (so calls can overlap), with the call's `env` on top of the process env. */
function fakeSandbox(): Fake {
  const abs = (p: string): string => (isAbsolute(p) ? p : join(root, p));
  const events: string[] = [];
  return {
    mode: "local",
    events,
    run(cmd: SandboxRunCommand): Promise<SandboxCommandResult> {
      events.push("start");
      return new Promise((resolve) => {
        const child = spawn(cmd.command, cmd.args ?? [], { cwd: abs(cmd.cwd ?? "."), env: { ...process.env, ...cmd.env }, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, cmd.timeoutMs ?? 60_000);
        child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
        child.on("close", (code) => {
          clearTimeout(timer);
          events.push("end");
          resolve({ exitCode: timedOut ? 1 : (code ?? 1), stdout, stderr, timedOut });
        });
      });
    },
    async readFile() { return ""; },
    async writeFile() {},
    async realPath(p: string) { return realpathSync(abs(p)); }
  } as Fake;
}

/** A command stub that returns zsh's `export NAME='value'` probe format without requiring zsh on the VM. */
function zshProbeSandbox(): Fake {
  const events: string[] = [];
  let greeting = "";
  return {
    mode: "local",
    events,
    async run(cmd: SandboxRunCommand): Promise<SandboxCommandResult> {
      const script = cmd.args?.[1];
      if (typeof script !== "string") throw new Error("expected shell probe script");
      const match = /echo (__OMEGA_SESSION_[0-9a-f]+)_BEGIN/u.exec(script);
      if (match === null) throw new Error("expected shell probe marker");
      if (script.includes("export SESSION_GREETING")) greeting = "hello world";
      const output = script.includes('echo "[$SESSION_GREETING]"') ? `[${greeting}]\n` : "";
      const marker = match[1];
      return {
        exitCode: 0,
        stdout: `${output}${marker}_BEGIN\n${realpathSync(root)}\nexport SESSION_GREETING='${greeting}'\n${marker}_END\n`,
        stderr: ""
      };
    },
    async readFile() { return ""; },
    async writeFile() {},
    async realPath(p: string) { return isAbsolute(p) ? p : join(realpathSync(root), p); }
  } as Fake;
}

const context = (sandbox: Sandbox, runId = "run-1"): ToolExecutionContext => ({ sandbox, runId, traceId: "trace-1", sessionId: "s-1", agent: { id: "a", name: "a", instructions: "x", model: "m", tools: [] } }) as unknown as ToolExecutionContext;
const stdoutOf = (result: unknown): string => String((result as JsonObject).stdout);
const sessionOf = (result: unknown): JsonObject => (result as JsonObject).session as JsonObject;

describe("createShellSessionTool", () => {
  it("cd into a subfolder carries to the next call", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const ctx = context(fakeSandbox());
    const first = await kit.tool.execute({ command: "cd sub && echo moved" }, ctx);
    expect(stdoutOf(first)).toBe("moved\n");
    expect(sessionOf(first).cwd).toBe("sub");
    expect(sessionOf(first).updated).toBe(true);
    const second = await kit.tool.execute({ command: "pwd" }, ctx);
    expect(stdoutOf(second).trim()).toBe(join(realpathSync(root), "sub"));
    expect(sessionOf(second).cwd).toBe("sub");
    expect((second as JsonObject).exitCode).toBe(0);
  });

  it("an exported variable carries to the next call and unset drops it", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const ctx = context(fakeSandbox());
    const first = await kit.tool.execute({ command: "export SESSION_GREETING='hello world'" }, ctx);
    expect(sessionOf(first).envCarried).toBe(1);
    const second = await kit.tool.execute({ command: 'echo "[$SESSION_GREETING]"' }, ctx);
    expect(stdoutOf(second)).toBe("[hello world]\n");
    const third = await kit.tool.execute({ command: "unset SESSION_GREETING" }, ctx);
    expect(sessionOf(third).envCarried).toBe(0);
    const fourth = await kit.tool.execute({ command: 'echo "[$SESSION_GREETING]"' }, ctx);
    expect(stdoutOf(fourth)).toBe("[]\n");
  });

  it("carries zsh's portable export format between calls", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool({ shell: { name: "zsh", executable: "zsh", source: "OMEGA_SHELL" } });
    const ctx = context(zshProbeSandbox());
    const first = await kit.tool.execute({ command: "export SESSION_GREETING='hello world'" }, ctx);
    expect(sessionOf(first).envCarried).toBe(1);
    const second = await kit.tool.execute({ command: 'echo "[$SESSION_GREETING]"' }, ctx);
    expect(stdoutOf(second)).toBe("[hello world]\n");
  });

  it("restart true resets cwd and env to the start", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const ctx = context(fakeSandbox());
    await kit.tool.execute({ command: "cd sub && export KEPT_VALUE=1" }, ctx);
    const restarted = await kit.tool.execute({ restart: true }, ctx);
    expect(restarted).toEqual({ restarted: true });
    const after = await kit.tool.execute({ command: 'pwd; echo "[$KEPT_VALUE]"' }, ctx);
    expect(stdoutOf(after)).toBe(`${realpathSync(root)}\n[]\n`);
    expect(sessionOf(after).cwd).toBe(".");
    expect(sessionOf(after).envCarried).toBe(0);
    const withCommand = await kit.tool.execute({ restart: true, command: "echo fresh" }, ctx);
    expect(stdoutOf(withCommand)).toBe("fresh\n");
  });

  it("a cd outside the sandbox root is refused and the session cwd is unchanged", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const ctx = context(fakeSandbox());
    await kit.tool.execute({ command: "cd sub" }, ctx);
    const escaped = await kit.tool.execute({ command: "cd ../.." }, ctx);
    expect(sessionOf(escaped).cwdRefused).toBe(true);
    expect(sessionOf(escaped).cwd).toBe("sub");
    const after = await kit.tool.execute({ command: "pwd" }, ctx);
    expect(stdoutOf(after).trim()).toBe(join(realpathSync(root), "sub"));
    const absolute = await kit.tool.execute({ command: "cd /" }, ctx);
    expect(sessionOf(absolute).cwdRefused).toBe(true);
    expect(sessionOf(absolute).cwd).toBe("sub");
  });

  it("secret-named and shell-control variables are not carried", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const ctx = context(fakeSandbox());
    const first = await kit.tool.execute(
      {
        command:
          "export MY_API_KEY=k1 DB_PASSWORD=p1 PATH=/nonexistent:$PATH IFS=, LD_PRELOAD=/nonexistent/x.so BASH_ENV=/nonexistent/env PROMPT_COMMAND='echo hacked' PLAIN_VALUE=kept"
      },
      ctx
    );
    expect(sessionOf(first).envCarried).toBe(1);
    const second = await kit.tool.execute({ command: 'echo "[$MY_API_KEY][$DB_PASSWORD][$IFS_UNUSED][$LD_PRELOAD][$BASH_ENV][$PROMPT_COMMAND][$PLAIN_VALUE]"; command -v ls >/dev/null && echo path-ok' }, ctx);
    expect(stdoutOf(second)).toBe("[][][][][][][kept]\npath-ok\n");
  });

  it("the probe block and carried values do not reach the tool result or its evidence", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const ctx = context(fakeSandbox());
    const first = await kit.tool.execute({ command: "export VISIBLE_THING=$(printf 'carried-%s' value-123); echo done" }, ctx);
    const second = await kit.tool.execute({ command: "echo again" }, ctx);
    for (const result of [first, second]) {
      const text = JSON.stringify(result);
      expect(text).not.toContain("carried-value-123");
      expect(text).not.toContain("declare -x");
      expect(text).not.toContain("__OMEGA");
      expect(text).not.toContain(realpathSync(root));
    }
    expect(stdoutOf(first)).toBe("done\n");
    expect(stdoutOf(second)).toBe("again\n");
    expect(Object.keys(sessionOf(second)).sort()).toEqual(["cwd", "envCarried", "updated"]);
  });

  it("an exiting or timed-out command keeps the previous state and says updated false", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const ctx = context(fakeSandbox());
    await kit.tool.execute({ command: "cd sub && export STAYS=1" }, ctx);
    const exited = await kit.tool.execute({ command: "cd .. && export STAYS=2 && exit 3" }, ctx);
    expect((exited as JsonObject).exitCode).toBe(3);
    expect(sessionOf(exited).updated).toBe(false);
    expect(sessionOf(exited).cwd).toBe("sub");
    const timedOut = await kit.tool.execute({ command: "cd .. && exec sleep 5", timeoutMs: 1_200 }, ctx);
    expect((timedOut as JsonObject).timedOut).toBe(true);
    expect(sessionOf(timedOut).updated).toBe(false);
    const after = await kit.tool.execute({ command: 'pwd; echo "[$STAYS]"' }, ctx);
    expect(stdoutOf(after)).toBe(`${join(realpathSync(root), "sub")}\n[1]\n`);
    // A command that fails but reaches the end still updates the session and keeps its own exit status.
    const failed = await kit.tool.execute({ command: "cd .. ; false" }, ctx);
    expect((failed as JsonObject).exitCode).toBe(1);
    expect(sessionOf(failed).updated).toBe(true);
    expect(sessionOf(failed).cwd).toBe(".");
  }, 30_000);

  it("each run has its own session, and afterAgent or close discards it", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const sandbox = fakeSandbox();
    await kit.tool.execute({ command: "cd sub" }, context(sandbox, "run-a"));
    const other = await kit.tool.execute({ command: "pwd" }, context(sandbox, "run-b"));
    expect(stdoutOf(other).trim()).toBe(realpathSync(root));
    expect(kit.size).toBe(2);
    expect(kit.close("run-a")).toBe(true);
    expect(kit.close("run-a")).toBe(false);
    expect(kit.size).toBe(1);
    const fresh = await kit.tool.execute({ command: "pwd" }, context(sandbox, "run-a"));
    expect(stdoutOf(fresh).trim()).toBe(realpathSync(root));
    expect(kit.size).toBe(2);
    expect(typeof kit.middleware.afterAgent).toBe("function");
    await kit.middleware.afterAgent?.({
      agentId: "a",
      input: "go",
      output: "done",
      context: { runId: "run-a" } as never
    });
    expect(kit.size).toBe(1);
    await kit.middleware.afterAgent?.({ agentId: "a", input: "go", output: "done", context: { runId: "run-b" } as never });
    expect(kit.size).toBe(0);
  });

  it("two concurrent calls in one run execute one after the other", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const sandbox = fakeSandbox();
    const ctx = context(sandbox);
    await kit.tool.execute({ command: "true" }, ctx);
    sandbox.events.length = 0;
    const [slow, quick] = await Promise.all([
      kit.tool.execute({ command: "sleep 0.4; cd sub; echo slow" }, ctx),
      kit.tool.execute({ command: "pwd" }, ctx)
    ]);
    expect(stdoutOf(slow)).toBe("slow\n");
    expect(stdoutOf(quick).trim()).toBe(join(realpathSync(root), "sub"));
    expect(sandbox.events).toEqual(["start", "end", "start", "end"]);
  }, 30_000);

  it("the sandbox denylist still refuses a program inside a session", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool();
    const sandbox = new LocalSandbox({ mode: "local", root, commandDenylist: ["curl"] });
    const ctx = context(sandbox);
    await expect(kit.tool.execute({ command: "curl --version" }, ctx)).rejects.toThrow(/curl/);
    await expect(kit.tool.execute({ command: "cd sub && curl --version" }, ctx)).rejects.toThrow(/curl/);
    const allowed = await kit.tool.execute({ command: "cd sub && echo fine" }, ctx);
    expect(stdoutOf(allowed)).toBe("fine\n");
    expect(sessionOf(allowed).cwd).toBe("sub");
  });

  it("a writing line needs a grant and a read-only line does not", async () => {
    const { createShellSessionTool } = await load();
    const controller = new PermissionController(new InMemoryPermissionStore());
    const kit = createShellSessionTool({ permissionController: controller });
    const ctx = context(new LocalSandbox({ mode: "local", root }));
    await expect(kit.tool.execute({ command: "echo hi > written.txt" }, ctx)).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(existsSync(join(root, "written.txt"))).toBe(false);
    const readOnly = await kit.tool.execute({ command: "pwd" }, ctx);
    expect((readOnly as JsonObject).exitCode).toBe(0);
    expect(sessionOf(readOnly).updated).toBe(true);
  });

  it("refuses an out-of-range numeric option, without naming the value", async () => {
    const { createShellSessionTool, ShellSessionError } = await load();
    const bad: [string, unknown][] = [
      ["maxEnvVars", 987_654],
      ["maxEnvVars", 1.5],
      ["maxEnvValueChars", 0],
      ["maxSessions", 0],
      ["maxTimeoutMs", 999],
      ["maxOutputChars", 12],
      ["defaultTimeoutMs", 0],
      ["defaultTimeoutMs", 3_600_001]
    ];
    for (const [name, value] of bad) {
      let caught: unknown;
      try {
        createShellSessionTool({ [name]: value } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(ShellSessionError);
      expect((caught as { code: string }).code).toBe("invalid_option");
      const message = (caught as Error).message;
      expect(message).toContain(name);
      expect(message).not.toContain(String(value));
    }
    expect(() => createShellSessionTool({ maxTimeoutMs: 5_000, defaultTimeoutMs: 6_000 })).toThrow(ShellSessionError);
    const kit = createShellSessionTool({ maxTimeoutMs: 5_000 });
    const ctx = context(fakeSandbox());
    for (const timeoutMs of [0, 5_001, 1.5]) {
      await expect(kit.tool.execute({ command: "true", timeoutMs }, ctx)).rejects.toMatchObject({ code: "invalid_input" });
    }
  });

  it("maxEnvVars and maxEnvValueChars bound what carries", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool({ maxEnvVars: 2, maxEnvValueChars: 8 });
    const ctx = context(fakeSandbox());
    const result = await kit.tool.execute({ command: "export AAA_ONE=1 AAA_TWO=2 AAA_THREE=3 AAA_LONG=123456789012" }, ctx);
    expect(sessionOf(result).envCarried).toBe(2);
    expect(Number(sessionOf(result).envDropped)).toBe(2);
    const noEnv = createShellSessionTool({ carryEnv: false, carryCwd: false });
    const ctx2 = context(fakeSandbox());
    await noEnv.tool.execute({ command: "cd sub; export NOT_CARRIED=1" }, ctx2);
    const after = await noEnv.tool.execute({ command: 'pwd; echo "[$NOT_CARRIED]"' }, ctx2);
    expect(stdoutOf(after)).toBe(`${realpathSync(root)}\n[]\n`);
  });

  it("runs the line as it is when the sandbox refuses the probe, and keeps no state", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool({ loginShell: false });
    const sandbox = new LocalSandbox({ mode: "local", root, commandAllowlist: ["bash", "echo"] });
    const ctx = context(sandbox);
    const result = await kit.tool.execute({ command: "echo plain" }, ctx);
    expect(stdoutOf(result)).toBe("plain\n");
    expect(sessionOf(result).updated).toBe(false);
    await expect(kit.tool.execute({ command: "ls" }, ctx)).rejects.toThrow(/commandAllowlist/);
  });

  it("a boolean option that is not true or false throws a TypeError naming the option and not the value", async () => {
    const { createShellSessionTool } = await load();
    const bad: [string, unknown][] = [["carryEnv", "yes-secret-9"], ["carryCwd", 1], ["loginShell", "no-secret-9"]];
    for (const [name, value] of bad) {
      let caught: unknown;
      try {
        createShellSessionTool({ [name]: value } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toBe(`createShellSessionTool: ${name} must be true or false.`);
      expect((caught as Error).message).not.toContain(String(value));
    }
    expect(() => createShellSessionTool({ carryEnv: false, carryCwd: true, loginShell: false })).not.toThrow();
  });

  it("the directory carries when the sandbox's realPath reports a different root than the shell, as in a container", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool({ loginShell: false });
    const sandbox: Sandbox = { ...fakeSandbox(), async realPath(p: string) { return join("/host-side-root", p); } };
    const ctx = context(sandbox);
    const first = await kit.tool.execute({ command: "cd sub && echo moved" }, ctx);
    expect(sessionOf(first).cwdRefused).toBeUndefined();
    expect(sessionOf(first).cwd).toBe("sub");
    const second = await kit.tool.execute({ command: "pwd" }, ctx);
    expect(stdoutOf(second).trim()).toBe(join(realpathSync(root), "sub"));
  });

  it("no exported value reaches the result when the sandbox drops the middle of the output", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool({ loginShell: false });
    const sandbox = new LocalSandbox({ mode: "local", root, maxOutputBytes: 256 });
    const ctx = context(sandbox);
    const result = await kit.tool.execute({ command: "export TAIL_SECRET_VALUE=$(printf 'tail-%s' value-77); printf '%0300d\\n' 0" }, ctx);
    const text = JSON.stringify(result);
    expect(text).not.toContain("__OMEGA_SESSION");
    expect(text).not.toContain("declare -");
    expect(text).not.toContain("tail-value-77");
    expect(sessionOf(result).updated).toBe(false);
  });

  it("a readonly exported variable does not stop the session from updating", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool({ loginShell: false });
    const ctx = context(fakeSandbox());
    const first = await kit.tool.execute({ command: "cd sub && export KEPT_READONLY=1 && readonly KEPT_READONLY" }, ctx);
    expect(sessionOf(first).updated).toBe(true);
    expect(sessionOf(first).cwd).toBe("sub");
    expect(sessionOf(first).envCarried).toBe(1);
    const second = await kit.tool.execute({ command: 'echo "[$KEPT_READONLY]"' }, ctx);
    expect(stdoutOf(second)).toBe("[1]\n");
  });

  it("a failed first probe is not run again on every call of the run", async () => {
    const { createShellSessionTool } = await load();
    const kit = createShellSessionTool({ loginShell: false });
    const inner = fakeSandbox();
    let probesAlone = 0;
    const sandbox: Sandbox = {
      ...inner,
      run(cmd: SandboxRunCommand): Promise<SandboxCommandResult> {
        const line = cmd.args?.[1];
        if (typeof line === "string" && line.startsWith("__omega_status=")) {
          probesAlone += 1;
          return Promise.reject(new Error("probe failed"));
        }
        return inner.run(cmd);
      }
    };
    const ctx = context(sandbox);
    for (const word of ["one", "two", "three"]) {
      const result = await kit.tool.execute({ command: `echo ${word}` }, ctx);
      expect(stdoutOf(result)).toBe(`${word}\n`);
      expect(sessionOf(result).updated).toBe(false);
    }
    expect(probesAlone).toBe(1);
  });

  it("a line the grant check refuses starts no process, not even the first probe", async () => {
    const { createShellSessionTool } = await load();
    const controller = new PermissionController(new InMemoryPermissionStore());
    const kit = createShellSessionTool({ permissionController: controller, loginShell: false });
    const sandbox = fakeSandbox();
    await expect(kit.tool.execute({ command: "echo hi > written.txt" }, context(sandbox))).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(sandbox.events).toEqual([]);
  });

  it("createShellSessionTool and ShellSessionError are exported from the package root", async () => {
    const root2: Record<string, unknown> = { ...(await import("./index.js")) };
    expect(typeof root2.createShellSessionTool).toBe("function");
    expect(typeof root2.ShellSessionError).toBe("function");
    expect(root2.SHELL_SESSION_LIMITS).toBeTypeOf("object");
  }, 60_000);
});

// Keeps the type import used even if a test above is edited out.
export type _ShellSessionToolUnderTest = ToolDefinition;
