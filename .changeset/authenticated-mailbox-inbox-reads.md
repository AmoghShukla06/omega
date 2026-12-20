---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: peer-policy mailbox inbox reads now require the adapter-authenticated recipient identity. Delivery listings, single-delivery reads and session snapshots no longer expose messages addressed to another participant, and the CLI accepts `--caller` for those reads.
