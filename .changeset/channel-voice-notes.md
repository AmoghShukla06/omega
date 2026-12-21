---
"@omega/agent-server": minor
---

Added: Telegram and WhatsApp voice notes sent to `omega serve` channels are transcribed before they reach the agent. The new `AgentServerOptions.channelSpeechProvider` option sets the speech-to-text provider; when it is unset, `OMEGA_SPEECH_BASE_URL` is used if present, and `false` turns transcription off.

Upgrade: nothing to change; the option is optional and audio reaches the model unchanged when no speech provider is configured.
