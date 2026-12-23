import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  DockerSandbox,
  createSandbox,
  defineTool,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type SandboxPolicy
} from "./index.js";

// A spec whose sandbox is docker (what `omega init` writes on a host that cannot confine a local sandbox with
// network "none") runs in places with no `docker` on PATH, such as the container `omega deploy --local-docker`
// builds. A sandbox from createSandbox keeps the Docker lookup's refusal and throws it when a command first needs the
// executable: a turn that runs no command answers, and a tool that does run one fails at that call with the Docker refusal.

const SCRATCH_BASE = fileURLToPath(new URL("../../../.omega/tmp/", import.meta.url));
const DOCKER_REFUSAL = "Unable to resolve a trusted Docker or Podman executable from PATH.";
let scratch = "";
const saved = { set: false, path: undefined as string | undefined };

beforeAll(async () => {
  await mkdir(SCRATCH_BASE, { recursive: true });
  scratch = await mkdtemp(path.join(SCRATCH_BASE, "omega-runtime-docker-first-use-"));
});
afterAll(async () => {
  if (scratch !== "") await rm(scratch, { recursive: true, force: true });
});
afterEach(() => {
  if (!saved.set) return;
  if (saved.path === undefined) delete process.env["PATH"];
  else process.env["PATH"] = saved.path;
  saved.set = false;
});

/** Points PATH at an empty directory for this test, so no `docker` can be found. */
async function pathWithoutDocker(): Promise<void> {
  const empty = await mkdtemp(path.join(scratch, "empty-path-"));
  if (!saved.set) Object.assign(saved, { set: true, path: process.env["PATH"] });
  process.env["PATH"] = empty;
}

async function dockerSandboxPolicy(): Promise<SandboxPolicy> {
  const root = await mkdtemp(path.join(scratch, "root-"));
  return { mode: "docker", image: "node:22-bookworm-slim", root, network: "none", commandAllowlist: ["sh"] };
}

class ScriptedProvider implements ModelProvider {
  readonly id = "docker-first-use";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  private turn = 0;

  constructor(private readonly callTool: boolean) {}

  async generate(request: { readonly messages?: readonly { readonly role: string; readonly content?: unknown }[] }): Promise<ModelResponse> {
    this.turn += 1;
    for (const message of request.messages ?? []) {
      if (message.role === "tool") this.seen.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    }
    if (this.callTool && this.turn === 1) {
      return { content: "Running a command.", toolCalls: [{ id: "run-1", name: "shell_probe", arguments: {} }] };
    }
    return { content: "Hello from the agent." };
  }
}

function runtimeWith(provider: ScriptedProvider): OmegaRuntime {
  const probe = defineTool({
    name: "shell_probe",
    description: "Runs one command in the sandbox.",
    inputSchema: { type: "object", properties: {} },
    async execute(_, context) {
      const result = await context.sandbox.run({ command: "sh", args: ["-c", "echo hi"] });
      return { ok: result.exitCode === 0, stdout: result.stdout };
    }
  });
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(probe),
    autoTracing: false
  });
}

function agentWith(sandbox: SandboxPolicy): AgentSpec {
  return {
    id: "agent_docker_first_use",
    name: "Docker First Use Agent",
    instructions: "Answer the user.",
    model: "docker-first-use",
    tools: ["shell_probe"],
    sandbox
  };
}

describe("a docker sandbox policy on a host with no docker on PATH", () => {
  it("answers a turn that runs no command", async () => {
    const sandbox = await dockerSandboxPolicy();
    await pathWithoutDocker();
    const output = await runtimeWith(new ScriptedProvider(false)).run(agentWith(sandbox), { input: "hello" });
    expect(output.content).toBe("Hello from the agent.");
    expect(output.toolResults).toEqual([]);
  });

  it("fails the tool call that runs a command with the Docker refusal, and the turn still answers", async () => {
    const sandbox = await dockerSandboxPolicy();
    await pathWithoutDocker();
    const provider = new ScriptedProvider(true);
    const output = await runtimeWith(provider).run(agentWith(sandbox), { input: "run something" });
    expect(output.content).toBe("Hello from the agent.");
    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]!.ok).toBe(false);
    expect(JSON.stringify(output.toolResults[0])).toContain(DOCKER_REFUSAL);
    expect(provider.seen.join("\n")).toContain(DOCKER_REFUSAL);
  });

  it("builds the sandbox from the policy and throws the lookup's refusal at the command, not from a docker added to PATH after the build", async () => {
    const policy = await dockerSandboxPolicy();
    await pathWithoutDocker();
    const sandbox = createSandbox(policy) as DockerSandbox;
    expect(sandbox.mode).toBe("docker");
    // A `docker` that appears on PATH after the sandbox was built is not adopted: the refusal is the one from the build.
    const laterBin = await mkdtemp(path.join(scratch, "later-bin-"));
    await writeFile(path.join(laterBin, "docker"), "#!/bin/sh\nexit 97\n", "utf8");
    await chmod(path.join(laterBin, "docker"), 0o755);
    process.env["PATH"] = laterBin;
    await expect(sandbox.run({ command: "sh", args: ["-c", "echo hi"] })).rejects.toThrow(DOCKER_REFUSAL);
    await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toThrow(DOCKER_REFUSAL);
    // A command the policy refuses is refused for that reason first, before the Docker refusal.
    await expect(sandbox.run({ command: "curl", args: ["https://example.com"] })).rejects.toThrow(/not allowed|allowlist/i);
  });
});
