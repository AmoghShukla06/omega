# omega runtime-session
<!-- page: type=reference status=ready applies-to=cli -->

Reads runtime sessions from a hosted Omega server. See [Full CLI help](../cli.md#omega-runtime-session) for every flag inline.

Hosted capability: Every subcommand reads runtime sessions from an Omega server through `--server`. That server is part of the hosted Future AGI product.

## Synopsis

<!-- verified-by: packages/cli/src/runtime-session-command.test.ts -->
```text
  omega runtime-session list --server http://127.0.0.1:8787 [--full] [--session-id id] [--status status] [--json]
  omega runtime-session get <sessionId|recordId> --server http://127.0.0.1:8787 [--json]
  omega runtime-session communication-eval <sessionId|recordId> --server http://127.0.0.1:8787
      [--communication-profile-file profile.json|--communication-policy latest] [--adapt] [--check] [--proof-record-id id] [--proof-source cli]
      [--proof-tag tag] [--proof-out proof.json] [--workflow-eval-out workflow.eval.json] [--no-save-proof] [--json]
  omega runtime-session orchestration-plan <sessionId|recordId> --server http://127.0.0.1:8787 [--objective "..."] [--work-items-file work-items.json]
      [--out response.json] [--plan-out plan.json] [--json]
  omega runtime-session orchestration-receipt <sessionId|recordId> --server http://127.0.0.1:8787 [--plan-file plan.json] [--progress-file progress.json]
      [--out response.json] [--receipt-out receipt.json] [--check] [--json]
```

## Options and usage

Subcommands documented in `omega runtime-session --help`:

- `list`
- `get`
- `communication-eval`
- `orchestration-plan`
- `orchestration-receipt`

Accepted flags:

- `--server`, `--full`, `--session-id`, `--status`, `--json`, `--communication-profile-file`, `--communication-policy`, `--adapt`
- `--check`, `--proof-record-id`, `--proof-source`, `--proof-tag`, `--proof-out`, `--workflow-eval-out`, `--no-save-proof`, `--objective`
- `--work-items-file`, `--out`, `--plan-out`, `--plan-file`, `--progress-file`, `--receipt-out`

Run `omega runtime-session --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
