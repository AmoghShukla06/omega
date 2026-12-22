# omega plugins
<!-- page: type=reference status=ready applies-to=cli -->

A plugin contributes tools by declaring an MCP server. That server runs as a SEPARATE process. See [Full CLI help](../cli.md#omega-plugins) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/plugin-command.test.ts -->
```text
omega plugins — install and manage third-party extensions
  omega plugins list [--json]                                  installed plugins and whether each can run right now
  omega plugins check [--json]             check every installed plugin against this Omega and its plugin API
  omega plugins search <words> [--registry url] [--json]       find reviewed community plugins
  omega plugins add <dir|hub:publisher/name> [--registry url] [--yes] [--json]  install a local or reviewed plugin
  omega plugins inspect <id> [--json]                          the exact servers, tools-prefix, config and unsupported claims
  omega plugins verify [<id>] [--json] [--repin]  re-digest the plugin on disk and report drift;
  omega plugins enable|disable <id>         toggle without uninstalling
  omega plugins remove <id>                 uninstall
```

## Options and usage

Subcommands documented in `omega plugins --help`:

- `list`
- `check`
- `search`
- `add` (local directory or reviewed `hub:<publisher>/<name>` reference)
- `inspect`
- `verify`
- `enable`
- `disable`
- `remove`

Accepted flags: `--json`, `--yes`, `--registry`, `--repin`.

Run `omega plugins --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
