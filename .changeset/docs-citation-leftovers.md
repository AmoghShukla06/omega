---
"@omega/cli": patch
---

Fixed: the docs no longer say `omega deploy status --local-docker` exits 1 when a live revision has no container (it exits 3). The `omega auth logout` reference now lists everything `logout --anthropic` (or any `--<vendor>`) removes: the `connect.json` entry, the vendor's `providers.json` accounts, its keyring entry in `auth.json` and its entry in the `connect.json` backups. It points at `logout --anthropic` as the way to remove a stored Anthropic OAuth token with those copies, and says only that `logout --claude-token` acts on that token alone and asks first. Source citations on the streaming, guardrail, handoff, organ, ingestion, durable-run, mailbox, chat, workflow, retrieval and exit-code pages now point at the lines they describe.
