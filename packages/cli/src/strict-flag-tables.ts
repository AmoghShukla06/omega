/**
 * The flags of the commands that refuse an unknown flag through `strict-flags.ts`, as data.
 *
 * Each table lists every flag its command reads, including those of the helpers it hands its arguments
 * to; `strict-flags.test.ts` re-reads the sources and fails when a reader names a flag the table
 * lacks. `omega release` has one generated table per subcommand (`release-flag-table.ts`).
 */
import type { StrictFlagTable } from "./strict-flags.js";

/**
 * `omega run`: `runSpec` in cli-main.ts with `projectRuntimeCapabilities`, `contractPolicyFromArgs`, `resolveBackendProvider`
 * (backend-provider.ts, chat/backend-resolution.ts), the `--mcp` bridge (run-mcp.ts) and run-context-repair-policies.ts.
 */
export const RUN_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega run",
  valueFlags: Object.freeze([
    "--spec",
    "--input",
    "--capabilities",
    "--policy",
    "--contract-policy",
    "--policy-file",
    "--contract-policy-file",
    "--context-store",
    "--context-repair-policy-record-store",
    "--memory-store",
    "--backend",
    "--model",
    "--max-output-tokens",
    "--model-route-policy-store",
    "--mcp",
    "--run-store",
    "--permission-store",
    "--approval-wait",
    "--reason", "--retries", "--retry-backoff-ms"
  ]),
  booleanFlags: Object.freeze(["--strict", "--no-route-policy", "--no-context-repair-policy", "--no-learned-skills", "--no-learning", "--durable", "--queued", "--paused", "--json", "--events", "--no-mcp", "--debug", "--review"])
});

/** `omega memory list` (memory-command.ts `memoryList` and the store, scope, kind, tag and tenancy readers it calls). */
export const MEMORY_LIST_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory list",
  valueFlags: Object.freeze([
    "--store", "--user", "--project", // chat's names for --owner-id and --workspace-id
    "--owner-id",
    "--user-id",
    "--org-id",
    "--workspace-id",
    "--agent-id",
    "--session-id",
    "--scope",
    "--kind",
    "--kinds",
    "--tag",
    "--tags",
    "--tenancy"
  ]),
  booleanFlags: Object.freeze(["--provenance", "--json"])
});


/** `omega memory put` strict flag table (rejects unsupported flags like `--valid-from` with exit 2). */
export const MEMORY_PUT_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory put",
  valueFlags: Object.freeze([
    "--store", "--content", "--content-file", "--scope", "--kind",
    "--owner-id", "--user-id", "--user", "--org-id", "--workspace-id", "--project",
    "--agent-id", "--session-id", "--tag", "--tags", "--importance", "--metadata",
    "--provenance-source", "--provenance-note"
  ]),
  booleanFlags: Object.freeze(["--allow-duplicate", "--no-write-gate", "--no-redact-pii", "--json", "--help"])
});

/** `omega memory search` strict flag table (accepts `--as-of`, rejects typos like `--asof` or `--before` with exit 2). */
export const MEMORY_SEARCH_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory search",
  valueFlags: Object.freeze([
    "--store", "--user", "--project", "--owner-id", "--user-id", "--org-id",
    "--workspace-id", "--agent-id", "--session-id", "--scope", "--scopes",
    "--kind", "--kinds", "--tag", "--tags", "--query", "--limit", "--strategy",
    "--tenancy", "--as-of"
  ]),
  booleanFlags: Object.freeze(["--include-quarantined", "--json", "--help"])
});

export const MEMORY_BLOCK_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory block",
  valueFlags: Object.freeze([
    "--store", "--id", "--label", "--content", "--content-file", "--description",
    "--limit", "--namespace", "--workspace-id", "--org-id", "--owner-id", "--user-id",
    "--agent-id", "--agent-ids", "--agent", "--session-id", "--scope", "--scopes", "--kind", "--kinds",
    "--tag", "--tags", "--metadata", "--importance", "--actor-agent-id", "--actor-user-id",
    "--actor-metadata", "--reviewer", "--reviewer-id", "--reason", "--receipt-out", "--requested-by"
  ]),
  booleanFlags: Object.freeze(["--read-only", "--writable", "--truncate", "--json", "--help"])
});

