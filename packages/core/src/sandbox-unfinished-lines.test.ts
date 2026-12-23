import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSandbox, DockerSandbox, LocalSandbox, type LocalSandboxPolicy } from "./sandbox.js";
import { registerRemoteSandboxProvider } from "./sandbox-remote.js";
import { guardShellCommand } from "./shell-line-guard.js";

vi.setConfig({ testTimeout: 60_000 });

const LINE = `value=${"a".repeat(2_000)}; ${": $value; ".repeat(3_500)}`;
const command = { command: "bash", args: ["-lc", LINE] };
const TOO_LONG = "too long to check";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-unfinished-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function local(policy: Partial<LocalSandboxPolicy>): LocalSandbox {
  return new LocalSandbox({ mode: "local", root, ...policy });
}

describe("a line a sandbox could not check to its end", () => {
  it("runs as before in a sandbox with no rule about commands or paths", async () => {
    expect((await local({}).run(command)).exitCode).toBe(0);
  });

  it.each<[string, Partial<LocalSandboxPolicy>]>([
    ["an allowlist", { commandAllowlist: ["bash", ":"] }],
    [
      "a deny rule of command approval",
      { commandDenylist: ["rm"], commandApproval: { deny: ["git push"] } },
    ],
  ])("is refused with %s, and no yes is offered", async (_name, policy) => {
    const inspection = await local(policy).inspectCommand(command);
    expect(inspection.refusal).toBeTypeOf("string");
    expect(inspection.unresolved).toEqual([]);
    await expect(local(policy).run(command)).rejects.toThrow();
  });

  it("is refused by a sandbox that asks nobody", async () => {
    const sandbox = local({ commandDenylist: ["rm"] });
    expect((await sandbox.inspectCommand(command)).refusal).toContain(TOO_LONG);
    await expect(sandbox.run(command)).rejects.toThrow(TOO_LONG);
  });
  it("is put to a person by a sandbox that asks, and each run needs its own answer", async () => {
    const answers = [true, false];
    const asked: boolean[] = [];
    class AskingSandbox extends LocalSandbox {
      protected override mayStartUncheckedLine(starting: boolean): boolean {
        asked.push(starting);
        return !starting || answers.shift() === true;
      }
    }
    const sandbox = new AskingSandbox({ mode: "local", root, commandDenylist: ["rm"] });
    const inspection = await sandbox.inspectCommand(command);
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.unresolved[0]?.factor).toBe("line_not_fully_checked");
    expect(inspection.unresolved[0]?.detail).toContain(TOO_LONG);
    expect((await sandbox.run(command)).exitCode).toBe(0);
    await expect(sandbox.run(command)).rejects.toThrow(TOO_LONG);
    await sandbox.run({ command: "bash", args: ["-lc", ":"] });
    expect(asked).toEqual([false, true, true]);
  });
  it("is refused by the Docker sandbox, before Docker is started", async () => {
    const sandbox = new DockerSandbox({
      mode: "docker",
      root,
      image: "none",
      commandDenylist: ["rm"],
      dockerExecutable: path.join(root, "no-docker"),
    });
    await expect(sandbox.run(command)).rejects.toThrow(TOO_LONG);
    expect((await sandbox.inspectCommand(command)).refusal).toContain(TOO_LONG);
  });
  it("is refused by a remote sandbox, before a machine is started", async () => {
    const start = vi.fn();
    registerRemoteSandboxProvider("unfinished-lines", start);
    const sandbox = createSandbox({
      mode: "remote",
      provider: "unfinished-lines",
      commandDenylist: ["rm"],
      antiLeak: { forbiddenPaths: [".omega"] },
    } as Parameters<typeof createSandbox>[0]);
    await expect(sandbox.run(command)).rejects.toThrow(TOO_LONG);
    expect((await sandbox.inspectCommand!(command)).refusal).toContain(TOO_LONG);
    expect(start).not.toHaveBeenCalled();
  });
  it("is reported by the guard when the readers cannot follow its levels, with what was found before", async () => {
    let asked = 0;
    const verdict = await guardShellCommand(["bash", "-lc", "one; two"], {
      root,
      cwd: root,
      env: {},
      denylist: ["rm"],
      deniedProgram: () => {
        asked += 1;
        throw new RangeError("Maximum call stack size exceeded");
      },
    });
    expect(asked).toBeGreaterThan(0);
    expect(verdict.unfinished).toContain("nested too deeply");
    expect(verdict.unresolved[0]?.factor).toBe("unresolvable_shell_construct");
  });
});
