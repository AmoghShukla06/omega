import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { AUTH_METHODS, orderAuthMethods } from "./components/AuthOverlay.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createDemoTuiController } from "./mock-controller.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import { foundLoginHint, importAgentsScanText, reuseExistingLogin } from "../auth-actions.js";
import { shouldDispatchSlashToRemoteController } from "./slash.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

// These outcome tests import only existing parent exports: a missing module cannot count as RED.
const { render, cleanup } = createTrackedInkRenderer();
const roots: string[] = [];
afterEach(() => { cleanup(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const STATUS: TuiStatus = { model: "echo", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function mount(controller: ChatTuiController, onboarding = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tui2-adapt-")); roots.push(root);
  const workspaceRoot = path.join(root, "ws"); mkdirSync(workspaceRoot);
  return render(<ChatApp controller={controller} initialStatus={STATUS} columns={120} onboarding={onboarding}
    workspaceRoot={workspaceRoot} env={{ HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain") }}
    keymapStore={{ load: () => ({}), save: () => {} }} detectReusableLogins={() => ["codex"]} />);
}
async function menu(stdin: { write(s: string): void }, lastFrame: () => string | undefined) {
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  stdin.write("/login");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/login"));
  await tick(); await new Promise((r) => setTimeout(r, 80));
  if (/· esc(?: dismiss)?\s*$/mu.test(lastFrame() ?? "")) stdin.write(String.fromCharCode(27));
  await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/\bsend\b/));
  await new Promise((r) => setTimeout(r, COMPOSER_ALT_ENTER_MS + 10)); stdin.write("\r");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Use an API key")); await tick();
}
function controller(extra: Partial<ChatTuiController> = {}): ChatTuiController {
  return { start(h) { h.onStatus({ busy: false, statusLabel: "ready" }); }, stop() {}, submit() {}, interrupt() {}, resolveApproval() {}, ...extra };
}

describe("TUI2 adaptation: supported auth surface", () => {
  it("the default and detected-editor menus offer API key, Subscription/OAuth, Console, Gateway, and reuse", () => {
    expect(AUTH_METHODS.map((m) => m.method)).toEqual(["apikey", "oauth", "browser-anthropic", "gateway", "reuse"]);
    expect(orderAuthMethods("Continue with your Copilot login").map((m) => m.method)).toEqual(["apikey", "reuse", "oauth", "browser-anthropic", "gateway"]);
  });
  it("a detected Codex store does not claim a newly detected editor login", async () => {
    const { stdin, lastFrame } = mount(controller()); await menu(stdin, lastFrame);
    expect(lastFrame() ?? "").toContain("1. Use an API key");
    expect(lastFrame() ?? "").toContain("2. Continue with your ChatGPT (Codex) login");
    expect(lastFrame() ?? "").toContain("3. Sign in with a subscription / OAuth");
    expect(lastFrame() ?? "").toContain("4. Sign in to the Anthropic Console");
    expect(lastFrame() ?? "").toContain("5. Future AGI AI Gateway");
    // The detected login relabels the reuse row; there is no second, generic reuse row.
    expect(lastFrame() ?? "").not.toContain("Reuse existing login");
    expect(lastFrame() ?? "").not.toMatch(/Continue with your (GitHub )?Copilot/);
  });
  for (const choice of ["1", "4"]) it(`demo refuses menu choice ${choice} before calling anything or opening key entry`, async () => {
    const demo = createDemoTuiController({ schedule: (fn) => fn() });
    const calls: string[] = [];
    const wrapped: ChatTuiController = { ...demo,
      loginApiKey: async (v, k) => { calls.push("apikey"); return demo.loginApiKey!(v, k); },
      openAnthropicConsole: async () => { calls.push("console"); return demo.openAnthropicConsole!(); },
      loginReuse: async () => { calls.push("reuse"); return demo.loginReuse!(); }
    };
    const { stdin, lastFrame } = mount(wrapped); await menu(stdin, lastFrame); stdin.write(choice);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("the demo signs nothing in"));
    expect(lastFrame() ?? "").not.toMatch(/opening your browser|enter an API key|looking for a saved login/);
    expect(calls).toEqual([]);
  });
  it("API-key refusal shows the controller reason", async () => {
    const { stdin, lastFrame } = mount(controller({ loginApiKey: async () => ({ ok: false, reason: "synthetic provider refused this key" }) }));
    await menu(stdin, lastFrame); stdin.write("1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("enter an API key")); await tick();
    stdin.write("synthetic-example-value"); await tick(); stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("synthetic provider refused this key."));
    expect(lastFrame() ?? "").not.toContain("Saving the key couldn't complete");
  });
  it("onboarding displays the refused model's reason", async () => {
    const c = controller({ start(h) { h.onModelOptions([{ vendor: "groq", label: "Groq", defaultModel: "fixture", configured: true, via: "connect" }]); h.onStatus({ busy: false }); }, completeOnboarding: () => ({ ok: false, reason: "synthetic setup refusal" }) });
    const { stdin, lastFrame } = mount(c, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("quick setup")); await tick(); stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("synthetic setup refusal."));
    expect(lastFrame() ?? "").not.toContain("No model connected yet");
  });
});

describe("TUI2 adaptation: Codex-only read boundary and truthful guidance", () => {
  it("an empty allowed list reads and stores nothing", async () => {
    const readCodex = vi.fn(async () => ({ ok: false as const, reason: "synthetic miss" }));
    const setCredential = vi.fn(async () => {});
    const result = await reuseExistingLogin({ readCodex, setCredential }, []);
    expect(result.ok).toBe(false); expect(readCodex).not.toHaveBeenCalled(); expect(setCredential).not.toHaveBeenCalled();
  });
  it("control: unrestricted reuse still checks Codex", async () => {
    const readCodex = vi.fn(async () => ({ ok: false as const, reason: "synthetic miss" }));
    await reuseExistingLogin({ readCodex, setCredential: async () => {} }); expect(readCodex).toHaveBeenCalledOnce();
  });
  it("Codex scan guidance names the /login reuse route", () => {
    expect(foundLoginHint("codex")).toBe("login available (reuse via /login)");
    const text = importAgentsScanText([{ id: "codex", displayName: "Codex", installed: true, configDir: "/synthetic/codex", warnings: [], importable: { credentials: "present", mcpServers: 0, mcpServerNames: [], instructions: [], subagents: 0 } }], {});
    expect(text).toContain("pick a model via /model."); expect(text).not.toContain("Reuse existing login");
  });
});

describe("TUI2 adaptation: idle demo and remote display controls", () => {
  it("interrupts preserve the demo label", () => {
    const demo = createDemoTuiController({ schedule: () => {} }); const frames: Partial<TuiStatus>[] = [];
    demo.start({ onStatus: (s) => { frames.push(s); }, onModelOptions() {}, onStreamEnd() {}, onExit() {}, onMessage() {}, onStreamDelta() {}, onTool() {}, onThinking() {}, onApproval() {} });
    demo.submit("fixture task"); demo.interrupt();
    expect(frames.at(-1)?.statusLabel).toBe("demo — interrupted"); demo.stop();
  });
  for (const line of ["/config vim=on", "/settings keymap=default", "/config ime=off", "/settings hardwareCursor=on"]) it(`${line} stays local in a remote session`, () => {
    expect(shouldDispatchSlashToRemoteController(line)).toBe(false);
  });
  it("control: non-display config still reaches the remote", () => {
    expect(shouldDispatchSlashToRemoteController("/config statusline=false")).toBe(true);
  });
});
