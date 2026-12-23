# omega personal
<!-- page: type=reference status=ready applies-to=cli -->

Checks and stops a personal Omega process, and removes a service artifact left by hosted personal-service use. Starting one needs the hosted Future AGI product, which the open-source packages do not include. See [Full CLI help](../cli.md#omega-personal) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/personal-command-args.test.ts -->
```text
omega personal
  omega personal health [--state .omega/personal-process.json] [--id <processId>] [--stale-ms 30000] [--no-probe] [--service] [--require-service]
      [--fail-on-degraded] [--json]
  omega personal recover [--state .omega/personal-process.json] [--service] [--install-service] [--activate-service] [--apply] [--json]
  omega personal status [--state .omega/personal-process.json] [--id <processId>] [--json]
  omega personal stop [--state .omega/personal-process.json] [--id <processId>] [--reason "why"] [--json]
  omega personal service uninstall [--platform launchd|systemd|windows-task] [--name omega-personal] [--label <label>] [--service-dir <path>] [--activate] [--dry-run] [--json]
```

## Options and usage

Subcommands documented in `omega personal --help`:

- `health`
- `recover`
- `status`
- `stop`
- `service uninstall`

Accepted flags: `--state`, `--id`, `--stale-ms`, `--no-probe`, `--service`, `--require-service`, `--fail-on-degraded`, `--json`, `--install-service`, `--activate-service`, `--apply`, `--reason`, `--platform`, `--name`, `--label`, `--service-dir`, `--activate`, `--dry-run`.

Run `omega personal --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
