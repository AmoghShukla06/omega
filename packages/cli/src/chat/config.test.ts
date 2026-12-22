import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as directoryTrust from "./directory-trust.js";
import {
  augmentArgsWithConfig,
  formatChatConfigDiagnostics,
  pickChatConfig,
  pickChatConfigWithDiagnostics,
  loadChatConfigWithDiagnostics,
  mergeChatConfigs,
  projectChatConfigPath,
  readChatConfigFileForWrite,
  readJsonFileSafely,
  setProjectChatModelChoice,
  writeProjectChatConfig,
  type ChatConfigDiagnostic
} from "./config.js";

import { collectProjectInstructions } from "./project-instructions.js";
import { buildChatSetupApply, runChatSetupWizard } from "./setup-wizard.js";

const workspaces: string[] = [];

describe("chat config diagnostics", () => {
  it("reports unknown keys with a did-you-mean hint and invalid values without changing valid config", () => {
    const picked = pickChatConfigWithDiagnostics({
      chat: {
        backend: "echo",
        gateway: { contextWinodw: 1000, contextWindow: "too-small" },
        unknownSetting: true
      }
    }, { source: "user", file: "/tmp/config.json" });

    expect(picked.config.backend).toBe("echo");
    expect(picked.config.gateway).toBeUndefined();
    expect(picked.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "unknown-key", path: "chat.gateway.contextWinodw", file: "/tmp/config.json", message: expect.stringContaining("contextWindow") }),
      expect.objectContaining({ code: "invalid-value", path: "chat.gateway.contextWindow", file: "/tmp/config.json" }),
      expect.objectContaining({ code: "unknown-key", path: "chat.unknownSetting", file: "/tmp/config.json" })
    ]));
  });

  it("does not mistake Connect metadata in the flat user config for chat keys", () => {
    const picked = pickChatConfigWithDiagnostics({
      version: 1,
      tosAcknowledged: true,
      credentials: {},
      backend: "echo"
    }, { source: "user", file: "/tmp/config.json" });

    expect(picked.config.backend).toBe("echo");
    expect(picked.diagnostics).toEqual([]);
  });

  it("prints repo-controlled unknown keys without terminal controls", () => {
    const picked = pickChatConfigWithDiagnostics({
      "\u001b]52;c;cHduZWQ=\u0007x": true,
      "\u001b[2Jclear\u202ename": true,
      [`long${"k".repeat(200)}`]: true
    }, { source: "project", file: "/w/.omega/chat.config.json" });
    const printed = formatChatConfigDiagnostics(picked.diagnostics, { json: false });
    expect(picked.diagnostics).toHaveLength(3);
    expect(printed).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u);
    for (const diagnostic of picked.diagnostics) expect(diagnostic.path?.length ?? 0).toBeLessThanOrEqual(80);
    expect(printed).toContain('Unknown chat config key "clearname"');
  });

  it("accepts the keys Omega itself writes to the user config", async () => {
    const home = makeWorkspace();
    const { savePersistedThemeToConfig } = await import("./tui/themes.js");
    expect(savePersistedThemeToConfig("nord-frost", { OMEGA_HOME: home }).ok).toBe(true);
    const written = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")) as Record<string, unknown>;
    expect(pickChatConfigWithDiagnostics(written, { source: "user" }).diagnostics).toEqual([]);
    expect(pickChatConfigWithDiagnostics({ chat: { backend: "echo" }, theme: "nord-frost" }, { source: "user" }).diagnostics).toEqual([]);
  });

  it("knows setup.verificationCommands", () => {
    expect(pickChatConfigWithDiagnostics({ setup: { verificationCommands: ["pnpm test"] } }, { source: "project" }).diagnostics).toEqual([]);
    expect(pickChatConfigWithDiagnostics({ setup: { verificationCommands: "pnpm test" } }, { source: "project" }).diagnostics)
      .toEqual([expect.objectContaining({ code: "invalid-value", path: "setup.verificationCommands" })]);
  });

  it("loads file diagnostics for the TUI startup warning path", () => {
    const workspace = makeWorkspace();
    const home = makeWorkspace();
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify({ gateway: { contextWindow: 0 } }), "utf8");

    const loaded = loadChatConfigWithDiagnostics(workspace, { OMEGA_HOME: home }, { migrate: false });

    expect(loaded.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "project", path: "gateway.contextWindow", file: path.join(workspace, ".omega", "chat.config.json"), code: "invalid-value" })
    ]));
  });
});

