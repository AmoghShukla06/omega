# omega capability-packs
<!-- page: type=reference status=ready applies-to=cli -->

[--source procedure-pack|memory-pack|personal-context-pack|expert-guidelines-pack|operator-skills-pack|personal-agent-pack|local-gateway-pack|local]. See [Full CLI help](../cli.md#omega-capability-packs) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/capability-packs-command.help.test.ts -->
```text
omega capability-packs
  omega capability-packs inspect <path>
      [--source procedure-pack|memory-pack|personal-context-pack|expert-guidelines-pack|operator-skills-pack|personal-agent-pack|local-gateway-pack|local]
      [--source-version git:<sha>] [--expected-fingerprint <sha256>] [--json]
  omega capability-packs check <path> --doctor|--eval --out <file> [--source-version git:<sha>] [--doctor-command "..."|--eval-command "..."] [--json]
  omega capability-packs doctor [<path>] [--json]
  omega capability-packs eval [<path>] [--json]
  omega capability-packs plan <path> [--source-version git:<sha>] [--expected-fingerprint <sha256>|--provenance-verified] [--permission-reviewed]
      [--memory-reviewed] [--doctor-report <file>] [--eval-report <file>] [--rollback-ref <ref>] [--json]
  omega capability-packs install <path> --source-version git:<sha> --expected-fingerprint <sha256>|--provenance-verified --permission-reviewed --memory-reviewed
      [--workspace .] [--store .omega/skillpacks/installations.json] [--journal .omega/skillpacks/journal.jsonl] [--json]
  omega capability-packs list [--store .omega/skillpacks/installations.json] [--status installed|rolled_back] [--json]
  omega capability-packs get <installId> [--store .omega/skillpacks/installations.json] [--json]
  omega capability-packs verify <installId> [--workspace .] [--store .omega/skillpacks/installations.json] [--journal .omega/skillpacks/journal.jsonl] [--json]
  omega capability-packs journal [--store .omega/skillpacks/installations.json] [--journal .omega/skillpacks/journal.jsonl] [--anchor] [--json]
  omega capability-packs rollback <installId> [--apply] [--workspace .] [--force] [--store .omega/skillpacks/installations.json]
      [--journal .omega/skillpacks/journal.jsonl] [--reason "..."] [--json]
```

## Options and usage

Subcommands documented in `omega capability-packs --help`:

- `inspect`
- `check`
- `doctor`
- `eval`
- `plan`
- `install`
- `list`
- `get`
- `verify`
- `journal`
- `rollback`

Accepted flags:

- `--source`, `--source-version`, `--expected-fingerprint`, `--json`, `--doctor`, `--eval`, `--out`, `--doctor-command`
- `--eval-command`, `--provenance-verified`, `--permission-reviewed`, `--memory-reviewed`, `--doctor-report`, `--eval-report`, `--rollback-ref`, `--run-doctor`
- `--run-eval`, `--apply`, `--workspace`, `--store`, `--journal`, `--status`, `--anchor`, `--force`
- `--reason`, `--doctor-passed`, `--eval-passed`

Run `omega capability-packs --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
