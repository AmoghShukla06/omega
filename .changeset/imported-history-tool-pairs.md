---
"@omega/core": patch
---

Fixed: a run that continues imported history, or resumes a pending tool turn, no longer fails at the provider because a tool call or tool result in that history lost its partner. The model request leaves out a tool result with no earlier call, and answers a tool call with no result with a note that none was recorded and the call may or may not have run. The run's own transcript and `RunOutput.messages` keep the history as you passed it.
