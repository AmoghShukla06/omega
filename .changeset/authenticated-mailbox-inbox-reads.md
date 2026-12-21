---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: peer-policy mailbox inbox reads now require the adapter-authenticated recipient identity. Delivery listings, single-delivery reads and session snapshots no longer expose messages addressed to another participant, and the CLI accepts `--caller` for those reads.

Added: `AgentMailboxStore.getDelivery`, `listDeliveries` and `snapshot` take an optional `AgentMailboxReadOptions` argument whose `caller` names the authenticated reader.

Upgrade: nothing to change for callers; the new argument is optional. A custom `AgentMailboxStore` keeps compiling, and should pass the `caller` through when it enforces a peer policy on reads.
