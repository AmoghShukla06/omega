# omega attribute
<!-- page: type=reference status=ready applies-to=cli -->

Ranks the likely causes of a recorded run's outcome, with a rollback reference for each. See [Full CLI help](../cli.md#omega-attribute) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/attribute-command.test.ts -->
```text
omega attribute --trace <run-output.json> [--rollback <causeId>] [--json]
  omega attribute --trace run-output.json
  omega attribute --trace run-output.json --rollback ca-memory_block-abcd1234 --json
```

## Options and usage

Accepted flags: `--trace`, `--rollback`, `--json`, `--trace-out`.

Run `omega attribute --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage or input error (for example, missing `--trace` or an invalid artifact). |
