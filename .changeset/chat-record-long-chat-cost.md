---
"@omega/cli": patch
---

Fixed: saving a turn in a long `omega chat` no longer scans the whole chat for secrets again. A save scans the new text and reuses the masked form of text it has scanned before, for as long as the set of known keys stays the same; when Omega learns a new key, the next save scans every turn again and masks it in old turns too. A turn whose workflow receipt is the one already saved also writes the session record twice instead of three times. The session file keeps its format, so older versions open it.
