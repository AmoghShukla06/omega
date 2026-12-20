import { describe, expect, it } from "vitest";
import {
  CHAT_LOCALE_PREFERENCES,
  chatLocaleMessages,
  normalizeChatLocale,
  resolveChatLocale
} from "./locale.js";
import { pickChatConfig } from "./config.js";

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
    expect(resolveChatLocale("auto", { LC_ALL: "C", LC_MESSAGES: "ja_JP.UTF-8", LANG: "de_DE.UTF-8" })).toBe("ja");
    expect(resolveChatLocale(undefined, { LANG: "C" })).toBe("en");
  });

  it("keeps the supported preference list stable and exposes translated language copy", () => {
    expect(CHAT_LOCALE_PREFERENCES).toEqual(["auto", "en", "es", "fr", "de", "pt-BR", "ja", "zh-CN"]);
    expect(chatLocaleMessages("es").languageSet).toBe("Idioma establecido en");
    expect(chatLocaleMessages("unknown", { LANG: "en_US.UTF-8" }).language).toBe("Language");
    expect(pickChatConfig({ chat: { terminalPreferences: { locale: "es_MX.UTF-8" } } }).terminalPreferences?.locale).toBe("es");
  });
});
