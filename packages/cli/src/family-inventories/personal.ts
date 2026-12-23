import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `personal` family's single command inventory rendered by both `omega personal --help`
 * and `omega help --all` / `omega help --internal`.
 */
export const PERSONAL_COMMANDS: FamilyCommandInventory = {
  family: "personal",
  lines: [
    {
      usage: "omega personal health [--state .omega/personal-process.json] [--id <processId>] [--stale-ms 30000] [--no-probe] [--service] [--require-service] [--fail-on-degraded] [--json]",
      detail: "Check persisted process state and optional hosted server health."
    },
    {
      usage: "omega personal recover [--state .omega/personal-process.json] [--service] [--install-service] [--activate-service] [--apply] [--json]",
      detail: "Build a recovery plan from persisted state and health checks. --apply starts an installed service; it does not install one."
    },
    {
      usage: "omega personal status [--state .omega/personal-process.json] [--id <processId>] [--json]",
      detail: "Inspect the latest persisted personal process state."
    },
    {
      usage: 'omega personal stop [--state .omega/personal-process.json] [--id <processId>] [--reason "why"] [--json]',
      detail: "Request shutdown for a persisted personal process."
    },
    {
      usage: "omega personal service uninstall [--platform launchd|systemd|windows-task] [--name omega-personal] [--label <label>] [--service-dir <path>] [--activate] [--dry-run] [--json]",
      detail: "Remove a generated user-level service artifact; use --activate to unload or disable it first."
    }
  ]
};
