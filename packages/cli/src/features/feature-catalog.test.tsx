import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadChatConfigWithDiagnostics } from "../chat/config.js";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog-data.js";
import { ChatApp } from "../chat/tui/App.js";
import { VERTEX_DEFAULT_MODEL } from "../chat/vertex-backend.js";
import { createTrackedInkRenderer } from "../chat/tui/ink-test-renderer.test-helper.js";
import { createMockTuiController } from "../chat/tui/mock-controller.js";
import { fileTuiPreferencesStore, tuiPreferencesFilePath } from "../chat/tui/preferences.js";
import type { TuiStatus } from "../chat/tui/types.js";
import { getFeature, listFeatures, resetFeature, setFeature } from "./feature-catalog.js";
import { runFeaturesCommand } from "./feature-slash.js";

const { render, cleanup } = createTrackedInkRenderer();
const dirs: string[] = [];

function makeSandbox(): {
  readonly home: string;
  readonly workspace: string;
  readonly env: Record<string, string>;
} {
  const root = mkdtempSync(path.join(tmpdir(), "omega-features-"));
  dirs.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  return { home, workspace, env: { ...process.env, HOME: home, OMEGA_HOME: home } };
}

afterEach(() => {
  cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

describe("Omega feature catalog & live /features editor", () => {
  it("lists, sets, resets global and project features cleanly across config and preferences", () => {
    const { workspace, env } = makeSandbox();
    const initial = listFeatures({ env, workspaceRoot: workspace });
    expect(initial.some((f) => f.key === "tips" && f.value === true)).toBe(true);
    expect(initial.some((f) => f.key === "progress-grouping" && f.value === true)).toBe(true);
    expect(initial.some((f) => f.key === "telemetry" && f.value === true)).toBe(true);
    expect(
      initial.some((f) => (f.key as string) === "streaming" || (f.key as string) === "auto-model"),
    ).toBe(false);

    const setRes = setFeature("telemetry", "off", {
      scope: "global",
      env,
      workspaceRoot: workspace,
    });
    expect(setRes.ok).toBe(true);
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(false);

    const aliasRes = runFeaturesCommand(["set", "grouping", "off"], {
      env,
      workspaceRoot: workspace,
    });
    expect(aliasRes.ok).toBe(true);
    expect(getFeature("progress-grouping", { env, workspaceRoot: workspace })?.value).toBe(false);

    const resetRes = resetFeature("telemetry", { scope: "global", env, workspaceRoot: workspace });
    expect(resetRes.ok).toBe(true);
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(true);
  });

  it("hot-reloads /features set tips off inside a live ChatApp session without restart", async () => {
    const { workspace, env } = makeSandbox();
    const controller = createMockTuiController({
      schedule: (fn) => {
        fn();
      },
    });
    const view = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        workspaceRoot={workspace}
        env={env}
        columns={100}
        rows={30}
      />,
    );

    // Tips bar starts enabled and visible in footer.
    expect(view.lastFrame() ?? "").toContain("tip ·");

    // Disable tips live via /features slash command.
    for (const ch of "/features set tips off") {
      view.stdin.write(ch);
    }
    view.stdin.write("\r");
    await new Promise((r) => setTimeout(r, 80));

    const frameAfterOff = view.lastFrame() ?? "";
    expect(frameAfterOff).toContain("tips");
    expect(frameAfterOff).not.toContain("tip ·");
    expect(fileTuiPreferencesStore(tuiPreferencesFilePath(env)).load().tips).toBe(false);

    // Re-enable tips live.
    for (const ch of "/features set tips on") {
      view.stdin.write(ch);
    }
    view.stdin.write("\r");
    await new Promise((r) => setTimeout(r, 80));
    expect(view.lastFrame() ?? "").toContain("tip ·");
  });
});

describe("a run setting saved for the project", () => {
  it("is listed as in force only in a trusted directory, and the save says so", () => {
    const { workspace, env } = makeSandbox();
    mkdirSync(workspace, { recursive: true });
    const save = () =>
      runFeaturesCommand(["set", "thinking", "high", "--project"], {
        env,
        workspaceRoot: workspace,
      });
    const listed = () => getFeature("thinking", { env, workspaceRoot: workspace });

    expect(save()).toMatchObject({
      ok: true,
      value: "high",
      output: expect.stringContaining("not used until you trust this directory"),
    });
    expect(listed()).toMatchObject({ value: "medium", source: "default" });

    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "features",
      env,
    });
    expect(save().output).not.toContain("not used");
    expect(listed()).toMatchObject({ value: "high", source: "project" });
  });

  it.each([
    { key: "thinking", project: true, user: "medium", used: true },
    { key: "thinking", project: "high", user: "high", used: true },
    { key: "thinking", project: "high", user: "HIGH", used: false },
    { key: "thinking", project: false, user: "low", used: false },
    { key: "verifyMode", project: "off", user: undefined, used: false },
    { key: "verifyMode", project: "deep", user: "deep", used: true },
    { key: "societyAuto", project: true, user: undefined, used: false },
    { key: "societyAuto", project: true, user: true, used: true },
  ])(
    "$key $project over the user's $user is listed as the project's only if an untrusted launch uses it",
    ({ key, project, user, used }) => {
      const { home, workspace, env } = makeSandbox();
      mkdirSync(path.join(workspace, ".omega"), { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(
        path.join(workspace, ".omega", "chat.config.json"),
        JSON.stringify({ [key]: project }),
      );
      writeFileSync(path.join(home, "config.json"), JSON.stringify({ [key]: user }));

      const { diagnostics } = loadChatConfigWithDiagnostics(workspace, env);
      expect(diagnostics.some(({ code }) => code === "trust-withheld")).toBe(!used);
      expect(getFeature(key, { env, workspaceRoot: workspace })?.source === "project").toBe(used);
    },
  );
});

describe("provider-catalog-data default model parity", () => {
  it("keeps Vertex default model aligned with vertex-backend.ts", () => {
    expect(chatProviderCatalogEntryForBackend("vertex")?.defaultModel).toBe(VERTEX_DEFAULT_MODEL);
  });
});
