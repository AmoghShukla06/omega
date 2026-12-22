---
"@omega/agent-harness": minor
---

Changed: an agent whose `memory.retrieval` names no embedder now uses the embedder the host installed as the process default for semantic recall, for example `omega chat` with `OMEGA_SEMANTIC_RECALL=1`. Each record is embedded once per scope. With no default installed, recall stays keyword-based.
