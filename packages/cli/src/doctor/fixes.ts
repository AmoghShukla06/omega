/**
 * `omega doctor --fix` repairs — the actual side effects, kept out of the pure checks. Every fix is SAFE:
 * it backs up an existing file (`.bak`) before writing, or creates a project override when absent.
 *
 * The model id is NEVER carried in a fix descriptor: it is resolved from `VENDOR_PROFILES` (via
 * `vendorDefaultModel`) at write time, so this fix structurally cannot plant a stale model id.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { vendorDefaultModel } from "./checks.js";

export interface FixOutcome {
  readonly ok: boolean;
  readonly error?: string;
  /** The model id actually written (the vendor's CURRENT default), for a truthful receipt. */
  readonly model?: string;
  /** Only present when an existing config was backed up. */
  readonly backupPath?: string;
}

/**
 * Repair the echo-trap: rewrite `chat.config.json`'s `backend`/`model` to the connected vendor and the
 * vendor's CURRENT default model (derived from `VENDOR_PROFILES` now — not copied earlier). Backs up the
 * exact prior content to `<path>.bak` first when the file exists. Preserves all other config keys.
 * An absent project config gets a new override; the caller never passes the user config path.
 *
 * The keys land in the SAME section the chat loader reads (`pickChatConfig` prefers a nested `chat`
 * object over top-level keys), so the "✓ fixed" receipt describes a repair chat actually launches
 * with — never top-level keys a nested-shape loader ignores.
 */
export function applyChatBackendFix(configPath: string, vendor: string): FixOutcome {
  const model = vendorDefaultModel(vendor);
  if (model === undefined) {
    return { ok: false, error: `no current default model is known for vendor "${vendor}" — nothing safe to write` };
  }
  try {
    const existed = existsSync(configPath);
    const raw = existed ? readFileSync(configPath, "utf8") : "{}";
    const config = JSON.parse(raw) as Record<string, unknown>;
    mkdirSync(path.dirname(configPath), { recursive: true });
    const backupPath = existed ? `${configPath}.bak` : undefined;
    if (backupPath !== undefined) {
      writeFileSync(backupPath, raw); // reversible: the exact prior content
    }
    const target = config.chat !== undefined && config.chat !== null && typeof config.chat === "object" && !Array.isArray(config.chat)
      ? config.chat as Record<string, unknown>
      : config;
    target.backend = vendor;
    target.model = model;
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    return { ok: true, model, ...(backupPath !== undefined ? { backupPath } : {}) };
  } catch (error) {
    return { ok: false, error: maskCaughtErrorText(error, jsonReadErrorText(error)) };
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js"; import { jsonReadErrorText } from "../json-read-error.js";
