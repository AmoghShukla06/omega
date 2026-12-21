/**
 * LOCAL-AGENT IMPORT — the machine scanner. One concern: probe the home for every known agent CLI and
 * report what is importable, so onboarding can offer to "set up the workspace for them".
 *
 * Two outputs, one read:
 *   - `collectLocalAgentImportables` runs the per-agent readers ONCE and returns the detailed bundles
 *     (sensitive: MCP env values + instruction contents) used to build the import plan.
 *   - `scanLocalAgents` projects those bundles into `LocalAgentScan` — a NAMES/COUNTS/PATHS/PRESENCE
 *     summary that is safe to render, log, and serialize (no secret values, no file contents). This is
 *     the shape the onboarding UI shows.
 *
 * Read-only + never throws: a single agent's read failing does not abort the others. Credential
 * detection references the existing `chat/reusable-login.ts` approach (existence-only) and defers the
 * actual read to `connect/foreign-readers.ts`; this scanner adds only the MISSING parts (MCP servers,
 * instructions, model prefs, subagents).
 */
import { homedir } from "node:os";
import type { ScanFs } from "./scan-fs.js";
import { nodeScanFs } from "./scan-fs.js";
import { readClaudeCodeImportables } from "./claude-code-reader.js";
import { readCodexImportables } from "./codex-reader.js";
import { readGeminiImportables } from "./gemini-reader.js";
import { readCursorImportables } from "./cursor-reader.js";
import { readAntigravityImportables } from "./antigravity-reader.js";
import type { AgentImportables, LocalAgentScan, LocalAgentScanEntry } from "./types.js";

export interface ScanLocalAgentsOptions {
  /** The home directory to probe (test seam / explicit isolation boundary). Defaults to `os.homedir()`. */
  readonly home?: string;
  /** Optional workspace root for workspace-scoped agent files such as Antigravity's `.agents/`. */
  readonly workspace?: string;
  /** Ambient environment (Codex `$CODEX_HOME`, Gemini key names). Defaults to `process.env`. */
  readonly env?: Record<string, string | undefined>;
  /** Injectable read-only filesystem port (test seam). Defaults to the node-backed port. */
  readonly fs?: ScanFs;
}

/**
 * Run every agent reader once and return the detailed bundles. Sensitive — carries MCP env values and
 * instruction contents; use `scanLocalAgents` (below) for anything rendered/logged.
 */
export function collectLocalAgentImportables(options: ScanLocalAgentsOptions = {}): AgentImportables[] {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const fs = options.fs ?? nodeScanFs();
  // `home` is an explicit isolation boundary when the caller pinned it — Codex must then ignore ambient
  // $CODEX_HOME (mirrors connect/foreign-readers.ts). When we fell back to os.homedir(), honor it.
  const homeExplicit = options.home !== undefined;
  return [
    safeRead(() => readClaudeCodeImportables({ home, fs }), "claude-code", "Claude Code", `${home}/.claude`),
    safeRead(() => readCodexImportables({ home, fs, env, homeExplicit }), "codex", "Codex", `${home}/.codex`),
    safeRead(() => readGeminiImportables({ home, fs, env }), "gemini-cli", "Gemini CLI", `${home}/.gemini`),
    safeRead(() => readCursorImportables({ home, fs }), "cursor", "Cursor", `${home}/.cursor`),
    // Without an injected port the reader reads the workspace's own files symlink-confined.
    safeRead(() => readAntigravityImportables({ home, ...(options.workspace !== undefined ? { workspace: options.workspace } : {}), ...(options.fs !== undefined ? { fs: options.fs } : {}) }), "antigravity", "Antigravity", `${home}/.gemini/antigravity`)
  ];
}

/** Scan the machine for installed agent CLIs and summarize what is importable (safe to render/log). */
export function scanLocalAgents(options: ScanLocalAgentsOptions = {}): LocalAgentScan {
  const home = options.home ?? homedir();
  const bundles = collectLocalAgentImportables(options);
  const agents = bundles.map(summarizeImportable);
  return {
    home,
    agents,
    anyInstalled: agents.some((agent) => agent.installed)
  };
}

/** Project one detailed bundle into the safe, names-only summary entry. */
export function summarizeImportable(bundle: AgentImportables): LocalAgentScanEntry {
  const modelPref = bundle.modelPref;
  const modelPrefLabel =
    modelPref === undefined
      ? undefined
      : modelPref.provider !== undefined
        ? `${modelPref.provider}/${modelPref.model}`
        : modelPref.model;
  return {
    id: bundle.id,
    displayName: bundle.displayName,
    installed: bundle.installed,
    configDir: bundle.configDir,
    importable: {
      // Only advertise a credential when a store was actually detected (keeps the field meaningful).
      ...(bundle.credentials === "present" ? { credentials: "present" as const } : {}),
      mcpServers: bundle.mcpServers.length,
      instructions: bundle.instructions.map((instruction) => instruction.sourcePath),
      ...(modelPrefLabel !== undefined ? { modelPref: modelPrefLabel } : {}),
      subagents: bundle.subagents,
      mcpServerNames: bundle.mcpServers.map((server) => server.name)
    },
    warnings: bundle.warnings
  };
}

/** Convenience projection: summarize an already-collected set of bundles (avoids a second disk read). */
export function summarizeImportables(bundles: readonly AgentImportables[]): readonly LocalAgentScanEntry[] {
  return bundles.map(summarizeImportable);
}

/** Run a reader, degrading to an empty "not installed" bundle if it throws (defense in depth). */
function safeRead(
  run: () => AgentImportables,
  id: AgentImportables["id"],
  displayName: string,
  configDir: string
): AgentImportables {
  try {
    return run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      id,
      displayName,
      installed: false,
      configDir,
      credentials: "none",
      mcpServers: [],
      instructions: [],
      subagents: 0,
      warnings: [`scan failed: ${message.slice(0, 120)}`]
    };
  }
}
