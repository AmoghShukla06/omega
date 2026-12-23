# Web chat app: the code of the tutorial

The code of [Build a web chat app](../../../../docs/public-docs/tutorials/web-chat-app.md). It
needs no framework and no package beyond Omega: the server is `node:http`, the threads are
`node:sqlite`, and the page is one HTML file with plain JavaScript. Each step file is a complete
program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `server.ts` | The HTTP plumbing every step shares: a route table, JSON bodies and the event stream |
| `01-stream-a-turn.ts` | `POST /chat`, which streams the run's text, tool calls and answer as server-sent events |
| `02-show-the-page.ts` | `GET /`, which serves `public/index.html` |
| `03-keep-threads.ts` | Threads stored in SQLite, sent back as history, and `GET /threads/:id` |
| `04-ask-before-acting.ts` | A `cancel_order` tool that waits for Approve, Edit or Reject, and `POST /approvals/:id` |
| `05-stop-and-limits.ts` | A turn capped by `maxModelCalls`, and its error message |
| `06-ship-it.ts` | The finished server: health check, bind address and port, and a clean stop |
| `public/index.html` | The page: streaming reply, tool chips, approval card, Stop and New chat |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against recorded model
replies, `replies.ts` holds those replies, `checkpoints.test.ts` checks every step, and
`browser.test.ts` drives the page in Chromium. `model.ts` picks the provider when you run a step
file yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/web-chat-app     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/web-chat-app/checkpoint.ts 4   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/web-chat-app/06-ship-it.ts
```

Then open `http://127.0.0.1:3000`. A step file run directly calls the vendor and bills your
account. Pass another `vendor:model` id as the first argument, or set `OMEGA_LIVE_VERTEX=1` and
`OMEGA_VERTEX_CREDS` for Vertex AI. The browser test skips, and says so, when Chromium is not
installed: `pnpm --filter @omega/browser-tools-provider exec playwright install chromium`.

## Use it as a template

To start your own chat from this one, copy `server.ts`, the step files, `model.ts` and `public/`
into your project, then:

- Replace `ORDERS` and the two tools with your own data and actions.
- Keep `06-ship-it.ts` as the entry point; set `HOST`, `PORT` and `THREADS_DB` for your platform.
  When people open the app at another address than `127.0.0.1` or `localhost`, set `PAGE_ORIGIN`
  to that address, such as `https://chat.example.com`, with no slash at the end. Without it the
  server answers 403.
- The step files import `@omega/core`, which is not published to npm: your project needs it from
  a built checkout of this repository.
- The tests replay the model with `withReplay` and `replyExchange` from `@omega/core/testing` and
  take the model ids from `examples/docs/_shared/models.ts`; one test replays the recorded
  `openai/unauthorized` fixture by name through `examples/docs/_shared/replay-fetch.ts`.
