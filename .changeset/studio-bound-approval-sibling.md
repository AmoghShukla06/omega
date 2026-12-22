---
"@omega/studio": patch
---

Fixed: Studio decides one of several pending approvals that are copies of one step sharing an approval ID, such as two parallel review steps in a child workflow, when the decision names it by its bound ID (`approval:v1:...`). Before, Studio refused the decision, so no request could decide either copy. The decision is saved under the bound ID, so it names only that approval, and its interrupt row shows the decision instead of being withdrawn. Every other ambiguous decision is still refused: one sent by the shared approval ID or by node ID, and one sent by bound ID when its approval ID also names another approval through that approval's node ID.