export const MEMORY_LINK_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory link",
  valueFlags: Object.freeze([
    "--store", "--id", "--source", "--source-id", "--target", "--target-id",
    "--kind", "--label", "--weight", "--metadata", "--scope", "--workspace-id", "--org-id",
    "--owner-id", "--user-id", "--agent-id", "--session-id",
    "--actor-agent-id", "--actor-user-id", "--actor-metadata"
  ]),
  booleanFlags: Object.freeze(["--json", "--help"])
});

export const MEMORY_CONFLICTS_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory conflicts",
  valueFlags: Object.freeze([
    "--store", "--id", "--link-id", "--action", "--resolution", "--reason",
    "--reviewer", "--reviewer-id", "--actor-agent-id", "--actor-user-id",
    "--actor-metadata", "--workspace-id", "--org-id", "--owner-id", "--user-id",
    "--agent-id", "--session-id", "--scope", "--limit", "--max-open-contradictions", "--max-cluster-size", "--reviewed-cluster", "--reviewed-clusters"
  ]),
  booleanFlags: Object.freeze(["--include-resolved", "--strict", "--allow-missing-endpoints", "--json", "--help"])
});

export const MEMORY_OPERATIONS_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory operations",
  valueFlags: Object.freeze([
    "--store", "--kind", "--actor-agent-id", "--actor-user-id", "--block-id", "--limit",
    "--link-id", "--memory-id"
  ]),
  booleanFlags: Object.freeze(["--json", "--help"])
});

export const MEMORY_REINDEX_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory reindex",
  valueFlags: Object.freeze(["--store"]),
  booleanFlags: Object.freeze(["--dry-run", "--json", "--help"])
});

export const MEMORY_PROJECT_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory project",
  valueFlags: Object.freeze([
    "--store", "--query", "--scope", "--scopes", "--kind", "--kinds",
    "--owner-id", "--user-id", "--org-id", "--workspace-id", "--agent-id",
    "--session-id", "--tag", "--tags", "--limit", "--top-k", "--context-budget",
    "--shared-block-id", "--shared-block-ids"
  ]),
  booleanFlags: Object.freeze(["--no-operations", "--json", "--help"])
});

export const MEMORY_SNAPSHOT_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory snapshot",
  valueFlags: Object.freeze([
    "--store", "--label", "--out", "--bundle-out", "--bundle", "--from", "--to", "--in", "--input",
    "--baseline", "--candidate", "--query", "--scope", "--scopes", "--kind", "--kinds",
    "--owner-id", "--user-id", "--org-id", "--workspace-id", "--agent-id", "--session-id",
    "--tag", "--tags", "--limit", "--top-k", "--context-budget", "--shared-block-id",
    "--shared-block-ids", "--reviewed-gate", "--reviewed-gates", "--reviewed-cluster",
    "--reviewed-clusters", "--max-open-contradictions", "--max-cluster-size",
    "--actor-agent-id", "--actor-user-id", "--actor-metadata", "--reviewer", "--reviewer-id",
    "--reason", "--now", "--metadata", "--review-metadata", "--namespace"
  ]),
  booleanFlags: Object.freeze([
    "--replace-operations", "--allow-fingerprint-mismatch", "--allow-org-rehome",
    "--allow-source-snapshot-drift", "--allow-current-state-drift",
    "--include-bundles", "--include-candidate-bundle", "--no-operations",
    "--json", "--help"
  ])
});

