---
"@omega/core": minor
"@omega/cli": patch
---

Security: Enforce adapter-authenticated, directed peer edges for policy-protected agent mailbox sessions. Claiming an unknown session id reports that the session was not found.

Upgrade: Mailbox callers should pass the adapter-authenticated identity in the new caller options when using protected sessions; existing unprotected sessions continue to work.