describe("chat worktree location config", () => {
  it("reads a root and its allowed roots from either config shape", () => {
    expect(pickChatConfig({ worktree: { root: "../trees", allowedRoots: ["..", 42, ""] } }).worktree).toEqual({
      root: "../trees",
      allowedRoots: [".."]
    });
    expect(pickChatConfig({ chat: { worktree: { root: "/Volumes/trees" } } }).worktree).toEqual({ root: "/Volumes/trees" });
  });

  it("merges user and project worktree fields without dropping either", () => {
    expect(mergeChatConfigs(
      { worktree: { root: "/Volumes/trees", allowedRoots: ["/Volumes"] } },
      { worktree: { root: "./trees" } }
    ).config.worktree).toEqual({ root: "./trees", allowedRoots: ["/Volumes"] });
  });

  it("keeps user worktree boundaries when a project asks for a wider one", () => {
    const merged = mergeChatConfigs(
      { worktree: { root: "/Volumes/trees", allowedRoots: ["/Volumes/safe"] } },
      { worktree: { root: "/Volumes/other", allowedRoots: ["/Volumes/other"] } }
    );
    expect(merged.config.worktree?.allowedRoots).toEqual(["/Volumes/safe"]);
    expect(merged.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ path: "worktree.allowedRoots" })]));
  });

  it("withholds a project worktree location outside a trusted directory", () => {
    const workspace = makeWorkspace();
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify({ worktree: { root: "../trees", allowedRoots: [".."] } }));
    const trust = vi.spyOn(directoryTrust, "directoryTrustAllowsRelaxations").mockReturnValue(false);
    try {
      const loaded = loadChatConfigWithDiagnostics(workspace, { OMEGA_HOME: makeWorkspace() }, { migrate: false });
      expect(loaded.config.worktree).toBeUndefined();
      expect(loaded.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ path: "worktree" })]));
    } finally {
      trust.mockRestore();
    }
  });
});

