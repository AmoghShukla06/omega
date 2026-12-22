import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODEX_MODEL_ALLOWLIST,
  codexResponsesTransportFlags,
  openAiApiSupportsOriginalImageDetail
} from "@omega/core";

/**
 * I9 — the ChatGPT-account Codex endpoint must resolve the SAME capability set at every construction
 * site.
 *
 * This is the regression test for the defect that motivated the whole program. On 2026-07-24 a
 * temperature 400 failed every document deliverable. The fix was applied to
 * `connect/backend.ts` and NOT to `code-worker-provider-setup.ts`, because each site restated five
 * booleans by hand:
 *
 *   $ grep -c "supportsTemperature" packages/cli/src/code-worker-provider-setup.ts
 *   0
 *
 * while `connect/backend.ts` set it. Both build `baseUrl: "https://chatgpt.com/backend-api/codex"`.
 *
 * Both sites now spread `codexResponsesTransportFlags(model)`. This test asserts the derivation is
 * correct AND that neither file restates a flag literally — restating one is how the drift comes back.
 */
const cliSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CODEX_SITES = [
  path.join(cliSrc, "connect", "backend.ts"),
  path.join(cliSrc, "code-worker-provider-setup.ts")
];

describe("I9 — one derivation, two call sites", () => {
  it("derives the identical flags for every Codex-allowlisted model", () => {
    for (const model of CODEX_MODEL_ALLOWLIST) {
      expect(codexResponsesTransportFlags(model)).toEqual({
        honorsMaxOutputTokens: false,
        supportsToolChoiceNone: false,
        supportsTemperature: false,
        supportsOriginalImageDetail: true,
        // Every allowlisted model reasons, so store:false requests ask for encrypted reasoning.
        reasoningModel: true,
        store: false, keepsTurnHints: true,
        requireStream: true,
        // The endpoint's pinned request field (builtin-providers.ts requestDefaults).
        parallelToolCalls: true
      });
    }
  });

  it("stays conservative for a model the allowlist does not cover", () => {
    // An explicit `/model <id>` still reaches the provider (today's behaviour), but with UNKNOWN
    // model capabilities — which the `!== "yes"` derivation turns into the safe flag, not the
    // optimistic one.
    const flags = codexResponsesTransportFlags("gpt-4o");
    expect(flags.supportsTemperature).toBe(false);
    expect(flags.supportsOriginalImageDetail).toBe(false);
    expect(flags.requireStream).toBe(true);
    expect(flags.store).toBe(false);
  });

  it("neither private-Codex construction restates a capability flag by hand", () => {
    for (const site of CODEX_SITES) {
      const source = readFileSync(site, "utf8");
      expect(source).toContain("codexResponsesTransportFlags(model)");
      const lines = source.split("\n");
      const derivationLine = lines.findIndex((line) => line.includes("...codexResponsesTransportFlags(model)"));
      expect(derivationLine).toBeGreaterThanOrEqual(0);
      // Inspect only the private-Codex constructor. Public API-key construction intentionally sets
      // one narrow registry-derived image flag without inheriting private transport semantics.
      const code = lines
        .slice(Math.max(0, derivationLine - 8), derivationLine + 8)
        .filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*"))
        .join("\n");
      for (const flag of [
        "supportsTemperature:",
        "supportsToolChoiceNone:",
        "supportsOriginalImageDetail:",
        "requireStream:",
        "honorsMaxOutputTokens: false"
      ]) {
        expect(
          code.includes(flag),
          `${path.basename(site)} restates ${flag} instead of deriving it`
        ).toBe(false);
      }
    }
  });

  it("derives only the public API image-detail flag for supported models", () => {
    expect(openAiApiSupportsOriginalImageDetail("gpt-5.4")).toBe(true);
    expect(openAiApiSupportsOriginalImageDetail("gpt-5.4-mini")).toBe(false);
    expect(openAiApiSupportsOriginalImageDetail("future-unlisted-model")).toBe(false);
    for (const site of CODEX_SITES) {
      expect(readFileSync(site, "utf8")).toContain("openAiApiSupportsOriginalImageDetail(model)");
    }
  });

  it("both sites still target the same base URL, so the parity claim is about one route", () => {
    for (const site of CODEX_SITES) {
      expect(readFileSync(site, "utf8")).toContain('baseUrl: "https://chatgpt.com/backend-api/codex"');
    }
  });
});
