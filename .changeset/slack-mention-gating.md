---
"@omega/agent-server": minor
"@omega/cli": minor
---

Added: a Slack channel deployment can answer only the messages that mention the bot. `SlackChannelHandlerConfig` and the `omega serve --channels-config` file gain `requireMention` and `threadMentionOnly`. `requireMention: true` runs a message only when it mentions the bot, in channels and in DMs. `threadMentionOnly: true` lets the replies in a thread that a mention started go on without further mentions; without `requireMention` it requires that first mention in channels and leaves DMs as they are. Neither is on by default. For a new deployment in a busy channel, set one of them.

Upgrade: nothing to change. A deployment that sets neither option keeps answering every allowed message, in channels and in DMs.
