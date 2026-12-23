---
"@omega/cli": patch
---

Changed: an automatic chat fold on a route that reported prompt-cache use now asks for its summary in a fork of the session's last request. The fork resends that request as the route received it, then its reply, then one message asking for the summary with the same prompt. A prompt cache can serve everything before that message. Before, the summary went out as a separate helper request that shared no prefix with the session, so none of it could come from the cache. When the session's working view had already left out its oldest turns, which is usual by the time a long chat reaches the 90% fold, that message carries them as reference material, rendered and masked as the helper renders them and marked as coming first, so nothing the fold replaces is left out. Tool calls in the fork's reply never run. Chat sends the helper request as before when the fork has no usable summary, the provider rejects it, it would not fit the window, the tool choice is forced or the history has moved past that reply. A fork's usage counts toward `/cost` and the session budgets like the helper's. Manual `/compact` is unchanged.

Upgrade: nothing to change. To keep the helper request for automatic folds, set `cacheFork: false` under `compaction` in `~/.omega/models.json`, overall or for one model.
