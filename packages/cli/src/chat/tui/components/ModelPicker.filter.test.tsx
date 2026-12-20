import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelPicker, filterModelRows } from "./ModelPicker.js";
import { defaultTuiTheme } from "../theme.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { CUSTOM_MODEL_ENTRY } from "../model-catalog.js";
import type { TuiModelOption } from "../types.js";
import type { ModelRateTable } from "../../model-cost.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const options: readonly TuiModelOption[] = [
  { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: true, via: "connect" }
];

describe("filterModelRows", () => {
  const rows = [
    { id: "openai/gpt-5.5", custom: false },
    { id: "google/gemini-3-pro", custom: false },
    { id: "aion-labs/aion-1.0", custom: false },
    { id: CUSTOM_MODEL_ENTRY, custom: true }
  ];

  it("keeps every row when there is no filter", () => {
    expect(filterModelRows(rows, undefined)).toEqual(rows);
    expect(filterModelRows(rows, "  ")).toEqual(rows);
  });

  it("matches a case-insensitive substring of the id and always keeps the custom-id row", () => {
    expect(filterModelRows(rows, "GEMINI").map((r) => r.id)).toEqual(["google/gemini-3-pro", CUSTOM_MODEL_ENTRY]);
    expect(filterModelRows(rows, "nothing-matches").map((r) => r.id)).toEqual([CUSTOM_MODEL_ENTRY]);
  });
});

describe("ModelPicker model-list filter", () => {
  it("shows the model count, filters on '/', picks from the filtered list, and Esc clears the filter first", async () => {
    const onSelectModel = vi.fn();
    const { stdin, lastFrame } = render(
      <ModelPicker theme={defaultTuiTheme} options={options} currentVendor="anthropic" currentModel="claude-opus-4-8" onSelect={() => {}} onSelectModel={onSelectModel} />
    );
    stdin.write("\r"); // open Anthropic's model list
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toMatch(/pick a model · \d+ models/);
      expect(f).toContain("/ filter");
    });
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("filter: ▏"));
    stdin.write("sonnet");
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("filter: sonnet▏");
      expect(f).toMatch(/showing \d+ of \d+/);
      expect(f).toContain("claude-sonnet-4-6");
      expect(f).not.toContain("claude-opus-4-8");
    });
    stdin.write("\u001b"); // Esc clears the filter but stays on the model list
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).not.toContain("filter: ");
      expect(f).toContain("claude-opus-4-8");
      expect(f).toContain("pick a model");
    });
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("filter: ▏"));
    stdin.write("sonnet");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("filter: sonnet▏"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSelectModel).toHaveBeenCalledTimes(1));
    expect(onSelectModel.mock.calls[0]?.[0]).toBe("anthropic");
    expect(String(onSelectModel.mock.calls[0]?.[1])).toContain("sonnet");
  });
});

describe("ModelPicker model-list filter with cost-aware picking", () => {
  it("an expensive pick under a filter still suggests a cheaper model the filter hides", async () => {
    const googleOptions: readonly TuiModelOption[] = [
      { vendor: "google", label: "Google", defaultModel: "gemini-3.6-flash", configured: true, via: "connect" }
    ];
    const rates: ModelRateTable = {
      "gemini-3.6-flash": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6, provisional: true },
      "gemini-3-pro-preview": { inputPer1MUsd: 1.25, outputPer1MUsd: 5.0, provisional: true }
    };
    const onSelectModel = vi.fn();
    const { stdin, lastFrame } = render(
      <ModelPicker
        theme={defaultTuiTheme}
        options={googleOptions}
        currentVendor="google"
        onSelect={() => {}}
        onSelectModel={onSelectModel}
        usageVolume={{ totalTokens: 100_000_000 }}
        modelRates={rates}
      />
    );
    stdin.write("\r"); // open Google's model list
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pick a model"));
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("filter: ▏"));
    stdin.write("gemini-3-pro-prev");
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("filter: gemini-3-pro-prev▏");
      expect(f).not.toContain("gemini-3.6-flash");
    });
    stdin.write("\r"); // gemini-3-pro-preview is expensive → confirm
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("confirm model switch");
      expect(f).toContain("cheaper: gemini-3.6-flash");
    });
    expect(onSelectModel).not.toHaveBeenCalled();
  });

  it("text typed the moment the filter opens is filter text, not a quick-pick of its first digit", async () => {
    // Ink re-subscribes its input handler in a passive effect after each render. Typing inside the very write
    // that paints the open filter lands before that effect, which is the window a loaded machine hits.
    const googleOptions: readonly TuiModelOption[] = [
      { vendor: "google", label: "Google", defaultModel: "gemini-2.5-flash", configured: true, via: "connect" }
    ];
    const rates: ModelRateTable = {
      "gemini-2.5-flash": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6, provisional: true },
      "gemini-2.5-pro": { inputPer1MUsd: 1.25, outputPer1MUsd: 5.0, provisional: true }
    };
    const onSelectModel = vi.fn();
    const { stdin, stdout, lastFrame } = render(
      <ModelPicker
        theme={defaultTuiTheme}
        options={googleOptions}
        currentVendor="google"
        onSelect={() => {}}
        onSelectModel={onSelectModel}
        usageVolume={{ totalTokens: 100_000_000 }}
        modelRates={rates}
      />
    );
    stdin.write("\r"); // open Google's model list
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/ filter"));
    const paint = stdout.write;
    let typed = false;
    stdout.write = (frame: string) => {
      paint(frame);
      if (!typed && frame.includes("filter: ▏")) {
        typed = true;
        stdin.write("2.5-pro"); // `2` would quick-pick row 2 (gemini-2.5-pro) in the list's previous handler
      }
    };
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("filter: 2.5-pro▏"));
    expect(typed).toBe(true);
    expect(lastFrame() ?? "").not.toContain("confirm model switch");
    expect(onSelectModel).not.toHaveBeenCalled();
  });
});
