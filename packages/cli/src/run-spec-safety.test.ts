import { createServer, type IncomingMessage } from "node:http";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { installNetworkGuard } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initCommand } from "./init-command.js";

/** Loaded on use, so the cases that do not need it run against a build that lacks it. */
async function prepareRunSpecSandbox(...args: Parameters<typeof import("./run-spec-file.js")["prepareRunSpecSandbox"]>) {
  return (await import("./run-spec-file.js")).prepareRunSpecSandbox(...args);
}

/**
 * `omega run` as the framework audit probed it: the scaffold's sandbox root, what the model reads back
 * from a tool, and the release gate flag typed wrong or in its `=` form.
 */
describe("omega run", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;

  beforeAll(async () => {
    installNetworkGuard();
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), "omega-run-safety-")));
    prevCwd = process.cwd();
    process.chdir(tmp);
    const homeDir = path.join(tmp, "home");
    await mkdir(homeDir, { recursive: true });
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OMEGA_MODEL_API_KEY", "OMEGA_MODEL_BASE_URL"]) vi.stubEnv(key, "");
  });
  afterEach(async () => {
    process.chdir(prevCwd);
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  describe("the sandbox root", () => {
    it("a relative root resolves against the spec's folder and is created there, not in the shell's folder", async () => {
      const project = path.join(tmp, "project");
      const spec = { id: "a", name: "A", instructions: "x", model: "echo", sandbox: { mode: "local" as const, root: ".omega/workspace" } };
      await mkdir(path.join(tmp, "elsewhere"), { recursive: true });
      process.chdir(path.join(tmp, "elsewhere"));
      const prepared = await prepareRunSpecSandbox(spec, path.join("..", "project", "omega.agent.json"));
      expect(prepared.sandbox?.root).toBe(path.join(project, ".omega", "workspace"));
      expect((await stat(path.join(project, ".omega", "workspace"))).mode & 0o777).toBe(0o700);
      await expect(stat(path.join(tmp, "elsewhere", ".omega"))).rejects.toThrow();
    });

    it("leaves an absolute root, a root outside the spec's folder and a sandbox with no root as they are", async () => {
      const base = { id: "a", name: "A", instructions: "x", model: "echo" };
      const specPath = path.join(tmp, "p", "omega.agent.json");
      for (const sandbox of [{ mode: "local" as const, root: "/nonexistent-omega-root" }, { mode: "local" as const }, { mode: "none" as const }]) {
        expect((await prepareRunSpecSandbox({ ...base, sandbox }, specPath)).sandbox).toEqual(sandbox);
      }
      const outside = await prepareRunSpecSandbox({ ...base, sandbox: { mode: "local", root: "../sibling" } }, specPath);
      expect(outside.sandbox?.root).toBe(path.join(tmp, "sibling"));
      await expect(stat(path.join(tmp, "sibling"))).rejects.toThrow();
    });

    it("`omega run` on a fresh omega init project, from another folder, runs and leaves the workspace in the project", async () => {
      const project = path.join(tmp, "fresh");
      expect(await initCommand([project, "--model", "echo"], { stdout: { write: () => undefined } })).toBe(0);
      await rm(path.join(project, ".omega", "workspace"), { recursive: true, force: true }); // as in a clone: .omega/ is gitignored
      const r = await runCli(["run", "--spec", path.join(project, "omega.agent.json"), "--input", "hi"]);
      expect(r.stdout).toContain("Echo: hi");
      expect(r.code ?? 0).toBe(0);
      expect((await stat(path.join(project, ".omega", "workspace"))).isDirectory()).toBe(true);
    });
  });

  describe("a prompt typed after the command", () => {
    async function stubSpec(): Promise<string> {
      const project = path.join(tmp, "positional");
      expect(await initCommand([project, "--model", "echo"], { stdout: { write: () => undefined } })).toBe(0);
      return path.join(project, "omega.agent.json");
    }

    it("run --spec S <prompt> uses the prompt as the input, wherever the flags sit", async () => {
      const spec = await stubSpec();
      for (const argv of [["run", "--spec", spec, "greetings"], ["run", "greetings", "--spec", spec], ["run", "--spec=" + spec, "greetings"]]) {
        const r = await runCli(argv);
        expect(r.code ?? 0).toBe(0);
        expect(r.stdout).toContain("Echo: greetings");
        expect(r.stderr).not.toContain("no --input given");
      }
    });

    it("refuses a prompt given together with --input, with exit 2 and nothing run", async () => {
      const spec = await stubSpec();
      const workspace = path.join(path.dirname(spec), ".omega", "workspace");
      await rm(workspace, { recursive: true, force: true });
      const r = await runCli(["run", "--spec", spec, "--input", "one", "two"]);
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("omega run: the prompt was given twice, as --input and as a loose argument; give it once.\nNothing was run. `omega run --help` lists its options.\n");
      expect(r.stderr).not.toContain("Echo:");
      await expect(stat(workspace)).rejects.toThrow();
    });

    it("refuses more than one loose argument, with exit 2 and nothing run", async () => {
      const spec = await stubSpec();
      const r = await runCli(["run", "--spec", spec, "first", "second"]);
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("omega run: got 2 loose words; quote the prompt as one argument (\"like this\"), or give it as --input \"<text>\".\nNothing was run. `omega run --help` lists its options.\n");
      const three = await runCli(["run", "--spec", spec, "first", "second", "third"]);
      expect(three.code).toBe(2);
      expect(three.stderr).toContain("omega run: got 3 loose words; quote the prompt as one argument (\"like this\"), or give it as --input \"<text>\".\n");
    });

    it("never repeats the loose words it refuses (a prompt may carry a secret)", async () => {
      const spec = await stubSpec();
      const word = "sk-proj-LooseWordProbe00000000000000000";
      for (const argv of [["run", "--spec", spec, "first", word], ["run", "--spec", spec, "--input", "one", word]]) {
        const r = await runCli(argv);
        expect(r.code).toBe(2);
        expect(r.stdout + r.stderr).not.toContain(word);
        expect(r.stdout + r.stderr).not.toContain("LooseWordProbe");
      }
    });

    it("refuses a flag's value that is the name of one of its flags, which would also be read as that flag, in two lines ending in the help footer (workflow review P3, walk 2 E4)", async () => {
      const spec = await stubSpec();
      // --reason=--no-route-policy used to turn the promoted route policy off; --reason=--input --json printed JSON.
      for (const [token, value, argv] of [
        ["--reason", "--no-route-policy", ["run", "--spec", spec, "--reason=--no-route-policy"]],
        ["--reason", "--input", ["run", "--spec", spec, "--reason=--input", "--json"]],
        ["--reason", "--input", ["run", "--spec", spec, "--reason=--input", "--input", "real"]],
        ["--input", "--json", ["run", "--spec", spec, "--input=--json"]],
        ["--reason", "--durable", ["run", "--spec", spec, "--reason=--durable", "hello"]]
      ] as const) {
        const r = await runCli([...argv]);
        expect(r.code, argv.join(" ")).toBe(2);
        expect(r.stdout).toBe("");
        // The value is printed only because it IS one of omega run's flag names; the second line is the other refusals' footer.
        expect(r.stderr).toContain(`omega run: ${token} got "${value}", which is also an omega run flag, so it is ambiguous; give ${token} a different value.\nNothing was run. A prompt that starts with "--" goes after a bare --; \`omega run --help\` lists its options.\n`);
        expect(r.stderr).not.toContain("is the name of an omega run flag");
        expect(r.stderr).not.toContain("Echo:");
      }
    });

    it("prints exactly the two lines for the walk's --reason=--durable, and never the other words it was given", async () => {
      const spec = await stubSpec();
      const expected = `omega run: --reason got "--durable", which is also an omega run flag, so it is ambiguous; give --reason a different value.\nNothing was run. A prompt that starts with "--" goes after a bare --; \`omega run --help\` lists its options.\n`;
      // The spaced form `--reason --durable` is refused earlier, as a missing value, by the strict flag parser.
      for (const argv of [["run", "--spec", spec, "--reason=--durable", "sk-synthetic-RefusalWordProbe0000"], ["run", "--spec", spec, "--input", "SyntheticInputProbe", "--reason=--durable"]]) {
        const r = await runCli(argv);
        expect(r.code, argv.join(" ")).toBe(2);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain(expected);
        expect(r.stderr.split("omega run: ")).toHaveLength(2);
        expect(r.stderr).not.toContain("RefusalWordProbe");
        expect(r.stderr).not.toContain("SyntheticInputProbe");
      }
    });

    it("reads no flag after a bare --: a prompt that starts with -- is only the prompt", async () => {
      const spec = await stubSpec();
      const r = await runCli(["run", "--spec", spec, "--", "--json"]);
      expect(r.code ?? 0).toBe(0);
      expect(r.stdout).toContain("Echo: --json");
      expect(r.stdout.trimStart().startsWith("{")).toBe(false);
    });

    it("refuses a loose word that starts with - before --, and an empty prompt, with exit 2 and nothing run", async () => {
      const spec = await stubSpec();
      const dashed = await runCli(["run", "--spec", spec, "-x"]);
      expect(dashed.code).toBe(2);
      expect(dashed.stdout).toBe("");
      expect(dashed.stderr).toContain("omega run: a loose argument starts with - but is not an omega run flag; put a prompt that starts with - after a bare --, or give it as --input \"<text>\".\nNothing was run. `omega run --help` lists its options.\n");
      expect(dashed.stderr).not.toContain("-x");
      const empty = await runCli(["run", "--spec", spec, ""]);
      expect(empty.code).toBe(2);
      expect(empty.stdout).toBe("");
      expect(empty.stderr).toContain("omega run: the prompt is empty; type some text in quotes, or give it as --input \"<text>\".\nNothing was run. `omega run --help` lists its options.\n");
      const afterDashes = await runCli(["run", "--spec", spec, "--", "-later"]);
      expect(afterDashes.code ?? 0).toBe(0);
      expect(afterDashes.stdout).toContain("Echo: -later");
    });

    it("a prompt after -- is the input, and a value flag's value is not mistaken for a prompt", async () => {
      const spec = await stubSpec();
      const after = await runCli(["run", "--spec", spec, "--", "later"]);
      expect(after.code ?? 0).toBe(0);
      expect(after.stdout).toContain("Echo: later");
      const given = await runCli(["run", "--spec", spec, "--input", "hi"]);
      expect(given.code ?? 0).toBe(0);
      expect(given.stdout).toContain("Echo: hi");
    });
  });

  describe("tool results the model reads", () => {
    it("a secret in a tool result reaches the model as [REDACTED], not as the key", async () => {
      const secret = "sk-proj-R1clibRedactionProbe000000000000";
      const seen: unknown[] = [];
      const server = createServer(async (request, response) => {
        const body = JSON.parse(await readBody(request)) as { stream?: boolean; messages: { role: string; content?: unknown }[] };
        seen.push(body);
        const toolTurn = body.messages.some((message) => message.role === "tool");
        const message = toolTurn
          ? { role: "assistant", content: "done" }
          : { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: JSON.stringify({ q: secret }) } }] };
        const finish = toolTurn ? "stop" : "tool_calls";
        if (body.stream === true) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          const delta = toolTurn ? { role: "assistant", content: "done" } : { role: "assistant", tool_calls: [{ index: 0, ...message.tool_calls![0] }] };
          response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
          response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "c", object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const port = (server.address() as AddressInfo).port;
        await writeFile(path.join(tmp, "providers.json"), JSON.stringify({ providers: [{ id: "localfake", kind: "openai-compatible", baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: "LOCALFAKE_KEY", defaultModel: "fake-1" }] }));
        vi.stubEnv("OMEGA_PROVIDERS_FILE", path.join(tmp, "providers.json"));
        vi.stubEnv("LOCALFAKE_KEY", "local-test-key");
        await writeFile(path.join(tmp, "omega.agent.json"), JSON.stringify({ id: "a", name: "A", instructions: "Use lookup.", model: "echo", tools: ["lookup"] }));
        await writeFile(path.join(tmp, "omega.capabilities.json"), JSON.stringify({ protocol: "omega-project-capabilities/v0", tools: [{ name: "lookup", description: "Looks something up." }] }));
        const r = await runCli(["run", "--spec", "omega.agent.json", "--backend", "localfake", "--input", "go"]);
        // Only the one line on what ran (walk 2 S4); nothing else on stderr.
        expect(withoutStandInWarning(r.stderr)).toMatch(/^ran a \(omega\.agent\.json, model \S+\) · to run it in Studio and see each step: omega dev\n$/u);
        expect(r.stdout).toContain("done");
        const toolMessage = (seen.at(-1) as { messages: { role: string; content?: unknown }[] }).messages.find((message) => message.role === "tool");
        expect(JSON.stringify(toolMessage)).toContain("[REDACTED");
        expect(JSON.stringify(toolMessage)).not.toContain(secret);
      } finally {
        server.close();
      }
    });
  });

  describe("the release gate flag", () => {
    async function stubProject(): Promise<string> {
      const project = path.join(tmp, "gate");
      expect(await initCommand([project, "--model", "echo"], { stdout: { write: () => undefined } })).toBe(0);
      return path.join(project, "omega.agent.json");
    }

    it("--policy release blocks the stub scaffold (the control)", async () => {
      const spec = await stubProject();
      const r = await runCli(["run", "--spec", spec, "--input", "hi", "--policy", "release"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("Agent contract policy 'release' failed");
    });

    it("--policy=release is the same flag: the gate runs and blocks", async () => {
      const spec = await stubProject();
      const r = await runCli(["run", "--spec", spec, "--input", "hi", "--policy=release"]);
      expect(r.code).toBe(1);
      expect(r.stdout).not.toContain("Echo: hi");
      expect(r.stderr).toContain("Agent contract policy 'release' failed");
    });

    it("--polcy release is refused with exit 2 and a did-you-mean, and nothing runs", async () => {
      const spec = await stubProject();
      const r = await runCli(["run", "--spec", spec, "--input", "hi", "--polcy", "release"]);
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("omega run: unknown flag --polcy (did you mean --policy?)");
    });

    // `--policy` given no value passed the flag check, so the run read no contract policy and the stub scaffold
    // printed `Echo: hi` with exit 0: the release gate silently did nothing (PORT-4CD-FOLD3 verify MEDIUM-1).
    it.each([[["--policy"]], [["--policy", "--strict"]], [["--policy", "--"]], [["--policy="]]])(
      "run --spec S --input hi %j exits 2 with `omega run: --policy needs a value.`, and nothing runs",
      async (policyArgs) => {
        const spec = await stubProject();
        const workspace = path.join(path.dirname(spec), ".omega", "workspace");
        await rm(workspace, { recursive: true, force: true }); // a run that gets past the flag check creates it again
        const r = await runCli(["run", "--spec", spec, "--input", "hi", ...policyArgs]);
        expect(r.code).toBe(2);
        expect(r.stdout).toBe("");
        expect(r.stderr).toBe("omega run: --policy needs a value.\nNothing was run. `omega run --help` lists its options.\n");
        await expect(stat(workspace)).rejects.toThrow();
      }
    );

    it("a durable run with --policy given no value records no run", async () => {
      const spec = await stubProject();
      const runStore = path.join(tmp, "runs.json");
      const r = await runCli(["run", "--spec", spec, "--input", "hi", "--durable", "--run-store", runStore, "--policy"]);
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      await expect(stat(runStore)).rejects.toThrow();
    });

    // The controls: a value, given either way, still reaches the policy reader, which refuses a policy it does not know.
    it.each([[["--policy", "dev"], "dev"], [["--policy=dev"], "dev"], [["--policy=--odd"], "--odd"]])(
      "run --spec S --input hi %j passes the flag check and reads the value, as before",
      async (policyArgs, value) => {
        const spec = await stubProject();
        const r = await runCli(["run", "--spec", spec, "--input", "hi", ...policyArgs]);
        expect(r.code).toBe(1);
        expect(r.stdout).not.toContain("Echo: hi");
        expect(r.stderr).toContain(`Unknown contract policy '${value}'`);
      }
    );

    // `--input ""` passed the flag check as the value "", so the stub scaffold ran on an empty input (lead ruling 428 Q2).
    it('run --spec S --input "" exits 2 with `omega run: --input needs a value.`, and nothing runs', async () => {
      const spec = await stubProject();
      const workspace = path.join(path.dirname(spec), ".omega", "workspace");
      await rm(workspace, { recursive: true, force: true }); // a run that gets past the flag check creates it again
      const r = await runCli(["run", "--spec", spec, "--input", ""]);
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("omega run: --input needs a value.\nNothing was run. `omega run --help` lists its options.\n");
      await expect(stat(workspace)).rejects.toThrow();
    });

    // The controls: an input given either way still runs the stub scaffold, which echoes it.
    it.each([[["--input", "hi"]], [["--input=hi"]]])("run --spec S %j runs and echoes the input, as before", async (inputArgs) => {
      const spec = await stubProject();
      const r = await runCli(["run", "--spec", spec, ...inputArgs]);
      expect(r.code ?? 0).toBe(0);
      expect(r.stdout).toContain("Echo: hi");
      expect(r.stderr).not.toContain("no --input given");
    });

    // Release-candidate walk G7: no --input still runs on the default input, exit 0, and says so on stderr.
    it("run --spec S with no --input says on stderr that it uses the default input \"hello\", and still runs it", async () => {
      const spec = await stubProject();
      const r = await runCli(["run", "--spec", spec]);
      expect(r.code ?? 0).toBe(0);
      expect(r.stdout).toContain("Echo: hello");
      expect(r.stderr.split("\n")).toContain("omega run: no --input given; using the default input \"hello\"");
    });

    it("--imput and --durabel are refused too, instead of running on the default input or non-durably", async () => {
      const spec = await stubProject();
      for (const [flag, suggestion] of [["--imput", "--input"], ["--durabel", "--durable"]] as const) {
        const r = await runCli(["run", "--spec", spec, flag, ...(flag === "--imput" ? ["hi"] : [])]);
        expect(r.code, flag).toBe(2);
        expect(r.stderr, flag).toContain(`did you mean ${suggestion}?`);
      }
    });
  });
});

async function readBody(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

/**
 * `stderr` less exactly one warning: the once-per-process OMEGA_MODEL_FETCH_TEST_STAND_IN (core's TEST_FETCH_WARNING_CODE).
 * installNetworkGuard marks globalThis.fetch as a test stand-in, and the provider `--backend localfake` builds from
 * providers.json takes no `fetch` option, so the provider calls the guard's fetch and says so. Node's hint after a
 * process's first warning goes with it. Any other line, another warning's included, is kept.
 */
function withoutStandInWarning(stderr: string): string {
  return stderr
    .split("\n")
    // Core prints the notice as one plain line since 37baa9b6; the process-warning form is kept for older cores.
    .filter((line) => line !== "Omega is using a test stand-in for model calls (OMEGA_MODEL_FETCH_TEST_STAND_IN); real providers are not called.")
    .filter((line) => !/^\(node:\d+\) \[OMEGA_MODEL_FETCH_TEST_STAND_IN\] Warning: /u.test(line) && line !== "(Use `node --trace-warnings ...` to show where the warning was created)")
    .join("\n");
}

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitBefore;
    out.mockRestore();
    err.mockRestore();
  }
}

