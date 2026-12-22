---
"@omega/core": patch
---

Security: a Docker sandbox now counts every policy field a class or a base object holds. `createSandbox`, a `DockerSandbox`'s file operations and its executed-verifier attempts used to drop them, so an inherited `commandDenylist`, `commandApprover` or `antiLeak` did not apply. With `dockerSocket: "host"`, inherited `deny` rules now refuse a command and an inherited `commandApprover` decides it.