export const MEMORY_CONSOLIDATION_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory consolidation",
  valueFlags: Object.freeze([
    "--store", "--bundle", "--bundle-out", "--source-bundle", "--rollback-bundle",
    "--expected-bundle", "--expected-current-bundle", "--current-bundle",
    "--from", "--in", "--out", "--plan", "--plan-out", "--plan-id",
    "--pressure", "--pressure-file", "--pressure-out", "--readiness-out",
    "--cycle-out", "--cycle-id", "--schedule", "--schedule-id", "--interval-ms",
    "--last-receipt-at", "--last-run-at", "--now", "--applied-at", "--rehearsed-at",
    "--receipt", "--receipt-file", "--receipt-id", "--receipt-out", "--receipt-store",
    "--consolidation-receipt-store", "--rollback-store", "--rollback-apply-store",
    "--consolidation-rollback-store", "--rollback-out", "--rehearsal", "--rehearsal-file",
    "--rehearsal-in", "--rehearsal-out", "--rehearsal-id", "--rehearsal-ref", "--rehearsal-refs",
    "--rehearsal-evidence", "--rehearsal-evidence-refs", "--rehearsed-action", "--rehearsed-actions",
    "--undo-rehearsal", "--undo-rehearsal-file", "--undo-rehearsal-id", "--undo-out",
    "--apply-in", "--apply-out", "--apply-result", "--apply-result-file", "--apply-result-id",
    "--apply-decision", "--mode", "--status", "--id", "--bundle-id", "--snapshot-id",
    "--source-bundle-id", "--source-snapshot-id", "--limit",
    "--actor-id", "--actor-agent-id", "--actor-user-id", "--actor-metadata",
    "--reviewer", "--reviewer-id", "--review-status", "--review-ref", "--review-refs", "--review-metadata",
    "--approved-by", "--approver", "--approver-id", "--approval-ref", "--approval-refs",
    "--approval-evidence", "--approval-evidence-refs", "--eval-ref", "--eval-refs",
    "--release-id", "--release-ref", "--release-refs", "--release-evidence", "--release-evidence-refs",
    "--rollback-ref", "--rollback-refs", "--rollback-evidence", "--rollback-evidence-refs",
    "--proof-out", "--proof-receipt-out", "--proof-store", "--proof-receipt-store",
    "--proof-source", "--proof-tag", "--tag", "--reason",
    "--conflict-impact", "--retention-impact", "--retrieval-impact",
    "--low-importance-threshold", "--replay-importance-threshold",
    "--max-episode-age-ms", "--max-episodic-age-ms", "--max-working-age-ms", "--max-working-memory-age-ms",
    "--max-open-contradictions", "--max-cluster-size", "--reviewed-cluster", "--reviewed-clusters",
    "--scope", "--scopes", "--kind", "--kinds", "--owner-id", "--user-id", "--org-id",
    "--workspace-id", "--agent-id", "--agent-ids", "--session-id", "--tags", "--importance",
    "--metadata", "--namespace"
  ]),
  booleanFlags: Object.freeze([
    "--apply", "--commit", "--preview", "--dry-run", "--force", "--full", "--no-bundle", "--no-receipt", "--no-record",
    "--no-prune-duplicates", "--no-rehearsal", "--no-undo-rehearsal", "--no-applied-result",
    "--no-action-rehearsal", "--no-approval-evidence", "--no-rehearsal-evidence", "--no-release-evidence",
    "--allow-missing-eval", "--allow-missing-rehearsal", "--allow-missing-rehearsal-evidence",
    "--allow-missing-approval", "--allow-missing-approval-evidence", "--allow-missing-applied-result",
    "--allow-missing-release-evidence", "--allow-missing-undo-rehearsal", "--allow-missing-endpoints",
    "--allow-fingerprint-mismatch", "--allow-source-snapshot-drift", "--allow-current-state-drift",
    "--require-eval-evidence", "--require-rehearsal", "--require-rehearsal-evidence",
    "--require-action-rehearsal", "--require-approval", "--require-approval-evidence",
    "--require-applied-result", "--require-release-evidence", "--require-undo-rehearsal",
    "--include-bundles", "--include-candidate-bundle", "--save-proof", "--save-proof-receipt", "--json", "--help"
  ])
});

