import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ModelPicker,
  filterProviderRows,
  modelPickerAction,
  pickerFilterText,
} from "./ModelPicker.js";
import { defaultTuiTheme } from "../theme.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { CUSTOM_MODEL_ENTRY } from "../model-catalog.js";
import type { TuiModelOption } from "../types.js";

/**
 * Text typed or pasted while the model picker is open filters its list. It used to be read key by key as commands:
 * a digit chose a provider and then a model, and `a` turned on automatic model choice and closed the picker. A lone
 * digit still names a row, but it only moves the highlight: a message can start with one.
 */
const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const options: readonly TuiModelOption[] = [
  {
    vendor: "anthropic",
    label: "Anthropic",
    defaultModel: "claude-opus-4-8",
    configured: true,
    via: "connect",
  },
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
  {
    vendor: "groq",
    label: "Groq",
    defaultModel: "llama-3.3-70b-versatile",
    configured: false,
    via: "none",
  },
  { vendor: "xai", label: "xAI (Grok)", defaultModel: "grok-4.3", configured: false, via: "none" },
];

function openPicker(currentVendor = "anthropic", rows = options) {
  const calls = {
    onSelect: vi.fn(),
    onSelectModel: vi.fn(),
    onSelectAuto: vi.fn(),
    onLogin: vi.fn(),
    onCancel: vi.fn(),
    onKeep: vi.fn(),
    onRefresh: vi.fn(async () => "model list updated"),
  };
  const view = render(
    <ModelPicker
      theme={defaultTuiTheme}
      options={rows}
      currentVendor={currentVendor}
      currentModel="claude-opus-4-8"
      {...calls}
    />,
  );
  const frame = (): string => view.lastFrame() ?? "";
  const nothingChosen = (): void => {
    for (const [name, call] of Object.entries(calls)) expect(call, name).not.toHaveBeenCalled();
  };
  /** One key per write, each drawn before the next, as a person types. */
  const type = async (text: string): Promise<void> => {
    for (const ch of text) {
      view.stdin.write(ch);
      await new Promise((resolve) => setTimeout(resolve, 4));
    }
  };
  return { ...view, ...calls, frame, nothingChosen, type };
}

