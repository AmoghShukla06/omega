---
"@omega/core": minor
"@omega/studio-protocol": minor
"@omega/studio": minor
"@omega/cli": minor
---

Added: a society run has a board you can watch and steer, in the TUI (Society Watch) and in the Studio Society screen. `createSocietyTreeControl()` returns a handle for `runSocietyTree` that pauses, resumes, stops or steers one member (named by one of its task ids) and holds or releases new admissions for the whole swarm. Each action is an `agent.control` event in the run's stream, and a control on an id that is not a task of the live run does nothing and says so. A steer reaches a member that runs on the `workerProvider` at its next model call, and a member run by a `workerExecutor` through the new `SocietyWorkerExecutorContext.takeSteers`, which the CLI and TUI tool-running members call after each tool turn; a steer the member never reads is answered `not_delivered`. `SocietyBoardModel` in `@omega/studio-protocol` folds the stream into a viewport-bounded board with needs-you ordering, approval groups of identical requests and a no-progress alarm. Studio adds `POST /studio/v1/runs/{runId}/society/members/{taskId}/control` and `POST /studio/v1/runs/{runId}/society/control`, open only to the configured society approvers, and each control writes a receipt.

Upgrade: the new `agent.control` kind joins `TraceEventKind`, `AgentInteractionEventKind` and `SocietyTreeEventKind` in `@omega/core`, and the new `society.control` action joins `StudioReceiptAction` in `@omega/studio-protocol`. Code that switches over one of these exhaustively adds a case for the new value; code that emits or compares the existing values needs no change.

<!-- api-compatible: @omega/core/framework#TraceEventKind - widened string literal union with the new agent.control kind; every existing kind is unchanged, so code that emits or compares existing kinds still compiles, and the Upgrade paragraph covers exhaustive switches -->
<!-- api-compatible: @omega/core#TraceEventKind - widened string literal union with the new agent.control kind; every existing kind is unchanged, so code that emits or compares existing kinds still compiles, and the Upgrade paragraph covers exhaustive switches -->
<!-- api-compatible: @omega/core#AgentInteractionEventKind - widened string literal union with the new agent.control kind; every existing kind is unchanged, so code that emits or compares existing kinds still compiles, and the Upgrade paragraph covers exhaustive switches -->
<!-- api-compatible: @omega/core#SocietyWorkerExecutorContext - optional field the runtime passes to an executor; existing executors ignore it -->
<!-- api-compatible: @omega/core#SocietyTreeEventKind - widened string literal union with the new agent.control kind; every existing kind is unchanged, so code that emits or compares existing kinds still compiles, and the Upgrade paragraph covers exhaustive switches -->
