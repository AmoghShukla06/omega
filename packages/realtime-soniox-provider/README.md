# @omega/realtime-soniox-provider

Connect Omega to [Soniox Omnio](https://docs.soniox.com/omnio), a real-time interaction model, from your server. The headline use: a person talks to a running Omega run or crew and redirects it while it works.

**Experimental.** It is open source (Apache-2.0). It is tested against fixture messages taken from Soniox's WebSocket API reference; no live Soniox call has run yet. The live test in `src/omnio.live.test.ts` runs when `SONIOX_API_KEY` is set and skips otherwise.

## What is in it

- `createOmegaSonioxOmnioProvider(config)`: the provider. Its `adapter` is a realtime adapter from `@omega/realtime-adapter` (descriptor and credential specs), `resolveCredentials` reads `SONIOX_API_KEY` through a secret provider, and `connect` opens a server-side interaction.
- `connectOmegaSonioxOmnioSession(options)`: the session over the Interactions WebSocket API. It sends `create`, streams audio and typed input, sends events and state, runs function tools when Omnio calls them, and reports playback positions when asked to.
- `createOmegaRunTracker(sink?)` and `createOmegaSonioxOmnioSteeringTools({ runs })`: a trace sink that keeps the runs that are working, and two function tools, `list_omega_runs` and `steer_omega_run`. A steer goes through `steerRun` from `@omega/core` and reaches the run at its next tool boundary; the outcome returns to Omnio as a `system` event.

The guide, with a tested example that redirects a crew, is [Soniox Omnio](../../docs/public-docs/integrations/realtime/soniox-omnio.md).

## Example

From [the guide's example](../../examples/docs/integrations/realtime/soniox-omnio.ts): give Omnio the steering tools, and pass the tracker to the app as its trace sink.

```ts
const tracker = createOmegaRunTracker();
const app = createOmega({ providers, trace: tracker, agents });
const omnio = createOmegaSonioxOmnioProvider();
const session = await omnio.connect({
  credentialResolution: await omnio.resolveCredentials(createEnvironmentOmegaSecretProvider()),
  create: { voice: "Emma", instructions: "…", typing_enabled: true, system_events_enabled: true },
  tools: createOmegaSonioxOmnioSteeringTools({ runs: tracker.runs })
});
```
