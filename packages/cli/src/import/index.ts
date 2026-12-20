/**
 * LOCAL-AGENT SCAN + IMPORT — the public surface the onboarding integrator wires into the TUI.
 *
 * Typical flow (all read-only until the integrator executes the plan through existing sinks):
 *   1. `const bundles = collectLocalAgentImportables({ home, env });`  // one detailed read
 *   2. `const scan = scanLocalAgents({ home, env });`                  // or summarizeImportables(bundles)
 *      → render `scan` (names/counts/paths/presence only — safe to log) in the onboarding step
 *   3. user picks → build `ImportSelections`
 *   4. `const plan = buildImportPlan(bundles, selections);`           // pure; formatImportPlan(plan) to confirm
 *   5. integrator executes each `plan.actions[i]` via Connect reuse / MCP consent / .omega/instructions.md
 *
 * The individual readers are exported so the integrator can also read a single tool on demand.
 */

// Scan + summary (safe to render/log/serialize)
export {
  scanLocalAgents,
  collectLocalAgentImportables,
  summarizeImportable,
  summarizeImportables,
  type ScanLocalAgentsOptions
} from "./local-agent-scan.js";

// Plan (pure; the integrator executes it)
export {
  buildImportPlan,
  describeImportAction,
  formatImportPlan
} from "./import-plan.js";

// Apply (drives the plan through injected governed sinks — the integrator supplies the real writers)
export {
  applyImportPlan,
  formatImportApplyResult,
  type ImportApplySinks,
  type ImportApplyResult
} from "./apply-import-plan.js";

// Per-agent readers (detailed, sensitive bundles)
export {
  readClaudeCodeImportables,
  readClaudeCodeMcpServers,
  readClaudeCodeInstructions,
  readClaudeCodeModelPref,
  type ClaudeCodeReadOptions
} from "./claude-code-reader.js";
export {
  readCodexImportables,
  readCodexMcpServers,
  readCodexInstructions,
  readCodexModelPref,
  resolveCodexHome,
  type CodexReadOptions
} from "./codex-reader.js";
export {
  readGeminiImportables,
  readGeminiMcpServers,
  readGeminiInstructions,
  readGeminiModelPref,
  type GeminiReadOptions
} from "./gemini-reader.js";
export {
  readCursorImportables,
  readCursorMcpServers,
  readCursorInstructions,
  type CursorReadOptions
} from "./cursor-reader.js";
export { readAntigravityImportables, type AntigravityReadOptions } from "./antigravity-reader.js";

// Normalizers + the filesystem port + the TOML-subset reader (reusable, injectable)
export { normalizeMcpServer, normalizeMcpServerMap, normalizeMcpServersDoc } from "./mcp-normalize.js";
export { nodeScanFs, fixtureScanFs, type ScanFs } from "./scan-fs.js";
export { parseTomlLite, tomlString, tomlTableAt, splitDottedKey, coerceScalar, type TomlTable, type TomlValue } from "./toml-lite.js";

// Shared types
export type {
  LocalAgentId,
  CredentialPresence,
  ImportedMcpServer,
  ImportedInstruction,
  ImportedModelPref,
  AgentImportables,
  LocalAgentScan,
  LocalAgentScanEntry,
  AgentImportSelection,
  ImportSelections,
  ImportAction,
  ImportPlan
} from "./types.js";
