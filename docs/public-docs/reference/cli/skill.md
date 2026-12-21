# omega skill
<!-- page: type=reference status=ready applies-to=cli -->

Lists every skill this install can see: skills carried by installed capability packs,. See [Full CLI help](../cli.md#omega-skill) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/skill-files-chat.e2e.test.ts -->
```text
omega skill <list|verify>
omega skill list [--capability-pack-store <path>] [--learning-skill-store <path>] [--json]
omega skill verify <artifact.json> [--public-key <publisher.pem>] [--no-require-signature] [--allow-unverified] [--json]
  omega skill verify my-skill.artifact.json
```

## Options and usage

Subcommands documented in `omega skill --help`:

- `list`
- `verify`

Accepted flags: `--capability-pack-store`, `--learning-skill-store`, `--json`, `--public-key`, `--no-require-signature`, `--allow-unverified`.

Run `omega skill --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