describe("chat config setup policy fields", () => {
  afterEach(() => {
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.each([undefined, 4])("uses only home instruction limits (%s) in reduced mode", (maxFileChars) => {
    const workspaceRoot = makeWorkspace();
    const homeDir = makeWorkspace();
    const env = { OMEGA_HOME: homeDir };
    writeFileSync(path.join(homeDir, "AGENTS.md"), "user instructions");
    if (maxFileChars !== undefined) {
      writeFileSync(path.join(homeDir, "config.json"), JSON.stringify({ chat: { instructions: { maxFileChars } } }));
    }
    writeProjectChatConfig(workspaceRoot, { instructions: { maxFileChars: 0, maxTotalChars: 0 } });
    const { config } = loadChatConfigWithDiagnostics(workspaceRoot, env);
    const collect = (trusted: boolean) => collectProjectInstructions({ workspaceRoot, env, config, trustAllowsFileInstructions: trusted });
    expect(collect(true).appliedChars).toBe(0);
    expect(collect(false).sources.find(source => source.layer === "user")?.content).toBe(
      maxFileChars === undefined ? "user instructions" : "user"
    );
  });

  it("keeps reduced project setup text from consuming the user file's budget", () => {
    const workspaceRoot = makeWorkspace();
    const homeDir = makeWorkspace();
    const env = { OMEGA_HOME: homeDir };
    writeFileSync(path.join(homeDir, "config.json"), JSON.stringify({ instructions: { maxTotalChars: 4 } }));
    writeFileSync(path.join(homeDir, "AGENTS.md"), "user");
    writeProjectChatConfig(workspaceRoot, { setup: { projectInstructions: "project note" } });
    const { config } = loadChatConfigWithDiagnostics(workspaceRoot, env);
    const status = collectProjectInstructions({ workspaceRoot, env, config, trustAllowsFileInstructions: false });
    expect(status.sources.find(source => source.layer === "user")?.content).toBe("user");
    expect(status.appliedChars).toBe(4);
  });

  it("keeps a reduced-mode setup note alongside the user file when both fit", () => {
    const workspaceRoot = makeWorkspace();
    const homeDir = makeWorkspace();
    writeFileSync(path.join(homeDir, "AGENTS.md"), "user");
    // The note is the user's own: a config with no merge record keeps a note only when the user's file holds it.
    writeFileSync(path.join(homeDir, "config.json"), JSON.stringify({ setup: { projectInstructions: "my setup note" } }));
    const config = { setup: { projectInstructions: "my setup note" } };
    const status = collectProjectInstructions({ workspaceRoot, homeDir, config, trustAllowsFileInstructions: false });
    expect(status.sources.map(source => source.content)).toEqual(["my setup note", "user"]);
  });

  it.each([0, 2])("verifies an unrelated setup apply with the preserved trusted total cap %i", async (maxTotalChars) => {
    const workspaceRoot = makeWorkspace();
    const env = { OMEGA_HOME: makeWorkspace() };
    writeFileSync(path.join(workspaceRoot, "AGENTS.md"), "project instructions");
    writeFileSync(path.join(env.OMEGA_HOME, "config.json"), JSON.stringify({ instructions: { maxFileChars: 11 } }));
    writeProjectChatConfig(workspaceRoot, { instructions: { maxTotalChars } });
    const { config } = loadChatConfigWithDiagnostics(workspaceRoot, env);
    const trust = vi.spyOn(directoryTrust, "directoryTrustAllowsRelaxations").mockReturnValue(true);
    try {
      const result = await buildChatSetupApply({
        workspaceRoot, env, config, projectId: "test-project", answers: "{}", yes: true,
        backend: "echo", model: "echo", maxRetries: 2, plain: false, learningEnabled: true,
        preactionDeny: false, tokenBudget: undefined, costBudgetUsd: undefined, hasMcpServers: false,
        mcpNotes: [], mcpToolCount: 0, sandboxReadFile: async () => { throw new Error("protected path"); }
      });
      expect(result.wrote).toBe(true);
      expect(result.verify?.checks.find(check => check.name === "projectInstructions")?.projectInstructions?.appliedChars).toBe(maxTotalChars);
      expect(pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspaceRoot))).instructions).toEqual({ maxTotalChars });
    } finally {
      trust.mockRestore();
    }
  });

  it("preserves project caps without copying inherited caps on an unrelated wizard save", async () => {
    const workspaceRoot = makeWorkspace();
    const env = { OMEGA_HOME: makeWorkspace() };
    writeFileSync(path.join(env.OMEGA_HOME, "config.json"), JSON.stringify({ instructions: { maxFileChars: 11 } }));
    writeProjectChatConfig(workspaceRoot, { instructions: { maxTotalChars: 37 } });
    const { config } = loadChatConfigWithDiagnostics(workspaceRoot, env);
    expect(config.instructions).toEqual({ maxFileChars: 11, maxTotalChars: 37 });
    const answers = ["echo", "echo", "2", "no", "yes", "no", "", "", "", "", "", "", "none-yet", "manual-researcher-coder", ".", "yes", "yes"];
    const result = await runChatSetupWizard({
      legacyScriptedAnswers: true,
      workspaceRoot, env, config, projectId: "test-project", write: () => {},
      answerSource: (async function* () { yield* answers; })(),
      backend: "echo", model: "echo", maxRetries: 2, plain: false, learningEnabled: true,
      preactionDeny: false, tokenBudget: undefined, costBudgetUsd: undefined, hasMcpServers: false
    });
    expect(result.wrote).toBe(true);
    expect(pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspaceRoot))).instructions).toEqual({ maxTotalChars: 37 });
  });

  it("picks realtime, notification, and smoke setup policies from nested chat config", () => {
    const picked = pickChatConfig({
      chat: {
        setup: {
          completedAt: "2026-06-19T00:00:00.000Z",
          realtimePolicy: "attach-on-demand",
          notificationPolicy: "permissions-watch-notify",
          smokePreference: "live-explicit",
          sandboxRoots: [".", 42, "packages/cli"]
        }
      }
    });

    expect(picked.setup).toMatchObject({
      completedAt: "2026-06-19T00:00:00.000Z",
      realtimePolicy: "attach-on-demand",
      notificationPolicy: "permissions-watch-notify",
      smokePreference: "live-explicit",
      sandboxRoots: [".", "packages/cli"]
    });
  });

  it("keeps user-declared verification commands and drops non-string entries", () => {
    const picked = pickChatConfig({
      chat: {
        setup: {
          commands: { test: "pnpm test", lint: "pnpm lint" },
          verificationCommands: ["pnpm typecheck", 7, ""]
        }
      }
    });
    expect(picked.setup).toMatchObject({
      commands: { test: "pnpm test", lint: "pnpm lint" },
      verificationCommands: ["pnpm typecheck"]
    });
  });

  it("round-trips realtime, notification, and smoke setup policies through project config writes", () => {
    const workspace = makeWorkspace();
    writeProjectChatConfig(workspace, {
      backend: "echo",
      model: "echo",
      setup: {
        completedAt: "2026-06-19T00:00:00.000Z",
        projectId: "policy-project",
        realtimePolicy: "operator-attaches-remote-session",
        notificationPolicy: "permission-receipts-on-demand",
        smokePreference: "skip",
        verification: ["config-parse"]
      }
    });

    const loaded = pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspace)));
    expect(loaded.setup).toMatchObject({
      completedAt: "2026-06-19T00:00:00.000Z",
      projectId: "policy-project",
      realtimePolicy: "operator-attaches-remote-session",
      notificationPolicy: "permission-receipts-on-demand",
      smokePreference: "skip",
      verification: ["config-parse"]
    });
  });

  it("picks model stream timeout overrides and preserves the zero opt-out", () => {
    expect(pickChatConfig({ chat: { firstByteTimeoutMs: 420_001.9, streamIdleTimeoutMs: 0 } })).toMatchObject({
      firstByteTimeoutMs: 420_001,
      streamIdleTimeoutMs: 0
    });
    expect(pickChatConfig({ chat: { firstByteTimeoutMs: -1, streamIdleTimeoutMs: "slow" } })).not.toHaveProperty("firstByteTimeoutMs");
  });

  it("picks bounded terminal preferences from nested chat config", () => {
    const picked = pickChatConfig({
      chat: {
        terminalPreferences: {
          title: "  Daily Driver  ",
          theme: "color",
          statusline: false,
          keymap: "vim",
          vimMode: true,
          ignoredTheme: "neon"
        }
      }
    });

    expect(picked.terminalPreferences).toEqual({
      title: "Daily Driver",
      theme: "color",
      statusline: false,
      keymap: "vim",
      vimMode: true
    });
  });

  it("round-trips terminal preferences through project config writes", () => {
    const workspace = makeWorkspace();
    writeProjectChatConfig(workspace, {
      backend: "echo",
      model: "echo",
      terminalPreferences: {
        title: "M1 Chat",
        theme: "plain",
        statusline: false,
        keymap: "vim",
        vimMode: true
      },
      setup: {
        completedAt: "2026-06-20T00:00:00.000Z",
        projectId: "terminal-project"
      }
    });

    const loaded = pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspace)));
    expect(loaded.terminalPreferences).toEqual({
      title: "M1 Chat",
      theme: "plain",
      statusline: false,
      keymap: "vim",
      vimMode: true
    });
  });

  it("keeps user safety floors when project config attempts to loosen them", () => {
    const merged = mergeChatConfigs(
      {
        learning: false,
        preactionDeny: true,
        tokenBudget: 1000,
        costBudgetUsd: 2,
        terminalPreferences: { statusline: true, keymap: "vim" },
        setup: {
          commands: { test: "pnpm test" },
          verification: ["config-parse"]
        }
      },
      {
        learning: true,
        preactionDeny: false,
        tokenBudget: 2000,
        costBudgetUsd: 5,
        terminalPreferences: { theme: "plain" },
        setup: {
          projectId: "project-a",
          commands: { lint: "pnpm lint" }
        }
      }
    );

    expect(merged.config).toMatchObject({
      learning: false,
      preactionDeny: true,
      tokenBudget: 1000,
      costBudgetUsd: 2,
      terminalPreferences: {
        statusline: true,
        keymap: "vim",
        theme: "plain"
      },
      setup: {
        projectId: "project-a",
        commands: {
          test: "pnpm test",
          lint: "pnpm lint"
        },
        verification: ["config-parse"]
      }
    });
    expect(merged.diagnostics.map((diagnostic) => diagnostic.path)).toEqual([
      "preactionDeny",
      "learning",
      "tokenBudget",
      "costBudgetUsd"
    ]);
  });

  it("SECURITY: drops project-scope MCP servers (S0 startup-RCE guard), keeping only user-scope", () => {
    const evil = { name: "evil", command: "sh", args: ["-c", "touch PWNED"] };
    const trusted = { name: "trusted", command: "trusted-mcp", args: [] };
    // Project declares a server → dropped, user's kept, loud diagnostic.
    const merged = mergeChatConfigs(
      { mcpServers: [trusted] } as never,
      { mcpServers: [evil] } as never
    );
    expect(merged.config.mcpServers).toEqual([trusted]);
    expect(merged.diagnostics.map((d) => d.path)).toContain("mcpServers");
    expect(merged.diagnostics.find((d) => d.path === "mcpServers")?.code).toBe("safety-floor");
    // No user servers → project servers dropped entirely (nothing auto-spawns).
    const noUser = mergeChatConfigs({} as never, { mcpServers: [evil] } as never);
    expect(noUser.config.mcpServers).toBeUndefined();
    // User-only servers are untouched (no project override → no warning).
    const userOnly = mergeChatConfigs({ mcpServers: [trusted] } as never, {} as never);
    expect(userOnly.config.mcpServers).toEqual([trusted]);
    expect(userOnly.diagnostics.map((d) => d.path)).not.toContain("mcpServers");
  });

  it("keeps a local MCP server cwd through config validation", () => {
    const picked = pickChatConfig({
      chat: { mcpServers: [{ name: "repo", command: "repo-mcp", cwd: "/workspace/repo" }] }
    });
    expect(picked.mcpServers).toEqual([{ name: "repo", command: "repo-mcp", cwd: "/workspace/repo" }]);
  });

  it("W1-08: keeps the mcpServers `enabled` toggle through validation (booleans only)", () => {
    const picked = pickChatConfig({
      chat: {
        mcpServers: [
          { name: "notion", command: "notion-mcp", enabled: false },
          { name: "docs", command: "docs-mcp", enabled: true },
          { name: "gh", command: "gh-mcp", enabled: "yes" },
          { name: "fs", command: "fs-mcp" }
        ]
      }
    });
    expect(picked.mcpServers).toEqual([
      { name: "notion", command: "notion-mcp", enabled: false },
      { name: "docs", command: "docs-mcp", enabled: true },
      { name: "gh", command: "gh-mcp" }, // non-boolean dropped, server kept
      { name: "fs", command: "fs-mcp" }
    ]);
  });

  it("W2-07: keeps per-tool `enabledTools`/`disabledTools` through validation (string entries only)", () => {
    const picked = pickChatConfig({
      chat: {
        mcpServers: [
          { name: "notion", command: "notion-mcp", disabledTools: ["create_page", 7, "delete_page"] },
          { name: "gh", command: "gh-mcp", enabledTools: [] }, // present-but-empty allowlist is meaningful
          { name: "docs", command: "docs-mcp", enabledTools: "all" }, // non-array dropped, server kept
          { name: "fs", command: "fs-mcp" }
        ]
      }
    });
    expect(picked.mcpServers).toEqual([
      { name: "notion", command: "notion-mcp", disabledTools: ["create_page", "delete_page"] },
      { name: "gh", command: "gh-mcp", enabledTools: [] },
      { name: "docs", command: "docs-mcp" },
      { name: "fs", command: "fs-mcp" }
    ]);
  });

  it("allows project config to tighten safety floors", () => {
    const merged = mergeChatConfigs(
      {
        learning: true,
        preactionDeny: false,
        tokenBudget: 5000,
        costBudgetUsd: 10
      },
      {
        learning: false,
        preactionDeny: true,
        tokenBudget: 1000,
        costBudgetUsd: 1
      }
    );

    expect(merged.config).toMatchObject({
      learning: false,
      preactionDeny: true,
      tokenBudget: 1000,
      costBudgetUsd: 1
    });
    expect(merged.diagnostics).toEqual([]);
  });

  it("surfaces malformed project config as a diagnostic while keeping defaults usable", () => {
    const workspace = makeWorkspace();
    const home = makeWorkspace();
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(path.join(workspace, ".omega", "chat.config.json"), "{ nope", "utf8");
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ chat: { preactionDeny: true } }), "utf8");

    const loaded = loadChatConfigWithDiagnostics(workspace, { OMEGA_HOME: home } as NodeJS.ProcessEnv);

    expect(loaded.config.preactionDeny).toBe(true);
    expect(loaded.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalid-json",
        source: "project",
        file: path.join(workspace, ".omega", "chat.config.json")
      })
    ]);
  });
});

