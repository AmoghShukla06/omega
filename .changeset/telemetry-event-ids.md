---
"@omega/cli": patch
---

Fixed: usage events that Omega sends again after a slow or lost reply can now be recognised as repeats, so PostHog can drop them instead of counting them again. Each event carries a random id that stays the same on every resend. The id is made for that one event and says nothing about you or your machine. Two events of the same kind recorded in the same millisecond are also both kept now; the second one was dropped if the first was already in the offline queue.
