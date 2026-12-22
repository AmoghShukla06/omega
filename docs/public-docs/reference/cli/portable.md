# omega portable
<!-- page: type=reference status=ready applies-to=cli -->

Replays recorded runs across transports to check that they produce the same receipts. See [Full CLI help](../cli.md#omega-portable) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/portable-command.help.test.ts -->
```text
omega portable
  omega portable replay --spec portable-replay.json [--server http://127.0.0.1:8787] [--out .omega/portable-replay.json]
      [--runtime-invocation-store .omega/runtime-adapters.json] [--require-cross-family|--allow-single-family]
      [--require-proof-receipt-equality|--skip-proof-receipt-equality] [--check] [--json]
```

## Options and usage

Subcommands documented in `omega portable --help`:

- `replay`

Accepted flags: `--spec`, `--server`, `--out`, `--runtime-invocation-store`, `--require-cross-family`, `--allow-single-family`, `--require-proof-receipt-equality`, `--skip-proof-receipt-equality`, `--check`, `--json`.

Run `omega portable --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
