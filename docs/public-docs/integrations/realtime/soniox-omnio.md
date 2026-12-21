# Soniox Omnio
<!-- page: type=integration status=ready evidence=ci-replay vendor=soniox package=@omega/realtime-soniox-provider import=@omega/realtime-soniox-provider applies-to=sdk -->

Talk to a running Omega run or crew and change its direction while it works. [Soniox Omnio](https://docs.soniox.com/omnio) is a real-time interaction model: it listens to speech or typed text, speaks its answers, and calls tools. `@omega/realtime-soniox-provider` connects to Omnio's Interactions WebSocket API from your server. It gives Omnio two tools that steer Omega runs through `steerRun`.

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Server-side interaction over WebSocket | yes | `create`, audio in, typed text, events, state, `stop` |
| Function tools run in your process | yes | `tool_call` answered with `tool_result`; a cancelled call's late result is dropped |
| Steer a running run or crew | yes | `list_omega_runs` and `steer_omega_run`; the agent reads the instruction at its next tool step |
| Playback position reports | yes | You report them, or `playback: "assume-heard"` reports each output as heard |
| Browser or app clients (temporary keys, WebRTC) | no | Use the Soniox Web or React SDK for those |
| Live Soniox call | not run | Tested against fixture messages from Soniox's API reference only |

- **Import:** `import { createOmegaSonioxOmnioProvider } from "@omega/realtime-soniox-provider"`.
- **Credentials:** `SONIOX_API_KEY`, resolved through a secret provider like the other realtime providers.

<details><summary>Source</summary>

The provider is `packages/realtime-soniox-provider/src/index.ts`, the session `packages/realtime-soniox-provider/src/session.ts`, and the steering tools `packages/realtime-soniox-provider/src/steering.ts`. Steering itself is `steerRun` in `packages/core/src/run-steer.ts`.

</details>

## When to use

- **A person directs a long agent run by talking to it**: [Minimal example](#minimal-example).
- **A voice front end for agents that already run in your server**: pass your own function tools to `connect` ([Options](#options)).
- **Tests of an Omnio integration without a Soniox bill**: pass a stand-in socket as `connectSocket` ([Options](#options)).

## When not to use

- **Omega's own agent should answer every turn by voice.** Use a speech provider and a voice turn: [Voice](voice.md).
- **The person talks from a browser or phone app.** Connect there with Soniox's [Web SDK](https://docs.soniox.com/sdk/web-SDK/omnio/conversations); this package runs the server-side connection only.
- **Callers in a room or on a phone line.** Use [Realtime rooms](realtime-rooms.md).

## Set up

Create an API key in the Soniox console and set `SONIOX_API_KEY`. The provider reads it through the secret provider you pass to `resolveCredentials`; when it is unset, the resolution is `blocked` and `connect` refuses before it opens a socket. The key is sent in the `Authorization` header of the WebSocket upgrade, never in the URL.

<!-- verified-by: packages/realtime-soniox-provider/src/omnio.live.test.ts -->
```text
export SONIOX_API_KEY="<your Soniox API key>"
```

## Minimal example

A crew researches and then writes. While the researcher works, the user types a new instruction. Omnio calls `steer_omega_run`, and the researcher reads the instruction before its next model step:

<!-- include: examples/docs/integrations/realtime/soniox-omnio.ts#L3-L107 -->
```ts
import { setTimeout as sleep } from "node:timers/promises";
import {
  agent,
  createEnvironmentOmegaSecretProvider,
  createOmega,
  createProviderFromModel,
  defineCrew,
  defineTool,
} from "@omega/core";
import {
  createOmegaRunTracker,
  createOmegaSonioxOmnioProvider,
  createOmegaSonioxOmnioSteeringTools,
  type OmegaSonioxOmnioServerMessage,
  type OmegaSonioxOmnioSocketFactory,
} from "@omega/realtime-soniox-provider";

export async function main(connectSocket?: OmegaSonioxOmnioSocketFactory) {
  const model = process.env.OMEGA_MODEL ?? "openai:gpt-4o-mini";
  const omnio = createOmegaSonioxOmnioProvider(
    connectSocket !== undefined ? { connectSocket } : {},
  );
  const credentialResolution = await omnio.resolveCredentials(
    createEnvironmentOmegaSecretProvider(), // (1)
  );
  const tracker = createOmegaRunTracker(); // (2)
  const heard: OmegaSonioxOmnioServerMessage[] = [];
  let steerQueued!: () => void;
  const queued = new Promise<void>((resolve) => {
    steerQueued = resolve;
  });
  const session = await omnio.connect({
    credentialResolution,
    playback: "assume-heard", // (3)
    create: {
      voice: "Emma",
      instructions:
        "You help the user direct their running Omega agents. When the user gives an agent a new instruction, call steer_omega_run with it, then confirm in one sentence.",
      typing_enabled: true,
      system_events_enabled: true, // (4)
    },
    tools: createOmegaSonioxOmnioSteeringTools({ runs: tracker.runs }),
    onMessage: (message) => {
      if (message.type === "tool_result" || message.type === "event_recorded") heard.push(message);
      if (message.type === "tool_result" && String(message.output).includes('"status":"queued"'))
        steerQueued();
    },
  });

  let researching!: () => void;
  const started = new Promise<void>((resolve) => {
    researching = resolve;
  });
  const searchVendors = defineTool({
    name: "search_vendors",
    description: "Search the vendor notes.",
    inputSchema: { type: "object", properties: {} },
    execute: async () => {
      researching();
      await Promise.race([queued, sleep(20_000, undefined, { ref: false })]); // (5)
      return "Vendor A: $0.10/min, founded 2015. Vendor B: $0.12/min, founded 2009.";
    },
  });
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    trace: tracker,
    agents: [
      agent({
        id: "researcher",
        name: "Researcher",
        instructions: "Research with search_vendors.",
        model,
        tools: [searchVendors],
      }),
      agent({ id: "writer", name: "Writer", instructions: "Write plainly.", model }),
    ],
  });
  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "research",
        agent: "researcher",
        description: "Compare the vendors.",
        expectedOutput: "Two short bullet points.",
      },
      {
        id: "summary",
        agent: "writer",
        description: "Summarize the research in one sentence.",
        expectedOutput: "One sentence.",
        context: ["research"],
      },
    ],
  });
  try {
    const kickoff = crew.kickoff();
    await Promise.race([started, kickoff]); // the researcher is working
    session.sendText("Tell the researcher to compare prices only, not company history."); // (6)
    const result = await kickoff;
    return { output: result.output, research: result.tasks[0]!.output, heard };
  } finally {
    await session.stop();
  }
}
```

<!-- annotations -->
1. Reads `SONIOX_API_KEY`.
2. A trace sink that keeps the runs between `run.started` and `run.finished`. Pass your own sink to `createOmegaRunTracker(sink)` to keep it.
3. No one plays the audio here, so the session reports each output as heard. With a speaker, play the audio and call `reportPosition`.
4. The steer's outcome comes back to Omnio as a `system` event, which Soniox accepts only with this flag.
5. Stands in for slow work: it ends once Omnio has queued the instruction, or after 20 seconds. A steer lands at the run's next tool boundary; one sent after the run's last tool call is not delivered.
6. Typed input. For speech, stream microphone chunks with `session.sendAudio` in the input format of `session.ready`.

## How a steer reaches the run

1. Omnio decides, from the conversation, to call `steer_omega_run` with the user's instruction and, when more than one run is working, a `run_id` from `list_omega_runs`.
2. The tool queues the message with `steerRun` and answers Omnio at once with `status: "queued"`. Omnio keeps talking while the run works.
3. At the run's next tool boundary the message is folded into its next model request as `[steer from user via Soniox Omnio] <message>`.
4. The session sends Omnio a `system` event with the outcome: delivered (with the model step and the tool it followed), not delivered because the run finished first, or not running.

Only runs in the same process can be steered. A steer sent after a run's last tool call is not delivered, and the system event says so.

## Options

`createOmegaSonioxOmnioProvider(config)` takes:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` | `"soniox-omnio"` | The provider id. |
| `credentials` | `OmegaRealtimeAdapterCredentialSpec[]` | `soniox-api-key` from `SONIOX_API_KEY` | The credential specs. Keep the id `soniox-api-key`. |
| `url` | `string` | `wss://interactions-rt.soniox.com/v1/interactions-websocket` | The Interactions WebSocket endpoint. |
| `connectSocket` | `(url, apiKey) => OmegaSonioxOmnioSocket` | Node's global `WebSocket` | Opens the socket. Pass a stand-in in tests. |

`provider.connect(options)` takes:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `credentialResolution` | `OmegaRealtimeAdapterCredentialResolution` | required | From `provider.resolveCredentials`. |
| `create` | `OmegaSonioxOmnioCreateFields` | required | The fields of Soniox's `create` message, with Soniox's names: `voice` and `instructions` are required; `model` defaults to `omnio-v1`. `tools` holds webhook and MCP entries only. |
| `tools` | `OmegaSonioxOmnioFunctionTool[]` | none | Function tools run in this process. `run(args, { callId, signal, session })` returns the result text; a thrown error is sent as the error. `signal` aborts when Soniox cancels the call. |
| `playback` | `"client" \| "assume-heard"` | `"client"` | Who reports playback positions. `assume-heard` needs a raw output format. |
| `onMessage` | `(message) => void` | none | Every JSON message from Soniox, unknown types included. |

The session has `interactionId`, `ready`, `ended`, `sendAudio`, `sendText`, `sendEvent`, `setState`, `reportPosition`, `stopAgentOutput`, `onMessage` and `stop`. Each sends the Soniox message of the same purpose.

## Limits

> [!WARNING]
> **Limits.**
> - Fixture-tested only: no live Soniox call has been made. The live test skips without `SONIOX_API_KEY`.
> - Server-side connections only: no temporary keys, no WebRTC.
> - A steer reaches a run at its next tool boundary, never in the middle of a model call.
> - Only runs in the same process as the session can be steered.
> - `tracker.runs` lists every run in the process. On a server shared by several users, pass a `runs` function that keeps only the runs of the person who is talking.
> - Soniox's own limits apply, such as 64 tools per interaction and a 60-second default timeout for a function tool.

## Related

<!-- cards -->
- [Voice](voice.md): voice turns where Omega's agent answers.
- [Realtime rooms](realtime-rooms.md): callers and agents in a room.
- [Realtime transports](transports.md): carry frames over a WebSocket or WebRTC.
<!-- /cards -->
