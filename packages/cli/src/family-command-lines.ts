export { MEMORY_COMMANDS } from "./family-inventories/memory.js";
import { MEMORY_COMMANDS } from "./family-inventories/memory.js";
export { RUNTIME_ADAPTER_COMMANDS } from "./family-inventories/runtime-adapter.js";
import { RUNTIME_ADAPTER_COMMANDS } from "./family-inventories/runtime-adapter.js";
export { RELEASE_COMMANDS } from "./family-inventories/release.js";
import { RELEASE_COMMANDS } from "./family-inventories/release.js";
export { FEATURES_COMMANDS } from "./family-inventories/features.js";
export { MODEL_COMMANDS } from "./family-inventories/model.js";
import { FEATURES_COMMANDS } from "./family-inventories/features.js";
import { MODEL_COMMANDS } from "./family-inventories/model.js";
export { WORKFLOW_COMMANDS } from "./family-inventories/workflow.js";
import { WORKFLOW_COMMANDS } from "./family-inventories/workflow.js";
export { DELEGATED_WORK_COMMANDS } from "./family-inventories/delegated-work.js";
import { DELEGATED_WORK_COMMANDS } from "./family-inventories/delegated-work.js";
export { A2A_COMMANDS } from "./family-inventories/a2a.js";
import { A2A_COMMANDS } from "./family-inventories/a2a.js";
export { CODE_WORKER_COMMANDS } from "./family-inventories/code-worker.js";
import { CODE_WORKER_COMMANDS } from "./family-inventories/code-worker.js";
export { AGENT_MAILBOX_COMMANDS } from "./family-inventories/agent-mailbox.js";
import { AGENT_MAILBOX_COMMANDS } from "./family-inventories/agent-mailbox.js";
export { LEARNING_COMMANDS } from "./family-inventories/learning.js";
import { LEARNING_COMMANDS } from "./family-inventories/learning.js";
export { SCHEMA_COMMANDS } from "./family-inventories/schema.js";
import { SCHEMA_COMMANDS } from "./family-inventories/schema.js";
export { FRAMEWORK_COMMANDS } from "./family-inventories/framework.js";
import { FRAMEWORK_COMMANDS } from "./family-inventories/framework.js";
export { PROMPT_COMMANDS } from "./family-inventories/prompt.js";
import { PROMPT_COMMANDS } from "./family-inventories/prompt.js";
export { PERSONAL_COMMANDS } from "./family-inventories/personal.js";
import { PERSONAL_COMMANDS } from "./family-inventories/personal.js";

/**
 * FAMILY COMMAND INVENTORIES — one list per family, read by both help surfaces.
 *
 * `omega help --all` advertises itself as "the complete command reference (every command + flag)",
 * but it carried its OWN hand-maintained copy of each family's commands. The context block listed 3
 * of the 15 subcommands `omega context --help` lists, and `permissions reject` appeared in the
 * family help and nowhere in the complete reference (OMEGA-QA-021). A user discovering commands
 * through the advertised-complete surface could not find two thirds of the context family.
 *
 * Each family's commands live here once. The family help renders them, and so does `help --all`,
 * so "complete" is true by construction rather than by maintenance.
 */

export interface FamilyCommandLine {
  /** The invocation, exactly as a user types it. */
  readonly usage: string;
  /** Optional one-line explanation, printed under the usage in the family help. */
  readonly detail?: string;
}

export interface FamilyCommandInventory {
  readonly family: string;
  readonly lines: readonly FamilyCommandLine[];
  /** Prose printed after the command list in the family help. */
  readonly footer?: string;
}

