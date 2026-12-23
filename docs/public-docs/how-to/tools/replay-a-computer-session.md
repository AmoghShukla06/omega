# Replay a computer session as HTML
<!-- page: type=how-to status=ready backed-by=examples/docs/integrations/tools/computer-use/replay.ts applies-to=sdk -->

Turn a computer-use session record into one HTML document: a timeline row for each event, with the screenshots embedded and the typed text the record kept.

## When to use

- **A person who was not there needs to see what the agent did** ([Steps](#steps)).
- **The record may hold typed text**, and you want it kept out of the record or the replay ([Typed text](#typed-text)).

## When not to use

- **You want to read the record in code or in a terminal.** Print the events as a timeline instead ([Review a computer session](review-a-computer-session.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A session record: the `ComputerUseSessionRecord` that `createComputerUseAgent` keeps, as in [Review a computer session](review-a-computer-session.md). The example builds a small one by hand, so it needs no desktop, no key and no model.

## Steps

<!-- steps -->
### Render the record

`renderComputerUseReplayHtml(events, options?)` renders the events as one HTML document: a timeline row per event in `seq` order (an event whose `seq` is not a finite number goes last). Take-over, refused and failed rows are marked. A malformed entry becomes an "unreadable event" row and the rest still renders.

<!-- include: examples/docs/integrations/tools/computer-use/replay.ts#L10-L22 -->
```ts
  const record = new ComputerUseSessionRecord({ clock: () => new Date("2026-01-01T00:00:00Z") });
  record.append({ kind: "session.started" });
  record.append({ kind: "action", tool: "computer_type", action: { type: "type", text: "hunter2-not-a-real-secret", sensitive: true }, risk: "medium", detail: "typed into the login form" }); // (1)
  record.append({ kind: "action", tool: "computer_key", action: { type: "key", keys: "ctrl+s" }, risk: "medium" }); // (2)
  record.append({ kind: "takeover.started", detail: "a person took the desktop" }); // (3)
  record.append({ kind: "takeover.ended" });
  await record.appendScreenshot(PNG, { tool: "computer_screenshot", activeWindow: "Editor" });
  const html = await renderComputerUseReplayHtml(record.events(), {
    title: "Session 1",
    loadScreenshot: (ref) => record.screenshot(ref.id) // (4)
  }); // (5)
  console.log(html.length > 0 ? "replay rendered" : "empty replay");
  return html;
```

<!-- annotations -->
1. A `type` action marked `sensitive`. The record stores it as `type (25 characters)` and `detail hidden`, so the replay shows only that.
2. A key chord. It is shown as it is.
3. A take-over. Its rows are marked.
4. Load the image by id from your store, not by `ref.path`: the record is untrusted input and a path in it could point anywhere.
5. Returns the document as a string.
<!-- /steps -->

## Check that it works

<!-- verified-by: examples/docs/integrations/tools/computer-use/replay.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/computer-use/replay.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/computer-use/replay.ts -->
```text
replay rendered
```

## Typed text

The replay shows the text of `type` actions (cut at 40 characters) and every `key` action, because `showTypedText` is `true` by default.

- **A run that types credentials sets `OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT=1` or `sensitiveTyping: true`.**
- **Keep typed text out of the record.** Pass `redactTypedText: true` to `new ComputerUseSessionRecord({ ... })`, or set `OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT` to `1` or `true` (any case; any other value leaves it off). A `type` action is then stored as `type (N characters)`, a `key` action that could be typed text (not a chord such as `ctrl+s`) as `key (N keys)` or `key (hidden)`, and their detail as `detail hidden`. Records already written keep their text.
- **A marked action is redacted either way.** `sensitive: true` stores `type (N characters)` even with `redactTypedText` off, and does the same for a `key` or `hold_key` action that could be typed text. The replay hides such a row even with `showTypedText: true`, and shows a row's stored `redacted` field only when it is one of these markers. `computer_type`, `sensitiveTyping` on a native loop, or a direct `controller.perform` call can set it.
- **Native loops cannot classify a field.** Vendor tool input has no sensitive flag, so a password typed through the Anthropic, OpenAI or Gemini loop is stored as typed. Pass `sensitiveTyping: true` to the loop to record every `type` action and every key that could spell text redacted (it is still typed), or use `redactTypedText`.
- **Scope.** With `sensitive` or `redactTypedText`, the `computer_type` result names the action as `type (N characters)`, but the tool-call arguments still carry the text. The browser provider writes no session record, so neither option affects it.
- **Hide it at replay time.** `showTypedText: false` shows `type (N characters)`, `key (hidden)`, `key (N keys)` or `hold_key (hidden)` for kept text.
- **Screenshots can still show typed text.** Window titles and the detail of an event with no action can echo it.
- Alt, AltGr and Option keys count as typed text. A bare `space` key is hidden. Each text field is cut at 4096 characters.

## Screenshots

Screenshots are embedded only when `loadScreenshot` returns bytes whose sha256 matches the record and that start with the PNG signature, within the per-image (`maxScreenshotBytes`, 5 MiB) and total (`maxTotalScreenshotBytes`, 50 MiB) budgets. Otherwise the replay shows the ref (id, size and sha256); a mismatch or a non-PNG is marked beside it. Without `loadScreenshot`, every screenshot is shown as a ref. Load by id from your store (for example `(ref) => store.load(ref.id)`), not by `ref.path`.

## Limits

- **One HTML document.** It has no script and loads no external resource; its CSP meta is `default-src 'none'; img-src data:; style-src 'unsafe-inline'`.

<details><summary>Source</summary>

The renderer and its export (`packages/computer-use-provider/src/session-replay.ts:213-297`, `packages/computer-use-provider/src/index.ts:31`); the options and the known limit (`packages/computer-use-provider/src/session-replay.ts:14-44`); the CSP and the size budgets (`packages/computer-use-provider/src/session-replay.ts:46-49`); the replay-time hiding (`packages/computer-use-provider/src/session-replay.ts:127-137`, `packages/computer-use-provider/src/session-replay.ts:204-210`); the write-time redaction (`packages/computer-use-provider/src/typed-text.ts:69-86`); the chords, the Alt, AltGr and Option keys, and the bare `space` key (`packages/computer-use-provider/src/typed-text.ts:19-30`); the 40-character cut (`packages/computer-use-provider/src/session-record.ts:268`); the screenshot checks (`packages/computer-use-provider/src/session-replay.ts:157-173`); the 4096-character cut (`packages/computer-use-provider/src/session-replay.ts:75-84`).

</details>

## If something goes wrong

- **A screenshot shows as an id, a size and a sha256, not an image.** There is no `loadScreenshot`, the loader returned nothing, or the image is over a budget. A mismatch or a non-PNG is marked beside the ref.
- **A row says "unreadable event".** That record entry is malformed. The other rows are unaffected.

## Related

<!-- cards -->
- [Give an agent a computer](give-an-agent-a-computer.md): record a desktop session.
- [Review a computer session](review-a-computer-session.md): read the record as a timeline.
- [Computer use](../../integrations/tools/computer-use.md#the-session-record): the session record API.
- [Hand the desktop to a person](hand-the-desktop-to-a-person.md): take-overs, and how they show in the replay.
<!-- /cards -->
