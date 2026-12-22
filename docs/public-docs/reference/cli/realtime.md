# omega realtime
<!-- page: type=reference status=ready applies-to=cli -->

Drives realtime voice and media sessions on a hosted realtime server. See [Full CLI help](../cli.md#omega-realtime) for every flag inline.

Hosted capability: Every subcommand talks to a realtime session server through `--server`. That server is part of the hosted Future AGI product.

## Synopsis

<!-- verified-by: packages/cli/src/chat/realtime-panel.test.ts -->
```text
  omega realtime list --server <url> [--json]
  omega realtime get <sessionId> --server <url> [--json]
  omega realtime events <sessionId> --server <url> [--json]
  omega realtime start --server <url> [--agent-id id|--agent omega.agent.json] [--session-id id] [--transport realtime-room|browser-webrtc] [--json]
  omega realtime input <sessionId> --server <url> --text "hello" [--source transport] [--json]
  omega realtime turn <sessionId> --server <url> [--metadata-json '{}'] [--json]
  omega realtime signal <sessionId> --server <url> --kind audio_level --audio-level 0.8 [--json]
  omega realtime media-frame-speech-input <sessionId> --server <url> --frames-file frames.json [--append-frames] [--base64] [--stream] [--json]
  omega realtime stats <sessionId> --server <url> --latency-ms 42 --packet-loss 0.01 [--provider omega-room] [--json]
  omega realtime replay <sessionId> --server <url> [--json]
  omega realtime interrupt <sessionId> --server <url> --reason "operator" [--json]
  omega realtime close <sessionId> --server <url> [--reason done] [--json]
```

## Options and usage

Subcommands documented in `omega realtime --help`:

- `list`
- `get`
- `events`
- `start`
- `input`
- `turn`
- `signal`
- `media-frame-speech-input`
- `stats`
- `replay`
- `interrupt`
- `close`

Accepted flags:

- `--server`, `--json`, `--agent-id`, `--agent`, `--session-id`, `--transport`, `--text`, `--source`
- `--metadata-json`, `--kind`, `--audio-level`, `--frames-file`, `--append-frames`, `--base64`, `--stream`, `--latency-ms`
- `--packet-loss`, `--provider`, `--reason`

Run `omega realtime --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
