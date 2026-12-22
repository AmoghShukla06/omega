---
"@omega/core": minor
"@omega/cli": minor
---

Added: a society's members can be sent to a swarm hub instead of running in the launching process. `createSwarmDispatchExecutor(hubClient)` is a `workerExecutor` that enqueues each subtask as a `society.subtask` item keyed `${swarmId}/${nodeId}/${subtaskId}` and labelled with the role it needs, then waits for the member's result on the hub's result stream. A repeat of a key is not a second effect, and a fix round, peer-review round or debate round gets a key of its own. When the caller of a subtask aborts, its item is cancelled on the hub, and stopping the whole tree stops the swarm. While a subtask runs, the hub client can hand a remote member's `ask_member` or `delegate_to_member` call back to the society. `createSwarmHubDispatchClient(hub)` adapts a `/swarm/v1` hub object to the executor. These societies use a separate `remote` width profile: 256 subtasks in flight by default (`OMEGA_REMOTE_SOCIETY_FAN_OUT_CONCURRENCY`), at most 10,000. Work above the width waits for a free slot instead of failing.

`omega society run --swarm` takes this path on the fixed and tree routes and accepts `--max-agents` up to 10000. It needs a configured swarm hub and is refused without one. Without `--swarm` every limit is unchanged: 4 members at once by default, at most 32 in one process, and `--max-agents` up to 5 on fixed and tree and up to 32 on elastic.
