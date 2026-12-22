---
"@omega/cli": patch
---

Fixed: two `omega chat` windows on one session no longer erase each other's turns. Each save adds what that window changed to the rows already saved, so a new turn, a rewind or a `/compact` in one window keeps the other window's turns, and every question stays beside its answer. Opening a session that another running chat has open now says so, and a window says once when its session gets turns from elsewhere, with `/resume <id>` to load them and `/fork <name>` to continue on its own.