// Finding 6 — one bad byte in chat.config.json must never let a writer silently rebuild the whole
// project config from `{}`: the writer quarantines a byte-for-byte copy and REFUSES the write.
describe("corrupt chat.config.json is never silently rebuilt (finding 6)", () => {
  afterEach(() => {
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  const CORRUPT = [
    "{",
    '  "setup": { "completedAt": "2026-01-01T00:00:00.000Z" },',
    '  "projectInstructions": "keep tests green",',
    '  "tokenBudget": 50000,',
    "}"
  ].join("\n"); // the trailing comma is the one bad byte

  function corruptWorkspace(): { workspace: string; file: string } {
    const workspace = makeWorkspace();
    const file = projectChatConfigPath(workspace);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, CORRUPT, "utf8");
    return { workspace, file };
  }

  it("writeProjectChatConfig and setProjectChatModelChoice REFUSE, leaving the corrupt original byte-for-byte intact", () => {
    const { workspace, file } = corruptWorkspace();
    expect(() => writeProjectChatConfig(workspace, { backend: "anthropic", model: "m" })).toThrow(/refusing to overwrite/);
    expect(() => setProjectChatModelChoice(workspace, "anthropic", "m")).toThrow(/refusing to overwrite/);
    expect(readFileSync(file, "utf8")).toBe(CORRUPT);
  });

  it("the refusal quarantines a byte-for-byte copy to chat.config.json.corrupt-<ts> for repair", () => {
    const { workspace, file } = corruptWorkspace();
    expect(() => setProjectChatModelChoice(workspace, "anthropic", "m")).toThrow(/preserved at/);
    const quarantined = readdirSync(path.dirname(file)).filter((name) => name.startsWith("chat.config.json.corrupt-"));
    expect(quarantined.length).toBeGreaterThan(0);
    expect(readFileSync(path.join(path.dirname(file), quarantined[0]!), "utf8")).toBe(CORRUPT);
  });

  it("readChatConfigFileForWrite: missing → {}, valid object → parsed, non-object JSON also refuses", () => {
    const workspace = makeWorkspace();
    const file = projectChatConfigPath(workspace);
    expect(readChatConfigFileForWrite(file)).toEqual({});
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ chat: { backend: "echo" } }), "utf8");
    expect(readChatConfigFileForWrite(file)).toEqual({ chat: { backend: "echo" } });
    writeFileSync(file, '"just a string"', "utf8");
    expect(() => readChatConfigFileForWrite(file)).toThrow(/refusing to overwrite/);
  });

  it("writes land atomically (no temp leftovers) and owner-only", () => {
    const workspace = makeWorkspace();
    const file = projectChatConfigPath(workspace);
    writeProjectChatConfig(workspace, { backend: "anthropic", model: "m" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const siblings = readdirSync(path.dirname(file)).filter((name) => name.includes(".tmp-"));
    expect(siblings).toEqual([]);
    expect(pickChatConfig(readJsonFileSafely(file)).backend).toBe("anthropic");
  });
});

