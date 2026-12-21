import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `framework` family's single command inventory rendered by both `omega framework --help`
 * and `omega help --all` / `omega help --internal`.
 */
export const FRAMEWORK_CHECK_USAGE =
  "omega framework check <omega.framework.json> [--json]";
export const FRAMEWORK_BUNDLE_USAGE =
  "omega framework bundle --spec omega.agent.json [--workflow omega.workflow.json] [--out-dir .omega/framework/app] [--id <id>] [--name <name>] [--description <text>] [--version <semver>] [--case-id <id>] [--case-input <text>] [--expected-output-contains <text>] [--team-protocol <name>] [--json]";
export const FRAMEWORK_COMMANDS_USAGE =
  "omega framework commands <omega.framework.json> [--json|--script]";
export const FRAMEWORK_STATUS_USAGE =
  "omega framework status <omega.framework.json> [--json] [--require-complete] [--require-integrity]";

export const FRAMEWORK_COMMANDS: FamilyCommandInventory = {
  family: "framework",
  lines: [
    {
      usage: FRAMEWORK_CHECK_USAGE,
      detail: "Validate a portable framework bundle manifest, fingerprints, specs, workflows, evals, and CLI optimization-plan references."
    },
    {
      usage: FRAMEWORK_BUNDLE_USAGE,
      detail: "Materialize a portable framework bundle from existing agent and workflow JSON."
    },
    {
      usage: FRAMEWORK_COMMANDS_USAGE,
      detail: "Inspect the generated framework command plan for checks, evals, optimization, and release creation."
    },
    {
      usage: FRAMEWORK_STATUS_USAGE,
      detail: "Inspect command-plan receipts, the next ready command, and blocked commands. --require-integrity fails a receipt with no sha256 digest."
    }
  ]
};
