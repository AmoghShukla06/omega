# The omega web GUI on your own model endpoint

## What it does

`omega web` serves a chat page and a small JSON and SSE API from one local process. This entry starts the real CLI with `--backend gateway`, which talks to any OpenAI-compatible Chat Completions endpoint (vLLM, Ollama, LM Studio, a LiteLLM proxy). It then drives the API the way the page does: a JSON turn, a streamed turn in the same session, the tools, posture and traces views. First it signs in the way a browser does: `omega web` prints an address with a one-time token, the first request to it redirects to `/#s=<session>` with no `Set-Cookie` header, and every `/api/` request sends that session in `x-omega-web-session`. Last it sends the requests another website or a DNS-rebinding page would send, and a request with no session, and shows they are refused before any turn runs.

## Run it with no key

```bash
omega hub run local-web-gui
```

The endpoint is a local server that answers each request with a scripted model. The CLI, the sessions, the streaming and the refusals are real.

It prints:

```text
omega web --backend gateway at http://<redacted>; model endpoint http://<redacted>/v1
no session: GET /api/traces 401 unauthorized; wrong token 401
sign in: GET /?token=... 303 to /#s=<redacted>, set-cookie none; the same token again 403
GET /: 200 text/html; charset=utf-8
turn 1, POST /api/chat: "Noted: "Hi! What can you help me with?". Ask me anything about this workspace." (1214 tokens)
turn 2, POST /api/chat/stream: 1 delta frame(s), then done: "This session has 2 messages from you. The first was "Hi! What can you help m...
model calls: 2, stream=true,true; tools offered: 16 (and browser tools: 19, where a Playwright browser is installed)
/api/tools: 17 tools (and browser tools: 19, where a Playwright browser is installed); /api/posture: sandbox denies rm,sudo,shutdown,reboot,mkfs,dd; approvals: fail-closed
/api/traces: 2 runs, newest first: "What was my first message?", "Hi! What can you help me with?"
cross-site POST: 403 forbidden; DNS-rebinding GET /api/traces: 403, GET /: 403; Host localhost: 200
model calls during the refused requests: 0; runs recorded: 2
stopped with SIGINT: exit 0
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run local-web-gui --live openai:gpt-4o-mini
```

The endpoint answers with your model, capped at two calls, one per turn.

## How it works

- `startModelEndpoint` is a tiny OpenAI-compatible server backed by `liveOrScripted`.
- `startOmegaWeb` runs the CLI in a child process with a throwaway HOME and workspace, then `signIn` opens the printed launch address and keeps the fragment session token, which `call` sends in `x-omega-web-session`.
- `runWebGuiTour` calls the API and prints each result, then the requests with no session and the hostile requests.
- Set `OMEGA_BIN` to run a different CLI build.
- Teaching version with more detail: cookbook recipe 72 in the Omega repository.

## Make it yours

- Point `--backend gateway` at your own endpoint instead of the stand-in.
- Add the refusals your own deployment needs to the tour.

After a change, run the test and record the demo again:

```bash
omega hub check local-web-gui --record
```
