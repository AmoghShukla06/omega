import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONNECT_CLOUD_VENDOR_COUNT,
  CONNECT_VENDORS,
  CONNECT_VENDOR_COUNT,
  VENDOR_PROFILES,
} from "../connect/vendor-metadata.js";
import { API_KEY_VENDOR_COUNT, API_KEY_VENDORS } from "../connect/vendor-argument.js";
import { TUI_THEME_COUNT, TUI_THEME_NAMES } from "./tui/theme.js";
import { themeCliCommand } from "./tui/themes.js";
import { CHAT_COMMAND_PALETTE, renderCommandPalette } from "./command-palette.js";

describe("single-source counts and command alignment", () => {
  it("derives vendor, API-key vendor, and theme counts from canonical registries", () => {
    expect(CONNECT_VENDOR_COUNT).toBe(CONNECT_VENDORS.length);
    expect(CONNECT_CLOUD_VENDOR_COUNT).toBe(
      CONNECT_VENDORS.filter((v) => VENDOR_PROFILES[v].keyless !== true).length,
    );
    expect(API_KEY_VENDOR_COUNT).toBe(API_KEY_VENDORS.length);
    expect(TUI_THEME_COUNT).toBe(TUI_THEME_NAMES.length);
  });

  it("matches documented counts in chat docs against the canonical constants", () => {
    const docsRoot = path.resolve(import.meta.dirname, "../../../../docs/public-docs/chat");
    const indexDoc = readFileSync(path.join(docsRoot, "index.md"), "utf8");
    const setupDoc = readFileSync(path.join(docsRoot, "setup-and-login.md"), "utf8");
    const slashDoc = readFileSync(path.join(docsRoot, "slash-commands.md"), "utf8");

    expect(indexDoc).toContain(
      `${CONNECT_VENDOR_COUNT} cloud and local vendors (${CONNECT_CLOUD_VENDOR_COUNT} cloud`,
    );
    expect(setupDoc).toContain(`${CONNECT_CLOUD_VENDOR_COUNT} cloud vendors and local`);
    expect(setupDoc).toContain(`${CONNECT_VENDOR_COUNT} Connect vendors total`);
    expect(slashDoc).toContain(`all ${API_KEY_VENDOR_COUNT}`);
  });

  it("exposes all canonical TUI themes via themeCliCommand", async () => {
    const out: string[] = [];
    const code = await themeCliCommand(["list"], {
      stdout: {
        write: (s) => {
          out.push(s);
          return true;
        },
      },
      stderr: { write: () => true },
    });
    expect(code).toBe(0);
    const output = out.join("");
    for (const name of TUI_THEME_NAMES) {
      expect(output).toContain(name);
    }
  });

  it("documents /rewind scope flags and /forget usage in command palette", () => {
    const palette = CHAT_COMMAND_PALETTE.map(([name, summary]) => ({
      name,
      aliases: [],
      summary,
      acceptsArgs: false,
      source: "builtin" as const,
    }));
    const rewindHelp = renderCommandPalette(palette, { query: "/rewind", json: false });
    expect(rewindHelp).toContain("--conversation|--files|--both");
    const memoryHelp = renderCommandPalette(palette, { query: "/memory", json: false });
    expect(memoryHelp).toContain("/memory");
  });
});
