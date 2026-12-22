# omega account
<!-- page: type=reference status=ready applies-to=cli -->

Signs a person in to a hosted Omega deployment and runs agents there. See [Full CLI help](../cli.md#omega-account) for every flag inline.

Hosted capability: Signs in to, and runs against, a hosted Omega server.

## Synopsis

<!-- verified-by: packages/cli/src/account-command.server-url.test.ts -->
```text
omega account — sign in to an Omega deployment as a person.
  omega account login [--server URL] [--email you@example.com] [--code 123456]
  omega account login --password [--email you@example.com]
  omega account status     what your session is attached to (re-read from the server)
  omega account whoami     one line: who you are and which org layer you are on
  omega account models     your org's model roster and published rates
  omega account run "..."   run a turn ON THE SERVER: your org's memory, models and ledger
  omega account watch ID   pick a run already in flight back up
  omega account usage      this period's spend on the ledger you bill to, by model
  omega account org members [list]
  omega account org members invite EMAIL [--role owner|admin|member]
  omega account org members role ACCOUNT_ID ROLE --yes
  omega account org members remove ACCOUNT_ID --yes
  omega account logout     forget the stored session; environment sessions remain active
```

## Options and usage

Subcommands documented in `omega account --help`:

- `login`
- `status`
- `whoami`
- `models`
- `run`
- `watch`
- `usage`
- `org` (`org members [list|invite|role|remove]`)
- `logout`

Accepted flags: `--server`, `--email`, `--code`, `--password`, `--role`, `--yes`.

Run `omega account --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
