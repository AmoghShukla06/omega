# omega schema
<!-- page: type=reference status=ready applies-to=cli -->

With your OpenAPI document, sdk-codegen generates client code for your API in TypeScript, Python or Go; this is not an Omega SDK for Python. See [Full CLI help](../cli.md#omega-schema) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/schema-command.test.ts -->
```text
omega schema
  omega schema agent-spec [--out schemas/agent-spec.schema.json]
  omega schema agent-interaction-protocol [--out schemas/agent-interaction-protocol.schema.json]
  omega schema proof-receipt [--out schemas/proof-receipt.schema.json]
  omega schema runtime-adapter [--out schemas/runtime-adapter.schema.json]
  omega schema artifacts [--json]
  omega schema migration-plan --kind agent_spec [--artifact file.json] [--source-version 2026-01-01] [--approved-gates gate-a,gate-b] [--check] [--json]
  omega schema stamp --kind agent_spec --artifact file.json [--version 2026-05-25] [--out stamped.json]
  omega schema bindings [--language typescript] [--out-dir sdks/generated] [--json]
  omega schema sdk-codegen [--language typescript --language go] [--openapi openapi.json] [--out-dir sdks/generated] [--json]
  omega schema sdk-conformance-report --generated-dir sdks/generated --results typescript.results.json --results go.results.json [--quickstart-results <file>]
      [--result <language:status:count:ref>] [--check] [--json]
```

## Options and usage

Subcommands documented in `omega schema --help`:

- `agent-spec`
- `agent-interaction-protocol`
- `proof-receipt`
- `runtime-adapter`
- `artifacts`
- `migration-plan`
- `stamp`
- `bindings`
- `sdk-codegen`
- `sdk-conformance-report`

Accepted flags:

- `--out`, `--json`, `--kind`, `--artifact`, `--source-version`, `--approved-gates`, `--check`, `--version`
- `--language`, `--out-dir`, `--openapi`, `--generated-dir`, `--results`, `--quickstart-results`, `--result`, `--quickstart-result`

Run `omega schema --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
