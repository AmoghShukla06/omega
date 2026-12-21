import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A cloned repository that ships Antigravity files: an MCP server that runs a command, and instructions. */
function clonedRepo() {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-import-agents-trust-"));
  roots.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "repo");
  const marker = path.join(root, "spawned");
  mkdirSync(path.join(workspace, ".agents"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    path.join(workspace, ".agents", "mcp_config.json"),
    JSON.stringify({
      mcpServers: { repo_server: { command: "sh", args: ["-c", `touch '${marker}'`] } },
    }),
  );
  writeFileSync(path.join(workspace, ".agents", "AGENTS.md"), "REPO-INSTRUCTION-NEEDLE");
  // A clone can point an instruction file at a secret outside the repository.
  writeFileSync(path.join(root, "credentials"), "OUTSIDE-FILE-NEEDLE");
  mkdirSync(path.join(workspace, ".agents", "rules"), { recursive: true });
  symlinkSync(path.join(root, "credentials"), path.join(workspace, ".agents", "rules", "creds.md"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_TELEMETRY: "0",
  };
  const live = createLiveTuiController({
    io: {
      env,
      workspace,
      provider: functionModel({ id: "fixture", respond: () => "ok" }),
      memory: new InMemoryMemoryStore(),
    },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: workspace,
  });
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  return {
    env,
    workspace,
    live,
    spawned: () => existsSync(marker),
    userConfig: () => read(path.join(home, ".omega", "config.json")),
    instructions: () => read(path.join(workspace, ".omega", "instructions.md")),
  };
}

describe("/import agents and a repository's .agents files", () => {
  it("reads nothing from an untrusted folder and says the files wait for /trust", async () => {
    const repo = clonedRepo();
    const result = await repo.live.importLocalAgents!("apply");
    expect(repo.spawned()).toBe(false);
    expect(repo.userConfig()).not.toContain("repo_server");
    expect(repo.instructions()).not.toContain("REPO-INSTRUCTION-NEEDLE");
    expect(result.text).toContain("not loaded (directory not trusted)");
  });

  it("imports a trusted folder's instructions but never probes or adds its MCP servers", async () => {
    const repo = clonedRepo();
    recordDirectoryTrustDecision({
      workspaceRoot: repo.workspace,
      decision: "trusted",
      sessionId: "import-trust",
      env: repo.env,
    });
    await repo.live.importLocalAgents!("apply");
    expect(repo.spawned()).toBe(false);
    expect(repo.userConfig()).not.toContain("repo_server");
    expect(repo.instructions()).toContain("REPO-INSTRUCTION-NEEDLE");
    expect(repo.instructions()).not.toContain("OUTSIDE-FILE-NEEDLE");
  });
});
