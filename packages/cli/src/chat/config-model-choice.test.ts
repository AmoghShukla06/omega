import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadChatConfigWithDiagnostics } from "./config.js";

let root: string;
let workspace: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-config-choice-"));
  workspace = path.join(root, "project");
  env = { OMEGA_HOME: path.join(root, "home") };
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function saveProject(config: Record<string, unknown>): void {
  writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(config));
}

function saveUser(config: Record<string, unknown>): void {
  writeFileSync(path.join(env["OMEGA_HOME"]!, "config.json"), JSON.stringify(config));
}

describe("a config file's backend and model hold no terminal control characters", () => {
  const unsafe = {
    "a window title": "m\u001b]0;title\u0007",
    "clear screen": "m\u001b[2J",
    "a C1 control": "m\u009b2J",
    "a newline": "m\nsecond line",
    "a bidirectional override": "m\u202egnp"
  };

  it.each(Object.entries(unsafe))("%s: ignored in the project file, and reported without the value", (_name, value) => {
    saveUser({ backend: "ollama", model: "qwen3" });
    saveProject({ backend: value, model: value, maxRetries: 2 });
    const { config, diagnostics } = loadChatConfigWithDiagnostics(workspace, env);
    expect(config).toMatchObject({ backend: "ollama", model: "qwen3", maxRetries: 2 });
    expect(diagnostics.map(({ code, source, path: key }) => ({ code, source, key }))).toEqual([
      { code: "invalid-shape", source: "project", key: "backend" },
      { code: "invalid-shape", source: "project", key: "model" }
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain(JSON.stringify(value).slice(1, -1));
  });

  it("also in the user file, and under `chat`", () => {
    saveUser({ chat: { backend: "ollama", model: unsafe["clear screen"] } });
    const { config, diagnostics } = loadChatConfigWithDiagnostics(workspace, env);
    expect(config.backend).toBe("ollama");
    expect(config.model).toBeUndefined();
    expect(diagnostics).toMatchObject([{ source: "user", path: "model" }]);
  });

  it("keeps ordinary names, with slashes, colons and other scripts", () => {
    for (const model of ["accounts/fireworks/models/kimi-k3", "qwen2.5:3b", "modèle-é", "模型"]) {
      saveProject({ backend: "my-proxy", model });
      const { config, diagnostics } = loadChatConfigWithDiagnostics(workspace, env);
      expect(config).toMatchObject({ backend: "my-proxy", model });
      expect(diagnostics).toEqual([]);
    }
  });
});
