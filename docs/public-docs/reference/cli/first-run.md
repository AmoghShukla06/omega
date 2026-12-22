# omega first-run
<!-- page: type=reference status=ready applies-to=cli -->

Tracks an agent project's launch checklist: config, key, test run, eval and release. See [Full CLI help](../cli.md#omega-first-run) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/first-run-checks.test.ts -->
```text
omega first-run — track an agent project's launch checklist (config, key, test run, eval, release).
  omega first-run status [--dir .] [--evidence .omega/first-run-evidence.json] [--json] [--require-complete]
  omega first-run evidence [--dir .] [--secret OMEGA_MODEL_API_KEY] [--workflow-run run_or_trace_id|file] [--eval-result result_file]
      [--simulation-result result_file] [--release release_id|file] [--json]
      omega simulate keep no result store, so save their --json output to a file and pass its path.
  omega first-run check [--dir .] [--json]
```

## Options and usage

Subcommands documented in `omega first-run --help`:

- `status`
- `evidence`
- `check`

Accepted flags: `--dir`, `--evidence`, `--json`, `--require-complete`, `--secret`, `--workflow-run`, `--eval-result`, `--simulation-result`, `--release`.

Run `omega first-run --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
