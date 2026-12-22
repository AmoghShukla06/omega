---
"@omega/core": patch
---

Fixed: a heartbeat of a durable run in the SQLite store updates only the run's liveness time and no longer rewrites the whole record. Reading a PDF or Office file page by page extracts its text once per process and reuses it (at most 32 documents or 64 MiB of source files), and no longer parses the document again for every page.
