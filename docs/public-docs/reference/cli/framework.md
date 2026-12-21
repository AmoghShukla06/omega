# omega framework
<!-- page: type=reference status=ready applies-to=cli -->

Validate a portable framework bundle manifest, fingerprints, specs, workflows, evals, and CLI optimization-plan references. See [Full CLI help](../cli.md#omega-framework) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/framework-status-tool.test.ts -->
```text
omega framework
  omega framework check <omega.framework.json> [--json]
  omega framework bundle --spec omega.agent.json [--workflow omega.workflow.json] [--out-dir .omega/framework/app] [--id <id>] [--name <name>]
      [--description <text>] [--version <semver>] [--case-id <id>] [--case-input <text>] [--expected-output-contains <text>] [--team-protocol <name>] [--json]
  omega framework commands <omega.framework.json> [--json|--script]
  omega framework status <omega.framework.json> [--json] [--require-complete] [--require-integrity]
```

## Options and usage

Subcommands documented in `omega framework --help`:

- `check`
- `bundle`
- `commands`
- `status`

Accepted flags:

- `--json`, `--spec`, `--workflow`, `--out-dir`, `--id`, `--name`, `--description`, `--version`
- `--case-id`, `--case-input`, `--expected-output-contains`, `--team-protocol`, `--script`, `--require-complete`, `--require-integrity`

Run `omega framework --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