export const MEMORY_REST_CYCLE_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory rest-cycle",
  valueFlags: Object.freeze([
    "--store", "--bundle", "--pressure", "--pressure-file", "--interval-ms", "--approved-by",
    "--schedule", "--schedule-id", "--last-receipt-at", "--last-run-at", "--now",
    "--actor-user-id", "--reviewer", "--reviewer-id", "--reason",
    "--low-importance-threshold", "--replay-importance-threshold",
    "--max-episode-age-ms", "--max-episodic-age-ms", "--max-working-age-ms", "--max-working-memory-age-ms"
  ]),
  booleanFlags: Object.freeze(["--apply", "--watch", "--force", "--no-prune-duplicates", "--preview", "--dry-run", "--json", "--help"])
});

export const MEMORY_LESSONS_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory lessons",
  valueFlags: Object.freeze(["--store", "--agent-id", "--limit"]),
  booleanFlags: Object.freeze(["--apply", "--no-decay-eviction", "--json", "--help"])
});

export const MEMORY_PORTABLE_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory portable",
  valueFlags: Object.freeze([
    "--store", "--out", "--bundle", "--probe", "--seal-key-env", "--seal-key-id",
    "--exporter-id", "--note", "--scope", "--org-id", "--workspace-id", "--owner-id",
    "--agent-id", "--session-id"
  ]),
  booleanFlags: Object.freeze(["--preserve-ids", "--dry-run", "--json", "--help"])
});

export const MEMORY_TEAM_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory team",
  valueFlags: Object.freeze(["--root", "--as", "--rights", "--right", "--event-log"]),
  booleanFlags: Object.freeze(["--no-inherit", "--json", "--help"])
});

export const MEMORY_DREAM_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory dream",
  valueFlags: Object.freeze(["--store", "--scope", "--limit", "--max-tokens", "--max-cost", "--cron", "--idle-after"]),
  booleanFlags: Object.freeze(["--dry-run", "--enable", "--disable", "--json", "--help"])
});

export const MEMORY_EVENT_LOG_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory event-log",
  valueFlags: Object.freeze(["--store"]),
  booleanFlags: Object.freeze(["--dry-run", "--json", "--help"])
});

export const MEMORY_KEY_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory key",
  valueFlags: Object.freeze(["--store"]),
  booleanFlags: Object.freeze(["--json", "--help"])
});

export const MEMORY_QUARANTINE_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory quarantine",
  valueFlags: Object.freeze(["--store"]),
  booleanFlags: Object.freeze(["--dry-run", "--json", "--help"])
});

export const MEMORY_AUDIT_GLOBAL_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory audit-global",
  valueFlags: Object.freeze(["--store", "--tenancy"]),
  booleanFlags: Object.freeze(["--json", "--help"])
});

export const MEMORY_REPAIR_TENANT_IDS_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory repair-tenant-ids",
  valueFlags: Object.freeze(["--store", "--set", "--actor"]),
  booleanFlags: Object.freeze(["--apply", "--json", "--help"])
});

export const MEMORY_LIVING_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory living",
  valueFlags: Object.freeze([
    "--store", "--state", "--spec", "--holdout", "--out", "--query", "--max-tokens",
    "--recall-limit", "--host", "--port", "--upstream", "--request",
    "--scope", "--org", "--org-id", "--workspace", "--workspace-id", "--project",
    "--user", "--user-id", "--owner-id", "--agent", "--agent-id", "--session", "--session-id"
  ]),
  booleanFlags: Object.freeze([
    "--apply", "--dry-run", "--fix", "--auto-fix", "--check", "--once",
    "--list-tools", "--non-strict", "--json", "--help"
  ])
});

export const MEMORY_MULTIMODAL_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory multimodal",
  valueFlags: Object.freeze([
    "--store", "--vault", "--scope", "--org", "--workspace", "--user", "--agent",
    "--session", "--title", "--model", "--actor", "--id", "--limit", "--supersedes-doc"
  ]),
  booleanFlags: Object.freeze(["--hydrate", "--index-embedded-media", "--multimodal", "--json", "--help"])
});
