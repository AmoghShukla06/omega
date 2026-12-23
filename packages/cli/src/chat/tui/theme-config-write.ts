import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { renameSyncWithRetry } from "@omega/core";
import { readChatConfigFileForWrite } from "../config.js";
import { ensurePrivateOmegaDir } from "../omega-dir.js";
import { readConfigRecord, resolveOmegaConfigPath } from "./themes.js";

/**
 * Persist the chosen theme atomically into `~/.omega/config.json` (read-merge-write, preserving all
 * existing config keys, mode `0600`), and keep `~/.omega/tui-preferences.json` synchronized when present
 * so CLI `omega theme <name>` always takes effect in `omega chat`.
 */
export function savePersistedThemeToConfig(
  themeName: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: boolean; readonly configPath: string; readonly error?: string } {
  const cfgPath = resolveOmegaConfigPath(env);
  const normalized = themeName.trim().toLowerCase();
  try {
    const dir = path.dirname(cfgPath);
    ensurePrivateOmegaDir(dir);
    const existing = readChatConfigFileForWrite(cfgPath, false);
    const next = {
      ...existing,
      theme: normalized,
    };
    const tmp = `${cfgPath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    try {
      renameSyncWithRetry(tmp, cfgPath);
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        /* preserve the rename error */
      }
      throw error;
    }
    chmodSync(cfgPath, 0o600);

    // Keep tui-preferences.json aligned so prior in-TUI picks do not shadow CLI `omega theme <name>`.
    const prefsPath = path.join(dir, "tui-preferences.json");
    if (existsSync(prefsPath)) {
      try {
        const existingPrefs = readConfigRecord(prefsPath);
        const nextPrefs = { ...existingPrefs, theme: normalized };
        const tmpPrefs = `${prefsPath}.${process.pid}.${randomUUID()}.tmp`;
        writeFileSync(tmpPrefs, `${JSON.stringify(nextPrefs, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        chmodSync(tmpPrefs, 0o600);
        try {
          renameSyncWithRetry(tmpPrefs, prefsPath);
        } catch (error) {
          try {
            unlinkSync(tmpPrefs);
          } catch {
            /* preserve the rename error */
          }
          throw error;
        }
        chmodSync(prefsPath, 0o600);
      } catch {
        // Best-effort sync; config.json already persisted atomically.
      }
    }
    return { ok: true, configPath: cfgPath };
  } catch (error) {
    return {
      ok: false,
      configPath: cfgPath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
