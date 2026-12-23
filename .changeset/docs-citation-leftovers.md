---
"@omega/cli": patch
---

Fixed: the docs no longer say `omega deploy status --local-docker` exits 1 when a live revision has no container (it exits 3), and the `omega auth` reference no longer says `logout --claude-token` removes a stored Anthropic OAuth token; it points at `omega auth logout --anthropic`. Source citations on the streaming, guardrail, handoff, organ, ingestion, durable-run, mailbox, chat, workflow, retrieval and exit-code pages now point at the lines they describe.
