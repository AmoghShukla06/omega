---
"@omega/cli": patch
---

Fixed: CLI society tests that were skipped on Linux run again. The unconfined-verifier tests now stand in for a host with no shell confinement with Windows, because Linux confines shells through Landlock; the share-tools sandbox environment test allows the reap token that the local sandbox gives every command; and the member-copies git test accepts newer git's wording for a `.git` file that names no repository. Runtime behaviour does not change.
