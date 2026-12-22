import type { FamilyCommandInventory } from "../family-command-lines.js";

export const FEATURES_COMMANDS: FamilyCommandInventory = {
  family: "features",
  lines: [
    {
      usage: "omega features list [--json]",
      detail: "List all user-facing Omega features, active values, and sources.",
    },
    {
      usage: "omega features show <key> [--json]",
      detail: "Inspect one feature's current value, allowed values, and source.",
    },
    {
      usage: "omega features set <key> <on|off|value> [--global|--project] [--json]",
      detail: "Set an Omega feature in global (~/.omega/) or project (.omega/) configuration.",
    },
    {
      usage: "omega features reset <key|--all> [--global|--project] [--json]",
      detail: "Reset one or all Omega features back to their built-in defaults.",
    },
    {
      usage: "omega features undo [--json]",
      detail: "Restore the values captured before the most recent feature reset.",
    },
  ],
};
