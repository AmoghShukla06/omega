# omega plugins
<!-- page: type=reference status=ready applies-to=cli -->

A plugin contributes tools by declaring an MCP server. That server runs as a SEPARATE process. See [Full CLI help](../cli.md#omega-plugins) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/plugin-command.test.ts -->
```text
omega plugins — install and manage third-party extensions
  omega plugins list [--json]               installed plugins and whether each can run right now
  omega plugins check [--json]             check every installed plugin against this Omega and its plugin API
  omega plugins add <dir> [--yes] [--json]  install from a directory containing omega.plugin.json
  omega plugins inspect <id> [--json]       the exact servers, tools-prefix, config and unsupported claims
  omega plugins verify [<id>] [--json] [--repin]  re-digest the plugin on disk and report drift;
  omega plugins enable|disable <id>         toggle without uninstalling
  omega plugins remove <id>                 uninstall
```

## Options and usage

Subcommands documented in `omega plugins --help`:

- `list`
- `check`
- `add`
- `inspect`
- `verify`
- `enable`
- `disable`
- `remove`

Accepted flags: `--json`, `--yes`, `--repin`.

Run `omega plugins --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
