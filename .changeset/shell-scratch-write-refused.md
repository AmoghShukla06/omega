---
"@omega/core": patch
---

Fixed: when a step of a shell command could not write to `/tmp`, `/var/tmp` or the macOS shared temp directory, the `shell` and `terminal_exec` results now say so, even when a later step made the command line exit 0. Agents in a confined shell used to see `exitCode: 0` after `cmd > /tmp/build.log; tail /tmp/build.log` and miss that the build never ran, then retry blindly or make scratch folders inside the repository. The result now carries a `scratchWriteRefused` notice (also shown in chat's plain-text tool results) that tells the agent to put scratch files and logs under `$TMPDIR`, the shell's own temp directory. The exit code and output are unchanged.
