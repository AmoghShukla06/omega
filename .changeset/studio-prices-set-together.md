---
"@omega/studio": patch
---

Fixed: when two `omega dev` processes on the same project set or remove a price at the same moment, both changes are now kept. Before, the later one could write its older copy of `.omega/studio/prices.json` over the other's price. A change now holds `prices.json.lock` while it reads and writes the file, and removes it afterwards. If another process holds the lock for more than 10 seconds, the request answers 503 `storage_unavailable` and changes nothing. A price that is not valid, and removing a price you never set, are still answered at once.
