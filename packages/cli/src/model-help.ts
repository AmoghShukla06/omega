import { MODEL_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";

export function modelHelpText(): string {
  return `omega model

Commands:
${renderFamilyHelp(MODEL_COMMANDS)}

Model smoke runs one tiny provider generate() call and writes an omega-evidence-proof/v0 receipt containing the smoke-check evidence. Its credential-reference field names the configured reference. By default it binds the call to a one-time challenge phrase; use --no-challenge only for legacy providers. Use --env-file to load neutral provider settings from a local .env file. Model smoke-suite runs one or more env-gated live checks and writes a live-proof-suite aggregate receipt; missing credentials are skipped unless --require-live is set, and --require-live also fails unless at least one required check passed against a live provider (the offline echo check does not count). Use --proof-store or --save-proof to persist the aggregate suite receipt and nested provider receipts into the proof ledger. Model conformance packages provider admission as report, release evidence, proof receipt, and optional proof-ledger record while preserving model_provider_smoke release compatibility. Model kit runs package-authored provider conformance modules through the same admission path and can save the proof receipt into the shared ledger. Model kit loads <kit-module> as a path to a JavaScript module file (./kit.mjs, an absolute path, or a file: URL); a bare package name is resolved from the omega CLI's own installation, not from your project, so pass the module's file path. Model conformance and model kit exit 1 on a warning verdict (for example, a skipped live gate), which is not ready; add --allow-warning-receipt to exit 0 instead.
Model route optimization reads runtime trace evidence and produces a reviewable routing-policy recommendation. It does not mutate provider order or runtime policy by itself.
Route-policy commands record reviewed recommendations as versioned policy artifacts with rollback references and production comparisons. They do not mutate a live router by themselves. Route-policy commands that read policies use the store named by --store (default .omega/model-route-policies.json): if you applied with --store, pass the same --store to get, promote, retire, rollback-rehearse, rollback, compare-production and drift-worker, or the policy is not found.
`;
}
