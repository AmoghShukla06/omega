/**
 * F31 / F30 / F26 — the pickers open on what is CURRENT, a confirm-on-open changes nothing, every choice
 * leaves a one-line receipt, and `/status` reports the display settings this screen actually uses.
 *
 * F31 (persona power-model-switch): `/model` → OpenAI → Enter opened the model list on row 1 while the
 * active model sat further down, so the Enter meant as "keep it" switched to row 1 AND saved it for the
 * project. The vendor list had the same flaw one level up: it looked for the active vendor by
 * `providerId`, which on the live route is the provider INSTANCE id (the model id on OpenAI), so it
 * opened on row 1 too.
 *
 * F30 (persona power-slash-tour): the theme picker said `✓ theme → color (saved)` and `/status` still
 * said `theme=auto` — the App kept theme/vim/verbose/raw in React state and never told the controller's
 * operator state, which is what `/status` reads.
 */
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiDisplayPreferences, TuiModelOption, TuiStatus } from "./types.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function submitSlashLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleInkInput();
  // Esc closes the slash panel the line opened (every panel's footer ends "· esc" / "· esc dismiss").
  // With no panel on screen nothing owns the key, and an idle Esc clears the draft like any other
  // (flow-slash-discovery), so it is pressed only over a panel. The panel paints a frame after the text.
  await new Promise((resolve) => setTimeout(resolve, 60));
  if (/· esc(?: dismiss)?\s*$/mu.test(lastFrame() ?? "")) {
    stdin.write(String.fromCharCode(27)); // Esc dismisses the slash menu
  }
  await vi.waitFor(() => {
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/\bsend\b|\bqueue\b|\bsteer\b/i);
    expect(frame).not.toMatch(/run command|run typed/i);
  });
  await settleInkInput();
  stdin.write("\r");
}

/** The picker row carrying the ▸ pointer (the LAST one: the welcome banner's cwd line also starts with ▸). */
const highlighted = (frame: string): string => frame.split("\n").filter((line) => line.includes("▸")).at(-1) ?? "";

/** The demo controller, with its switch spied and (optionally) a model catalog of the test's choosing. */
function pickerController(models?: readonly TuiModelOption[]): ChatTuiController & { readonly switchModel: ReturnType<typeof vi.fn> } {
  const base = createMockTuiController({ schedule: (fn) => { fn(); } });
  const switchModel = vi.fn(base.switchModel!.bind(base));
  return {
    ...base,
    start(h) {
      base.start(h);
      if (models !== undefined) { h.onModelOptions(models); }
    },
    switchModel,
  };
}

function withTempDirs<T>(run: (dirs: { readonly workspaceRoot: string; readonly env: NodeJS.ProcessEnv }) => Promise<T>): Promise<T> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-picker-current-"));
  const workspaceRoot = path.join(root, "ws");
  const env = { OMEGA_HOME: path.join(root, "omega-home") } as NodeJS.ProcessEnv;
  return run({ workspaceRoot, env }).finally(() => rmSync(root, { recursive: true, force: true }));
}

