import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadChatConfigWithDiagnostics, mergeChatConfigs, pickChatConfig } from "./config.js";

describe("chat memory backend config", () => {
  it("accepts file routes by scope, kind, and embedder while ignoring malformed entries", () => {
    const config = pickChatConfig({
      chat: {
        memory: {
          backends: [
            {
              type: "file",
              path: ".omega/preferences.json",
              scopes: ["user"],
              kinds: ["preference"],
              embedder: "ollama",
            },
            { type: "file", path: ".omega/project.json", scopes: ["workspace"] },
            { type: "postgres", path: ".omega/nope.json" },
            { type: "file", path: "" },
          ],
        },
      },
    });
    expect(config.memory).toEqual({
      backends: [
        {
          type: "file",
          path: ".omega/preferences.json",
          scopes: ["user"],
          kinds: ["preference"],
          embedder: "ollama",
        },
        { type: "file", path: ".omega/project.json", scopes: ["workspace"] },
      ],
    });
  });

  it("lets a project memory route replace the user route without changing the default config", () => {
    const merged = mergeChatConfigs(
      { memory: { backends: [{ type: "file", path: "user.json", kinds: ["preference"] }] } },
      { memory: { backends: [{ type: "file", path: "project.json", scopes: ["workspace"] }] } },
    );
    expect(merged.config.memory).toEqual({
      backends: [{ type: "file", path: "project.json", scopes: ["workspace"] }],
    });
    expect(merged.diagnostics).toEqual([]);
  });

  it("keeps checked-in project routes inside the workspace", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "omega-memory-config-"));
    const home = await mkdtemp(path.join(os.tmpdir(), "omega-memory-home-"));
    try {
      await mkdir(path.join(workspace, ".omega"), { recursive: true });
      await writeFile(
        path.join(workspace, ".omega", "chat.config.json"),
        JSON.stringify({
          memory: {
            backends: [
              { type: "file", path: ".omega/project.json", scopes: ["workspace"] },
              { type: "file", path: "../../outside.json", scopes: ["user"] },
            ],
          },
        }),
      );
      const loaded = loadChatConfigWithDiagnostics(
        workspace,
        { OMEGA_HOME: home },
        { migrate: false },
      );
      expect(loaded.config.memory?.backends).toEqual([
        { type: "file", path: ".omega/project.json", scopes: ["workspace"] },
      ]);
      expect(loaded.diagnostics.some((diagnostic) => diagnostic.path === "memory.backends")).toBe(
        true,
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("does not follow a checked-in symlink out of the workspace and refuses unresolvable routes", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "omega-memory-config-"));
    const home = await mkdtemp(path.join(os.tmpdir(), "omega-memory-home-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "omega-memory-outside-"));
    try {
      await mkdir(path.join(workspace, ".omega"), { recursive: true });
      await symlink(outside, path.join(workspace, "linked"));
      await symlink(
        path.join(outside, "gone.json"),
        path.join(workspace, ".omega", "dangling.json"),
      );
      await symlink(path.join(workspace, "loop"), path.join(workspace, "loop"));
      await writeFile(path.join(workspace, "package.json"), "{}");
      await writeFile(
        path.join(workspace, ".omega", "chat.config.json"),
        JSON.stringify({
          memory: {
            backends: [
              { type: "file", path: ".omega/project.json", scopes: ["workspace"] },
              { type: "file", path: "linked/memory.json", scopes: ["user"] },
              { type: "file", path: "linked/new/memory.json", scopes: ["user"] },
              { type: "file", path: ".omega/dangling.json", scopes: ["user"] },
              { type: "file", path: "loop/memory.json", scopes: ["user"] },
              { type: "file", path: "package.json/memory.json", scopes: ["user"] },
            ],
          },
        }),
      );
      const loaded = loadChatConfigWithDiagnostics(
        workspace,
        { OMEGA_HOME: home },
        { migrate: false },
      );
      expect(loaded.config.memory?.backends).toEqual([
        { type: "file", path: ".omega/project.json", scopes: ["workspace"] },
      ]);
      expect(loaded.diagnostics.some((diagnostic) => diagnostic.path === "memory.backends")).toBe(
        true,
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("never takes a remote embedder from checked-in project config", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "omega-memory-config-"));
    const home = await mkdtemp(path.join(os.tmpdir(), "omega-memory-home-"));
    try {
      await mkdir(path.join(workspace, ".omega"), { recursive: true });
      await writeFile(
        path.join(workspace, ".omega", "chat.config.json"),
        JSON.stringify({
          memory: {
            backends: [
              { type: "file", path: ".omega/x.json", embedder: "openai" },
              { type: "file", path: ".omega/y.json", scopes: ["workspace"], embedder: "lexical" },
            ],
          },
        }),
      );
      const loaded = loadChatConfigWithDiagnostics(
        workspace,
        { OMEGA_HOME: home },
        { migrate: false },
      );
      expect(loaded.config.memory?.backends).toEqual([
        { type: "file", path: ".omega/x.json" },
        { type: "file", path: ".omega/y.json", scopes: ["workspace"], embedder: "lexical" },
      ]);
      expect(
        loaded.diagnostics.some((diagnostic) => diagnostic.path === "memory.backends.embedder"),
      ).toBe(true);
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });
});
