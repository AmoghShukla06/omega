# omega proof
<!-- page: type=reference status=ready applies-to=cli -->

Proof receipts are portable evidence envelopes for visual, command, release, and governance gates. Supported protocols include omega-builder-visual-proof/v0 and. See [Full CLI help](../cli.md#omega-proof) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/proof-command-integrity.test.ts -->
```text
omega proof
  omega proof validate <receipt.json> [--json] [--require-passed|--check] [--require-integrity]
  omega proof summary <receipt.json> [--json] [--require-passed|--check]
  omega proof save <receipt.json> [--store .omega/proof-receipts.json|.omega/proof-receipts.sqlite] [--source builder] [--tag command-brief] [--json]
  omega proof list [--store .omega/proof-receipts.json|.omega/proof-receipts.sqlite] [--surface builder-command-brief] [--passed true] [--json]
  omega proof get <recordId> [--store .omega/proof-receipts.json|.omega/proof-receipts.sqlite] [--json]
```

## Options and usage

Subcommands documented in `omega proof --help`:

- `validate`
- `summary`
- `save`
- `list`
- `get`

Accepted flags: `--json`, `--require-passed`, `--check`, `--require-integrity`, `--store`, `--source`, `--tag`, `--surface`, `--passed`.

Run `omega proof --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
