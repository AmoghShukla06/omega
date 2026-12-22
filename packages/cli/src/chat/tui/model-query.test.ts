import { describe, expect, it } from "vitest";
import { resolveTypedModelTarget } from "./model-query.js";
import type { TuiModelOption } from "./types.js";

const OPTIONS: readonly TuiModelOption[] = [
  { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
  { vendor: "openrouter", label: "OpenRouter", defaultModel: "anthropic/claude-sonnet-4", configured: true, via: "env" },
];
const CATALOG: Record<string, readonly string[]> = {
  anthropic: ["claude-opus-4-8", "claude-sonnet-4-6"],
  openai: ["gpt-5.5", "gpt-5.5-mini"],
  openrouter: ["anthropic/claude-sonnet-4", "gpt-5.5-mini"],
};
const models = (option: TuiModelOption) => CATALOG[option.vendor] ?? [];

describe("resolveTypedModelTarget", () => {
  it("bare /model opens the picker", () => {
    expect(resolveTypedModelTarget(undefined, OPTIONS, models)).toEqual({ kind: "picker" });
    expect(resolveTypedModelTarget("   ", OPTIONS, models)).toEqual({ kind: "picker" });
  });

  it("a vendor name switches to its default model", () => {
    expect(resolveTypedModelTarget("OpenAI", OPTIONS, models)).toEqual({ kind: "switch", vendor: "openai" });
  });

  it("vendor + id is the custom-id path: the id passes through even when the catalog does not list it", () => {
    expect(resolveTypedModelTarget("anthropic claude-next-preview", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-next-preview" });
    expect(resolveTypedModelTarget("openrouter meta-llama/llama-4", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "openrouter", modelId: "meta-llama/llama-4" });
  });

  it("a known model id switches to the vendor that lists it (a configured vendor wins a tie)", () => {
    expect(resolveTypedModelTarget("claude-sonnet-4-6", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-sonnet-4-6" });
    // Listed by openai (not configured) and openrouter (configured): the configured one wins.
    expect(resolveTypedModelTarget("GPT-5.5-MINI", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "openrouter", modelId: "gpt-5.5-mini" });
  });

  it("anything else opens the picker and says how to type a custom id", () => {
    const target = resolveTypedModelTarget("clause-opus", OPTIONS, models);
    expect(target.kind).toBe("picker");
    expect(target.kind === "picker" ? target.note : "").toContain("/model <vendor> <id>");
  });

  // Lead ruling 243: a one-token shorthand switches the way line mode's `/model <name>` does, through the same
  // alias table (connect/model-aliases.ts) for the ACTIVE vendor. At 5761599db each of these opened the picker.
  it("a shorthand of the active vendor switches that vendor to the id it names", () => {
    expect(resolveTypedModelTarget("fable", OPTIONS, models, "anthropic"))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-fable-5-1" });
    expect(resolveTypedModelTarget("  FABLE ", OPTIONS, models, "anthropic"))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-fable-5-1" });
    expect(resolveTypedModelTarget("opus", OPTIONS, models, "anthropic"))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-opus-5-5" });
    expect(resolveTypedModelTarget("gpt5", OPTIONS, models, "openai"))
      .toEqual({ kind: "switch", vendor: "openai", modelId: "gpt-5.5" });
  });

  it("a name that is neither a listed id nor the active vendor's shorthand still opens the picker with a note", () => {
    for (const [query, active] of [["fabel", "anthropic"], ["fable", "openai"], ["fable", undefined], ["fable", "openrouter"]] as const) {
      const target = resolveTypedModelTarget(query, OPTIONS, models, active);
      expect(target.kind, `${query} on ${String(active)}`).toBe("picker");
      expect(target.kind === "picker" ? target.note : "").toContain(`"${query}" isn't a known model`);
    }
  });

  it("a listed id, a vendor name and the two-token form keep their rules when a vendor is active", () => {
    expect(resolveTypedModelTarget("GPT-5.5-MINI", OPTIONS, models, "anthropic"))
      .toEqual({ kind: "switch", vendor: "openrouter", modelId: "gpt-5.5-mini" });
    expect(resolveTypedModelTarget("openai", OPTIONS, models, "anthropic")).toEqual({ kind: "switch", vendor: "openai" });
    expect(resolveTypedModelTarget("anthropic fable", OPTIONS, models, "openai"))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "fable" });
    // `gpt-4o` is also an openai shorthand; a configured vendor that lists it keeps the listed-id rule.
    const withGpt4o = (option: TuiModelOption) => (option.vendor === "openrouter" ? ["gpt-4o"] : CATALOG[option.vendor] ?? []);
    expect(resolveTypedModelTarget("gpt-4o", OPTIONS, withGpt4o, "openai"))
      .toEqual({ kind: "switch", vendor: "openrouter", modelId: "gpt-4o" });
  });

  it("BUG-015: supports <vendor>/<model> and <vendor>:<model> syntax", () => {
    expect(resolveTypedModelTarget("anthropic/claude-sonnet-5-5", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-sonnet-5-5" });
    expect(resolveTypedModelTarget("openai:gpt-5.5-mini", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "openai", modelId: "gpt-5.5-mini" });
  });
});

describe("resolveTypedModelTarget — a models.json provider that is not in use", () => {
  const WAITING: readonly TuiModelOption[] = [...OPTIONS, { vendor: "team", label: "team", defaultModel: "t1", configured: false, via: "none", waiting: true }];
  const why = "provider team is not in use: confirm with /trust";
  const notInUse = (vendor: string) => (vendor.toLowerCase() === "team" ? why : undefined);

  it.each(["team", "TEAM", "team t1", "team/t1", "team:t1"])("/model %s gives the reason, listed or not", (typed) => {
    for (const options of [WAITING, OPTIONS])
      expect(resolveTypedModelTarget(typed, options, models, "anthropic", notInUse)).toEqual({ kind: "not-in-use", note: `${why}.` });
  });

  it("is an ordinary provider once it is in use, though the list still says it waits", () => {
    expect(resolveTypedModelTarget("team t1", WAITING, models, "anthropic", () => undefined)).toEqual({ kind: "switch", vendor: "team", modelId: "t1" });
  });

  it("does not stand in the way of a model name with the same text", () => {
    const always = () => why;
    expect(resolveTypedModelTarget("claude-sonnet-4-6", WAITING, models, "openrouter", always)).toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-sonnet-4-6" });
    expect(resolveTypedModelTarget("fable", OPTIONS, models, "anthropic", always)).toMatchObject({ kind: "switch", vendor: "anthropic" });
    expect(resolveTypedModelTarget("claude-sonnet-4-6 t1", WAITING, models, "openrouter", always)).toEqual({ kind: "not-in-use", note: `${why}.` });
  });

  it("does not stand in the way of a model id another provider lists", () => {
    expect(resolveTypedModelTarget("anthropic/claude-sonnet-4", WAITING, models, "openrouter", notInUse)).toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-sonnet-4" });
    expect(resolveTypedModelTarget("nope", WAITING, models, "anthropic", notInUse)).toMatchObject({ kind: "picker", note: expect.stringContaining("isn't a known model") });
  });
});
