# omega os
<!-- page: type=reference status=ready applies-to=cli -->

Operates a hosted Omega OS daemon over `--url`. See [Full CLI help](../cli.md#omega-os) for every flag inline.

Hosted capability: Operates the Omega OS daemon over `--url` or `OMEGA_OS_URL`. The daemon is part of the hosted Future AGI product (`omega os serve` refuses in the public CLI).

## Synopsis

<!-- verified-by: packages/cli/src/os-command-verbs.test.ts -->
```text
Omega OS — operate a hosted harness-OS daemon.
  omega os status [--url <url>] [--api-key <key>] [--json]
  omega os processes <list|inspect|events|pause|resume|stop|kill|retry> ...
  omega os promotions <list|verify|inspect|rollback> ...
  omega os connectors <list|show|tools|connect|test|disconnect|oauth|api-key> ...
  omega os channels <list|events|event|subscriptions|subscription|deliveries|schemas|replays|subscribe|rotate-secret|test|emit|redrive|disable> ...
```

## Options and usage

Subcommands documented in `omega os --help`:

- `status`
- `processes`
- `promotions`
- `connectors`
- `channels`

Accepted flags: `--url`, `--api-key`, `--json`, `--help`.

Run `omega os --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
