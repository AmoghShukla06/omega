import type { FamilyCommandInventory } from "../family-command-lines.js";
import { MEMORY_AUDIT_GLOBAL_USAGE } from "../memory-audit-global-usage.js";
import { MEMORY_REPAIR_TENANT_IDS_USAGE } from "../memory-repair-tenant-ids-usage.js";
import { MEMORY_KEY_EXPORT_USAGE } from "../memory-key-usage.js";
import { MEMORY_QUARANTINE_CLEAR_USAGE, MEMORY_STATUS_USAGE } from "../memory-quarantine-usage.js";
import { MEMORY_ERASE_USAGE } from "../memory-erase-usage.js";
import { MEMORY_BLOCK_DELETE_USAGE } from "../memory-block-delete-usage.js";
import {
  MEMORY_DREAM_HISTORY_USAGE,
  MEMORY_DREAM_ROLLBACK_USAGE,
  MEMORY_DREAM_RUN_USAGE,
  MEMORY_DREAM_SCHEDULE_USAGE,
  MEMORY_DREAM_STATUS_USAGE
} from "../memory-dream-usage.js";

/**
 * The `memory` family's command inventory — the ONE list `omega memory --help` and
 * `omega help --all` both render (OMEGA-QA-021).
 *
 * Lifted verbatim from the family help, which was the fuller and more current of the two:
 * `help --all` advertises itself as "the complete command reference" while carrying its own
 * hand-maintained copy, so it listed fewer commands than the family's own help did, and the two
 * had already drifted on flags. Prose that is not a command line stays in the family help; this
 * file is the command list, and nothing else.
 */
