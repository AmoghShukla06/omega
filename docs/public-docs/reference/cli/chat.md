# omega chat
<!-- page: type=reference status=ready applies-to=cli -->

Synopsis, subcommands, flags, examples and exit codes of `omega chat`.


## Synopsis

<!-- verified-by: packages/cli/src/chat/help-text.test.ts -->
```text
omega chat [--backend <backend>] [--model <model>] [--session <id> | --continue [title]]
           [--workspace <dir>] [--project <id>] [--memory-store <path>] [--session-store <path>]
           [--no-learning | --learning on|off] [--json] [--tui | --no-tui | --classic] [--fullscreen]
omega chat [options] "<prompt>"   run one turn and exit; with --json, print its JSON record
  omega chat                     open the TUI in this directory
```

See [Full CLI help](../cli.md#omega-chat) for the full help screen.

## Machine-readable results

`omega chat --json` writes one final record per turn using the versioned `omega-headless-result/v1` envelope. The record keeps the answer, tool calls and results, changed workspace-relative files, model usage, cost, status, error (when present), and the turn exit code together:

```json
{
  "protocol": "omega-headless-result/v1",
  "scope": "turn",
  "status": "completed",
  "exitCode": 0,
  "turn": 1,
  "input": "summarize the change",
  "content": "...",
  "toolCalls": [],
  "toolResults": [],
  "changedFiles": [],
  "usage": { "inputTokens": 120, "outputTokens": 30 },
  "costUsd": 0.0012
}
```

With `--events`, the terminal `run.finished` event carries the same envelope under its `result` field. `status` is `completed`, `failed`, or `interrupted`; `exitCode` is `0` for completion, `1` for a failed run, and a signal-driven command uses the process signal exit code.

## Local networking and TrajectDB auto-detection

When no explicit TrajectDB URL is configured, `omega chat` performs a short loopback health probe against `http://127.0.0.1:8090/health` to auto-detect a local TrajectDB instance.

To disable this loopback probe, set `OMEGA_TRAJECTDB_AUTODETECT=0` (or `OMEGA_OFFLINE=1`), or configure `trajectdb.autoDetect: false`.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Runtime, execution, or verification failure. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
