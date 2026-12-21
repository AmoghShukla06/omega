import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSandbox, type ModelProvider, type ModelRequest } from "@omega/core";
import { createHarnessAgent, type CreateHarnessAgentOptions } from "./create-harness-agent.js";
import { leanProfile, pythonSessionProfile, pythonSessionReplaceProfile } from "./profiles.js";

const roots: string[] = [];
const python = spawnSync("python3", ["--version"], { encoding: "utf8", timeout: 5_000 });
const noPython = python.error !== undefined || python.status !== 0;
if (noPython) console.warn(`Skipping real python_session persistence test: python3 --version failed (${python.error?.message ?? python.stderr ?? python.status}).`);

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function task() {
  // Keep Unix socket paths short even on hosts with a long os.tmpdir().
  const workdir = mkdtempSync("/tmp/psl-");
  roots.push(workdir);
  return { taskId: "dedicated-container", goal: "Complete the task.", workdir, maxTurns: 6 };
}

function profile(replace = false) {
  const factory = replace ? pythonSessionReplaceProfile : pythonSessionProfile;
  return factory({ organs: leanProfile().organs, webSearch: false, toolConcurrency: 1 });
}

function scripted(cells: readonly string[] = ["x = 41", "print(x + 1)"]) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "task-container-script", supports: ["text"],
    generate: vi.fn(async (request: ModelRequest) => {
      requests.push(request);
      const code = cells[requests.length - 1];
      return code === undefined ? { content: "Done." } : {
        content: "",
        toolCalls: [{ id: `cell-${requests.length}`, name: "python_session", arguments: { op: "exec", code } }]
      };
    })
  };
  return { requests, provider };
}

// The intersection lets the new behavior reach runtime assertions on the unmodified BASE.
function harness(options: CreateHarnessAgentOptions & { readonly dedicatedTaskContainer?: boolean }) {
  return createHarnessAgent({ sandboxKind: "local", ...options });
}

function reply(requests: readonly ModelRequest[], id: string): unknown {
  const message = requests.at(-1)?.messages.find((entry) => entry.role === "tool" && entry.toolCallId === id);
  expect(message, `model received ${id} tool result`).toBeDefined();
  return JSON.parse(String(message?.content)) as unknown;
}

describe("python_session offered tools with the full arm composition (long-horizon organs)", () => {
  for (const replace of [false, true]) {
    it(`prints the ${replace ? "replace" : "alongside"} tool list without running python`, async () => {
      const offered: string[][] = [];
      const provider: ModelProvider = {
        id: "full-composition-script", supports: ["text"],
        generate: vi.fn(async (request: ModelRequest) => {
          if (request.tools.length > 0) offered.push(request.tools.map((tool) => tool.name));
          return { content: "Done." };
        })
      };
      const factory = replace ? pythonSessionReplaceProfile : pythonSessionProfile;
      const result = await harness({ profile: factory(), provider, dedicatedTaskContainer: true }).runTask(task());
      expect(result.status).not.toBe("failed");
      const main = offered.find((names) => names.includes("python_session")) ?? [];
      console.log(`OFFERED_TOOLS_FULL ${replace ? "python-session-v1-replace" : "python-session-v1"} (${main.length}): ${main.join(", ")}`);
      expect(main).toContain("python_session");
      for (const name of ["shell", "terminal_exec", "file_read"]) expect(main.includes(name)).toBe(!replace);
    }, 60_000);
  }
});

