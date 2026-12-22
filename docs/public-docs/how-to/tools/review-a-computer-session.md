# Review a computer session
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/review-a-computer-session.ts applies-to=sdk -->

Read back what a computer-use agent did on the desktop: each action in order, the verdict on it, and the screenshot it left, as a short timeline.

## When to use

- **You want to know what an agent clicked and typed**, not only what it said it did ([steps](#steps)).
- **A run was refused or failed part-way**, and you need the action and the reason ([Turn each event into a line](#turn-each-event-into-a-line)).
- **You keep screenshots as evidence**, and need to check that each stored image is the one the record names ([Print the timeline and check each screenshot](#print-the-timeline-and-check-each-screenshot)).

## When not to use

- **You want to stop an action before it runs.** Set the policy instead ([Computer use: decide each action](../../integrations/tools/computer-use-streaming.md#decide-each-action)).
- **You want every tool call of any agent on record.** Use the run's audit trail ([Audit every tool call](audit-every-tool-call.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Computer use](../../integrations/tools/computer-use.md), which explains the desktop, the tools and the policy.
- The example needs no Docker, no key and no model: an in-memory desktop and a scripted model stand in for the container and a vision model. With Docker and a vision model, leave `desktop` out of `createComputerUseAgent`, drop `settleMs: 0` (a real screen needs the default delay to redraw before the screenshot taken after each action) and pass your model; the record has the same form.

## Steps

<!-- steps -->
### Run the agent and keep its record

<!-- include: examples/docs/how-to/tools/review-a-computer-session.ts#L16-L35 -->
```ts
// Step 1: run the agent, and keep its record.
export async function runSession(model: ModelProvider, desktop: ComputerDesktop) {
  const agent = createComputerUseAgent({
    model: model.id,
    desktop, // (1)
    settleMs: 0,
    policy: {
      approvalThreshold: "medium",
      approve: ({ action }) =>
        action.type === "key" ? { approved: false, reason: "a person saves" } : true // (2)
    }
  });
  try {
    const task = "Open the editor, type a note and save it.";
    const result = await agent.run(task, { providers: [model], maxTurns: 8 });
    return { result, record: agent.record }; // (3)
  } finally {
    await agent.close();
  }
}
```

<!-- annotations -->
1. Any `ComputerDesktop`. Leave it out and the agent starts the Docker desktop.
2. The approver says yes to every action at or above `medium` risk except key presses, so the save is refused and the record shows a refusal.
3. `agent.record` outlives `close()`: closing the desktop adds `session.stopped` and keeps every event.

### Turn each event into a line

Every event has a `seq` (1, 2, 3, ...) and a `kind`. Actions carry the `action` and its `risk`; refusals and failures add the reason in `detail`; screenshots carry a reference to the stored image:

<!-- include: examples/docs/how-to/tools/review-a-computer-session.ts#L37-L55 -->
```ts
// Step 2: turn each event into a line of the timeline.
export function timelineLine(event: ComputerUseEvent): string {
  const n = `#${event.seq}`;
  const what = event.action === undefined ? "" : describeComputerAction(event.action);
  switch (event.kind) {
    case "action":
      return `${n} ran     ${what} [${event.risk}] -> ${event.activeWindow ?? "?"}`; // (1)
    case "action.refused":
      return `${n} refused ${what} [${event.risk}]: ${event.detail}`;
    case "action.failed":
      return `${n} failed  ${what} [${event.risk}]: ${event.detail}`;
    case "screenshot": {
      const { id, width, height, sha256 } = event.screenshot!; // (2)
      return `${n} shot    ${id} ${width}x${height} sha256 ${sha256.slice(0, 12)}`;
    }
    default:
      return `${n} ${event.kind}${event.detail === undefined ? "" : ` (${event.detail})`}`; // (3)
  }
}
```

<!-- annotations -->
1. `activeWindow` is the focused window's name after the action, as the desktop reports it (`xedit` here). It is absent when the desktop does not know it or the action was interrupted.
2. The record holds the image's id, size and SHA-256, not the image itself.
3. `session.started`, `session.stopped`, `takeover.started` and `takeover.ended`. A take-over's reason is its `detail`.

### Print the timeline and check each screenshot

<!-- include: examples/docs/how-to/tools/review-a-computer-session.ts#L57-L75 -->
```ts
// Step 3: print the timeline, and check each screenshot against its reference.
export async function main(model: ModelProvider = scriptedEditor(), desktop = new MemoryDesktop()) {
  const { result, record } = await runSession(model, desktop);
  const events = record.events(); // (1)
  const lines = events.map(timelineLine);
  const shots = events.filter((e) => e.kind === "screenshot");
  let matching = 0;
  for (const event of shots) {
    const png = await record.screenshot(event.screenshot!.id); // (2)
    const sha = png && createHash("sha256").update(png).digest("hex");
    if (sha === event.screenshot!.sha256) matching += 1;
  }
  lines.push(`screenshots that match their reference: ${matching} of ${shots.length}`);
  const refused = events.find((e) => e.kind === "action.refused");
  if (refused) lines.push(`as one log line: ${formatComputerUseEvent(refused)}`); // (3)
  lines.push(`answer: ${result.content}`);
  for (const line of lines) console.log(line);
  return { lines, events };
}
```

<!-- annotations -->
1. A copy of every event so far, oldest first.
2. Reads the PNG back from the record's screenshot store. The default store keeps images in memory for as long as the record lives.
3. `formatComputerUseEvent` is the package's own one-line form, without the time.
<!-- /steps -->

<details><summary>Source</summary>

The event kinds (`packages/computer-use-provider/src/session-record.ts:23-31`) and the screenshot reference (`packages/computer-use-provider/src/session-record.ts:34-46`). `append` numbers each event (`packages/computer-use-provider/src/session-record.ts:154-181`), and `appendScreenshot` stores the image and records its size and SHA-256 (`packages/computer-use-provider/src/session-record.ts:184-200`). `events`, `subscribe` and `screenshot(id)` are `packages/computer-use-provider/src/session-record.ts:202-216`; `formatComputerUseEvent` is `packages/computer-use-provider/src/session-record.ts:223-235`. A refusal by the approval handler, the pre-action authorizer or a caller's `approveTool` is recorded by `recordRefusedCall` (`packages/computer-use-provider/src/governance.ts:29-36`, `packages/computer-use-provider/src/governance.ts:62-73`, `packages/computer-use-provider/src/agent.ts:177-188`, `packages/computer-use-provider/src/controller.ts:213-222`).

</details>

## Check that it works

<!-- verified-by: examples/docs/how-to/tools/review-a-computer-session.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/review-a-computer-session.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/review-a-computer-session.ts -->
```text
#1 session.started (1280x800)
#2 shot    shot-2 1280x800 sha256 18a86003a98a
#3 ran     open_app editor [medium] -> xedit
#4 shot    shot-4 1280x800 sha256 1b0db52af473
#5 ran     click 300,300 [medium] -> xedit
#6 shot    shot-6 1280x800 sha256 eb60891c7304
#7 ran     type "Buy milk" [medium] -> xedit
#8 shot    shot-8 1280x800 sha256 c64b9b319a58
#9 refused key ctrl+s [medium]: a person saves
#10 session.stopped
screenshots that match their reference: 4 of 4
as one log line: #9 action.refused computer_key key ctrl+s (a person saves)
answer: I typed the note. Saving with ctrl+s was refused, so it is not saved.
```

After the first screenshot of the starting screen, each action that ran is followed by the screenshot taken after it, and the refused key press did not reach the desktop: it has no screenshot. The model's answer says the same, but the record is what shows it.

## Variations

- **Keep the screenshots on disk.** Pass `record: new ComputerUseSessionRecord({ store: createDirectoryScreenshotStore(dir) })` to `createComputerUseAgent`: each image is written to `<dir>/<seq>.png` (at least four digits, such as `0004.png`) and its path is in the reference.
- **Watch the session as it runs.** `agent.record.subscribe(listener)` calls `listener` with each new event and returns the function that stops it.
- **Save the record.** Each event is plain JSON with its `protocol` tag (`omega-computer-use-event/v1`) and an ISO `at` time; `JSON.stringify(agent.record.events())` keeps the whole session, without the images.

<details><summary>Source</summary>

The directory store and its file names (`packages/computer-use-provider/src/session-record.ts:102-118`); the record's options, `store`, `clock` and `redactTypedText` (`packages/computer-use-provider/src/session-record.ts:121-133`); the protocol tag (`packages/computer-use-provider/src/session-record.ts:20`).

</details>

## If something goes wrong

- **The timeline has no screenshot after an action.** A person took the desktop while the action ran, so no image of their screen was stored. Or the desktop could not capture the screen after the action: the action is recorded, and the call fails with the capture error. Or you built your own `ComputerUseController` with `screenshotAfterAction: false`; `createComputerUseAgent` keeps the default, on. See [Hand the desktop to a person](hand-the-desktop-to-a-person.md).
- **`record.screenshot(id)` returns `undefined`.** The memory store has no image under that id (it lives only as long as its record), or the id is not a directory-store id (four or more digits, then `.png`). With the directory store, a valid id whose file was moved or deleted rejects with the file-system error instead.
- **A call the agent made is missing from the record.** Its arguments did not match the tool's schema: the runtime rejects such a call before the policy sees it, so it is not recorded ([Computer use: limits](../../integrations/tools/computer-use.md#limits)).

<details><summary>Source</summary>

The controller records the action, then takes no screenshot after it during a take-over or with `screenshotAfterAction` off, and does not catch a failed capture (`packages/computer-use-provider/src/controller.ts:348-363`). The directory store's id check (`packages/computer-use-provider/src/session-record.ts:114`).

</details>

## Related

<!-- cards -->
- [Give an agent a computer](give-an-agent-a-computer.md): record a desktop session.
- [Computer use](../../integrations/tools/computer-use.md#the-session-record): the session record API.
- [Hand the desktop to a person](hand-the-desktop-to-a-person.md): take-overs, and how they show in the record.
- [Replay a computer session as HTML](replay-a-computer-session.md): the record as one page.
- [Audit every tool call](audit-every-tool-call.md): the run's own record of every tool call.
<!-- /cards -->