describe("typing in the open model picker filters it", () => {
  it.each([
    "/model gpt-6.3-astra",
    "add a test",
    "breaker",
    "say ok",
    "after switching to the removed provider",
    "2 tests fail",
    "42 tests fail in the cart",
    "5 of them are in cart.ts",
    "7 tests fail",
    "9 lives",
  ])("%j and Enter chooses nothing and turns nothing on", async (text) => {
    const picker = openPicker();
    await picker.type(text);
    await vi.waitFor(() =>
      expect(picker.frame()).toContain(`filter: ${text.replace(/^\//u, "")}▏`),
    );
    expect(picker.frame()).toContain("no provider matches");
    picker.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 30));
    picker.nothingChosen();
    expect(picker.frame()).toContain("select model");
  });

  it("a provider name narrows the list, and Enter opens the one it found", async () => {
    const picker = openPicker();
    await picker.type("grok");
    await vi.waitFor(() => {
      expect(picker.frame()).toContain("1. xAI (Grok)");
      expect(picker.frame()).not.toContain("Anthropic");
    });
    picker.stdin.write("\r");
    await vi.waitFor(() => expect(picker.frame()).toContain("xAI (Grok) — pick a model"));
    picker.nothingChosen();
  });

  it("a model name finds the connected provider that lists it and opens its list on that name", async () => {
    const picker = openPicker("openai");
    await picker.type("sonnet-4-6");
    await vi.waitFor(() => {
      expect(picker.frame()).toContain("1. Anthropic");
      expect(picker.frame()).not.toContain("OpenAI");
    });
    picker.stdin.write("\r");
    await vi.waitFor(() => {
      expect(picker.frame()).toContain("Anthropic — pick a model · showing");
      expect(picker.frame()).toContain("filter: sonnet-4-6▏");
    });
    picker.stdin.write("\r");
    await vi.waitFor(() => expect(picker.onSelectModel).toHaveBeenCalledTimes(1));
    expect(picker.onSelectModel.mock.calls[0]).toEqual(["anthropic", "claude-sonnet-4-6"]);
  });

  it("keys that arrive faster than the screen redraws all act on the list the keys before them made", async () => {
    const picker = openPicker("openai");
    for (const key of ["a", "d", "d", " ", "a", " ", "t", "e", "s", "t", "\r"])
      picker.stdin.write(key);
    await vi.waitFor(() => expect(picker.frame()).toContain("filter: add a test▏"));
    picker.nothingChosen();
  });

  it("text that starts with a row number keeps it, however fast its keys arrive", async () => {
    const picker = openPicker("openai");
    for (const key of [..."2 tests fail", "\r"]) picker.stdin.write(key);
    await vi.waitFor(() => expect(picker.frame()).toContain("filter: 2 tests fail▏"));
    expect(picker.frame()).toContain("select model");
    picker.nothingChosen();
  });
  it("a row number only moves the highlight, and a digit before an arrow or Enter is not filter text", async () => {
    const picker = openPicker();
    await picker.type("2");
    await vi.waitFor(() => expect(picker.frame()).toMatch(/▸ ● 2\. OpenAI/u));
    picker.stdin.write("\u001b[B");
    await vi.waitFor(() => expect(picker.frame()).toMatch(/▸ ○ 3\. Groq/u));
    await picker.type("xai");
    await vi.waitFor(() => expect(picker.frame()).toContain("filter: xai▏"));
    picker.nothingChosen();
  });
  it("in a model list, Enter on text that names no model takes no row; ↓ reaches the custom id row", async () => {
    const picker = openPicker("openai");
    picker.stdin.write("\r");
    await vi.waitFor(() => expect(picker.frame()).toContain("OpenAI — pick a model"));
    await picker.type("please look at them");
    await vi.waitFor(() => expect(picker.frame()).toContain("filter: please look at them▏"));
    expect(picker.frame()).toContain("no model matches");
    expect(picker.frame()).not.toContain("▸");
    picker.stdin.write("\r");
    picker.stdin.write("\u001b[<0;1;1M"); // a click opens the highlighted row, and there is none
    await new Promise((resolve) => setTimeout(resolve, 30));
    picker.nothingChosen();
    picker.stdin.write("\u001b[B");
    await vi.waitFor(() => expect(picker.frame()).toMatch(/▸ +1\. \+ type a custom model id/u));
    picker.stdin.write("\r");
    await vi.waitFor(() =>
      expect(picker.onSelectModel).toHaveBeenCalledWith("openai", CUSTOM_MODEL_ENTRY),
    );
  });
  it("in a model list, a number past the last row still joins the text after it", async () => {
    const picker = openPicker("tiny", [
      { vendor: "tiny", label: "Tiny", defaultModel: "tiny-1", configured: true, via: "connect" },
    ]);
    picker.stdin.write("\r");
    await vi.waitFor(() => expect(picker.frame()).toContain("Tiny — pick a model · 1 model"));
    await picker.type("9 lives");
    await vi.waitFor(() => expect(picker.frame()).toContain("filter: 9 lives▏"));
    picker.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 30));
    picker.nothingChosen();
  });
  it("Esc clears the filter first, and the next Esc closes the picker", async () => {
    const picker = openPicker();
    await picker.type("groq");
    await vi.waitFor(() => expect(picker.frame()).toContain("filter: groq▏"));
    picker.stdin.write("\u001b");
    await vi.waitFor(() => expect(picker.frame()).not.toContain("filter: "));
    expect(picker.onCancel).not.toHaveBeenCalled();
    expect(picker.frame()).toContain("Anthropic");
    picker.stdin.write("\u001b");
    await vi.waitFor(() => expect(picker.onCancel).toHaveBeenCalledTimes(1));
  });

  it("in a provider's model list a digit moves the highlight, and the text after it filters with the digit", async () => {
    const picker = openPicker("openai");
    picker.stdin.write("\r");
    await vi.waitFor(() => expect(picker.frame()).toContain("OpenAI — pick a model"));
    await picker.type("3");
    await vi.waitFor(() => expect(picker.frame()).toMatch(/▸ +3\. /u));
    picker.nothingChosen();
    await picker.type(".5");
    await vi.waitFor(() => expect(picker.frame()).toContain("filter: 3.5▏"));
    picker.nothingChosen();
  });
});

