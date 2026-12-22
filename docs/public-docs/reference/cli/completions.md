# omega completions
<!-- page: type=reference status=ready applies-to=cli -->

Example: omega completions zsh > "${fpath[1]}/_omega". See [Full CLI help](../cli.md#omega-completions) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/completions-command.test.ts -->
```text
omega completions <bash|zsh|fish>   print a completion script for your shell
omega completions install [shell]   how to load it (all shells, or one)
```

## Options and usage

Subcommands documented in `omega completions --help`:

- `install`

Run `omega completions --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
