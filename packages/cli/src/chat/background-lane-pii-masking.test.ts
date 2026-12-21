import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

class RecordingProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly id = "fixture-provider";
  readonly requests: ModelRequest[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: "lane done" };
  }
}

const workspaces: string[] = [];
afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

function gitWorkspace(): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-lane-pii-"));
  workspaces.push(workspace);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspace, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "fixture@example.test");
  git("config", "user.name", "fixture");
  writeFileSync(path.join(workspace, "README.md"), "fixture\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return workspace;
}

describe("PII masking in background lanes", () => {
  it.each([true, false])(
    "a worktree lane masks the carried chat history when masking is %s",
    async (masking) => {
      const provider = new RecordingProvider();
      const memory = new InMemoryMemoryStore();
      const app = createOmega({ providers: [provider], memory });
      const sessionStore = new InMemoryDurableRunStore();
      const agent: AgentSpec = {
        id: "omega-chat",
        name: "Omega Chat",
        instructions: "fixture",
        model: provider.id,
        tools: [],
      };
      const sessionRecord = await sessionStore.create({
        agent,
        input: { input: "", sessionId: "lane-pii-session", workspaceId: "lane-pii-project" },
        metadata: { chatSessionId: "lane-pii-session", projectId: "lane-pii-project" },
      });
      const workspace = gitWorkspace();
      const runtime = await createChatBackgroundRuntime({
        browserOriginPolicy: browserOriginPolicyFromConfig({}),
        piiMaskingEnabled: () => masking,
        app,
        provider,
        memory,
        tools: [],
        io: { stdout: { write: () => true } },
        isTty: false,
        json: false,
        sessionStore,
        sessionRecord,
        sessionId: "lane-pii-session",
        projectId: "lane-pii-project",
        workspaceRoot: workspace,
        getAgentSpec: () => agent,
        getHistory: () => [
          { role: "user", content: "Email alice.lane@example.com about the release." },
        ],
        approvedCommandPrefixes: () => [],
        sleep: async () => {},
        maxRetries: 0,
        subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Code." }],
      });
      const started = await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "draft the note",
      });
      expect(started).toMatchObject({ ok: true });
      expect(runtime.tasks[0]?.worktree).toBeDefined();
      await Promise.allSettled(runtime.tasks.map((task) => task.promise));
      await runtime.shutdown();

      expect(provider.requests.length).toBeGreaterThan(0);
      const sent = JSON.stringify(provider.requests.map((request) => request.messages));
      expect(sent.includes("alice.lane@example.com")).toBe(!masking);
    },
  );
});
