# omega gateway
<!-- page: type=reference status=ready applies-to=cli -->

TELEGRAM_BOT_TOKEN required — the bot token from @BotFather. See [Full CLI help](../cli.md#omega-gateway) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/gateway-billed-cost.test.ts -->
```text
omega gateway — run Omega as a bot you DM (self-hosted, local, one session per sender).
  omega gateway --platform telegram --allow <userId> [--backend <name>]
  omega gateway <connect|approve|status|disconnect|unpair>   gateway SERVER config (hosted); the local bot does not read it
```

## Options and usage

Accepted flags: `--platform`, `--allow`, `--backend`, `--session`, `--new-session`, `--allow-all`, `--turn-timeout`.

Run `omega gateway --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
