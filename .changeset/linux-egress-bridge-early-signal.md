---
"@omega/core": patch
---
Fixed: on Linux with `network: "egress"`, a SIGTERM, SIGINT or SIGHUP that arrives after the sandbox's network bridge has started and before the command has is no longer lost, and the exit status is `128 + n`. One that arrives earlier, while the sandbox is being set up, still is: the command can start, and is ended after the grace period.
