---
"@omega/cli": patch
---

Fixed: `/getstarted use <provider> [model]` in line-mode chat no longer shows the chosen model as the running one. The choice is for your next `omega chat`: the running chat keeps sending to the model it started on, and now says so. The status line named the chosen model while messages still went to the old one.
