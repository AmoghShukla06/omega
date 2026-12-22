---
"@omega/memory": minor
"@omega/core": minor
"@omega/studio-protocol": minor
---

Added: `PromotionDecision` carries an optional `candidateVerdict` (`score`, `bar`, `baseline`, `delta`, `won`, `summary`) populated automatically by release promotion gates from optimization runs, and `RunRecordV1` (`omega.run-record/v1`) carries an optional `promotionDecisionId` pointer to the decision record. Also resolved self-contradictions in `chat/setup-and-login.md` and unified the `~/.omega/connect.json` vs `~/.omega/auth.json` CLI documentation in `reference/cli/login.md` and `reference/cli/auth.md`.
