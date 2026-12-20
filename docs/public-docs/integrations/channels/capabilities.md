# Channel capabilities
<!-- page: type=reference status=ready applies-to=cli,serve -->

`omega serve --channels-config` keeps one agent session per conversation while the channel handles delivery. This page is the modality map for the open-source server.

## At a glance

| Channel | Text | Files | Voice notes | Live voice or rooms |
| --- | --- | --- | --- | --- |
| Gmail | yes | yes | no | no |
| Slack | yes | yes | no | no |
| Teams | yes | yes | no | no |
| Telegram | yes | yes | yes, when speech is configured | no |
| WhatsApp | yes | yes | yes, when speech is configured | no |
| Local `omega gateway` | yes | no | no | no |

Files are passed to the agent as inline content parts. Audio files sent to Telegram or WhatsApp are transcribed before the run when a speech provider is configured; captions and other files stay in the same message and session.

## Enable voice notes

Set an OpenAI-compatible speech endpoint before starting `omega serve`:

```bash
export OMEGA_SPEECH_BASE_URL=https://speech.example/v1
export OMEGA_SPEECH_API_KEY=replace-me
omega serve --channels-config channels.json
```

`OMEGA_SPEECH_API_KEY` is held by the server and is not passed to the project worker. Optional `OMEGA_SPEECH_TRANSCRIBE_MODEL`, `OMEGA_SPEECH_MODEL` and `OMEGA_SPEECH_VOICE` select the provider defaults. Set `OMEGA_SPEECH_PROVIDER=none` to disable the automatic channel speech provider.

This slice is intentionally turn-based: a voice note becomes text before the normal channel run. The server does not yet open a microphone stream, room, call or synthesized audio reply. Use [Voice](../realtime/voice.md) and [Realtime rooms](../realtime/realtime-rooms.md) for those live flows.

## Session behavior

Telegram and WhatsApp voice notes use the same conversation binding as text messages. A transcription failure refuses the message without starting a run, so the sender can retry after correcting the speech endpoint. Without `OMEGA_SPEECH_BASE_URL`, audio remains an inline audio part for projects whose model provider accepts audio.

Related: [Messaging gateway](gateway.md), [Telegram](telegram.md), [WhatsApp](whatsapp-serve.md), [Voice](../realtime/voice.md).
