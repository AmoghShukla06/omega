# 72 · Local web GUI: `omega web` on your own model endpoint
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/72-local-web-gui/index.test.mjs applies-to=cli,web -->

Demonstrates: [Local web GUI](../../../docs/public-docs/deploy/web-gui.md) · [OpenAI-compatible endpoints](../../../docs/public-docs/integrations/models/openai-compatible.md) · [Use a local model](../../../docs/public-docs/how-to/models/use-a-local-model.md) · [`omega web`](../../../docs/public-docs/reference/cli.md#omega-web)

You run Omega's local web chat, `omega web`, against a model endpoint you control, and drive its API the way its page does. Then you send the requests another website or a DNS-rebinding page would send, and see them refused before any turn runs.

The recipe starts the real CLI with `--backend gateway`, which talks to any OpenAI-compatible Chat Completions endpoint. Here the endpoint is a small local server that answers with the recipe's model. It sends a JSON turn and a streamed turn in one session, then reads the tools, posture and traces views.

## When to use

- **You want to chat with an agent in a browser on your own machine.** See [2. Start the real CLI with only the variables it needs](#2-start-the-real-cli-with-only-the-variables-it-needs).
- **You drive the chat's HTTP API from code.** See [3. Talk to it the way the page does](#3-talk-to-it-the-way-the-page-does).
- **You must know that other websites cannot drive it.** See [4. What a hostile page gets](#4-what-a-hostile-page-gets).

## When not to use

- **You build a chat page for your own users.** Use [Build a web chat app](../../../docs/public-docs/tutorials/web-chat-app.md).
- **You work in the terminal.** Use [Work with the terminal agent](../../../docs/public-docs/tutorials/terminal-agent.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root. [Installation](../../../docs/public-docs/get-started/installation.md) lists what you need.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/72-local-web-gui/index.test.mjs -->
```bash
node examples/cookbook/72-local-web-gui/index.mjs
```

Both servers listen on random ports, shown here as `PORT`. The browser tool count, `B`, and the tool notes, `NOTES`, depend on the machine:

<!-- output-of: node examples/cookbook/72-local-web-gui/index.mjs | sed -E 's/127\.0\.0\.1:[0-9]+/127.0.0.1:PORT/g; s/ \+ [0-9]+ browser_\*/ + B browser_*/g; s/^(\/api\/tools notes:) .*/\1 NOTES/' -->
```text
omega web --backend gateway at http://127.0.0.1:PORT; model endpoint http://127.0.0.1:PORT/v1
no session: GET /api/traces 401 unauthorized; wrong token 401
sign in: GET /?token=... 303 to /#s=<redacted>, set-cookie none; the same token again 403
GET /: 200 text/html; charset=utf-8
turn 1, POST /api/chat: "Noted: "Hi! What can you help me with?". Ask me anything about this workspace." (1214 tokens)
turn 2, POST /api/chat/stream: 1 delta frame(s), then done: "This session has 2 messages from you. The first was "Hi! What can you help me with?"."
model calls: 2, stream=true,true; tools offered: 17 + B browser_*
/api/tools: 17 + B browser_* tools; /api/posture: sandbox denies rm,sudo,shutdown,reboot,mkfs,dd; approvals: fail-closed
/api/tools notes: NOTES
/api/traces: 2 runs, newest first: "What was my first message?", "Hi! What can you help me with?"
cross-site POST: 403 forbidden; DNS-rebinding GET /api/traces: 403, GET /: 403; Host localhost: 200
model calls during the refused requests: 0; runs recorded: 2
stopped with SIGINT: exit 0
```
The model is offered 17 tools, plus the `browser_*` tools when `omega web` finds a Playwright Chromium or a supported system Chrome, Chromium or Edge. The recipe gives it a throwaway `HOME`, so only a system browser such as `/usr/bin/google-chrome` counts here. With one, `B` is 23 and the notes line says `none`. Without one, `B` is 0 and the notes line gives the reason from `/api/tools`: ``browser: unavailable (no Playwright Chromium or supported system Chrome/Chromium/Edge executable; run `npx -y playwright@1.65.1 install chromium`; `omega doctor` shows what is missing)``. For an `omega web` you start yourself, `npx -y playwright@1.65.1 install chromium` installs one; `--tools core` leaves the browser tools out.

A scripted model answers behind the endpoint, and its token counts are scripted. To open the page in a browser instead, start the server yourself. With no `--backend` it uses the built-in offline echo model, which repeats your message:

<!-- verified-by: examples/cookbook/72-local-web-gui/index.test.mjs -->
```bash
mkdir -p /tmp/omega-web-demo
node packages/cli/dist/index.js web --port 8919 --workspace /tmp/omega-web-demo
```

`omega web` prints `Omega Chat web GUI running at http://127.0.0.1:8919/?token=<token>`. Open that address: the first request redirects to `/#s=<session>` with no `Set-Cookie` header, the page clears the fragment via `history.replaceState`, and every `/api/` request sends `x-omega-web-session`. The token works once, and a new start has a new one. Stop it with Ctrl-C. The test runs the same command with `--port 0` and a temporary workspace.

A directory with no trust decision runs reduced, and `omega web` says so on stderr: `omega web: this directory is running REDUCED (directory trust), so commands and network tools ask before they run, and nobody here can answer, so they are refused.` Reads inside the workspace, such as `file_list`, still run; shell commands and web fetches are refused. To lift it, run `omega permissions trust-directory trusted` in `/tmp/omega-web-demo` at a terminal and answer `y`. From the repository root that is `(cd /tmp/omega-web-demo && node "$OLDPWD/packages/cli/dist/index.js" permissions trust-directory trusted)`. Then restart `omega web`. [Directory trust](../../../docs/public-docs/chat/sandbox-and-safety-trust.md#directory-trust) has the details.
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/72-local-web-gui/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/72-local-web-gui/index.mjs
```

The recipe passes a placeholder gateway key to the `omega web` child process, not the model provider's credential. The recipe's endpoint forwards each request to the live model. The run is capped at 24 model calls: one per turn, plus the steps a real model takes when it calls one of the tools it is offered. The keyless run stays at two. A turn that needs more than the cap comes back as an error, and the recipe prints it and exits 1.

To serve your own endpoint, set the three `OMEGA_MODEL_*` variables and pass `--backend gateway`. Not run by CI:

```text
OMEGA_MODEL_BASE_URL=http://127.0.0.1:8000/v1 OMEGA_MODEL=your-model OMEGA_MODEL_API_KEY=your-key \
node packages/cli/dist/index.js web --backend gateway --port 8919 --workspace /tmp/omega-web-demo
```
<!-- /tabs -->

## How it works

### 1. The model endpoint

<details><summary>Imports</summary>

<!-- include: examples/cookbook/72-local-web-gui/index.mjs#L17-L23 -->
```js
 *
 *     node examples/cookbook/72-local-web-gui/index.mjs
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
```

</details>

<!-- include: examples/cookbook/72-local-web-gui/index.mjs#L75-L81 -->
```js
  };
}

export function startModelEndpoint(model = createModel(), requests = 2) {
  const answer = async (body) => {
    const reply = await model.generate(toModelRequest(body, model));
    return { content: typeof reply.content === "string" ? reply.content : "", toolCalls: reply.toolCalls ?? [], usage: reply.usage };
```

`--backend gateway` builds an OpenAI-compatible provider from three variables: `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL` and `OMEGA_MODEL_API_KEY`. In production you point them at a server you run, such as vLLM, Ollama, LM Studio or a LiteLLM proxy.

The recipe's endpoint is [`startFakeOpenAIServer`](../../../docs/public-docs/reference/core/testing.md#startfakeopenaiserver) from `@omega/core/testing`. It answers `POST /chat/completions` in plain JSON or as server-sent events, and records every request body. `toModelRequest` turns each body into the request a provider takes, so the same endpoint can answer with the scripted model or with Gemini. It answers at most two requests; a third gets a `500`, so an unexpected model call fails the test instead of passing unnoticed.

<details><summary>Source</summary>

The gateway backend and its variables (`packages/cli/src/web-command.ts:196-203`, `packages/core/src/framework.ts:4366-4433`).

</details>

### 2. Start the real CLI with only the variables it needs

<!-- include: examples/cookbook/72-local-web-gui/index.mjs#L173-L188 -->
```js
 */
export async function signIn(web) {
  const reply = await call(web, { path: web.launchPath });
  const tokenMatch = /^\/#s=([A-Za-z0-9_-]+)$/.exec(String(reply.headers.location ?? ""));
  if (reply.status !== 303 || reply.headers["set-cookie"] !== undefined || !tokenMatch) throw new Error(`sign-in was refused: ${reply.status} ${reply.text}`);
  web.sessionToken = tokenMatch[1];
  const setCookie = reply.headers["set-cookie"];
  return { status: reply.status, location: "/#s=<redacted>", setCookie, hasSessionToken: true };
}

const JSON_HEADERS = { "content-type": "application/json" };

/** One JSON turn, as the page sends it (same-origin: its Origin is the server's own). */
export function chat(web, message, { sessionId = "demo" } = {}) {
  return call(web, { method: "POST", path: "/api/chat", headers: { ...JSON_HEADERS, origin: web.url }, body: { message, sessionId } });
}
```

`startOmegaWeb` runs `node packages/cli/dist/index.js web --port 0 --workspace <temp dir> --backend gateway` and waits for `Omega Chat web GUI running at http://127.0.0.1:<port>/?token=<token>`. `signIn` then opens that address, as a browser does, and keeps the fragment session token it is given; `call` sends it in `x-omega-web-session` on every request. `--port 0`, or no `--port`, asks the OS for a free port. A value that is not an integer from 0 to 65535 exits 1 with `--port must be a number from 0 to 65535.`

`webEnv` builds the child's environment from scratch: `PATH`, a throwaway `HOME`, `OMEGA_NO_UPDATE_CHECK=1`, `OMEGA_OFFLINE=1` and the three model variables. Nothing else from your shell gets through, which matters here:

- `OMEGA_CHAT_LIVE` selects the gateway backend when no `--backend` is given, and any non-empty value counts. An explicit `--backend` always wins over it.
- `--backend gateway` without `OMEGA_MODEL_BASE_URL` exits 1 before binding, with the same message as `omega chat`.
- `OMEGA_CODE_WORKER_MIND_DIR` points the memory views at a store on disk.

<details><summary>Source</summary>

Backend selection (`packages/cli/src/web-command.ts:171-206`); the port check (`packages/cli/src/web-command.ts:1853-1859`); the on-disk store (`packages/cli/src/web-command.ts:1879-1884`).

</details>

### 3. Talk to it the way the page does

<!-- include: examples/cookbook/72-local-web-gui/index.mjs#L158-L171 -->
```js
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, contentType: res.headers["content-type"], headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

/**
 * Sign in the way a browser does: open the address omega web printed. The server answers 303 to `/#s=<session>`
```

| Route | What it does |
| --- | --- |
| `GET /` | The chat page |
| `POST /api/chat` `{ message, sessionId?, image? }` | Runs one turn and answers `{ reply, runId, usage? }`. Without `sessionId`, the turn joins the session `web` |
| `POST /api/chat/stream` | The same turn as server-sent events: `data: {"delta":…}` frames as the model streams, then `data: {"done":true,"reply":…,"runId":…}`, or `data: {"error":…}` |
| `GET /api/traces` | The last 100 runs, newest first, with the tools used and the total tokens |
| `GET /api/tools`, `GET /api/posture` | The tools the agent is offered, and the sandbox and approval posture |
| `GET /api/memory`, `/api/learning`, `/api/overview`, `/api/ship`, `/api/organs`, `/api/capabilities`, `/api/surface-parity`; `POST /api/eval` | The page's other views, and eval cases |

A `sessionId` keys an in-memory history. Turn 2 uses the same one, so `omega web` sends the model the first question and answer before the new one, and the scripted reply counts two messages from you. The test checks exactly that in the second request the endpoint received. The streamed reply arrives as one `delta` frame because the recipe's endpoint sends each answer in one chunk.

<details><summary>Source</summary>

The routes (`packages/cli/src/web-command.ts:530-643`); the default session (`packages/cli/src/web-command.ts:687`); the trace cap (`packages/cli/src/web-command.ts:250`).

</details>

### 4. What a hostile page gets

<!-- include: examples/cookbook/72-local-web-gui/index.mjs#L195-L209 -->
```js
    .filter((block) => block.startsWith("data: "))
    .map((block) => JSON.parse(block.slice("data: ".length)));
  return { ...reply, frames };
}

// 5. The tour: two turns, the read-only views, then the requests a hostile page would send.
export async function runWebGuiTour({ model = createModel() } = {}) {
  const endpoint = await startModelEndpoint(model);
  const web = await startOmegaWeb({
    signedIn: false,
    args: ["--backend", "gateway"],
    env: webEnv({ OMEGA_MODEL_BASE_URL: endpoint.baseUrl, OMEGA_MODEL: model.id, OMEGA_MODEL_API_KEY: "local-endpoint-needs-no-key" })
  });
  const report = { url: web.url, endpoint: endpoint.baseUrl };
  try {
```

The GUI runs agent turns with file, shell and web tools, so neither another page in your browser nor another program on the machine may drive it. Each start prints an address with a one-time token. The first request to that address is answered `303` to `/#s=<session>` with no `Set-Cookie` header (preventing browser cookies from leaking to sibling loopback ports), the page clears the URL fragment with `history.replaceState`, and every `/api/` request without that `x-omega-web-session` header gets `401 {"error":"unauthorized"}`, even from loopback. A wrong token gets the same `401`; a token already used, or older than 10 minutes, gets a fixed `403`, and no answer repeats a token or a session. Before the session check, every request first passes two checks, and a failing request gets `403 {"error":"forbidden","reason":…}` before any route runs:

- **Another site.** A request that carries an `Origin` header must come from `http://<Host>`, the server's own page. A browser sends `Origin` on every cross-origin request, so a `text/plain` form post that needs no CORS preflight is refused too. Requests with no `Origin`, such as `curl`, are allowed.
- **DNS rebinding.** On a loopback bind, the `Host` header must name `127.0.0.1`, `localhost`, `[::1]` or the bind address. A rebinding page's `Host` is the attacker's own domain, so it is refused even for `GET /`. The port is not checked, so an SSH or editor port-forward to another local port still works.

The endpoint received no request while these ran, and the traces still list two runs: no turn started.

<details><summary>Source</summary>

The checks (`packages/cli/src/web-command.ts:343-395`) and where every request passes them (`packages/cli/src/web-command.ts:511-528`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - By default `omega web` serves its own agent, `omega-web-chat`, with fixed instructions, session memory and automatic learning. `omega web --spec <file>` serves your agent spec instead, on the server's model and web toolkit; its `tools` list can only narrow that toolkit.
> - It binds 127.0.0.1 unless you pass `--host`. The per-start token and its cookie-free session header stop other programs and users on the same machine that do not have the printed address, and the Origin and Host checks stop other websites and DNS rebinding. Anyone who can read the address `omega web` printed, such as in a shared terminal log, can sign in once. A non-loopback `--host` exits 1 unless `--allow-remote` is also given; then only the Origin check applies, and the server warns on stderr.
> - The model is offered the governed toolkit, every tool `/api/tools` lists, and those tools act in `--workspace` (by default the directory you start in) with no approval prompt. The sandbox keeps `.git`, `.env`, `.ssh`, `secrets` and `.omega`, and the home credential stores (`~/.ssh`, `~/.aws`, `~/.kube`, `~/.npmrc` and the others the sandbox docs list), off-limits and denies the listed commands; `--confine-shell auto`, the default, has macOS confine the shell to the workspace. Shell commands of low and moderate risk run; high and critical ones are refused.
> - A turn that reads as a task, and whose tools wrote a file or ran a command, gets an extra model call: an adversarial verifier on the same model. Short questions, and turns whose tools only read, skip it.
> - Sessions and traces live in memory and are gone when the process stops.
> - The backends are `echo` (the default), `gateway`, and the Omega Connect vendors such as `anthropic`, `openai`, `ollama` and `lmstudio`. A vendor with no credential exits 1 instead of falling back to echo. `vertex` serves Gemini on Vertex AI from the key file named by `OMEGA_VERTEX_SA` or `GOOGLE_APPLICATION_CREDENTIALS`, and exits 1 without one.

<details><summary>Source</summary>

The built-in agent (`packages/cli/src/web-command.ts:138-150`) and `--spec` (`packages/cli/src/web-agent-spec.ts:31-35`); the host warning (`packages/cli/src/web-command.ts:1855-1861`); the sandbox, its denied commands and paths (`packages/cli/src/web-command.ts:66-95`) and the default workspace (`packages/cli/src/web-command.ts:415`); the shell approval rule (`packages/cli/src/web-approval-gate.ts:106-130`); the verifier skipped for conversational turns and read-only runs (`packages/cli/src/chat/omega-runtime.ts:673-683`, `packages/cli/src/chat/omega-runtime.ts:699-712`); the vendor list (`packages/cli/src/connect/backend.ts:376`); the vendor refusal (`packages/cli/src/web-command.ts:181-195`).

</details>

## Try this

- Send turn 2 in another session: `chatStream(web, "What was my first message?", { sessionId: "other" })`. The model no longer sees turn 1, the reply counts one message, and the recipe's test fails.
- Ask the echo server a question with `curl -X POST http://127.0.0.1:8919/api/chat -d '{"message":"hello there"}'`. It answers `Echo: hello there`, and the run lands in the `web` session.
- Add `-H 'Origin: https://example.com'` to that `curl`. The request is refused with `403` before the turn runs.

## Next

<!-- cards -->
- [Local web GUI](../../../docs/public-docs/deploy/web-gui.md): every option of `omega web`, its security and its HTTP API.
- [See your run](../../../docs/public-docs/get-started/see-your-run.md): read a run's trace, then open it in the console.
- [04 · OpenAI-compatible endpoint](../04-openai-compatible-endpoint/README.md): the same kind of endpoint, used from the SDK.
- [06 · Streaming agent](../06-streaming-agent/README.md): stream deltas from your own code instead of over SSE.
<!-- /cards -->
