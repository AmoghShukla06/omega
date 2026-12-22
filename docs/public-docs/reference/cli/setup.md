# omega setup
<!-- page: type=reference status=ready applies-to=cli -->

Guided first-run: detects a usable chat backend (stored credential or API-key env var) and,. See [Full CLI help](../cli.md#omega-setup) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/setup-progress.test.ts -->
```text
omega setup [--provider <vendor>] [--add] [--force]
omega setup --answers <json-or-file> --dry-run --check [--json]
omega setup --answers <json-or-file> --dry-run --check --smoke [--json]
omega setup --answers <json-or-file> --dry-run --check --smoke --live [--json]
omega setup --answers <json-or-file> --apply --check [--smoke] [--live] [--yes] [--json]
```

## Options and usage

Accepted flags:

- `--provider`, `--add`, `--force`, `--answers`, `--dry-run`, `--check`, `--json`, `--smoke`
- `--live`, `--apply`, `--yes`, `--verbose`, `--api-key`, `--key`, `--backend`, `--write`
- `--reuse`

Run `omega setup --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
