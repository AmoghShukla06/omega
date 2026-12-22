---
"@omega/agent-server": minor
"@omega/cli": minor
---

Added: `omega worker --swarm <hub> --join-token <swarm token> --slots N --labels k=v` joins a swarm hub outbound-only and runs up to N society members at once, through the harness runtime or, with `--code-worker`, Claude Code in the worker's own directory. It heartbeats each lease, sends each member's progress (status, a last line of at most 200 characters, tool name and token counts) at most once a second, uploads the member's transcript when it completes, and aborts a member when its lease is lost or the hub refuses the token (401). Without `--watch` it drains the members already queued; with `--watch` it long-polls for more. SIGINT or SIGTERM hands running members back for an immediate retry, and a worker that dies lets its leases expire, so another worker runs those members again. The `/swarm/v1` hub gains `POST /swarm/v1/progress` and `POST /swarm/v1/artifacts` for the worker holding a lease, and re-leases a member whose lease expired even when no other work is queued. `@omega/agent-server` exports `createSwarmHub` and `startLoopbackSwarmHub`, an embedded `/swarm/v1` hub on 127.0.0.1 for local swarm runs.
