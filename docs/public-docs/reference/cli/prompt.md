# omega prompt
<!-- page: type=reference status=ready applies-to=cli -->

[--tags a,b] [--metadata <json>] [--json]. See [Full CLI help](../cli.md#omega-prompt) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/prompt-workflow-surface.test.ts -->
```text
omega prompt
  omega prompt from-spec --spec omega.agent.json [--store .omega/prompts.json] [--prompt-id id] [--label <label>] [--author-id <id>] [--tag release]
      [--tags a,b] [--metadata <json>] [--json]
  omega prompt version --name "Support triage" (--template "Classify {{ticket}}"|--template-file <path>) [--prompt-id id] [--role system|user|assistant]
      [--model <id>] [--label <label>] [--author-id <id>] [--previous-version-id <id>] [--tag release] [--tags a,b] [--variable ticket:string:required]
      [--metadata <json>] [--store .omega/prompts.json] [--json]
  omega prompt list [--store .omega/prompts.json] [--prompt-id id] [--tag release] [--tags a,b] [--limit 10] [--full] [--json]
      [--server <url> --token-file <path> [--timeout 30]]
  omega prompt get <versionId|latest> [--id <versionId>] [--prompt-id id] [--store .omega/prompts.json] [--json]
      [--server <url> --token-file <path> [--timeout 30]]
  omega prompt render <versionId|latest> [--id <versionId>] --prompt-id id --var ticket="..." [--store .omega/prompts.json] [--json]
  omega prompt diff --from <versionId> --to <versionId> [--prompt-id id] [--store .omega/prompts.json] [--json]
      [--server <url> --token-file <path> [--timeout 30]]
  omega prompt push [--prompt-id id] [--tag release] [--store .omega/prompts.json] [--dry-run] [--json] [--timeout 30] --server <url> --token-file <path>
  omega prompt pull <promptId> [--tag release | --version <versionId>] [--store .omega/prompts.json] [--json] [--timeout 30]
      [--server <url> --token-file <path>]
  omega prompt list|get|diff ... --server <url> --token-file <path> [--prompt-id id]
```

## Options and usage

Subcommands documented in `omega prompt --help`:

- `from-spec`
- `version`
- `list`
- `get`
- `render`
- `diff`
- `push`
- `pull`

Accepted flags:

- `--spec`, `--store`, `--prompt-id`, `--label`, `--author-id`, `--tag`, `--tags`, `--metadata`
- `--json`, `--name`, `--template`, `--template-file`, `--role`, `--model`, `--previous-version-id`, `--variable`
- `--limit`, `--full`, `--server`, `--token-file`, `--timeout`, `--id`, `--var`, `--from`
- `--to`, `--dry-run`, `--version`

Run `omega prompt --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
