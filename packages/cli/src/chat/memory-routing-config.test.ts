import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadChatConfigWithDiagnostics, mergeChatConfigs, pickChatConfig } from "./config.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

function trust(workspaceRoot: string, home: string): void {
  recordDirectoryTrustDecision({
    workspaceRoot,
    decision: "trusted",
    sessionId: "test",
    env: { OMEGA_HOME: home },
  });
}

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

  it("keeps the user's memory routes whole when the project sets its own", () => {
    const user = {
      memory: { backends: [{ type: "file", path: "/home/me/memory.json", scopes: ["user"] }] },
    } as const;
    // More specific than the user's route, so adding it beside that route would take records from it.
    const project = {
      memory: {
        backends: [
          { type: "file", path: ".omega/project.json", scopes: ["user"], kinds: ["preference"] },
        ],
      },
    } as const;
    const merged = mergeChatConfigs(user, project);
    expect(merged.config.memory).toEqual(user.memory);
    expect(merged.diagnostics).toEqual([
      expect.objectContaining({
        code: "safety-floor",
        source: "project",
        path: "memory.backends",
      }),
    ]);

    const projectOnly = mergeChatConfigs({}, project);
    expect(projectOnly.config.memory).toEqual(project.memory);
    expect(projectOnly.diagnostics).toEqual([]);
  });

  it.each([
    ["both", { memory: true, worktree: true }],
    ["the memory routes alone", { memory: true }],
    ["the worktree location alone", { worktree: true }],
  ] as const)("withholds %s from an untrusted directory", async (_name, sets) => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "omega-memory-config-"));
    const home = await mkdtemp(path.join(os.tmpdir(), "omega-memory-home-"));
    try {
      await mkdir(path.join(workspace, ".omega"), { recursive: true });
      const project = {
        ...("memory" in sets
          ? { memory: { backends: [{ type: "file", path: ".omega/project.json" }] } }
          : {}),
        ...("worktree" in sets ? { worktree: { root: "../trees" } } : {}),
      };
      await writeFile(
        path.join(workspace, ".omega", "chat.config.json"),
        JSON.stringify({ model: "fixture", ...project }),
      );
      const load = () =>
        loadChatConfigWithDiagnostics(workspace, { OMEGA_HOME: home }, { migrate: false });
      const undecided = load();
      expect(undecided.config).toEqual({ model: "fixture" });
      expect(undecided.diagnostics.map(({ code, path: field }) => [code, field])).toEqual([
        ...("memory" in sets ? [["trust-withheld", "memory.backends"]] : []),
        ...("worktree" in sets ? [["trust-withheld", "worktree"]] : []),
      ]);
      trust(workspace, home);
      expect(load().config).toMatchObject({ model: "fixture", ...project });
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("uses project memory routes only in a trusted directory", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "omega-memory-config-"));
    const home = await mkdtemp(path.join(os.tmpdir(), "omega-memory-home-"));
    try {
      await mkdir(path.join(workspace, ".omega"), { recursive: true });
      const memory = {
        backends: [{ type: "file", path: ".omega/project.json", scopes: ["workspace"] }],
      };
      await writeFile(
        path.join(workspace, ".omega", "chat.config.json"),
        JSON.stringify({ model: "fixture", memory }),
      );
      const load = () =>
        loadChatConfigWithDiagnostics(workspace, { OMEGA_HOME: home }, { migrate: false });

      const undecided = load();
      expect(undecided.config).toEqual({ model: "fixture" });
      expect(undecided.diagnostics).toEqual([
        expect.objectContaining({ code: "trust-withheld", path: "memory.backends" }),
      ]);

      trust(workspace, home);
      expect(load()).toMatchObject({ config: { model: "fixture", memory }, diagnostics: [] });
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("keeps project memory routes under .omega, by real path", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "omega-memory-config-"));
    const linked = await mkdtemp(path.join(os.tmpdir(), "omega-memory-linked-"));
    const home = await mkdtemp(path.join(os.tmpdir(), "omega-memory-home-"));
    try {
      await mkdir(path.join(workspace, "docs"), { recursive: true });
      await mkdir(path.join(workspace, ".omega", "memory"), { recursive: true });
      await symlink(path.join("..", "docs"), path.join(workspace, ".omega", "link"));
      await symlink(path.join(".omega", "memory"), path.join(workspace, "shortcut"));
      const paths = [
        ".omega/memory/kept.json",
        "shortcut/kept.json",
        "docs/memory.json",
        "memory.json",
        ".omega/../docs/memory.json",
        ".omega/link/memory.json",
        ".omega-notes/memory.json",
        ".omega",
        ".",
      ];
      const config = JSON.stringify({
        memory: { backends: paths.map((entry) => ({ type: "file", path: entry })) },
      });
      await writeFile(path.join(workspace, ".omega", "chat.config.json"), config);
      trust(workspace, home);
      const loaded = loadChatConfigWithDiagnostics(
        workspace,
        { OMEGA_HOME: home },
        { migrate: false },
      );
      expect(loaded.config.memory?.backends?.map((backend) => backend.path)).toEqual([
        ".omega/memory/kept.json",
        "shortcut/kept.json",
      ]);
      expect(loaded.diagnostics).toEqual([
        expect.objectContaining({ code: "safety-floor", path: "memory.backends" }),
      ]);

      // `.omega` itself can be a link to a folder git does track.
      await mkdir(path.join(linked, "docs"));
      await symlink("docs", path.join(linked, ".omega"));
      await writeFile(path.join(linked, "docs", "chat.config.json"), config);
      trust(linked, home);
      const viaLink = loadChatConfigWithDiagnostics(
        linked,
        { OMEGA_HOME: home },
        { migrate: false },
      );
      expect(viaLink.config.memory).toBeUndefined();
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(linked, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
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
      trust(workspace, home);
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
      trust(workspace, home);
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
      trust(workspace, home);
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
