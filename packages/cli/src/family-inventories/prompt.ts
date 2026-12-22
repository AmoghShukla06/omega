import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `prompt` family's single command inventory rendered by both `omega prompt --help`
 * and `omega help --all` / `omega help --internal`.
 */
export const PROMPT_COMMANDS: FamilyCommandInventory = {
  family: "prompt",
  lines: [
    {
      usage: "omega prompt from-spec --spec omega.agent.json [--store .omega/prompts.json] [--prompt-id id] [--label <label>] [--author-id <id>] [--tag release] [--tags a,b] [--metadata <json>] [--json]"
    },
    {
      usage: 'omega prompt version --name "Support triage" (--template "Classify {{ticket}}"|--template-file <path>) [--prompt-id id] [--role system|user|assistant] [--model <id>] [--label <label>] [--author-id <id>] [--previous-version-id <id>] [--tag release] [--tags a,b] [--variable ticket:string:required] [--metadata <json>] [--store .omega/prompts.json] [--json]'
    },
    {
      usage: "omega prompt list [--store .omega/prompts.json] [--prompt-id id] [--tag release] [--tags a,b] [--limit 10] [--full] [--json] [--server <url> --token-file <path> [--timeout 30]]"
    },
    {
      usage: "omega prompt get <versionId|latest> [--id <versionId>] [--prompt-id id] [--store .omega/prompts.json] [--json] [--server <url> --token-file <path> [--timeout 30]]"
    },
    {
      usage: 'omega prompt render <versionId|latest> [--id <versionId>] --prompt-id id --var ticket="..." [--store .omega/prompts.json] [--json]'
    },
    {
      usage: "omega prompt diff --from <versionId> --to <versionId> [--prompt-id id] [--store .omega/prompts.json] [--json] [--server <url> --token-file <path> [--timeout 30]]"
    },
    {
      usage: "omega prompt push [--prompt-id id] [--tag release] [--store .omega/prompts.json] [--dry-run] [--json] [--timeout 30] --server <url> --token-file <path>"
    },
    {
      usage: "omega prompt pull <promptId> [--tag release | --version <versionId>] [--store .omega/prompts.json] [--json] [--timeout 30] [--server <url> --token-file <path>]"
    }
  ]
};
