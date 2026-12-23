# omega web
<!-- page: type=reference status=ready applies-to=cli -->

Synopsis, flags and exit codes of `omega web`, the local web chat GUI. See [Full CLI help](../cli.md#omega-web) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/web-fetch-egress-gate.test.ts -->
```text
omega web [--backend echo|gateway|vertex|<vendor> [--model <id>]] [--spec <file>] [--tools all|core|none|<names>] [--port <n>] [--host <h> [--allow-remote]]
    [--tls-cert <file> --tls-key <file>] [--workspace <dir>] [--confine-shell auto|required|off] [--mind-dir <dir>] [--max-output-tokens <n>]
    [--token-file <file>]
```

## Options and usage

Accepted flags: `--backend`, `--model`, `--spec`, `--tools`, `--port`, `--host`, `--allow-remote`, `--tls-cert`, `--tls-key`, `--workspace`, `--confine-shell`, `--mind-dir`, `--max-output-tokens`, `--token-file`.

The address `omega web` prints holds a login token that works once. When the output is not a terminal the token is left out: `--token-file <file>` writes it to a file, which stays on disk when the server stops.

Run `omega web --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
