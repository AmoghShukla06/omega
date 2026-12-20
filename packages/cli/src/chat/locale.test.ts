import { describe, expect, it } from "vitest";
import {
  localeDisplayName,
  localeReplyInstruction,
  localizedCommandSummary,
  normalizeOmegaLocale,
  resolveOmegaLocale,
} from "./locale.js";
import { localizedSlashCoreTier } from "./tui/slash-discovery.js";

describe("Omega locale resolution", () => {
  it("normalizes common OS locale spellings and falls back to English", () => {
    expect(normalizeOmegaLocale("pt_BR.UTF-8")).toBe("pt-BR");
    expect(normalizeOmegaLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(normalizeOmegaLocale("fr_CA@euro")).toBe("fr");
    expect(normalizeOmegaLocale("xx_YY")).toBe("en");
    expect(localeDisplayName("en")).toBeUndefined();
    expect(localeDisplayName("es")).toBe("Spanish");
  });

  it("prefers an explicit Omega locale and then standard process locale variables", () => {
    expect(resolveOmegaLocale({ OMEGA_LOCALE: "ja-JP", LANG: "en_US.UTF-8" })).toBe("ja");
    expect(resolveOmegaLocale({ LC_ALL: "de_DE.UTF-8", LANG: "en_US.UTF-8" })).toBe("de");
    expect(resolveOmegaLocale({ LANGUAGE: "zh_CN:en", LANG: "C" })).toBe("zh-CN");
    expect(resolveOmegaLocale({ LANG: "C" })).toBe("en");
  });

  it("keeps English out of the prompt while providing a native-language reply instruction elsewhere", () => {
    expect(localeReplyInstruction("en")).toBeUndefined();
    expect(localeReplyInstruction("ja")).toContain("日本語");
    expect(localizedCommandSummary("/help", "fallback", "fr")).toBe("voir ce que vous pouvez faire ici");
  });
});

describe("localized first-run slash copy", () => {
  it("localizes curated summaries without changing command tokens", () => {
    const shown = localizedSlashCoreTier("es").filter(({ token }) => token === "/help" || token === "/new");
    expect(shown.map((entry) => entry.token)).toEqual(["/help", "/new"]);
    expect(shown.map((entry) => entry.summary)).toEqual([
      "ver qué puedes hacer aquí",
      "empezar un chat nuevo",
    ]);
  });
});
