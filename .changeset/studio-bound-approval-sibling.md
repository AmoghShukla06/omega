---
"@omega/studio": patch
"@omega/studio-protocol": patch
---

Fixed: Studio decides one of several pending approvals that are copies of one step sharing an approval ID, such as two parallel review steps in a child workflow, when the decision names it by its bound ID (`approval:v1:...`). Before, Studio refused the decision, so no request could decide either copy. The decision applies to that approval only, its interrupt row shows the decision, and the run can still be resumed by an expiry sweep or by its next decision. After it, the shared approval ID is refused for the copy left: decide that one by its own bound ID. Every other ambiguous decision is still refused: one sent by the shared approval ID or by node ID, and one sent by bound ID when its approval ID also names another approval through that approval's node ID. A run start that sets `metadata.studioBoundApprovals`, where Studio keeps these decisions, is refused with a 400.
