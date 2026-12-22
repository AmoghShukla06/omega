import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { SocietyBoardModel } from "@omega/studio-protocol";
import { defaultTuiTheme } from "../theme.js";
import type { TuiModelOption } from "../types.js";
import type { ModelRateTable, UsageVolume } from "../../model-cost.js";
import { buildTranscriptEntries } from "../transcript-source.js";
import { EMPTY_WATCH_LEDGER } from "../society-watch-ledger.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import { CommandPalette } from "./CommandPalette.js";
import { Configurator } from "./Configurator.js";
import { ModelPicker } from "./ModelPicker.js";
import { modelsForVendor } from "../model-catalog.js";
import { SessionPicker } from "./SessionPicker.js";
import { SocietyWatchOverlay } from "./SocietyWatchOverlay.js";
import { TranscriptPager } from "./TranscriptPager.js";
import { TrustPrompt } from "./TrustPrompt.js";

/**
 * The overlay contract: Ctrl-C closes every overlay the way Esc does, and is never read as the letter
 * `c`. Ink reports Ctrl-C as input `c` with `key.ctrl`, and the app renders with exitOnCtrlC:false,
 * so an overlay that ignores `key.ctrl` either swallows the key (the user is stuck) or acts on `c`.
 * (Ctrl-C TWICE exits from anywhere — that lives under all handlers, in terminal-input-guard.ts.)
 */

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const CTRL_C = "\u0003";

const OPTIONS: readonly TuiModelOption[] = [
  { vendor: "google", label: "Google", defaultModel: "gemini-2.5-flash", configured: true, via: "connect" },
];

describe("Ctrl-C closes every overlay", () => {
  it("command palette", async () => {
    const onCancel = vi.fn();
    const { stdin } = render(<CommandPalette theme={defaultTuiTheme} commands={[]} onSelect={vi.fn()} onCancel={onCancel} />);
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it("model picker — from the vendor list AND from inside a vendor's model list", async () => {
    const onCancel = vi.fn();
    const { stdin, lastFrame } = render(
      <ModelPicker theme={defaultTuiTheme} options={OPTIONS} onSelect={vi.fn()} onSelectModel={vi.fn()} onCancel={onCancel} />
    );
    stdin.write("\r"); // → the model list (Esc would only go back one level)
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pick a model"));
    await settle();
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it("model picker's expensive-pick confirm: Ctrl-C is not `c` (it used to switch to the cheaper model)", async () => {
    const onSelectModel = vi.fn();
    const onCancel = vi.fn();
    const rates: ModelRateTable = {
      "gemini-2.5-flash": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6, provisional: true },
      "gemini-2.5-pro": { inputPer1MUsd: 1.25, outputPer1MUsd: 5.0, provisional: true },
    };
    const usageVolume: UsageVolume = { totalTokens: 100_000_000 };
    const { stdin, lastFrame } = render(
      <ModelPicker theme={defaultTuiTheme} options={OPTIONS} currentVendor="google" onSelect={vi.fn()}
        onSelectModel={onSelectModel} onCancel={onCancel} usageVolume={usageVolume} modelRates={rates} />
    );
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pick a model"));
    await settle();
    // gemini-2.5-pro → the expensive-pick confirm (its row read from the list the picker renders)
    stdin.write(String(modelsForVendor("google", "gemini-2.5-flash").indexOf("gemini-2.5-pro") + 1));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("cheaper: gemini-2.5-flash"));
    await settle();
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    expect(onSelectModel).not.toHaveBeenCalled();
  });

  it("session picker (and Ctrl-C never lands in its filter)", async () => {
    const onCancel = vi.fn();
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={[]} onResume={vi.fn()} onCancel={onCancel} />);
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    expect(lastFrame() ?? "").not.toMatch(/filter.*\bc\b/);
  });

  it("configurator (restores the value it opened with, like Esc)", async () => {
    const onCancel = vi.fn();
    const onCommit = vi.fn();
    const { stdin } = render(
      <Configurator theme={defaultTuiTheme} title="theme" options={[{ name: "a", label: "A" }, { name: "b", label: "B" }]}
        currentName="a" onPreview={vi.fn()} onCommit={onCommit} onCancel={onCancel} />
    );
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("transcript pager — also from inside its / search", async () => {
    const onClose = vi.fn();
    const { stdin, lastFrame } = render(
      <TranscriptPager theme={defaultTuiTheme} source={buildTranscriptEntries([], undefined)} raw={false} rows={10}
        onClose={onClose} onToggleRaw={vi.fn()} />
    );
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("esc cancels"));
    await settle();
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("society watch", async () => {
    const onClose = vi.fn();
    const { stdin } = render(<SocietyWatchOverlay theme={defaultTuiTheme} ledger={EMPTY_WATCH_LEDGER} onClose={onClose} />);
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("society board with members still running — also from inside its filter, its steer note and its stop question", async () => {
    const board = new SocietyBoardModel();
    board.apply({
      protocol: "omega-society-tree-event/v0", runId: "watch", sequence: 0, timestamp: new Date().toISOString(), kind: "agent.task.delegated",
      nodeId: "team", metadata: { memberId: "coder", taskId: "team:member-task:1", objective: "write the patch" },
    });
    const control = { pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), hold: vi.fn(), release: vi.fn(), steer: vi.fn() };
    for (const [keys, shown] of [["", "1 running"], ["/", "filter:"], ["\rs", "steer write the patch"], ["\rx", "stop write the patch? y/n"]] as const) {
      const onClose = vi.fn();
      const { stdin, lastFrame } = render(<SocietyWatchOverlay theme={defaultTuiTheme} board={board} control={control} onClose={onClose} />);
      await settle();
      for (const key of keys) { stdin.write(key); await new Promise((resolve) => setTimeout(resolve, 20)); }
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(shown));
      stdin.write(CTRL_C);
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    }
    expect(control.stop).not.toHaveBeenCalled();
    expect(control.steer).not.toHaveBeenCalled();
  });
  it("directory trust ceremony: Ctrl-C warns to exit and stays open instead of dropping to reduced mode (BUG-007)", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const ceremony = buildTrustCeremony({ workspaceRoot: "/work/standalone", homeDir: "/home/dev" });
    const { stdin, lastFrame } = render(<TrustPrompt theme={defaultTuiTheme} ceremony={ceremony} onDecide={onDecide} onStrayInput={onStrayInput} />);
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("press Ctrl-C again to exit"));
    expect(onDecide).not.toHaveBeenCalled();
    expect(onStrayInput).not.toHaveBeenCalled();
  });
});
