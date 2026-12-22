# omega context
<!-- page: type=reference status=ready applies-to=cli -->

[--workspace-id ws] [--rendered] [--json]. See [Full CLI help](../cli.md#omega-context) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/context-files.fs.test.ts -->
```text
omega context
  omega context capture --spec omega.agent.json --input "..." [--memory-store .omega/memory.json] [--store .omega/contexts.json] [--user-id user] [--org-id org]
      [--workspace-id ws] [--rendered] [--json]
  omega context list [--store .omega/contexts.json] [--agent-id agent] [--run-id run] [--session-id session] [--workspace-id ws] [--source runtime] [--limit 10]
      [--json]
  omega context get <contextRecordId> [--store .omega/contexts.json] [--json]
  omega context diff --from <contextRecordId> --to <contextRecordId> [--store .omega/contexts.json] [--json]
  omega context repair-compare --before <contextRecordId> --after <contextRecordId> [--max-estimated-tokens 500] [--max-omitted 0] [--require-same-session]
      [--json]
  omega context repair-optimize --before <contextRecordId> --after <contextRecordId> [--min-score-to-promote 0.9] [--json]
  omega context repair-rehearse --before <contextRecordId> --after <contextRecordId> [--reviewed-action <actionId>] [--rehearsal-evidence <ref>] [--json]
  omega context repair-apply --before <contextRecordId> --after <contextRecordId> --reviewed-action <actionId> --completed-action <actionId>
  omega context repair-policy-list [--application-store .omega/context-repair-policies.json] [--status applied] [--policy-id id] [--limit 10] [--json]
  omega context repair-policy-get <applicationId> [--application-store .omega/context-repair-policies.json] [--json]
  omega context repair-policy-promote <applicationId> [--store .omega/contexts.json] [--application-store .omega/context-repair-policies.json]
      [--policy-store .omega/context-repair-policy-records.json] [--status accepted|promoted] [--reviewer id] [--json]
  omega context repair-policy-record-list [--policy-store .omega/context-repair-policy-records.json] [--status promoted] [--policy-id id] [--limit 10] [--json]
  omega context repair-policy-record-get <policyRecordId> [--policy-store .omega/context-repair-policy-records.json] [--json]
  omega context repair-policy-rollback-rehearse --current <policyRecordId> [--rollback <policyRecordId>]
      [--policy-store .omega/context-repair-policy-records.json] [--json]
  omega context repair-policy-rollback --current <policyRecordId> [--rollback <policyRecordId>] [--execute --approved --approved-by id --approval-id id]
      [--policy-store .omega/context-repair-policy-records.json] [--json]
  omega context repair-policy-retire <policyRecordId> --actor <id> [--reason "why"] [--policy-store .omega/context-repair-policy-records.json] [--json]
  omega context repair-policy-cross-user-opt-in <policyRecordId> --actor <id> --actor-role org_admin --approved [--org-id org] [--approval-id id]
      [--reason "why"] [--revoke] [--policy-store .omega/context-repair-policy-records.json] [--json]
```

## Options and usage

Subcommands documented in `omega context --help`:

- `capture`
- `list`
- `get`
- `diff`
- `repair-compare`
- `repair-optimize`
- `repair-rehearse`
- `repair-apply`
- `repair-policy-list`
- `repair-policy-get`
- `repair-policy-promote`
- `repair-policy-record-list`
- `repair-policy-record-get`
- `repair-policy-rollback-rehearse`
- `repair-policy-rollback`
- `repair-policy-retire`
- `repair-policy-cross-user-opt-in`

Accepted flags:

- `--spec`, `--input`, `--memory-store`, `--store`, `--user-id`, `--org-id`, `--workspace-id`, `--rendered`
- `--json`, `--agent-id`, `--run-id`, `--session-id`, `--source`, `--limit`, `--from`, `--to`
- `--before`, `--after`, `--max-estimated-tokens`, `--max-omitted`, `--require-same-session`, `--min-score-to-promote`, `--reviewed-action`, `--rehearsal-evidence`
- `--completed-action`, `--actor`, `--application-store`, `--dry-run`, `--status`, `--policy-id`, `--policy-store`, `--reviewer`
- `--current`, `--rollback`, `--execute`, `--approved`, `--approved-by`, `--approval-id`, `--reason`, `--actor-role`
- `--revoke`

Run `omega context --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
