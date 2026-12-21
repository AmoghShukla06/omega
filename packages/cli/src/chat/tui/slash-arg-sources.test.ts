import { describe, expect, it } from "vitest";
import { MODEL_ARG_CHOICE_LIMIT, modelArgChoices, modelArgSource } from "./slash-arg-sources.js";
import { resolveTypedModelTarget } from "./model-query.js";
import type { TuiModelOption } from "./types.js";

const OPTIONS: readonly TuiModelOption[] = [
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5", configured: true, via: "env" },
  {
    vendor: "anthropic",
    label: "Anthropic",
    defaultModel: "claude-opus-5",
    configured: true,
    via: "env",
  },
  {
    vendor: "vertex",
    label: "Google Vertex AI",
    defaultModel: "gemini-3",
    configured: false,
    via: "none",
  },
];

const CATALOG: Readonly<Record<string, readonly string[]>> = {
  openai: ["gpt-5", "gpt-5-mini", "+ type a custom model id…"],
  anthropic: ["claude-opus-5", "claude-sonnet-5"],
  vertex: ["gemini-3"],
};
const vendorModels = (option: TuiModelOption): readonly string[] => CATALOG[option.vendor] ?? [];

describe("modelArgChoices — the `/model <id>` value list", () => {
  it("lists the current model first, then the active vendor's ids bare, other configured vendors as vendor/id, then vendor names", () => {
    const values = modelArgChoices(
      OPTIONS,
      { vendor: "openai", model: "gpt-5-mini" },
      vendorModels,
    ).map((choice) => choice.value);
    expect(values).toEqual([
      "gpt-5-mini",
      "gpt-5",
      "anthropic/claude-opus-5",
      "anthropic/claude-sonnet-5",
      "openai",
      "anthropic",
      "vertex",
    ]);
  });

  it("never offers the catalog's custom-entry row, and a vendor that needs a key is named as such", () => {
    const choices = modelArgChoices(OPTIONS, { vendor: "openai", model: "gpt-5" }, vendorModels);
    expect(choices.some((choice) => choice.value.includes("…"))).toBe(false);
    expect(choices.find((choice) => choice.value === "vertex")?.summary).toContain(
      "needs sign-in or a key",
    );
    expect(choices.find((choice) => choice.value === "gpt-5")?.summary).toContain("current model");
  });

  it("every value is one the typed `/model <value>` parser switches to", () => {
    for (const { value } of modelArgChoices(
      OPTIONS,
      { vendor: "openai", model: "gpt-5" },
      vendorModels,
    )) {
      expect(resolveTypedModelTarget(value, OPTIONS, vendorModels, "openai").kind, value).toBe(
        "switch",
      );
    }
  });

  it("is capped, and a vendor whose catalog throws is skipped rather than breaking the list", () => {
    const many = (option: TuiModelOption): readonly string[] =>
      option.vendor === "anthropic"
        ? (() => {
            throw new Error("catalog unavailable");
          })()
        : Array.from({ length: 1000 }, (_, i) => `m-${i}`);
    const choices = modelArgChoices(OPTIONS, { vendor: "openai" }, many);
    expect(choices.length).toBeLessThanOrEqual(MODEL_ARG_CHOICE_LIMIT);
    expect(choices.some((choice) => choice.value.startsWith("anthropic/"))).toBe(false);
  });
});

describe("modelArgSource — what the App hands the composer", () => {
  it("answers only for /model (and /models), and keeps one source while the inputs are unchanged", () => {
    const active = { vendor: "openai", model: "gpt-5" };
    const source = modelArgSource(OPTIONS, active);
    expect(modelArgSource(OPTIONS, { ...active })).toBe(source);
    expect(source("/effort")).toBeUndefined();
    expect(source("/model")?.[0]?.value).toBe("gpt-5");
    expect(source("/models")).toBe(source("/model"));
    expect(modelArgSource(OPTIONS, { vendor: "anthropic", model: "claude-opus-5" })).not.toBe(
      source,
    );
  });

  it("offers nothing before the vendor options have loaded", () => {
    expect(modelArgSource([], { vendor: "openai" })("/model")).toBeUndefined();
  });
});
