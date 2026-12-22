# omega mcp
<!-- page: type=reference status=ready applies-to=cli -->

Configure OAuth on a remote server so login can authorize it:. See [Full CLI help](../cli.md#omega-mcp) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/mcp-add.test.ts -->
```text
omega mcp — manage Model Context Protocol servers for 'omega chat'.
  omega mcp list [--scope user|project] [--json]
  omega mcp add <name> <command> [args…] [--env KEY=VAL]… [--trusted] [--scope …] [-- <args…>]
  omega mcp add <name> --url <https://…> [--transport http|sse|auto] [--auth-token-env ENV] [--header K=V]… [--scope …]
  omega mcp add-json <name> '{"command":"…","args":[…]}' [--scope …]
  omega mcp get <name> [--scope …] [--json]
  omega mcp enable <name> [--scope …]
  omega mcp disable <name> [--scope …]   (config kept; chat skips it until enabled)
  omega mcp test <name> [--scope …] [--json]   (live probe: transport/auth/latency/tool count)
  omega mcp login <name> [--paste] [--scope …] [--json]   (OAuth 2.1: PKCE loopback, or --paste for headless)
  omega mcp logout <name> [--scope …] [--json]   (revoke the stored token; keeps the receipt trail)
  omega mcp remove <name> [--scope …] [--json]
  omega mcp serve --spec <file> [--http [--port <n>]] [--backend <vendor>]   (serve an agent to MCP clients; see 'omega mcp serve --help')
  omega mcp add <name> --url <https://…> --oauth-authorize <URL> --oauth-token <URL> --oauth-client-id <ID> [--oauth-scope <s>]…
```

## Options and usage

Subcommands documented in `omega mcp --help`:

- `list`
- `add`
- `add-json`
- `get`
- `enable`
- `disable`
- `test`
- `login`
- `logout`
- `remove`
- `serve`

Accepted flags:

- `--scope`, `--json`, `--env`, `--trusted`, `--url`, `--transport`, `--auth-token-env`, `--header`
- `--paste`, `--spec`, `--http`, `--port`, `--backend`, `--help`, `--oauth-authorize`, `--oauth-token`
- `--oauth-client-id`, `--oauth-scope`, `--mcp`, `--no-mcp`

Run `omega mcp --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
