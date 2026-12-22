# omega workers
<!-- page: type=reference status=ready applies-to=cli -->

Plans and applies recovery for delegated workers that stopped mid-task. See [Full CLI help](../cli.md#omega-workers) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/workers-recovery-command.test.ts -->
```text
  omega workers recovery-plan (--sessions .omega/delegated-work.json | --plan plan.json) [--at <iso>|--now <iso>] [--stale-after-ms N] [--plan-id id]
      [--mailbox-store .omega/agent-mailboxes.json] [--session-store .omega/worker-recovery-sessions.json] [--out plan.json] [--check] [--json]
  omega workers apply-recovery (--plan plan.json | --sessions .omega/delegated-work.json) --mailbox-store .omega/agent-mailboxes.json --session-store
      [--json]
  omega workers recovery-plan --server http://127.0.0.1:8787 [--session-id mailbox-session] [--limit 100] [--at <iso>|--now <iso>] [--stale-after-ms N]
      [--plan-id id] [--out plan.json] [--check] [--json]
  omega workers apply-recovery --server http://127.0.0.1:8787 --plan plan.json [--out execution.json] [--save-record --record-id id] [--json]
```

## Options and usage

Subcommands documented in `omega workers --help`:

- `recovery-plan`
- `apply-recovery`

Accepted flags:

- `--sessions`, `--plan`, `--at`, `--now`, `--stale-after-ms`, `--plan-id`, `--mailbox-store`, `--session-store`
- `--out`, `--check`, `--json`, `--save-record`, `--record-store`, `--server`, `--session-id`, `--limit`
- `--record-id`

Run `omega workers --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
