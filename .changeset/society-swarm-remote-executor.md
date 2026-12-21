---
"@omega/core": minor
"@omega/cli": minor
---

Added: society members can run on a swarm hub's workers instead of in the launching process. `createSwarmDispatchExecutor(hubClient)` is a `workerExecutor` that sends each subtask to the hub as a `society.subtask` item keyed `${swarmId}/${nodeId}/${subtaskId}`, labelled with the role it needs, waits for the member's result on the hub's result stream, and answers the remote member's `ask_member` and `delegate_to_member` calls with the society's own. A repeat of a key is not a second effect, and a fix round, peer-review round or debate round gets a key of its own. `createSwarmHubDispatchClient(hub)` connects it to a `/swarm/v1` hub. These societies use a separate `remote` width profile: 256 members in flight by default (`OMEGA_REMOTE_SOCIETY_FAN_OUT_CONCURRENCY`), at most 10,000, and work above the width waits for a free slot instead of failing. `omega society run --swarm` uses it on the fixed and tree routes and accepts `--max-agents` up to 10000. Without `--swarm` every limit is unchanged: 4 members at once by default, at most 32 in one process, and `--max-agents` 5 on fixed and tree and 32 on elastic.
