/**
 * TUI-B09 (X19; lead ruling 147): the retired commands' one-line answers must name something that works, and the
 * maintainer gate must read OMEGA_MAINTAINER exactly.
 */
import { describe, expect, it } from "vitest";
import {
  CHAT_MAINTAINER_COMMANDS,
  CHAT_RETIRED_COMMANDS,
  chatMaintainerCommandsListed,
  formatRetiredChatCommandLine,
  isUnlistedByDesignCommand
} from "./command-retirement.js";
import { CHAT_COMMAND_PALETTE, isDiscoverableCommandToken } from "./command-palette.js";
import { chatHelpText } from "./help-text.js";
import { allSlashCommandEntries } from "./tui/slash.js";

describe("retired commands answer in one line with the real way", () => {
  it("formats `  <command> → <pointer>` on one line, with the token as typed", () => {
    expect(formatRetiredChatCommandLine("/yolo")).toBe(
      "  /yolo → /mode full-access lets Omega act without asking; or start it with omega chat --yolo\n"
    );
    expect(formatRetiredChatCommandLine("/desktop", "/app")).toBe(
      "  /app → there is no desktop app; /export saves this chat as markdown\n"
    );
    expect(formatRetiredChatCommandLine("/mobile")).toBe(
      "  /mobile → phone chat uses a Telegram, Slack or WhatsApp gateway bot; start it with `omega gateway` after setup\n"
    );
    expect(formatRetiredChatCommandLine("/model")).toBeUndefined();
    for (const name of Object.keys(CHAT_RETIRED_COMMANDS)) {
      const line = formatRetiredChatCommandLine(name)!;
      expect(line.split("\n")).toEqual([expect.stringMatching(/^ {2}\/\S+ → \S/u), ""]);
    }
  });

  it("uses the shared locale catalog for human guidance while keeping the command token stable", () => {
    expect(formatRetiredChatCommandLine("/yolo", "/yolo", "es")).toBe(
      "  /yolo → /mode full-access permite que Omega actúe sin preguntar; o inicia omega chat --yolo\n"
    );
    expect(formatRetiredChatCommandLine("/yolo", "/yolo", "fr")).toBe(
      "  /yolo → /mode full-access lets Omega act without asking; or start it with omega chat --yolo\n"
    );
  });

  it("every command a pointer names is one the menus offer, and every launch flag is in omega chat --help", async () => {
    const entries = await allSlashCommandEntries();
    const canonical = entries.filter((entry) => entry.isAlias !== true);
    const offered = new Set(canonical.flatMap((entry) => [entry.name, ...(entry.aliases ?? [])]));
    const help = chatHelpText();
    const unknown: string[] = [];
    for (const [name, pointer] of Object.entries(CHAT_RETIRED_COMMANDS)) {
      for (const token of pointer.match(/(?<![\w/])\/[a-z][\w-]*/gu) ?? []) {
        if (!offered.has(token)) unknown.push(`${name}: ${token}`);
      }
      for (const flag of pointer.match(/--[a-z][\w-]*/gu) ?? []) {
        if (!help.includes(flag)) unknown.push(`${name}: ${flag}`);
      }
    }
    expect(unknown, `pointers name things that are not offered: ${unknown.join("; ")}`).toEqual([]);
  });

  it("line mode points /focus at the full-screen layout, and the terminal menu lists it", async () => {
    expect(formatRetiredChatCommandLine("/focus")).toBe(
      "  /focus → the focus view needs the full-screen layout: omega chat --fullscreen; /verbose sets how much detail replies show\n"
    );
    expect((await allSlashCommandEntries()).filter((entry) => entry.name === "/focus")).toHaveLength(1);
  });
  it("a retired command is never in the catalog and never discoverable", () => {
    const cataloged = new Set(CHAT_COMMAND_PALETTE.map(([name]) => name));
    for (const name of Object.keys(CHAT_RETIRED_COMMANDS)) {
      expect(cataloged.has(name), name).toBe(false);
      expect(isDiscoverableCommandToken(name), name).toBe(false);
      expect(isUnlistedByDesignCommand(name), name).toBe(true);
    }
  });
});

describe("maintainer commands are listed only for OMEGA_MAINTAINER=1", () => {
  it("reads exactly 1", () => {
    expect(chatMaintainerCommandsListed({ OMEGA_MAINTAINER: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true", "yes"]) {
      expect(chatMaintainerCommandsListed(value === undefined ? {} : { OMEGA_MAINTAINER: value }), String(value)).toBe(false);
    }
  });

  it("keeps the maintainer commands in the catalog, discoverable only with the variable", () => {
    const cataloged = new Set(CHAT_COMMAND_PALETTE.map(([name]) => name));
    for (const name of CHAT_MAINTAINER_COMMANDS) {
      expect(cataloged.has(name), name).toBe(true);
      expect(isDiscoverableCommandToken(name, {}), name).toBe(false);
      expect(isDiscoverableCommandToken(name, { OMEGA_MAINTAINER: "1" }), name).toBe(true);
      expect(isUnlistedByDesignCommand(name, {}), name).toBe(true);
      expect(isUnlistedByDesignCommand(name, { OMEGA_MAINTAINER: "1" }), name).toBe(false);
    }
  });
});
