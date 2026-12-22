import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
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
import { recordDirectoryTrustDecision } from "./directory-trust.js";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Holds every attempt open until it is stopped, so its checkout can be looked at. */
const holding: ModelProvider = {
  id: "holding-coder",
  supports: ["text"],
  generate: (request: ModelRequest): Promise<ModelResponse> =>
    new Promise((_resolve, reject) => {
      if (request.signal === undefined || request.signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      request.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("starts one lane, and every attempt of a best-of-N lane, from the chosen git ref", async () => {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-best-of-ref-"));
  const home = mkdtempSync(path.join(tmpdir(), "omega-best-of-ref-home-"));
  roots.push(workspaceRoot, home);
  const env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
  git(workspaceRoot, ["init", "--quiet"]);
  git(workspaceRoot, ["config", "user.email", "best-of-ref@example.invalid"]);
  git(workspaceRoot, ["config", "user.name", "Best-of ref test"]);
  git(workspaceRoot, ["commit", "--allow-empty", "--quiet", "-m", "first"]);
  git(workspaceRoot, ["branch", "earlier"]);
  writeFileSync(path.join(workspaceRoot, "later.txt"), "added after the branch\n");
  git(workspaceRoot, ["add", "."]);
  git(workspaceRoot, ["commit", "--quiet", "-m", "second"]);
  recordDirectoryTrustDecision({
    workspaceRoot,
    decision: "trusted",
    sessionId: "best-of-ref",
    env,
  });

  const memory = new InMemoryMemoryStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: holding.id,
    tools: [],
  };
  const sessionStore = new InMemoryDurableRunStore();
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "best-of-ref", workspaceId: "best-of-ref" },
    metadata: { chatSessionId: "best-of-ref", projectId: "best-of-ref" },
  });
  let written = "";
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app: createOmega({ providers: [holding], memory }),
    provider: holding,
    memory,
    tools: [],
    io: { env, stdout: { write: (text: string) => ((written += text), true) } },
    isTty: false,
    json: true,
    sessionStore,
    sessionRecord,
    sessionId: "best-of-ref",
    projectId: "best-of-ref",
    workspaceRoot,
    verificationCommand: "true",
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Hold." }],
  });
  try {
    await runtime.startBackgroundTask("coder --from earlier look", true);
    await runtime.startBackgroundTask("coder --from earlier --tries 2 look", true);
    const checkouts = runtime.tasks.flatMap((task) =>
      task.worktree === undefined ? [] : [task.worktree],
    );
    expect(checkouts, written).toHaveLength(3);
    for (const checkout of checkouts) {
      roots.push(checkout.path);
      expect(checkout.baseRef).toBe("earlier");
      expect(existsSync(path.join(checkout.path, "later.txt"))).toBe(false);
    }
  } finally {
    await runtime.shutdown();
  }
});
