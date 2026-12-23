# Stream a run over HTTP
<!-- page: type=reference status=ready applies-to=cli,sdk -->

This page shows the Studio HTTP API (`/studio/v1`), which the [Omega clients](connect-to-a-deployment.md) use to stream Server-Sent Events (SSE). The stock LangGraph SDK uses the deployment base URL without `/studio/v1`; follow [Stream an Omega agent with the LangGraph SDK](frameworks/langgraph.md#stream-an-omega-agent-with-the-langgraph-sdk) for its setup and `joinStream` example.

## Start a run and stream it

Serve the example project with `omega serve --project examples/docs/deploy/serve-agent --token-file run/token --create-token-file`, and set `URL` to its address and `TOKEN` to the token file's contents. `POST /studio/v1/runs/stream` takes the body of a run request (`entry`, `input`) and starts the run. It answers `200` with `content-type: text/event-stream` and a `location` header naming the run, then streams events for the duration of that run. `POST /studio/v1/threads/<threadId>/runs/stream` does the same on a thread. Use `-N` so curl prints each frame as it arrives:

<!-- verified-by: examples/docs/deploy/serve-agent/stream.test.ts -->
```bash
curl -sN -X POST "$URL/studio/v1/runs/stream" \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"entry":"helper","input":"Ada"}'
```

On this route, a run event has `id: <seq>`, `event: <kind>` and `data: <JSON>` followed by a blank line. The echo-model `helper` entry emits `workflow.started`, then `workflow.superstep.started`, `workflow.step.started`, `workflow.step.finished`, `studio.handoff`, `workflow.checkpointed` and `studio.model.called` as the steps run. Its `workflow.finished` event carries `output: "Echo: Ada"` and `metadata.status: "succeeded"`. A failed run emits `workflow.failed` instead.

`studio.replayed` marks the end of replay, and the final `studio.end` frame carries the run status, such as `{"status":"succeeded"}`. Neither control frame has an `id`.

## Resume a Studio stream

Send the last processed SSE `id` as `Last-Event-ID` on a `GET` stream. If you started the run with `POST`, append `/stream` to the response's `Location` path and send `GET` instead of repeating the `POST`. If you were reading a `GET` stream, reconnect to its URL. The cursor format depends on which Studio route you read:

| Studio route | `Last-Event-ID` format | What it follows |
| --- | --- | --- |
| `GET /studio/v1/runs/{runId}/stream` | A bare sequence number, such as `5` | The rest of that run's events. |
| `GET /studio/v1/threads/{threadId}/stream` | `runId:seq`, using the run ID and sequence from the frame | The rest of that run's events and later runs on the thread. |

A malformed cursor returns HTTP `400` with code `invalid_request`. Use the `id` from the last event frame you processed, not a control frame or an ID copied from the other route.

On a thread stream, `studio.replayed` separates stored frames from live frames; `studio.end` for a replayed run follows that marker and reports the run's status. The thread stream stays open by default. Set `untilIdle=true` for replay and drain, or `untilIdle=afterLive` to wait for live work before closing when the followed runs finish.

The CLI reads the single-run route:

<!-- verified-by: examples/docs/deploy/serve-agent/stream.test.ts -->
```bash
omega runs stream "$RUN_ID" --server "$URL" --token-file run/token
```

The CLI prints one line per event and stops at `studio.end`. With `@omega/sdk`'s `connect`, `client.runs.stream({ entry, input })` starts a run and yields `{ event, id, data }`, and `client.runs.joinStream(runId, { lastEventId })` rejoins a run. Use Studio's `streamThread` protocol client method or the thread HTTP route to follow a whole thread. Both routes take the deployment bearer token.

To stream an [A2A](a2a-endpoint.md) task instead, send `message/stream` to `/a2a/<entryId>`.

<details><summary>Source</summary>

- `packages/agent-server/src/serve/mounts/studio.ts:1-5`
- `packages/studio/src/routes/runs.ts:473-474`
- `packages/studio/src/routes/stream.ts:14-18`
- `packages/studio/src/stream/run-stream.ts:15-55`
- `packages/studio/src/stream/thread-stream.ts:1-6`
- `packages/studio-protocol/src/history.ts:186-202`
- `packages/core/src/workflow.ts:503-517`
- `packages/sdk/src/remote/client.ts:1400-1404`
- `packages/studio-protocol/src/client/client.ts:617-623`
- `examples/docs/deploy/serve-agent/stream.test.ts`

</details>
