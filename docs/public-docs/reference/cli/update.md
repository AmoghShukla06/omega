# omega update
<!-- page: type=reference status=ready applies-to=cli -->

Run and configure `omega update` from the CLI. See [Full CLI help](../cli.md#omega-update) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/update/update-load-sites.test.ts -->
```text
omega update
  omega update [--check] [--yes]                  update this CLI in place (also: omega upgrade)
  omega update rollback                           put back the version the last update replaced
```

## Options and usage

Subcommands documented in `omega update --help`:

- `rollback`

Accepted flags: `--check`, `--yes`, `--all`.

Run `omega update --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