describe("/model opens on the current vendor and model; Enter → Enter keeps it (F31)", () => {
  it("Enter on the list as it opened is a no-op keep: no switch, nothing saved, a one-line receipt", async () => {
    await withTempDirs(async ({ workspaceRoot, env }) => {
      const controller = pickerController();
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} columns={110} workspaceRoot={workspaceRoot} env={env}
          initialStatus={{ ...STATUS, model: "claude-sonnet-4-6", providerId: "claude-sonnet-4-6", vendor: "anthropic" }} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      await submitSlashLine(stdin, lastFrame, "/model");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
      expect(highlighted(lastFrame() ?? "")).toContain("Anthropic");
      stdin.write("\r"); // open Anthropic's model list
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pick a model"));
      const row = highlighted(lastFrame() ?? "");
      expect(row).toContain("claude-sonnet-4-6");
      expect(row).toContain("● current");
      stdin.write("\r"); // Enter meaning "keep it"
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("model unchanged — kept claude-sonnet-4-6"));
      expect(controller.switchModel).not.toHaveBeenCalled();
      expect(lastFrame() ?? "").not.toContain("✓ model →");
      expect(lastFrame() ?? "").not.toContain("saved for this project");
      expect(existsSync(path.join(workspaceRoot, ".omega", "chat.config.json"))).toBe(false);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task")); // picker closed
    });
  });

  it("the vendor list opens on the ACTIVE vendor even when providerId is a model id (the live OpenAI route)", async () => {
    const catalog: readonly TuiModelOption[] = [
      { vendor: "vertex", label: "Google Vertex AI", defaultModel: "gemini-3.5-flash", configured: false, via: "none", credential: "service-account" },
      { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: false, via: "none" },
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
    ];
    const controller = pickerController(catalog);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110}
        initialStatus={{ ...STATUS, model: "gpt-4.1", providerId: "gpt-4.1", vendor: "openai" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
    expect(highlighted(lastFrame() ?? "")).toContain("OpenAI");
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI — pick a model"));
    expect(highlighted(lastFrame() ?? "")).toContain("gpt-4.1");
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("model unchanged — kept gpt-4.1"));
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("Esc from the model list goes back one level; Esc again closes with a 'kept' line and changes nothing", async () => {
    const controller = pickerController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110}
        initialStatus={{ ...STATUS, model: "claude-sonnet-4-6", vendor: "anthropic" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pick a model"));
    await new Promise((r) => setTimeout(r, 60));
    stdin.write(String.fromCharCode(27)); // back to the vendor list
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
    expect(lastFrame() ?? "").not.toContain("model unchanged");
    await new Promise((r) => setTimeout(r, 60));
    stdin.write(String.fromCharCode(27)); // close
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("model unchanged — kept claude-sonnet-4-6"));
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("with no model connected, closing the picker never claims to keep the internal fallback", async () => {
    const controller = pickerController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110}
        initialStatus={{ ...STATUS, model: "echo", providerId: "echo", keylessFallback: true }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
    await new Promise((r) => setTimeout(r, 60));
    stdin.write(String.fromCharCode(27)); // close
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("offline echo"));
    expect(lastFrame() ?? "").not.toContain("kept echo");
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("choosing a DIFFERENT model still switches and says so", async () => {
    const controller = pickerController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110}
        initialStatus={{ ...STATUS, model: "claude-sonnet-4-6", vendor: "anthropic" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pick a model"));
    stdin.write("1"); // claude-opus-4-8, the row above the current one
    await vi.waitFor(() => expect(highlighted(lastFrame() ?? "")).toContain("claude-opus-4-8"));
    stdin.write("\r"); // a digit only highlights; Enter picks
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("anthropic", "claude-opus-4-8"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ model → claude-opus-4-8"));
  });
});

describe("the App tells the controller which display settings it uses, so /status agrees (F30)", () => {
  function syncingController(): ChatTuiController & { readonly synced: TuiDisplayPreferences[] } {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const synced: TuiDisplayPreferences[] = [];
    return { ...base, synced, syncDisplayPreferences: (prefs) => { synced.push(prefs); } };
  }

  it("seeds the controller at mount, then follows a /theme picker commit", async () => {
    await withTempDirs(async ({ workspaceRoot, env }) => {
      const controller = syncingController();
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={110} workspaceRoot={workspaceRoot} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      // A fresh install opens on `auto` (X02), so the picker opens on it.
      await vi.waitFor(() => expect(controller.synced.at(-1)).toEqual({ theme: "auto", vim: false, verbose: false, raw: false }));
      await submitSlashLine(stdin, lastFrame, "/theme");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("theme — live preview"));
      await new Promise((r) => setTimeout(r, 60));
      stdin.write("\x1b[B"); // preview the next theme ("light")
      await vi.waitFor(() => expect(highlighted(lastFrame() ?? "")).toContain("light"));
      stdin.write("\r"); // keep it
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ theme → light"));
      await vi.waitFor(() => expect(controller.synced.at(-1)?.theme).toBe("light"));
    });
  });

  it("follows /verbose, /raw and /vim", async () => {
    await withTempDirs(async ({ workspaceRoot, env }) => {
      const controller = syncingController();
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={110} workspaceRoot={workspaceRoot} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      await submitSlashLine(stdin, lastFrame, "/verbose verbose");
      await vi.waitFor(() => expect(controller.synced.at(-1)?.verbose).toBe(true));
      await submitSlashLine(stdin, lastFrame, "/raw on");
      await vi.waitFor(() => expect(controller.synced.at(-1)?.raw).toBe(true));
      // Last: vim mode changes what the composer's Esc means, and the helper uses Esc.
      await submitSlashLine(stdin, lastFrame, "/vim on");
      await vi.waitFor(() => expect(controller.synced.at(-1)).toEqual({ theme: "auto", vim: true, verbose: true, raw: true }));
    });
  });
});