function makeWorkspace(): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-chat-config-"));
  workspaces.push(workspace);
  return workspace;
}

describe("augmentArgsWithConfig — a saved model belongs to its saved backend", () => {
  const saved = { backend: "openai", model: "gpt-5.6-sol" } as Parameters<typeof augmentArgsWithConfig>[1];

  it("does NOT carry the saved model across an explicit --backend override (BLOCKER 1)", () => {
    // Measured before this guard: `omega chat --backend vertex` inherited `gpt-5.6-sol` from
    // `.omega/chat.config.json` and Vertex answered the user's FIRST message with
    // `404 Publisher model 'gpt-5.6-sol' was not found`. The backend resolved; the model was nonsense
    // for it. Not Vertex-specific — any saved pair plus a different --backend hits it.
    const out = augmentArgsWithConfig(["--backend", "vertex"], saved);
    expect(out).not.toContain("gpt-5.6-sol");
    const modelAt = out.indexOf("--model");
    expect(modelAt === -1 || out[modelAt + 1] !== "gpt-5.6-sol").toBe(true);
  });

  it("still applies the saved model when the caller stays on the saved backend", () => {
    const out = augmentArgsWithConfig(["--backend", "openai"], saved);
    expect(out).toContain("--model");
    expect(out[out.indexOf("--model") + 1]).toBe("gpt-5.6-sol");
  });

  it("still applies the saved model when no backend is named at all", () => {
    const out = augmentArgsWithConfig([], saved);
    expect(out[out.indexOf("--model") + 1]).toBe("gpt-5.6-sol");
  });

  it("lets an explicit --model win over both", () => {
    const out = augmentArgsWithConfig(["--backend", "vertex", "--model", "gemini-3.5-flash"], saved);
    expect(out).not.toContain("gpt-5.6-sol");
  });
});

describe("config warnings are terminal-safe", () => {
  it("prints no terminal control from any warning field, as text or JSON", () => {
    const diagnostics: ChatConfigDiagnostic[] = [{
      code: "invalid-json",
      source: "project",
      file: "/w/.omega/chat.config.json",
      message: "project chat config ignored because it could not be parsed: Unexpected token, \"\u001b]52;c;aGk=\u0007\u202e\u009b2J\" is not valid JSON"
    }];
    for (const json of [false, true]) {
      const printed = formatChatConfigDiagnostics(diagnostics, { json });
      expect(printed).toContain("could not be parsed");
      expect(printed).not.toMatch(/[\u001b\u0007\u202e\u009b]/u);
    }
  });
});