export const CONTEXT_COMMANDS: FamilyCommandInventory = {
  family: "context", lines: [
    { usage: 'omega context capture --spec omega.agent.json --input "..." [--memory-store .omega/memory.json] [--store .omega/contexts.json] [--user-id user] [--org-id org] [--workspace-id ws] [--rendered] [--json]' },
    { usage: "omega context list [--store .omega/contexts.json] [--agent-id agent] [--run-id run] [--session-id session] [--workspace-id ws] [--source runtime] [--limit 10] [--json]" },
    { usage: "omega context get <contextRecordId> [--store .omega/contexts.json] [--json]" },
    { usage: "omega context diff --from <contextRecordId> --to <contextRecordId> [--store .omega/contexts.json] [--json]" },
    { usage: "omega context repair-compare --before <contextRecordId> --after <contextRecordId> [--max-estimated-tokens 500] [--max-omitted 0] [--require-same-session] [--json]" },
    { usage: "omega context repair-optimize --before <contextRecordId> --after <contextRecordId> [--min-score-to-promote 0.9] [--json]" },
    { usage: "omega context repair-rehearse --before <contextRecordId> --after <contextRecordId> [--reviewed-action <actionId>] [--rehearsal-evidence <ref>] [--json]" },
    { usage: "omega context repair-apply --before <contextRecordId> --after <contextRecordId> --reviewed-action <actionId> --completed-action <actionId> --rehearsal-evidence <ref> --actor <id> [--application-store .omega/context-repair-policies.json] [--dry-run] [--json]" },
    { usage: "omega context repair-policy-list [--application-store .omega/context-repair-policies.json] [--status applied] [--policy-id id] [--limit 10] [--json]" },
    { usage: "omega context repair-policy-get <applicationId> [--application-store .omega/context-repair-policies.json] [--json]" },
    { usage: "omega context repair-policy-promote <applicationId> [--store .omega/contexts.json] [--application-store .omega/context-repair-policies.json] [--policy-store .omega/context-repair-policy-records.json] [--status accepted|promoted] [--reviewer id] [--json]" },
    { usage: "omega context repair-policy-record-list [--policy-store .omega/context-repair-policy-records.json] [--status promoted] [--policy-id id] [--limit 10] [--json]" },
    { usage: "omega context repair-policy-record-get <policyRecordId> [--policy-store .omega/context-repair-policy-records.json] [--json]" },
    { usage: "omega context repair-policy-rollback-rehearse --current <policyRecordId> [--rollback <policyRecordId>] [--policy-store .omega/context-repair-policy-records.json] [--json]" },
    { usage: "omega context repair-policy-rollback --current <policyRecordId> [--rollback <policyRecordId>] [--execute --approved --approved-by id --approval-id id] [--policy-store .omega/context-repair-policy-records.json] [--json]" },
    { usage: 'omega context repair-policy-retire <policyRecordId> --actor <id> [--reason "why"] [--policy-store .omega/context-repair-policy-records.json] [--json]' },
    { usage: 'omega context repair-policy-cross-user-opt-in <policyRecordId> --actor <id> --actor-role org_admin --approved [--org-id org] [--approval-id id] [--reason "why"] [--revoke] [--policy-store .omega/context-repair-policy-records.json] [--json]' }
  ],
  footer: "Context records persist the exact context-pack version used by a run, including memory refs, fingerprints, token budget, and optional rendered context for replay. Policy-record stores can be JSON files or SQLite paths ending in .sqlite, .sqlite3, or .db. A promoted policy is bound to the org and user of the context it prefers, and shapes only their runs, unless an org admin opts a user-bound one in for the whole org; a policy with no binding is quarantined, and the record list names the command that re-promotes it."
};

