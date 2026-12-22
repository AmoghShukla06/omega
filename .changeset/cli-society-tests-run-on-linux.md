---
"@omega/cli": patch
---

Fixed: CLI society tests that were skipped on Linux run again, including the checks that a node answer and shared tool code reach no loopback TCP or Unix socket where the report says the network is off. The unconfined-verifier tests now use Windows as the host with no shell confinement, because Linux confines shells through Landlock; the share-tools sandbox environment test allows the reap token that the local sandbox gives every command; and the member-copies git test accepts newer git's wording for a `.git` file that names no repository. Runtime behaviour does not change.
