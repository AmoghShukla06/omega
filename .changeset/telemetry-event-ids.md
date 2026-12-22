---
"@omega/cli": patch
---

Fixed: usage events that Omega sends again after a slow or lost reply are no longer counted more than once. Each event now carries a random id that stays the same on every resend. The id is made for that one event and says nothing about you or your machine. Two events of the same kind recorded in the same millisecond are also both kept now; the second one used to be dropped.
