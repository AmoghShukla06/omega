---
"@omega/agent-server": minor
"@omega/core": minor
---

Added: the `/swarm/v1` hub serves the swarm's board, its controls and agent mailboxes. `GET /swarm/v1/swarms/{id}/events` streams the swarm's `SocietyTreeStreamEvent`s as server-sent events that resume from `Last-Event-ID`; the summary view coalesces each member's progress and sends a slow viewer a fresh snapshot instead of disconnecting it. `GET /swarm/v1/swarms/{id}/members` pages the members with filters. Each member is one row named `node/subtask`, and a worker's progress shows on its row at most twice a second. Operators pause, resume, stop, steer, retry or reassign a member or a squad, and hold or release the whole swarm, through `POST /swarm/v1/swarms/{id}/...`. Each control is an `agent.control` event on the same board and a hash-chained receipt that keeps only a steer note's length and digest; `createSwarmHubControl` in `@omega/core` calls these routes. The `/agent-mailboxes` routes the CLI already calls are served by the hub, which stamps each message's sender, and `@omega/core` adds `createAgentMailboxPostgresStore`.
