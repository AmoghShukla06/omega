# omega agent-mailbox
<!-- page: type=reference status=ready applies-to=cli -->

The message store that delegated workers and their supervisor use to exchange tasks. See [Full CLI help](../cli.md#omega-agent-mailbox) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/agent-mailbox-command-flows.test.ts -->
```text
omega agent-mailbox
  omega agent-mailbox open --objective "..." [--participant main:agent:main --participant worker:agent:worker] [--worker agent:worker] [--max-pending 10]
      [--allowed-intent delegation ...] [--claim-lease-ms 300000] [--max-attempts 3] [--require-ack|--no-require-ack] [--policy-metadata-json '{...}']
      [--store .omega/agent-mailboxes.json] [--json]
  omega agent-mailbox list [--store .omega/agent-mailboxes.json] [--status open] [--participant-id agent:worker] [--json]
  omega agent-mailbox get <sessionId> [--store .omega/agent-mailboxes.json] [--json]
  omega agent-mailbox send <sessionId> --from agent:main --to agent:worker --intent delegation --content "..." [--caller agent:main]
      [--thread-id work-1] [--store .omega/agent-mailboxes.json] [--json]
  omega agent-mailbox deliveries [--session-id id] [--to agent:worker] [--status queued] [--available] [--store .omega/agent-mailboxes.json] [--json]
  omega agent-mailbox delivery <deliveryId> [--store .omega/agent-mailboxes.json] [--json]
  omega agent-mailbox claim <sessionId> --to agent:worker [--claimer agent:worker] [--caller agent:worker] [--lease-ms 300000]
      [--store .omega/agent-mailboxes.json] [--json]
  omega agent-mailbox ack <deliveryId> --by agent:worker [--caller agent:worker] [--status handled|blocked|failed] [--summary "..."]
      [--evidence-ref ref] [--takeover-reason "..."] [--store .omega/agent-mailboxes.json] [--json]
  omega agent-mailbox close <sessionId> [--status closed|archived|paused|open] [--store .omega/agent-mailboxes.json] [--json]
```

## Options and usage

Subcommands documented in `omega agent-mailbox --help`:

- `open`
- `list`
- `get`
- `send`
- `deliveries`
- `delivery`
- `claim`
- `ack`
- `close`

Accepted flags:

- `--objective`, `--participant`, `--worker`, `--max-pending`, `--allowed-intent`, `--claim-lease-ms`, `--max-attempts`, `--require-ack`
- `--no-require-ack`, `--policy-metadata-json`, `--store`, `--json`, `--lease-ms`, `--status`, `--participant-id`, `--from`
- `--to`, `--intent`, `--content`, `--thread-id`, `--session-id`, `--available`, `--claimer`, `--by`
- `--summary`, `--evidence-ref`, `--takeover-reason`

Run `omega agent-mailbox --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
