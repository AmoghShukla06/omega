/**
 * LOCAL-AGENT IMPORT — the shared, normalized shapes for the scan → readers → plan pipeline.
 *
 * Two output tiers, deliberately separated for security:
 *   - The SCAN summary ({@link LocalAgentScan}) is NAMES/COUNTS/PATHS/PRESENCE only. It is safe to
 *     render in chat scrollback, log, and JSON — it carries no secret values and no file contents.
 *   - The reader BUNDLES ({@link AgentImportables}) carry the full normalized artifacts (MCP env
 *     values carried structurally like `chat/world-import-adapters.ts` `WorldImportServer`, and the
 *     instruction file contents), because the import PLAN + the integrator's apply step need them.
 *     They are sensitive; every formatter renders them names-only.
 */

/** The agent CLIs this track knows how to scan and import from. */
export type LocalAgentId = "claude-code" | "codex" | "gemini-cli" | "cursor" | "antigravity";

/** Whether a reusable model credential store was DETECTED (existence only — never its value). */
export type CredentialPresence = "present" | "none";

/**
 * A normalized MCP server, structurally compatible with `chat/config.ts` `ChatMcpServerConfig` and
 * `chat/world-import-adapters.ts` `WorldImportServer`, so the integrator can hand it straight to the
 * existing consent/probe sink. `env`/`headers` values are carried structurally (they may be secrets —
 * that is inherent to the foreign config), and are ONLY ever rendered as names by the formatters.
 */
export interface ImportedMcpServer {
  readonly name: string;
  /** "stdio" (a `command`) or "http" (a `url`) — a convenience mirror of which transport fields are set. */
  readonly transport: "stdio" | "http";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly url?: string;
  readonly authTokenEnv?: string;
  readonly headers?: Record<string, string>;
}

/** A normalized instruction file (CLAUDE.md / AGENTS.md / GEMINI.md / .cursorrules) + its provenance. */
export interface ImportedInstruction {
  /** A stable, filesystem-safe label (source path with separators flattened). */
  readonly name: string;
  /** The path this was read from, relative to the agent's config home when possible (for the receipt). */
  readonly sourcePath: string;
  /** The instruction body (normalized newlines, trimmed). */
  readonly content: string;
  readonly chars: number;
}

/** A detected active model preference (preview only). */
export interface ImportedModelPref {
  readonly model: string;
  /** The provider/backend, when the tool records one (Codex `model_provider`, etc.). */
  readonly provider?: string;
  /** Where it was read from (config file relative path), for transparency. */
  readonly sourcePath: string;
}

/**
 * The DETAILED, normalized read for one agent. Sensitive (carries MCP env values + instruction
 * contents). Produced by the per-agent readers and by `collectLocalAgentImportables`.
 */
export interface AgentImportables {
  readonly id: LocalAgentId;
  readonly displayName: string;
  /** True when the agent appears installed (its config home / a key config file exists). */
  readonly installed: boolean;
  /** The agent's config home (e.g. `~/.claude`, `~/.codex`). */
  readonly configDir: string;
  /** Reusable model-credential store presence (existence only). */
  readonly credentials: CredentialPresence;
  readonly mcpServers: readonly ImportedMcpServer[];
  readonly instructions: readonly ImportedInstruction[];
  readonly modelPref?: ImportedModelPref;
  readonly subagents: number;
  /** Non-fatal notes (unparseable config, etc.) — surfaced honestly, never thrown. */
  readonly warnings: readonly string[];
}

/** The NAMES/COUNTS/PATHS/PRESENCE view of one agent — safe to render, log, and serialize. */
export interface LocalAgentScanEntry {
  readonly id: LocalAgentId;
  readonly displayName: string;
  readonly installed: boolean;
  readonly configDir: string;
  readonly importable: {
    /** Present only when a reusable credential store was detected. */
    readonly credentials?: CredentialPresence;
    /** How many MCP servers are importable. */
    readonly mcpServers: number;
    /** Importable instruction file paths (no contents). */
    readonly instructions: readonly string[];
    /** The active model preference, as a display string ("gpt-5-codex" / "openai/gpt-5-codex"). */
    readonly modelPref?: string;
    /** How many custom subagents were found. */
    readonly subagents: number;
    /** MCP server names (safe) — a convenience for the picker UI; still no env values. */
    readonly mcpServerNames: readonly string[];
  };
  /** Non-fatal notes. */
  readonly warnings: readonly string[];
}

/** The full scan result: the machine home probed + one safe summary per known agent. */
export interface LocalAgentScan {
  /** The home directory the scan probed under. */
  readonly home: string;
  readonly agents: readonly LocalAgentScanEntry[];
  /** True when at least one agent was detected as installed. */
  readonly anyInstalled: boolean;
}

// --- import plan (built from the detailed bundles + the user's selections) ----------------------

/** Which artifacts the user chose to import, per agent. Absent categories default to NOT imported. */
export interface AgentImportSelection {
  readonly id: LocalAgentId;
  /** Import the reusable credential (via the existing Connect reuse path). */
  readonly credentials?: boolean;
  /** `true` = all servers; a list = only those server names. */
  readonly mcpServers?: boolean | readonly string[];
  /** `true` = all instruction files; a list = only those source paths. */
  readonly instructions?: boolean | readonly string[];
  /** Adopt the detected model preference. */
  readonly modelPref?: boolean;
}

export interface ImportSelections {
  readonly agents: readonly AgentImportSelection[];
}

/**
 * One concrete, declarative import action. The plan is built pure (no side effects); the integrator
 * executes each action via the EXISTING sinks (Connect reuse, MCP consent/probe, `.omega/instructions.md`
 * block, chat config model pick).
 */
export type ImportAction =
  | {
      readonly kind: "credentials";
      readonly agentId: LocalAgentId;
      /** The Connect vendor whose credential the existing reuse path should import. */
      readonly vendor: string;
      readonly via: "reuse";
    }
  | {
      readonly kind: "mcpServer";
      readonly agentId: LocalAgentId;
      /** Normalized server config — added disabled/untrusted by contract (never auto-spawned on import). */
      readonly server: ImportedMcpServer;
      readonly trusted: false;
    }
  | {
      readonly kind: "instruction";
      readonly agentId: LocalAgentId;
      readonly instruction: ImportedInstruction;
      /** The Omega file the block lands in (a governed, reversible block, per world-import.ts). */
      readonly target: ".omega/instructions.md";
    }
  | {
      readonly kind: "modelPref";
      readonly agentId: LocalAgentId;
      readonly model: string;
      readonly provider?: string;
    };

export interface ImportPlan {
  readonly actions: readonly ImportAction[];
  readonly summary: {
    readonly credentials: number;
    readonly mcpServers: number;
    readonly instructions: number;
    readonly modelPref: number;
  };
  /** Selected agents that turned out to have nothing importable for a chosen category. */
  readonly skipped: readonly string[];
}
