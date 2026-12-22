---
"@omega/core": minor
"@omega/agent-server": minor
"@omega/sandbox-hosted-provider": minor
"@omega/cli": minor
---

Added: a swarm's worker pools now follow its queue. A swarm spec lists `pools: [{ id, driver, min, max, slots, labels, template }]`, and `omega swarm pools <spec.json> --swarm <hub-url> --swarm-id <id>` reads the hub's new `GET /swarm/v1/swarms/{id}/demand` route, places each group of items on the first pool whose labels carry every label the items require, and drives each pool to `clamp(ceil((queued + leased) / slots), min, max)`, removing the newest workers first as the queue drains. A `command:<script>` pool starts workers through an operator script that speaks the machine provisioner protocol, with the swarm bearer passed only by env name; a `docker` pool runs a local container; a `byo` pool starts nothing and prints one `omega worker --swarm` line to run on any machine. `e2b`, `daytona`, `modal` and `omega` pools resolve through the remote sandbox registry, which the CLI now fills with all four hosted providers, but refuse to start workers until hosted workers can join with single-use tokens. `swarmWorkerEgressAllowlist()` gives a hosted worker's default egress: the hub host plus configured mirrors, with the metadata guard on. The hub now leases an item only to a worker whose labels include every label the item requires. The pool API is `parseSwarmPools`, `createSwarmWorkerPool`, `createSwarmPoolReconciler`, `resolveSwarmPoolDriver` and `placeSwarmDemand` in `@omega/core`.
