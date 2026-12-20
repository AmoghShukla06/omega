---
"@omega/core": minor
"@omega/studio-protocol": minor
"@omega/studio": minor
"@omega/cli": minor
---

Added: a society run has a board you can watch and steer, in the TUI (Society Watch) and in the Studio Society screen. `createSocietyTreeControl()` returns a handle for `runSocietyTree` that pauses, resumes, stops or steers one member (named by one of its task ids) and holds or releases new admissions for the whole swarm. Each action is an `agent.control` event in the run's stream, and a control on an id that is not a task of the live run does nothing and says so. `SocietyBoardModel` in `@omega/studio-protocol` folds the stream into a viewport-bounded board with needs-you ordering, approval groups of identical requests and a no-progress alarm. Studio adds `POST /studio/v1/runs/{runId}/society/members/{taskId}/control` and `POST /studio/v1/runs/{runId}/society/control`, open only to the configured society approvers, and each control writes a receipt.
