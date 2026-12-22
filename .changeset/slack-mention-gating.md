---
"@omega/agent-server": minor
---

Changed: a Slack channel deployment answers a channel message only when it mentions the bot. `SlackChannelHandlerConfig` gains `requireMention` (default `true` in channels, `false` in DMs) and `threadMentionOnly`, which lets a thread a mention started go on without further mentions.

Upgrade: an installation that relied on the bot answering every message in its allowed channels sets `requireMention: false` to keep that behaviour; DMs are unchanged.
