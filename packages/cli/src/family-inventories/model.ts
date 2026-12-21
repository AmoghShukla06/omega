import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `model` family's command inventory — the ONE list `omega model --help` and
 * `omega help --all` both render (OMEGA-QA-021).
 *
 * Lifted verbatim from the family help, which was the fuller and more current of the two:
 * `help --all` advertises itself as "the complete command reference" while carrying its own
 * hand-maintained copy, so it listed fewer commands than the family's own help did, and the two
 * had already drifted on flags. Prose that is not a command line stays in the family help; this
 * file is the command list, and nothing else.
 */
export const MODEL_COMMANDS: FamilyCommandInventory = {
  family: "model",
  lines: [
  { usage: `omega model list|catalog [--provider <id>] [--grep <text>] [--json]` },
  { usage: `omega model add <id> --provider <id> [--context 200k] [--max-output 32k] [--input-price <usd/1M> --output-price <usd/1M>] [--project] [--json]` },
  { usage: `omega model edit <id> [--provider <id>] [--context 1m] [--reasoning low,high,max] [--default-effort high] [--compact-at <pct>] [--price-unknown]` },
  { usage: `omega model remove <id> [--provider <id>] [--project] [--json]` },
  { usage: `omega model import <https-url|file> [--format openai|openrouter|models-dev|litellm] [--provider <id>] [--source-provider <id>] [--only <glob>] [--dry-run]` },
  { usage: `omega model hide|unhide <provider/model|glob> [--project] [--json]` },
  { usage: `omega model show <id> [--provider <id>] [--json]` },
  { usage: `omega model validate [--json]` },
  { usage: `omega model compaction [--auto-compact <pct>] [--forecast <pct>] [--strategy summarize|keep-recent|tool-gist] [--keep-recent <n>] [--reset]` },
  { usage: `omega model smoke [echo|chat-completions-compatible|responses-compatible] [--env-file path] [--base-url url] [--model model] [--api-key-env OMEGA_MODEL_API_KEY] [--no-challenge] [--out proof.json] [--json]` },
  { usage: `omega model smoke-suite [--config live-smoke.json|chat-completions-compatible] [--env-file path] [--base-url url] [--model model] [--api-key-env OMEGA_MODEL_API_KEY] [--out live-smoke.receipt.json] [--suite-out live-smoke.suite.json] [--proof-store .omega/proof-receipts.json|--save-proof] [--require-live] [--json]` },
  { usage: `omega model conformance [echo|chat-completions-compatible|responses-compatible] [--env-file path] [--base-url url] [--model model] [--api-key-env OMEGA_MODEL_API_KEY] [--required-modality text] [--require-live] [--out kit.json] [--report-out report.json] [--release-evidence-out release.json] [--proof-out proof.json] [--proof-store .omega/proof-receipts.json] [--allow-warning-receipt] [--json]` },
  { usage: `omega model kit <kit-module> [--export default] [--env-file path] [--out kit.json] [--report-out report.json] [--release-evidence-out release.json] [--proof-out proof.json] [--summary-out summary.json] [--proof-store .omega/proof-receipts.json] [--allow-warning-receipt] [--json]` },
  { usage: `omega model route-optimize --trace-file .omega/traces.json [--trace-id trace] [--router-id model-router] [--min-calls 3] [--max-fallback-rate 0.2] [--learned-policy-id policy-id] [--out .omega/model-route-policy.json] [--json]` },
  { usage: `omega model route-policy apply --recommendation .omega/model-route-policy.json [--status accepted] [--store .omega/model-route-policies.json] [--json]` },
  { usage: `omega model route-policy list [--store .omega/model-route-policies.json] [--status candidate|accepted|promoted|retired] [--json]` },
  { usage: `omega model route-policy get <policyRecordId> [--store .omega/model-route-policies.json] [--json]` },
  { usage: `omega model route-policy promote <policyRecordId> [--reviewer id] [--json]` },
  { usage: `omega model route-policy retire <policyRecordId> [--reviewer id] [--json]` },
  { usage: `omega model route-policy rollback-rehearse <policyRecordId> [--rollback-policy-id id] [--out rollback.rehearsal.json] [--json]` },
  { usage: `omega model route-policy rollback <policyRecordId> --rehearsal rollback.rehearsal.json [--execute --approved --approval-id id --approved-by user] [--json]` },
  { usage: `omega model route-policy compare-production <policyRecordId> --trace-file .omega/production-traces.json [--min-observed-calls 10] [--max-fallback-rate 0.2] [--out route-policy.compare.json] [--json]` },
  { usage: `omega model route-policy drift-worker [policyRecordId] --trace-file .omega/production-traces.json [--worker-run-store .omega/model-route-drift-worker-runs.json] [--dispatch-alerts] [--json]` },
  { usage: `omega model route-policy drift-worker-runs [--worker-run-store .omega/model-route-drift-worker-runs.json] [--json]` },
  ]
};
