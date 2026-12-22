# omega web
<!-- page: type=reference status=ready applies-to=cli -->

[--workspace <dir>] [--confine-shell auto|required|off] [--mind-dir <dir>]. See [Full CLI help](../cli.md#omega-web) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/web-fetch-egress-gate.test.ts -->
```text
omega web [--backend echo|gateway|vertex|<vendor> [--model <id>]] [--spec <file>] [--tools all|core|none|<names>] [--port <n>] [--host <h> [--allow-remote]]
    [--workspace <dir>] [--confine-shell auto|required|off] [--mind-dir <dir>]
```

## Options and usage

Accepted flags: `--backend`, `--model`, `--spec`, `--tools`, `--port`, `--host`, `--allow-remote`, `--workspace`, `--confine-shell`, `--mind-dir`.

Run `omega web --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