export const PERMISSIONS_COMMANDS: FamilyCommandInventory = {
  family: "permissions",
  lines: [
    {
      usage: "omega permissions list [--permission-store .omega/tool-permissions.json] [--status pending|approved|rejected|expired] [--request-ttl-ms <ms|never>] [--json]",
      detail: "List queued tool permission requests created by permission-aware runtimes."
    },
    {
      usage: "omega permissions grants [--permission-store .omega/tool-permissions.json] [--json]",
      detail: "List active permission grants that can satisfy future tool approval checks."
    },
    {
      usage: "omega permissions watch [--server http://127.0.0.1:8787] [--state .omega/personal-process.json] [--server-api-key-env OMEGA_SERVER_API_KEY] [--interactive] [--notify] [--notify-resolved] [--once] [--json]",
      detail: "Watch the personal-process permission prompt stream, send optional desktop notifications, and optionally approve/reject prompts from the terminal. Without --server, watch reads the server address from --state (default .omega/personal-process.json), which omega personal start writes; this build does not include omega personal start, so pass --server."
    },
    {
      usage: 'omega permissions approve <permissionId> [--permission-store .omega/tool-permissions.json] [--reviewer <id>] [--reason "why"] [--expires-at <iso>] [--arguments <json>] [--any-arguments] [--match-keys <k1,k2>] [--match-patterns <json>] [--request-ttl-ms <ms|never>] [--json]',
      detail: "Approve a queued permission request and create a scoped grant. The grant covers calls with the request's arguments; --any-arguments covers any arguments, --match-keys covers calls whose values for those argument names equal the request's, --match-patterns covers calls whose values fit a glob or a numeric range per argument name (other arguments equal the request's), and --arguments approves with these arguments in place of the request's."
    },
    {
      usage: 'omega permissions reject <permissionId> [--permission-store .omega/tool-permissions.json] [--reviewer <id>] [--reason "why"] [--request-ttl-ms <ms|never>] [--json]',
      detail: "Reject a queued permission request."
    },
    {
      usage: 'omega permissions revoke <grantId> [--permission-store .omega/tool-permissions.json] [--reason "why"] [--json]',
      detail: "Revoke an active grant so it no longer covers tool calls; `omega permissions grants` lists grant ids."
    },
    {
      usage: "omega permissions trust-directory <trusted|reduced> [--json]",
      detail: "Record the directory-trust decision for the current directory, replacing one already recorded. Trusting asks you to confirm at a terminal. Refused under an Omega tool call: that stops a model-initiated or accidental change, and is not a security boundary (--help says why)."
    }
  ],
  footer:
    "Tool permissions are separate from workflow approvals: they guard laptop, account, browser, terminal, and media-control tools at the runtime boundary."
};

/**
 * Every family whose inventory both help surfaces share.
 *
 * `family-command-coverage.test.ts` iterates this list and asserts that each family's own `--help`
 * and `omega help --all` both print every usage line in it — so "complete" is true by construction.
 * A family added here without wiring both surfaces fails there.
 */
export const FAMILY_COMMAND_INVENTORIES: readonly FamilyCommandInventory[] = [
  CONTEXT_COMMANDS,
  PERMISSIONS_COMMANDS,
  MEMORY_COMMANDS,
  RUNTIME_ADAPTER_COMMANDS,
  RELEASE_COMMANDS,
  FEATURES_COMMANDS,
  MODEL_COMMANDS,
  WORKFLOW_COMMANDS,
  DELEGATED_WORK_COMMANDS,
  A2A_COMMANDS,
  CODE_WORKER_COMMANDS,
  AGENT_MAILBOX_COMMANDS,
  LEARNING_COMMANDS,
  SCHEMA_COMMANDS,
  FRAMEWORK_COMMANDS,
  PROMPT_COMMANDS,
  PERSONAL_COMMANDS,
];

/** The subcommand token of each line, e.g. `repair-policy-promote`. Used by the coverage test. */
export function familySubcommands(inventory: FamilyCommandInventory): string[] {
  const prefix = `omega ${inventory.family} `;
  return inventory.lines
    .map((line) => (line.usage.startsWith(prefix) ? line.usage.slice(prefix.length).split(" ")[0] ?? "" : ""))
    .filter((name) => name.length > 0 && !name.startsWith("-"));
}

/** The family help rendering: usage plus its indented detail line. */
export function renderFamilyHelp(inventory: FamilyCommandInventory, indent = "  "): string {
  return inventory.lines
    .flatMap((line) => (line.detail === undefined ? [`${indent}${line.usage}`] : [`${indent}${line.usage}`, `${indent}    ${line.detail}`]))
    .join("\n");
}

/** The `help --all` rendering: every usage line, no details, same source. */
export function renderFamilyReference(inventory: FamilyCommandInventory, indent = "  "): string {
  return inventory.lines.map((line) => `${indent}${line.usage}`).join("\n");
}