describe("python_session in a dedicated task container", () => {
  it.skipIf(noPython)("runs python_session on the local sandbox when dedicatedTaskContainer is set", async () => {
    // Exercise both default LocalSandbox construction and a host-supplied real LocalSandbox.
    for (const injected of [false, true]) {
      const input = task();
      const { provider, requests } = scripted();
      const sandbox = injected ? createSandbox({ mode: "local", root: input.workdir, inheritEnv: true }) : undefined;
      const run = sandbox === undefined ? undefined : vi.spyOn(sandbox, "run");
      const result = await harness({
        profile: profile(), provider, dedicatedTaskContainer: true,
        ...(sandbox === undefined ? {} : { sandboxFor: () => sandbox })
      }).runTask(input);
      expect(result.status).toBe("completed");
      const offered = requests[0]?.tools.map((tool) => tool.name) ?? [];
      if (!injected) console.log(`OFFERED_TOOLS python-session-v1 (${offered.length}): ${offered.join(", ")}`);
      expect(offered).toContain("python_session");
      expect(reply(requests, "cell-1")).toMatchObject({ ok: true });
      expect(reply(requests, "cell-2")).toMatchObject({ ok: true, stdout: expect.stringContaining("42") });
      // The session's driver, kernel and socket never outlive the task in its own workspace.
      expect(readdirSync(input.workdir).filter((name) => name.includes("omega-py-") || name.startsWith(".opy-"))).toEqual([]);
      // Session files are removed before artifacts are listed, so none are reported as task outputs.
      expect(JSON.stringify(result.artifacts ?? [])).not.toMatch(/\.opy-|omega-py-|driver\.py|kernel\.py/);
      if (run !== undefined) {
        const operations = run.mock.calls.flatMap(([command]) => command.args?.includes("client")
          ? [(JSON.parse(command.stdin ?? "{}") as { op?: string }).op] : []);
        expect(operations.slice(-2)).toEqual(["kill_all", "stop"]);
      }
    }
  }, 30_000);

  it("keeps refusing the local sandbox without dedicatedTaskContainer", async () => {
    for (const injected of [false, true]) {
      for (const flag of [undefined, false]) {
        const input = task();
        const { provider } = scripted();
        const sandbox = injected ? createSandbox({ mode: "local", root: input.workdir, inheritEnv: true }) : undefined;
        const result = await harness({
          profile: profile(), provider,
          ...(flag === undefined ? {} : { dedicatedTaskContainer: flag }),
          ...(sandbox === undefined ? {} : { sandboxFor: () => sandbox })
        }).runTask(input);
        expect(result.status).toBe("failed");
        expect(result.error).toMatch(/persistent task sandbox/);
        expect(provider.generate).not.toHaveBeenCalled();
      }
    }
  });

  it("still refuses sandbox mode none with dedicatedTaskContainer", async () => {
    const { provider } = scripted();
    const sandbox = createSandbox({ mode: "none" });
    const run = vi.spyOn(sandbox, "run");
    const result = await harness({
      profile: profile(), provider, dedicatedTaskContainer: true, sandboxFor: () => sandbox
    }).runTask(task());
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/persistent task sandbox/);
    expect(provider.generate).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("replace mode offers python_session and removes the replaced tools under dedicatedTaskContainer", async () => {
    const { provider, requests } = scripted([]);
    const result = await harness({ profile: profile(true), provider, dedicatedTaskContainer: true }).runTask(task());
    expect(result.status).toBe("completed");
    const offered = requests[0]?.tools.map((tool) => tool.name) ?? [];
    console.log(`OFFERED_TOOLS python-session-v1-replace (${offered.length}): ${offered.join(", ")}`);
    expect(offered).toContain("python_session");
    for (const name of ["shell", "terminal_exec", "file_read"]) expect(offered).not.toContain(name);
  });

  it("a workspace root too long for the session socket fails the tool call, not the task", async () => {
    const input = task();
    const workdir = `${input.workdir}/${"w".repeat(90)}`;
    mkdirSync(workdir, { recursive: true });
    const { provider, requests } = scripted(["x = 41"]);
    const result = await harness({ profile: profile(), provider, dedicatedTaskContainer: true }).runTask({ ...input, workdir });
    expect(result.status).toBe("completed");
    expect(reply(requests, "cell-1")).toMatchObject({ ok: false, error: { code: "session_unavailable" } });
  });

  it("removes the session directory when bootstrap fails after writing the driver", async () => {
    const input = task();
    const { provider, requests } = scripted(["x = 41"]);
    const sandbox = createSandbox({ mode: "local", root: input.workdir, inheritEnv: true });
    const originalWrite = sandbox.writeFile.bind(sandbox);
    vi.spyOn(sandbox, "writeFile").mockImplementation(async (path, contents) => {
      if (String(path).endsWith("/kernel.py")) throw new Error("disk full");
      return originalWrite(path, contents);
    });
    const result = await harness({ profile: profile(), provider, dedicatedTaskContainer: true, sandboxFor: () => sandbox }).runTask(input);
    expect(result.status).toBe("completed");
    expect(reply(requests, "cell-1")).toMatchObject({ ok: false, error: { code: "session_unavailable" } });
    expect(readdirSync(input.workdir).filter((name) => name.startsWith(".opy-"))).toEqual([]);
  });

  it("a missing python3 fails the tool call, not the run", async () => {
    const input = task();
    const { provider, requests } = scripted(["x = 41"]);
    const sandbox = createSandbox({ mode: "local", root: input.workdir, inheritEnv: true });
    const originalRun = sandbox.run.bind(sandbox);
    const run = vi.spyOn(sandbox, "run").mockImplementation(async (command) => command.command === "python3"
      ? { exitCode: 127, stdout: "", stderr: "python3: not found", timedOut: false }
      : originalRun(command));
    const result = await harness({
      profile: profile(), provider, dedicatedTaskContainer: true, sandboxFor: () => sandbox
    }).runTask(input);
    expect(result.status).toBe("completed");
    expect(reply(requests, "cell-1")).toMatchObject({ ok: false, error: { code: "session_unavailable" } });
    expect(run.mock.calls.some(([command]) => command.command === "python3" && command.args?.includes("supervisor"))).toBe(true);
  });
});
