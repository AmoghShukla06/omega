# @omega/computer-use-provider

Computer use for Omega agents: an agent operates a sandboxed Linux desktop by screenshots, mouse and
keyboard. The desktop is a Docker container of [`docker/computer-use`](../../docker/computer-use/Dockerfile)
with no network, every capability dropped, a read-only root and a non-root user, driven only through
`docker exec`. Every action passes a per-action policy, lands in a numbered session record, and stops
while a person has taken over.

- [Computer use](../../docs/public-docs/integrations/tools/computer-use.md): the tools, the policy,
  the session record, take-over and the vendor-native tools.
- [Operate a desktop app with an agent](../../docs/public-docs/tutorials/computer-use.md): the tutorial.

## Build the desktop image

The provider runs `omega-computer-use:local` and never pulls an image:

```sh
docker build -t omega-computer-use:local docker/computer-use
```

## What it exports

- `createComputerUseAgent`: a runnable agent over a desktop, with the nine `computer_*` tools and
  both governance gates wired into every run.
- `DockerDesktop`, `ComputerUseController`, `ComputerUseSessionRecord` and `decideComputerAction`:
  the parts, for your own loop or your own desktop backend (`ComputerDesktop`).
- `runGeminiComputerUse`, `runAnthropicComputerUse`, `runOpenAIComputerUse`: each vendor's own
  computer-use tool over the same controller.

A run can take any number of screenshots. Each request carries the newest 16 the run took (the run's
`toolMediaBudget`, 16 parts and 16 MiB by default): the `computer_*` tools are annotated
`resultMediaRetention: "recent"`, so an older screenshot leaves the model's view, replaced by a text
placeholder, to make room for a new one. A screenshot an `afterTool` middleware returns in place of the
tool's takes that call's place (one that cannot fit even then is left out of that call's result, or fails
a `computer_screenshot` call, and later actions are not refused for it). Screenshots carried in from an
earlier run (`history`, a resumed checkpoint) are outside the run's budget and stay in view. A screenshot
is left out only when no room can be made (one larger than the byte budget, or a budget held by other
tools' images); the tools then refuse the rest of that run's actions instead of acting on a screen the
model cannot see, and `run` refuses a budget with no room for one screenshot (`maxParts: 0` or
`maxEncodedBytes: 0`). A long task also needs a `maxTurns` above the default 8. Live models have run
short tasks only; the long run is tested with a scripted model (`src/agent.test.ts`).

Once the view is full, each new screenshot moves one old one out, which changes an early message before
every request, so a provider's prompt cache stops matching there. `toolMediaBudget: { evictToParts: 8 }`
moves the 8 oldest out at once instead: the early messages change once every 8 screenshots, and the
model sees 9 to 16 screenshots rather than 16. It is opt-in; its effect on task quality is not measured.

## Viewer control

A desktop with a viewer (`openViewer()`) lets a person take over in the browser. While they hold it,
the agent's input is refused with `person_in_control`. `waitForControl("you")` resolves once a Take
over is confirmed, and `waitForControl("agent")` once the desktop is handed back; each resolves at
once when the desktop is already there. Passing `{ signal }` rejects that wait alone with the signal's
reason, and a stop that removes the desktop rejects every wait with an `AbortError`. A stop that fails
keeps the desktop's control and its waits as they were. When an app's window takes the keyboard after
a Take over, the desktop tries to give it back to the person's window (also after a stop that fails);
that restore is best effort, with no time bound. The
viewer holds the person's first key or button press after a Take over for up to 1 second while the
desktop checks focus; a pointer move alone goes to the desktop at once. This is best effort: the
press is forwarded when the check ends, fails or times out, or at a Hand back. A viewer closed or a
connection ended while the press is held (a WebSocket close frame included) drops it, so a closing
viewer types nothing.

## Typing deadlines and timeout recovery

`computer_type` accepts up to 2,000 characters. The desktop types at 12 ms per character and gives
typing the greater of 20 seconds or the text's typing duration plus 5 seconds of startup overhead
(29 seconds for 2,000 characters). An explicit `commandTimeoutMs` applies unchanged to every action,
including typing; for example, `{ commandTimeoutMs: 10000 }` intentionally caps a long typing call.

A timed-out Docker exec can leave its command running in the container. On timeout the provider blocks
further work and requests forced removal of the disposable desktop, waiting for confirmation before
reporting termination. This loses that desktop's unsaved state. If removal fails or times out, the
provider remains blocked. It never replays a possibly partially applied action. An explicit
`await desktop.stop()` acknowledges successful cleanup (or retries cleanup only), after which
`await desktop.start()` creates a fresh desktop. Inspect the failure before deciding what to re-enter.

## Tests

```sh
pnpm --filter @omega/computer-use-provider test
```

The unit tests need no Docker and no key. The container tests run with the image built and
`OMEGA_COMPUTER_USE_DOCKER_LIVE=1` (`src/desktop.docker.test.ts`); the model tests also need a key:
`src/desktop.vertex.live.test.ts` and `src/native-gemini.vertex.live.test.ts` (Vertex AI),
`src/native-vendors.live.test.ts` (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`), and
`src/desktop-vendors.live.test.ts` (other hosted vision models, named in `OMEGA_COMPUTER_USE_MODELS`).
