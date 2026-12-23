---
"@omega/core": minor
---

Added: a Docker sandbox can join a named Docker network with `dockerNetwork`, for example to reach a database container, and can use the host's Docker engine with `dockerSocket: "host"`. With the socket, every command needs an approval, and is refused when nothing can approve it. A multi-file edit (`multiFilePatch: true`) that fails part way now puts back the files it had already written.

Upgrade: nothing to change. Both sandbox fields are optional and off by default. Code that reads the result of a failed multi-file edit now gets `rolledBack`, with `committed` empty when every file was put back.
