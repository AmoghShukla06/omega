// Verify LOW-7 (R1-core-runtime): the Docker-observed executed-spec acceptance
// (`getObservedExecutedSpecAcceptance`) describes an answer an executed decisive check verified. An
// acceptance the runtime receipts `abstained` (`decisive_check`: existence checks only) records none; a
// stated check that passed in the container records one (control).
// Deterministic and daemon-free: the Docker CLI is a fixture on PATH and every call to it is answered by
// the fake below (the same technique sandbox.test.ts uses), so a real DockerSandbox registers a real
// observed attempt. No container starts, no network, no model call.
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import { getObservedExecutedSpecAcceptance } from "./runtime.js";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID } from "./spec-grounded-verify.js";
import type { ModelProvider, ModelRequest, ModelResponse, RunOutput } from "./types.js";

const WEAK_TASK = "Write report.txt in the working directory.";
const WEAK_CONTRACT = { deliverables: ["report.txt"], properties: [], sizeLimits: [] };
const STATED_TASK = "Write /app/summarize.mjs. Acceptance: `node summarize.mjs` must print total=42.";
const STATED_CONTRACT = {
  deliverables: ["summarize.mjs"],
  statedCheck: { command: "node summarize.mjs", expected: { kind: "equals_text", text: "total=42" } },
  properties: [],
  sizeLimits: []
};

/** Answers the agent with "Done." and the executed-spec verifier's extraction call with `contract`. */
class ContractProvider implements ModelProvider {
  readonly id = "docker-observation-model";
  readonly supports = ["text"] as const;
  constructor(private readonly contract: object) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const agentId = (request as { agent?: { id?: string } }).agent?.id;
    return { content: agentId === OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID ? "```json\n" + JSON.stringify(this.contract) + "\n```" : "Done." };
  }
}

interface FakeContainer {
  readonly id: string;
  readonly labels: Record<string, string>;
  readonly command: string;
  readonly mount: { readonly source: string; readonly target: string };
}

let fixtureRoot = "";
let dockerExecutable = "";
const originalPath = process.env["PATH"];
const originalRun = LocalSandbox.prototype.run;

beforeAll(async () => {
  fixtureRoot = await mkdtemp(path.join(tmpdir(), "omega-docker-observation-"));
  const executable = path.join(fixtureRoot, "docker");
  await writeFile(executable, "#!/bin/sh\nexit 99\n", "utf8");
  await chmod(executable, 0o755);
  dockerExecutable = executable;
  process.env["PATH"] = originalPath === undefined ? fixtureRoot : `${fixtureRoot}${path.delimiter}${originalPath}`;
  const containers = new Map<string, FakeContainer>();
  let created = 0;
  const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", timedOut: false, timeoutMs: 5_000 });
  LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
    if (command.command !== dockerExecutable) return originalRun.call(this, command);
    const args = [...(command.args ?? [])];
    if (args[0] === "image" && args[1] === "inspect") return ok(JSON.stringify(["PATH=/usr/bin:/bin", "HOME=/root"]));
    if (args[0] === "create") {
      const labels: Record<string, string> = {};
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] !== "--label") continue;
        const label = args[index + 1] ?? "";
        const separator = label.indexOf("=");
        if (separator > 0) labels[label.slice(0, separator)] = label.slice(separator + 1);
      }
      const mountArg = args[args.indexOf("-v") + 1] ?? "";
      const separator = mountArg.lastIndexOf(":");
      const id = createHash("sha256").update(`container-${created++}`).digest("hex");
      containers.set(id, { id, labels, command: args.join(" "), mount: { source: mountArg.slice(0, separator), target: mountArg.slice(separator + 1) } });
      return ok(`${id}\n`);
    }
    if (args[0] === "start") {
      const container = containers.get(args.at(-1) ?? "");
      // The verifier's shell: every named deliverable exists, and a stated check prints its pass marker.
      return ok(container?.command.includes("OMEGA_V_OK") ? "OMEGA_EXISTS\nOMEGA_V_OK\n" : "OMEGA_EXISTS\n");
    }
    if (args[0] === "container" && args[1] === "inspect" && args[2] === "--format") {
      const container = containers.get(args.at(-1) ?? "");
      if (container === undefined) return { exitCode: 1, stdout: "", stderr: "Error: No such container", timedOut: false, timeoutMs: 5_000 };
      if ((args[3] ?? "").includes(".Mounts")) {
        return ok(JSON.stringify([container.id, {
          ...container.labels,
          "org.opencontainers.image.omega.model-sandbox.dockerfile-sha256": "f".repeat(64),
          "org.opencontainers.image.omega.model-sandbox.platform": "linux/amd64"
        }, `sha256:${"a".repeat(64)}`, [{ Type: "bind", Source: container.mount.source, Destination: container.mount.target, RW: true }]]));
      }
      return ok(JSON.stringify([container.id, container.labels, { Running: false, Paused: false }]));
    }
    if (args[0] === "rm") {
      containers.delete(args.at(-1) ?? "");
      return ok();
    }
    if (args[0] === "container" && args[1] === "ls") return ok();
    return ok();
  };
});

afterAll(async () => {
  LocalSandbox.prototype.run = originalRun;
  if (originalPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = originalPath;
  await rm(fixtureRoot, { recursive: true, force: true });
});

async function runInDockerVerifier(task: string, contract: object): Promise<RunOutput> {
  const root = path.join(fixtureRoot, `workspace-${Math.random().toString(36).slice(2)}`);
  await mkdir(root);
  const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
  return runAgent({ name: "A", instructions: "Answer.", model: "docker-observation-model" }, task, {
    providers: [new ContractProvider(contract)],
    adversarialVerify: { mode: "executed_spec", maxRetries: 0 },
    executedVerifierSandboxFactory: () => sandbox
  } as never);
}

describe("the Docker-observed executed-spec acceptance (verify LOW-7)", () => {
  it("an acceptance receipted abstained (decisive_check) records no observed acceptance", async () => {
    const output = await runInDockerVerifier(WEAK_TASK, WEAK_CONTRACT);
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "abstained", capability: "decisive_check", mode: "executed_spec" });
    expect(getObservedExecutedSpecAcceptance(output)).toBeUndefined();
  });

  it("a stated check that passed in the container is verified and records the observed acceptance (control)", async () => {
    const output = await runInDockerVerifier(STATED_TASK, STATED_CONTRACT);
    expect(output.metadata?.adversarialVerification).toEqual({ status: "verified", mode: "executed_spec" });
    const observed = getObservedExecutedSpecAcceptance(output);
    expect(observed).toBeDefined();
    expect(observed?.attempt.docker.containers.length).toBeGreaterThan(0);
  });
});
