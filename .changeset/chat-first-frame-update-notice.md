---
"@omega/cli": patch
---

Changed: interactive `omega chat` now starts its update-notice check after it paints the first frame, not before. On Node 26, an un-awaited `import()` reads and compiles the update module before it returns, and that held up the first frame by about 30 ms. Node 23 is unaffected. The notice still prints after the first frame, as before. The load itself now runs just after the first frame instead of just before it, so the time until the chat is fully ready is unchanged.
