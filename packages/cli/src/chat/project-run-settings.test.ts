import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { augmentArgsWithConfig, loadChatConfigWithDiagnostics } from "./config.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { DEFAULT_CHAT_MAX_RETRIES } from "./retry-policy.js";

let root: string;
let workspace: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-run-settings-"));
  workspace = path.join(root, "project");
  env = { OMEGA_HOME: path.join(root, "home") };
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function load(project: Record<string, unknown>, user: Record<string, unknown> = {}) {
  writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(project));
  writeFileSync(path.join(env["OMEGA_HOME"]!, "config.json"), JSON.stringify(user));
  const { config, diagnostics } = loadChatConfigWithDiagnostics(workspace, env);
  return { config, withheld: diagnostics.filter(({ code }) => code === "trust-withheld") };
}

const trust = (decision: "trusted" | "reduced") =>
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision,
    sessionId: "run-settings",
    env,
  });

const settings = {
  maxRetries: 1_000_000,
  firstByteTimeoutMs: 0,
  streamIdleTimeoutMs: 0,
  thinking: "xhigh",
  verifyMode: "off",
  verifyGate: "off",
  societyAuto: true,
};

describe("a project file's run settings", () => {
  it.each(["no decision", "reduced"] as const)(
    "are not used in a directory with %s: the user's own apply, and one warning names them",
    (decision) => {
      if (decision === "reduced") trust("reduced");
      const user = { maxRetries: 5, thinking: "low", verifyMode: "deep" };
      const { config, withheld } = load(settings, user);
      expect(config).toMatchObject(user);
      for (const key of [
        "firstByteTimeoutMs",
        "streamIdleTimeoutMs",
        "verifyGate",
        "societyAuto",
      ] as const)
        expect(config[key]).toBeUndefined();
      expect(withheld).toHaveLength(1);
      for (const key of Object.keys(settings)) expect(withheld[0]!.message).toContain(key);
      expect(withheld[0]!.message).not.toContain("1000000");
    },
  );

  it("are used once the directory is trusted", () => {
    trust("trusted");
    const { config, withheld } = load(settings, { maxRetries: 5 });
    expect(config).toMatchObject(settings);
    expect(withheld).toEqual([]);
  });

  it("do not reach the launch arguments of an untrusted directory", () => {
    const { config, withheld } = load({ maxRetries: 1_000_000 });
    expect(augmentArgsWithConfig([], config, env)).toEqual([]);
    expect(withheld[0]).toMatchObject({ source: "project", path: "maxRetries" });
  });

  it.each([
    { project: 0, user: undefined, used: 0 },
    { project: DEFAULT_CHAT_MAX_RETRIES, user: undefined, used: DEFAULT_CHAT_MAX_RETRIES },
    { project: DEFAULT_CHAT_MAX_RETRIES + 1, user: undefined, used: undefined },
    { project: 4, user: 6, used: 4 },
    { project: 2, user: 1, used: 1 },
  ])(
    "maxRetries $project over the user's $user gives $used in an untrusted directory",
    ({ project, user, used }) => {
      const loaded = load({ maxRetries: project }, user === undefined ? {} : { maxRetries: user });
      expect(loaded.config.maxRetries).toBe(used);
    },
  );

  it("leaves the saved backend and model alone: /model writes them there", () => {
    const { config, withheld } = load({ backend: "ollama", model: "qwen3", maxRetries: 9 });
    expect(config).toMatchObject({ backend: "ollama", model: "qwen3" });
    expect(withheld).toHaveLength(1);
  });
});