describe("pasting into the open model picker filters it", () => {
  it.each([
    ["bracketed", "\u001b[200~9f3c2a7b4e1d8c6f\r\u001b[201~"],
    ["one unmarked chunk", "9f3c2a7b4e1d8c6f"],
  ])("%s: the text is a filter, never a row number or an Enter", async (_name, bytes) => {
    const picker = openPicker();
    picker.stdin.write(bytes);
    await vi.waitFor(() => expect(picker.frame()).toContain("filter: 9f3c2a7b4e1d8c6f▏"));
    expect(picker.frame()).toContain("select model");
    picker.nothingChosen();
  });

  it("a chunk that only starts with a digit is not a row number", () => {
    expect(modelPickerAction("9f3c", {}, 0, 20)).toEqual({ kind: "noop" });
    expect(modelPickerAction("2 bugs", {}, 0, 20)).toEqual({ kind: "noop" });
  });
});

describe("automatic model choice is a row, not a letter", () => {
  it("the last row turns it on, and says what it does", async () => {
    const picker = openPicker();
    expect(picker.frame()).toContain("5. ↻ refresh model list");
    expect(picker.frame()).toContain("6. + connect another provider");
    expect(picker.frame()).toContain("7. automatic model choice: off");
    picker.stdin.write("7");
    await vi.waitFor(() => expect(picker.frame()).toMatch(/▸ 7\. automatic model choice/u));
    expect(picker.onSelectAuto).not.toHaveBeenCalled();
    picker.stdin.write("\r");
    await vi.waitFor(() => expect(picker.onSelectAuto).toHaveBeenCalledTimes(1));
  });

  it("the row says when it is on", () => {
    const { lastFrame } = render(
      <ModelPicker
        theme={defaultTuiTheme}
        options={options}
        autoModel
        onSelect={() => {}}
        onSelectAuto={() => {}}
      />,
    );
    expect(lastFrame() ?? "").toContain("5. automatic model choice: ON");
  });
});

describe("the pure rules", () => {
  it("pickerFilterText: `/` or text opens the filter, a lone digit does not, and chords are never text", () => {
    expect(pickerFilterText("/", {}, undefined)).toBe("");
    expect(pickerFilterText("/gpt", {}, undefined)).toBe("gpt");
    expect(pickerFilterText("a", {}, undefined)).toBe("a");
    expect(pickerFilterText("j", {}, undefined)).toBe("j");
    expect(pickerFilterText("4", {}, undefined)).toBeUndefined();
    expect(pickerFilterText("4", {}, "")).toBe("4");
    expect(pickerFilterText("/", {}, "openai")).toBe("/");
    expect(pickerFilterText("a", { ctrl: true }, "x")).toBeUndefined();
    expect(pickerFilterText("a", { meta: true }, "x")).toBeUndefined();
    expect(pickerFilterText("\r", { return: true }, "x")).toBeUndefined();
  });

  it("filterProviderRows matches a name, an id, a default model, or a listed model id", () => {
    const listed = (row: TuiModelOption): readonly string[] =>
      row.vendor === "openai" ? ["o9-mini"] : [];
    expect(filterProviderRows(options, "GROK").map((row) => row.vendor)).toEqual(["xai"]);
    expect(filterProviderRows(options, "llama").map((row) => row.vendor)).toEqual(["groq"]);
    expect(filterProviderRows(options, "o9", listed).map((row) => row.vendor)).toEqual(["openai"]);
    expect(filterProviderRows(options, "  ")).toEqual(options);
    expect(filterProviderRows(options, undefined)).toEqual(options);
  });
});
