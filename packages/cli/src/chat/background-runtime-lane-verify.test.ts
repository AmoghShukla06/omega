import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  type AdversarialVerifier,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

// An artifact-only lane runs on the CHAT's own runtime, which carries the interactive surface's
// adversarial verifier. Unattended, nobody reads a re-drive or a caveat — the lane used to spend
// up to four verifier calls and three re-drives per lane, then fail on exhaustion. Lanes now run
// without it unless the operator opts in.

class FixtureProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly id = "fixture-provider";
  calls = 0;
  async generate(_request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    return { content: "artifact text" };
  }
}

const workspaces: string[] = [];
afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

async function runOneArtifactOnlyLane(env: Record<string, string>, exhaustion: "fail_closed" | "deliver_refuted" = "fail_closed", setting = false, coderInGitRepo = false) {
  const provider = new FixtureProvider();
  const memory = new InMemoryMemoryStore();
  let verifierCalls = 0;
  const alwaysRefute: AdversarialVerifier = {
    async verify() {
      verifierCalls += 1;
      return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "unproven" };
    },
  };
  const app = createOmega({
    providers: [provider],
    memory,
    // A judgement verifier now defaults to deliver_refuted. Name the fail-closed
    // policy this fixture intends to exercise instead of depending on the old default.
    adversarialVerify: { verifier: alwaysRefute, maxRetries: 3, exhaustion },
  });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [] };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "lane-verify-session", workspaceId: "lane-verify-project" },
    metadata: { chatSessionId: "lane-verify-session", projectId: "lane-verify-project" },
  });
  const nonGitWorkspace = mkdtempSync(path.join(tmpdir(), "omega-lane-verify-"));
  workspaces.push(nonGitWorkspace);
  if (coderInGitRepo) {
    const git = (...args: string[]) => execFileSync("git", ["-C", nonGitWorkspace, ...args], { stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "fixture@example.test");
    git("config", "user.name", "fixture");
    writeFileSync(path.join(nonGitWorkspace, "README.md"), "fixture\n");
    git("add", ".");
    git("commit", "-qm", "init");
  }
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    ...(setting ? { backgroundLaneVerify: () => true } : {}),
    app,
    provider,
    memory,
    tools: [],
    io: { env, stdout: { write: () => true } },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord,
    sessionId: "lane-verify-session",
    projectId: "lane-verify-project",
    workspaceRoot: nonGitWorkspace,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: async () => {},
    maxRetries: 0,
    subagents: [
      { id: "researcher", name: "Researcher", scope: "read-only", instructions: "Research." },
      { id: "coder", name: "Coder", scope: "all", instructions: "Code." }
    ],
  });
  const started = await runtime.startBackgroundTaskFromTool({ agentId: coderInGitRepo ? "coder" : "researcher", task: "summarize the README" });
  expect(started).toMatchObject({ ok: true, ...(coderInGitRepo ? {} : { artifactOnly: true }) });
  await Promise.allSettled(runtime.tasks.map((task) => task.promise));
  const task = runtime.tasks[0];
  await runtime.shutdown();
  return { provider, verifierCalls, task };
}

describe("background lanes and the interactive adversarial verifier", () => {
  it("runs an artifact-only lane with no verifier call and no re-drive by default", async () => {
    const { provider, verifierCalls, task } = await runOneArtifactOnlyLane({});
    expect(verifierCalls).toBe(0);
    expect(provider.calls).toBe(1);
    expect(task).toMatchObject({ status: "done", result: "artifact text" });
  });

  it("keeps the verifier on a lane when the operator opts in", async () => {
    const { verifierCalls, task } = await runOneArtifactOnlyLane({ OMEGA_BACKGROUND_LANE_VERIFY: "1" });
    expect(verifierCalls).toBe(4);
    // The chat runtime here is explicitly fail-closed, so a refuted opted-in lane fails.
    expect(task?.status).toBe("failed");
    expect(task?.error).toContain("Adversarial verification rejected");
  });

  it("also preserves an opted-in runtime's deliver-refuted policy", async () => {
    const { provider, verifierCalls, task } = await runOneArtifactOnlyLane({ OMEGA_BACKGROUND_LANE_VERIFY: "1" }, "deliver_refuted");
    // The repairs, then core's default 2 continuations (continueOnRefutation) on the refuted answer.
    expect(verifierCalls).toBe(6);
    expect(provider.calls).toBe(6);
    expect(task).toMatchObject({ status: "done", result: "artifact text", executionReceipt: { verified: true } });
  });

  it("uses the visible setting and records verification in the lane receipt", async () => {
    const { verifierCalls, task } = await runOneArtifactOnlyLane({}, "fail_closed", true);
    expect(verifierCalls).toBe(4);
    expect(task).toMatchObject({ status: "failed", executionReceipt: { verified: true } });
  });

  it("does not claim verification for an isolated-worktree lane, which runs without the completion check", async () => {
    const { verifierCalls, task } = await runOneArtifactOnlyLane({}, "fail_closed", true, true);
    expect(verifierCalls).toBe(0);
    expect(task?.artifactOnly).not.toBe(true);
    expect(task?.executionReceipt?.verified).toBe(false);
  });
});