export const MEMORY_COMMANDS: FamilyCommandInventory = {
  family: "memory",
  lines: [
  { usage: `omega memory list [--store .omega/memory.json] [--scope workspace] [--user id] [--project id] [--workspace-id ws] [--org-id org] [--tenancy single-org|multi-tenant] [--provenance] [--json]` },
  { usage: `omega memory search --query "..." [--scope workspace] [--user id] [--project id] [--org-id org] [--kind semantic] [--limit 8] [--strategy auto|focused|entity|relational|temporal|aggregate|off] [--tenancy single-org|multi-tenant] [--include-quarantined] [--json]` },
  { usage: `omega memory delete <memoryId> [--verify|--erase] [--no-cascade] [--reason "..."] [--requested-by who] [--receipt-out receipt.json] [--tenancy single-org|multi-tenant] [--json]` },
  { usage: MEMORY_ERASE_USAGE },
  { usage: MEMORY_AUDIT_GLOBAL_USAGE },
  { usage: MEMORY_REPAIR_TENANT_IDS_USAGE },
  { usage: MEMORY_KEY_EXPORT_USAGE },
  { usage: MEMORY_STATUS_USAGE },
  { usage: MEMORY_QUARANTINE_CLEAR_USAGE },
  { usage: `omega memory block create --label "core" --content "..." --scope user [--namespace personal] [--agent-id agent] [--limit <n>] [--truncate] [--read-only] [--json]` },
  { usage: `omega memory block list [--workspace-id ws] [--namespace personal] [--json]` },
  { usage: `omega memory block update <blockId> [--content "..."] [--label "core"] [--tag policy] [--limit <n>] [--truncate] [--json]` },
  { usage: `omega memory block attach <blockId> --agent-id agent [--json]` },
  { usage: `omega memory block detach <blockId> --agent-id agent [--json]` },
  { usage: MEMORY_BLOCK_DELETE_USAGE },
  { usage: `omega memory link create --source-id <memoryOrBlockId> --target-id <memoryOrBlockId> --kind updates [--json]` },
  { usage: `omega memory link list [--json]` },
  { usage: `omega memory link delete <linkId> [--json]` },
  { usage: `omega memory conflicts [--workspace-id ws] [--include-resolved] [--json]` },
  { usage: `omega memory conflict policy [--workspace-id ws] [--strict] [--reviewed-cluster <clusterId>] [--json]` },
  { usage: `omega memory conflict resolve <linkId> --action accept-target [--reason "..."] [--json]` },
  { usage: `omega memory operations [--kind snapshot.restore] [--limit 25] [--json]` },
  { usage: `omega memory project [--workspace-id ws] [--namespace personal] [--no-operations] [--json]` },
  { usage: `omega memory snapshot create [--label baseline] [--workspace-id ws] [--json]` },
  { usage: `omega memory snapshot export --out .omega/memory/baseline.json [--label baseline] [--workspace-id ws] [--json]` },
  { usage: `omega memory snapshot diff --from .omega/memory/baseline.json [--to .omega/memory/current.json] [--workspace-id ws] [--json]` },
  { usage: `omega memory snapshot review --from .omega/memory/baseline.json [--to .omega/memory/current.json] [--reviewed-gate high_importance_reviewed] [--json]` },
  { usage: `omega memory snapshot replay --bundle .omega/memory/baseline.json --query "..." [--workspace-id ws] [--shared-block-id block] [--json]` },
  { usage: `omega memory snapshot apply --from .omega/memory/baseline.json --to .omega/memory/candidate.json --reviewed-gate high_importance_reviewed [--json]` },
  { usage: `omega memory snapshot restore --bundle .omega/memory/baseline.json [--replace-operations] [--allow-fingerprint-mismatch] [--allow-org-rehome --actor-user-id <id>] [--json]` },
  { usage: `omega memory export --out bundle.json [--probe "query"] [--seal-key-env VAR [--seal-key-id id]] [--exporter-id id] [--note "..."] [--json]` },
  { usage: `omega memory import --bundle bundle.json [--preserve-ids] [--seal-key-env VAR] [--dry-run] [--json]` },
  { usage: `omega memory consolidation plan [--bundle .omega/memory/baseline.json] [--out .omega/memory/consolidation-plan.json] [--json]` },
  { usage: `omega memory consolidation pressure [--bundle .omega/memory/baseline.json] [--schedule-id nightly-memory] [--out .omega/memory/rest-pressure.json] [--json]` },
  { usage: `omega memory consolidation cycle --schedule-id nightly-memory [--interval-ms 86400000] [--force] [--json]` },
  { usage: `omega memory consolidation receipt create --plan .omega/memory/consolidation-plan.json [--review-status approved] [--eval-ref eval:retrieval] [--json]` },
  { usage: `omega memory consolidation receipt rehearse --receipt <receiptId|receipt.json> [--rehearsal-ref rehearsal:dry-run] [--rehearsed-action all] [--json]` },
  { usage: `omega memory consolidation receipt apply --receipt <receiptId|receipt.json> --bundle .omega/memory/baseline.json [--rehearsal rehearsal.json] [--mode dry_run|apply] [--json]` },
  { usage: `omega memory consolidation receipt list [--receipt-store .omega/memory-consolidation-receipts.json] [--status ready] [--json]` },
  { usage: `omega memory consolidation receipt get <receiptId> [--json]` },
  { usage: `omega memory consolidation rollback rehearse --receipt <receiptId|receipt.json> [--apply-result apply.json] [--rehearsal-ref rehearsal:rollback] [--json]` },
  { usage: `omega memory consolidation rollback apply --receipt <receiptId|receipt.json> --rollback-bundle .omega/memory/baseline.json [--undo-rehearsal undo.json] [--apply-result apply.json] [--mode dry_run|apply] [--approval-ref approval:id] [--proof-out proof.json] [--proof-store .omega/proof-receipts.json|--save-proof] [--json]` },
  { usage: `omega memory consolidation rollback list [--rollback-store .omega/memory-consolidation-rollbacks.json] [--receipt-id id] [--status applied] [--json]` },
  { usage: `omega memory consolidation rollback get <rollbackApplyId> [--json]` },
  { usage: `omega memory rest-cycle --pressure <pressure.json> [--store .omega/memory.json] [--apply --approved-by <reviewer>] [--json]` },
  { usage: `omega memory rest-cycle --watch [--interval-ms 60000] [--store .omega/memory.json] [--json]`, detail: "Watch fresh store pressure in dry-run only; interval must be an integer >= 1000 ms." },
  { usage: `omega memory event-log verify <events.jsonl> [--json]` },
  { usage: `omega memory event-log repair --store <events.jsonl|events.sqlite> [--dry-run] [--json]`, detail: "Cut a failed log back to its last verified event; a file is copied to <file>.pre-repair-<timestamp> first and nothing is deleted. --dry-run only reports and exits 1 when a repair is needed." },
  { usage: `omega memory lessons plan [--store .omega/chat-memory.json] [--json]` },
  { usage: `omega memory lessons sweep --agent-id <agent> [--store .omega/chat-memory.json] [--json]` },
  { usage: `omega memory lessons stats [--store .omega/chat-memory.json] [--json]` },
  { usage: `omega memory lessons purge-expired [--apply] [--no-decay-eviction] [--limit n] [--store .omega/chat-memory.json] [--json]` },
  { usage: `omega memory team tree [--root .omega] [--json]` },
  { usage: `omega memory team add <path> [--root .omega] [--as admin] [--json]` },
  { usage: `omega memory team grant <path> <principal> --rights read,write [--no-inherit] [--root .omega] [--as admin] [--json]` },
  { usage: `omega memory team revoke <path> <principal> [--rights write] [--root .omega] [--as admin] [--json]` },
  { usage: `omega memory team grants <path> [--root .omega] [--json]` },
  { usage: `omega memory team access <path> <principal> --right read [--root .omega] [--json]` },
  { usage: MEMORY_DREAM_RUN_USAGE },
  { usage: MEMORY_DREAM_SCHEDULE_USAGE },
  { usage: MEMORY_DREAM_STATUS_USAGE },
  { usage: MEMORY_DREAM_HISTORY_USAGE },
  { usage: MEMORY_DREAM_ROLLBACK_USAGE },
  { usage: `omega memory brief [--store .omega/memory.json] [--out OMEGA-MEMORY.md] [--max-tokens <n>] [--json]` },
  { usage: `omega memory doctor [--store .omega/memory.json] [--fix] [--json]` },
  { usage: `omega memory evolve [--store .omega/memory.json] [--dry-run] [--apply] [--json]` },
  { usage: `omega memory ingest <file> [--store .omega/memory.json] [--org-id org] [--workspace-id ws] [--json]` },
  { usage: `omega memory mcp [--store .omega/memory.json] [--scope <scope>] [--org <id>] [--workspace <id>] [--agent <id>] [--user <id>] [--list-tools] [--request <json>] [--json]` },
  { usage: `omega memory multimodal <inspect|ingest|recall|erase> [options] [--json]` },
  { usage: `omega memory proxy [--port <n>] [--upstream <url>] [--store .omega/memory.json]` },
  ]
};
