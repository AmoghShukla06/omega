import { describe, expect, it } from "vitest";
import {
  CHAT_LOCALE_PREFERENCES,
  chatLocaleMessages,
  localeDisplayName,
  localeReplyInstruction,
  localizedCommandSummary,
  normalizeChatLocale,
  normalizeOmegaLocale,
  resolveChatLocale,
  resolveOmegaLocale,
} from "./locale.js";
import { pickChatConfig } from "./config.js";
import { localizedSlashCoreTier } from "./tui/slash-discovery.js";

describe("chat locale preference", () => {
  it("normalizes OS locale tags without confusing them with SDK language flags", () => {
    expect(normalizeChatLocale("es_MX.UTF-8")).toBe("es");
    expect(normalizeChatLocale("pt_BR")).toBe("pt-BR");
    expect(normalizeChatLocale("zh-Hans")).toBe("zh-CN");
    expect(normalizeChatLocale("C")).toBeUndefined();
    expect(normalizeChatLocale("not-a-language")).toBeUndefined();
  });

  it("uses an explicit locale, otherwise follows the first usable OS locale", () => {
    expect(resolveChatLocale("fr", { LANG: "de_DE.UTF-8" })).toBe("fr");
    expect(
      resolveChatLocale("auto", { LC_ALL: "C", LC_MESSAGES: "ja_JP.UTF-8", LANG: "de_DE.UTF-8" }),
    ).toBe("ja");
    expect(resolveChatLocale(undefined, { LANG: "C" })).toBe("en");
  });

  it("keeps the supported preference list stable and exposes translated language copy", () => {
    expect(CHAT_LOCALE_PREFERENCES).toEqual([
      "auto",
      "en",
      "es",
      "fr",
      "de",
      "pt-BR",
      "ja",
      "zh-CN",
    ]);
    expect(chatLocaleMessages("es").languageSet).toBe("Idioma establecido en");
    expect(chatLocaleMessages("unknown", { LANG: "en_US.UTF-8" }).language).toBe("Language");
    expect(
      pickChatConfig({ chat: { terminalPreferences: { locale: "es_MX.UTF-8" } } })
        .terminalPreferences?.locale,
    ).toBe("es");
  });
});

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

  it("resolves the session preference and the environment through one order", () => {
    const german = { LANG: "de_DE.UTF-8" };
    expect(resolveOmegaLocale(german, "en")).toBe("en");
    expect(resolveOmegaLocale(german, "es")).toBe("es");
    expect(resolveOmegaLocale(german, "auto")).toBe("de");
    expect(resolveOmegaLocale(german)).toBe("de");
    // /language auto and the TUI copy agree on the environment, OMEGA_LOCALE included.
    const env = { OMEGA_LOCALE: "fr", LANG: "de_DE.UTF-8" };
    expect(resolveChatLocale("auto", env)).toBe(resolveOmegaLocale(env));
    expect(resolveChatLocale("auto", { LANGUAGE: "ja_JP", LANG: "de_DE.UTF-8" })).toBe(
      resolveOmegaLocale({ LANGUAGE: "ja_JP", LANG: "de_DE.UTF-8" }),
    );
  });

  it("keeps English out of the prompt while providing a native-language reply instruction elsewhere", () => {
    expect(localeReplyInstruction("en")).toBeUndefined();
    expect(localeReplyInstruction("ja")).toContain("日本語");
    expect(localizedCommandSummary("/help", "fallback", "fr")).toBe(
      "voir ce que vous pouvez faire ici",
    );
  });
});

describe("localized first-run slash copy", () => {
  it("localizes curated summaries without changing command tokens", () => {
    const shown = localizedSlashCoreTier("es").filter(
      ({ token }) => token === "/help" || token === "/new",
    );
    expect(shown.map((entry) => entry.token)).toEqual(["/help", "/new"]);
    expect(shown.map((entry) => entry.summary)).toEqual([
      "ver qué puedes hacer aquí",
      "empezar un chat nuevo",
    ]);
  });
});
