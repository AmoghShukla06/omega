---
"@omega/core": patch
---

Fixed: a tool call that Omega refuses before running it (an unknown tool name, a misnamed or missing argument, or a tool outside the agent's tool list) now records its error on the `tool.finished` event. The model already read that error, but traces, `--events` streams and exported ATIF trajectories showed the call as a failure with an empty observation.
