---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when a ChatGPT/Codex connection drops partway through a reply, the error again names the transport failure and its cause code instead of a generic interrupted-stream error. A transport error that already says whether it may be sent again keeps its own type, and the request is still never sent twice. Shell completions now offer `omega project`, and `omega code-worker` names `--caller`, `--caller-kind` and `--peer-edge` when it refuses them.
