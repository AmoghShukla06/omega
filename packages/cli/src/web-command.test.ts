import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, createProvenanceStampingMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent, type OmegaSpeechProvider } from "@omega/core";
import * as core from "@omega/core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, Server as HttpServer } from "node:http";
import * as https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildTurnInput, createWebChatServer, WEB_ECHO_NOTICE, WEB_ECHO_TERMINAL_NOTE, webCommand, webRequestForbiddenReason, type WebChatServerHandle } from "./web-command.js";

vi.mock("node:https", async () => {
  const actual = await vi.importActual<typeof import("node:https")>("node:https");
  return { ...actual, createServer: vi.fn(actual.createServer) };
});

/**
 * A vision-capable fixture provider that records the content parts of the last user message.
 *
 * The web surface builds the shared local organ stack, which includes the model-skeptic adversarial
 * verifier — a MODEL asked to refute the answer, whose reply must carry a `VERDICT:` line. A stub
 * that answers every prompt with one fixed string is not a model: it would be read as "could not
 * confirm", refuting the turn and exhausting the repair budget. The skeptic branch below keeps this
 * fixture a plausible model so the test measures what it is about (an image part reaching the
 * provider) instead of measuring the verifier.
 */
class VisionCaptureProvider implements ModelProvider {
  readonly id = "vision-fixture";
  readonly supports = ["text", "image"] as const;
  lastParts: unknown = undefined;
  private capture(request: ModelRequest): void {
    const last = [...request.messages].reverse().find((m) => m.role === "user");
    this.lastParts = last?.content;
  }
  /** True for the skeptic's own call, which must not be recorded as the user's turn. */
  private isVerifierPrompt(request: ModelRequest): boolean {
    const last = [...request.messages].reverse().find((m) => m.role === "user");
    const text = typeof last?.content === "string"
      ? last.content
      : (last?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
    return text.includes("VERDICT:");
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (this.isVerifierPrompt(request)) return { content: "VERDICT: CORRECT" };
    this.capture(request);
    return { content: "saw it" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (this.isVerifierPrompt(request)) {
      yield { kind: "model.stream.completed", response: { content: "VERDICT: CORRECT" } };
      return;
    }
    this.capture(request);
    yield { kind: "model.stream.delta", content: "saw it" };
    yield { kind: "model.stream.completed", response: { content: "saw it" } };
  }
}

describe("omega web — dependency-free web chat GUI", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it("says plainly when the page runs on the echo test model, and how to connect a real one", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    expect(handle.model).toBe("echo");
    const echoHtml = await (await fetch(`${handle.url}/`)).text();
    expect(echoHtml).toContain('id="echo-banner"');
    expect(echoHtml).toContain(WEB_ECHO_NOTICE);
    expect(echoHtml).toContain("<code>omega web --backend anthropic</code>");
    expect(echoHtml).toContain("<code>omega web --backend claude-code --model sonnet</code>");
    expect(WEB_ECHO_TERMINAL_NOTE).toContain(WEB_ECHO_NOTICE);
    await handle.close();
    handle = await createWebChatServer({ provider: new VisionCaptureProvider() });
    expect(handle.model).toBe("vision-fixture");
    const realHtml = await (await fetch(`${handle.url}/`)).text();
    expect(realHtml).not.toContain('id="echo-banner"');
  });

  it("shows a microphone control and the browser recording path", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const html = await (await fetch(`${handle.url}/`)).text();
    expect(html).toContain('id="voice"');
    expect(html).toContain("getUserMedia");
    expect(html).toContain("/api/speech/transcribe");
    expect(html).toContain("Voice input is not configured");
  });

  it("transcribes a recorded data URL for review in the composer", async () => {
    const transcribe = vi.fn(async (input: { audio: Uint8Array; mimeType?: string; filename?: string }) => {
      expect(input.audio).toEqual(new Uint8Array([1, 2, 3]));
      return { text: "  transcribed prompt  " };
    });
    const speech = {
      id: "speech-fixture",
      supports: ["audio", "text"] as const,
      transcribe,
      synthesize: async () => ({ audio: new Uint8Array(), format: "wav", contentType: "audio/wav" })
    } satisfies OmegaSpeechProvider;
    handle = await createWebChatServer({ backend: "echo", speechProvider: speech });
    const response = await apiFetch(handle, "/api/speech/transcribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ audio: "data:audio/webm;codecs=opus;base64,AQID", mimeType: "audio/webm;codecs=opus" })
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ text: "transcribed prompt" });
    expect(transcribe).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "audio/webm;codecs=opus", filename: "voice.webm" }));
  });

  it("serves a self-contained HTML page (no build step / framework) on GET /", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const resp = await fetch(`${handle.url}/`);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toMatch(/text\/html/);
    const html = await resp.text();
    expect(html).toContain("<title>Omega Chat</title>");
    expect(html).toContain("/api/chat"); // the client posts here
    expect(html).toContain('rel="manifest"'); // installable app metadata
    expect(html).toContain("navigator.clipboard"); // copy responses on mobile
    expect(html).toContain("Notification"); // completion notifications
    expect(html).toContain("serviceWorker.register"); // offline shell registration
    expect(html).toContain("Omega Chat"); // header
    expect(html).toContain('id="tab-memory"'); // the Memory tab (native-memory differentiator)
    expect(html).toContain('id="tab-tools"'); // the Tools tab (governed-capability surface)
    expect(html).toContain('id="tab-safety"'); // the Safety tab (protection-design surface)
    expect(html).toContain('id="tab-home"'); // the Command Center anchor
    expect(html).toContain('id="tab-eval"'); // the Evaluate tab
    expect(html).toContain('id="tab-ship"'); // the Ship tab (release readiness)
    expect(html).toContain('id="tab-learning"'); // the Learning tab (continual-learning differentiator)
    expect(html).toContain("<button class=\"tab\" id=\"tab-learning\" type=\"button\">Conventions</button>");
    expect(html).toContain("No convention records listed. This view lists stored convention-tagged or procedural records; it does not report later use.");
    expect(html).toContain(" stored convention/procedural record(s) — newest first. This view lists records and tags; it does not report later use.");
    expect(html).toContain("crypto.getRandomValues"); // session ids stay unique on plain-http LAN pages
    expect(html).not.toContain("Math.random().toString(36)");
    expect(html).not.toContain('id="tab-build"'); // agent creation belongs to managed Workforce
    // It is dependency-free: no script src / CDN / framework import.
    expect(html).not.toMatch(/<script\s+src=/i);
  });

  it("uses direct HTTPS and keeps the one-time launch URL on HTTPS when certificate paths are supplied", async () => {
    const cert = path.join(tmpdir(), `omega-web-cert-${Date.now()}.pem`);
    const key = path.join(tmpdir(), `omega-web-key-${Date.now()}.pem`);
    writeFileSync(cert, "fixture certificate");
    writeFileSync(key, "fixture key");
    const secureServer = vi.spyOn(https, "createServer").mockImplementation(((options: unknown, listener: unknown) => {
      expect(options).toMatchObject({ cert: expect.any(Buffer), key: expect.any(Buffer) });
      return new HttpServer(listener as never) as never;
    }) as never);
    try {
      handle = await createWebChatServer({ backend: "echo", tlsCert: cert, tlsKey: key });
      expect(handle.url).toMatch(/^https:\/\//);
      expect(handle.launchUrl).toMatch(/^https:\/\//);
      expect(secureServer).toHaveBeenCalledTimes(1);
    } finally {
      await handle?.close();
      handle = undefined;
      secureServer.mockRestore();
      rmSync(cert, { force: true });
      rmSync(key, { force: true });
    }
  });

  it("rejects a partial direct HTTPS configuration before binding", async () => {
    await expect(createWebChatServer({ backend: "echo", tlsCert: "/tmp/omega-web-cert.pem" })).rejects.toThrow("must be provided together");
  });

  it("serves a browser <script> that actually PARSES (regression: template-literal escaping)", async () => {
    // The inline GUI is a single <script>. If a string literal in the page template is mis-escaped
    // (e.g. "\n\n" written so the template literal emits a RAW newline inside a JS string), the whole
    // script is a SyntaxError and EVERY interaction silently dies (chat, tab switching) while all the
    // server-side HTML assertions above still pass. This caught exactly that: parse the served script.
    handle = await createWebChatServer({ backend: "echo" });
    const html = await (await fetch(`${handle.url}/`)).text();
    const match = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/);
    expect(match).toBeTruthy();
    const script = match![1]!;
    expect(script.length).toBeGreaterThan(1000);
    // new Function parses the body without executing it; a syntax error throws here.
    expect(() => new Function(script)).not.toThrow();
  });

  it("GET /api/learning surfaces LEARNED conventions (tagged), distinct from raw memory", async () => {
    const memory = new InMemoryMemoryStore();
    // A learned convention (the 2B shape: tagged convention/learned) + a plain session record.
    await memory.put({ scope: "workspace", workspaceId: "ws_web", content: "always use ISO-8601 dates", tags: ["convention", "learned", "project"], importance: 0.8 });
    await memory.put({ scope: "session", sessionId: "session_web", content: "the user said hi", tags: ["chat"], importance: 0.2 });
    handle = await createWebChatServer({ backend: "echo", memory });
    const data = (await (await apiFetch(handle, `/api/learning`)).json()) as {
      learning: Array<{ content: string; tags: string[] }>;
      total: number;
    };
    // Only the convention surfaces in Learning (not the plain chat record).
    expect(data.total).toBe(1);
    expect(data.learning[0]?.content).toContain("ISO-8601");
    expect(data.learning[0]?.tags).toContain("convention");
  });

  it("GET /api/ship returns an honest fail-closed release-readiness preview with real gates", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const data = (await (await apiFetch(handle, `/api/ship`)).json()) as {
      ship: { ready: boolean; decision: string; gates: Array<{ id: string; status: string; required: boolean }>; note: string };
    };
    // The default web agent (instructions + model + session memory + governed sandbox/approval) is ready.
    expect(data.ship.ready).toBe(true);
    expect(data.ship.decision).toMatch(/promotable/);
    const ids = data.ship.gates.map((g) => g.id);
    expect(ids).toContain("instructions");
    expect(ids).toContain("approval_fail_closed");
    expect(data.ship.gates.every((g) => g.required)).toBe(true);
    // It is honest about NOT being the full GA bar.
    expect(data.ship.note).toMatch(/release registry|proof receipts/i);
  });

  it("POST /api/eval really runs each case through the agent and returns a case-level scorecard", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const resp = await apiFetch(handle, `/api/eval`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cases: [
          { input: "hello world", expectContains: "hello" }, // echo "Echo: hello world" → passes
          { input: "xyz", expectContains: "NOTPRESENT" }, // → fails
          { input: "anything", expectContains: "" } // no expectation → passes (just runs)
        ]
      })
    });
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { eval: { results: Array<{ input: string; passed: boolean; output: string }>; passed: number; total: number } };
    expect(data.eval.total).toBe(3);
    expect(data.eval.passed).toBe(2);
    const first = data.eval.results.find((r) => r.input === "hello world");
    expect(first?.passed).toBe(true);
    expect(first?.output).toContain("hello world"); // it actually ran (echo output)
    expect(data.eval.results.find((r) => r.input === "xyz")?.passed).toBe(false);
  });

  it("GET /api/overview is the Command Center read model (model, runs, remembered, safety, surfaces)", async () => {
    handle = await createWebChatServer({ backend: "echo", memory: new InMemoryMemoryStore() });
    const data = (await (await apiFetch(handle, `/api/overview`)).json()) as {
      overview: { agent: string; model: string; runs: number; remembered: number; safety: { approval: string }; surfaces: string[] };
    };
    expect(data.overview.agent).toBe("Omega Web Chat");
    expect(typeof data.overview.runs).toBe("number");
    expect(data.overview.remembered).toBe(0);
    expect(data.overview.safety.approval).toBe("fail-closed");
    expect(data.overview.surfaces).toContain("memory");
    expect(data.overview.surfaces).toContain("safety");
    expect(data.overview.surfaces).toContain("eval");
    expect(data.overview.surfaces).not.toContain("build");
  });

  it("GET /api/organs is a read-only context-rot view: structured, counts real runs, empty when no rot fired", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    // Drive one real run; the echo backend has no rot detector, so no context-rot signal fires —
    // the organs view must therefore be present + well-formed with zero events (honest: it never
    // fabricates organ activity), while still counting the observed run.
    await apiFetch(handle, `/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello", sessionId: "organ-s" })
    });
    const data = (await (await apiFetch(handle, `/api/organs`)).json()) as {
      organs: { contextRot: { events: unknown[]; total: number; runsAffected: number; runsObserved: number; note: string } };
    };
    expect(Array.isArray(data.organs.contextRot.events)).toBe(true);
    expect(data.organs.contextRot.total).toBe(0);
    expect(data.organs.contextRot.runsAffected).toBe(0);
    expect(data.organs.contextRot.runsObserved).toBe(1); // the chat run was observed
    expect(typeof data.organs.contextRot.note).toBe("string");
  });

  it("the Traces renderer references the read-only /api/organs view", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const html = await (await fetch(`${handle.url}/`)).text();
    expect(html).toContain("/api/organs");
  });

  it("GET /api/posture surfaces the REAL protection posture (sandbox anti-leak + fail-closed approval)", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const data = (await (await apiFetch(handle, `/api/posture`)).json()) as {
      posture: {
        sandbox: { rootConfined: boolean; inheritEnv: boolean; forbiddenPaths: string[]; deniedCommands: string[] };
        approval: { policy: string; autoApprove: string[]; denied: string[] };
        memory: { scope: string };
      };
    };
    expect(data.posture.sandbox.rootConfined).toBe(true);
    expect(data.posture.sandbox.inheritEnv).toBe(false);
    expect(data.posture.sandbox.forbiddenPaths).toContain(".env"); // anti-leak is real
    expect(data.posture.sandbox.deniedCommands).toContain("rm");
    expect(data.posture.approval.policy).toBe("fail-closed");
    expect(data.posture.approval.denied).toContain("critical");
    expect(data.posture.approval.denied).toContain("moderate"); // the gate refuses it, so the tab says so
    expect(data.posture.approval.autoApprove).not.toContain("moderate");
    expect(data.posture.memory.scope).toBe("session");
  });

  it("GET /api/tools surfaces the governed capability surface with risk + access mode", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const data = (await (await apiFetch(handle, `/api/tools`)).json()) as {
      tools: Array<{ name: string; risk: string; readOnly: boolean; destructive: boolean }>;
      total: number;
    };
    expect(data.total).toBeGreaterThan(0);
    const names = data.tools.map((t) => t.name);
    expect(names).toContain("file_read");
    expect(names).toContain("terminal_exec");
    expect(data.tools.find((t) => t.name === "file_read")?.readOnly).toBe(true);
    expect(data.tools.find((t) => t.name === "terminal_exec")?.destructive).toBe(true);
  });

  it("GET /api/tools carries web_search on a box with no Brave key — exactly once", async () => {
    // The GUI shipped with NO web search of any kind. Discovery attaches `web_search` only when a
    // Brave key is present, and the keyless fallback that makes it work out of the box lived inside
    // `chat/tool-runtime.ts`, so it reached the terminal only. Measured on the clean HEAD build:
    // `omega chat` 41 tools, `omega web` 10, no `web_search` — the browser surface could not search
    // at all and nothing said so. `buildLocalSurfaceTools` states the invariant for both surfaces.
    delete process.env.OMEGA_BRAVE_API_KEY;
    delete process.env.BRAVE_API_KEY;
    handle = await createWebChatServer({ backend: "echo" });

    const data = (await (await apiFetch(handle, `/api/tools`)).json()) as {
      tools: Array<{ name: string }>;
    };
    const searchTools = data.tools.filter((tool) => tool.name === "web_search");

    // Present at all — the regression. Exactly once — a second one would let dispatch pick between
    // a keyed provider and the keyless default by position.
    expect(searchTools).toHaveLength(1);
  });

  it("GET /api/memory surfaces governed memory records (scope + content) from the wired store", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({ scope: "session", sessionId: "session_web", content: "the user prefers TypeScript", tags: ["preference"], importance: 0.6 });
    handle = await createWebChatServer({ backend: "echo", memory });
    const data = (await (await apiFetch(handle, `/api/memory`)).json()) as {
      memory: Array<{ scope: string; content: string; tags: string[] }>;
      total: number;
    };
    expect(data.total).toBeGreaterThanOrEqual(1);
    const hit = data.memory.find((r) => r.content.includes("TypeScript"));
    expect(hit).toBeDefined();
    expect(hit!.scope).toBe("session");
    expect(hit!.tags).toContain("preference");
  });

  it("GET /api/memory surfaces write provenance (where the memory came from)", async () => {
    const memory = createProvenanceStampingMemoryStore(new InMemoryMemoryStore(), { source: "unified-mind", writerAgentId: "agent_x" });
    await memory.put({ scope: "session", sessionId: "session_web", content: "remembered via the shared mind", tags: [], importance: 0.6 });
    handle = await createWebChatServer({ backend: "echo", memory });
    const data = (await (await apiFetch(handle, `/api/memory`)).json()) as {
      memory: Array<{ content: string; provenance: { source: string; writerAgentId?: string } | null }>;
    };
    const hit = data.memory.find((r) => r.content.includes("shared mind"));
    expect(hit?.provenance?.source).toBe("unified-mind");
    expect(hit?.provenance?.writerAgentId).toBe("agent_x");
  });

  it("GET /api/memory provenance is null for unstamped records", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({ scope: "session", sessionId: "session_web", content: "plain record", tags: [], importance: 0.5 });
    handle = await createWebChatServer({ backend: "echo", memory });
    const data = (await (await apiFetch(handle, `/api/memory`)).json()) as {
      memory: Array<{ content: string; provenance: unknown }>;
    };
    expect(data.memory.find((r) => r.content.includes("plain record"))?.provenance).toBeNull();
  });

  it("GET /api/memory is empty (not an error) for a fresh server", async () => {
    handle = await createWebChatServer({ backend: "echo", memory: new InMemoryMemoryStore() });
    const resp = await apiFetch(handle, `/api/memory`);
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { memory: unknown[]; total: number };
    expect(data.total).toBe(0);
    expect(data.memory).toEqual([]);
  });

  it("one correction in a chat turn shows up in the Learning tab: the web agent promotes a lesson at once", async () => {
    // A model that, like a real one told "always ...", reports the correction as a learning signal.
    const correcting: ModelProvider = {
      id: "correction-fixture",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const last = [...request.messages].reverse().find((m) => m.role === "user");
        if (typeof last?.content === "string" && last.content.includes("VERDICT:")) return { content: "VERDICT: CORRECT" };
        return {
          content: "Understood: dates in ISO-8601 from now on.",
          learningSignals: [{ kind: "user_correction", content: "Always write dates in ISO-8601.", confidence: 0.9, tags: ["convention"] }]
        };
      }
    };
    const memory = new InMemoryMemoryStore();
    handle = await createWebChatServer({ provider: correcting, memory });
    const resp = await apiFetch(handle, `/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Always write dates in ISO-8601.", sessionId: "s-learn" })
    });
    expect(resp.status).toBe(200);
    const data = (await (await apiFetch(handle, `/api/learning`)).json()) as { learning: Array<{ content: string }>; total: number };
    expect(data.learning.map((item) => item.content)).toEqual([expect.stringContaining("ISO-8601")]);
  });

  it("POST /api/chat drives the runtime and returns the turn reply (offline echo)", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const resp = await apiFetch(handle, `/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello web", sessionId: "s1" })
    });
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { reply: string; runId: string };
    expect(data.reply).toContain("Echo: hello web"); // the runtime ran end to end over HTTP
    expect(typeof data.runId).toBe("string");
  });

  it("carries per-session history across requests (the same runtime contract as the CLI)", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const post = (message: string) =>
      apiFetch(handle!, `/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message, sessionId: "s2" })
      }).then((r) => r.json() as Promise<{ reply: string }>);
    await post("first");
    const second = await post("second");
    // The echo provider echoes the latest input; the point is the second request succeeds against the
    // same in-memory session (history carried) — distinct sessionIds are isolated.
    expect(second.reply).toContain("Echo: second");
  });

  it("--backend anthropic resolves a real provider from an API-key env (web uses the same Connect path as chat)", async () => {
    // An isolated env with an Anthropic key + an empty OMEGA_HOME → the Connect env-key fallback
    // resolves an anthropic provider, so the web server starts on that backend (no echo).
    handle = await createWebChatServer({
      backend: "anthropic",
      env: { OMEGA_HOME: "/tmp/omega-web-noexist-" + Math.random().toString(36).slice(2), ANTHROPIC_API_KEY: "sk-ant-api03-WEBKEY" } as NodeJS.ProcessEnv
    });
    const html = await (await fetch(`${handle.url}/`)).text();
    // The page header reflects the resolved anthropic model (the default), not "echo".
    expect(html).toMatch(/model: claude/);
  });

  it("FAIL-CLOSED: --backend anthropic with NO credential throws (no silent echo fallback)", async () => {
    await expect(
      createWebChatServer({
        backend: "anthropic",
        env: { OMEGA_HOME: "/tmp/omega-web-nocred-" + Math.random().toString(36).slice(2) } as NodeJS.ProcessEnv
      })
    ).rejects.toThrow(/No anthropic credential|omega login|ANTHROPIC_API_KEY/);
  });

  it("POST /api/chat/stream streams tokens as SSE delta events then a done event with the reply", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const resp = await apiFetch(handle, `/api/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "stream this please", sessionId: "sse" })
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toMatch(/text\/event-stream/);
    const text = await resp.text(); // read the whole SSE body
    const events = text
      .split("\n\n")
      .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
      .filter((l): l is string => l !== undefined)
      .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
    const deltas = events.filter((e) => typeof e.delta === "string");
    const done = events.find((e) => e.done === true) as { reply?: string } | undefined;
    expect(deltas.length).toBeGreaterThan(0); // streamed token-by-token
    expect(done).toBeDefined();
    // The concatenated deltas equal the final reply (the echo of the input).
    const assembled = deltas.map((e) => e.delta as string).join("");
    expect(assembled).toContain("Echo: stream this please");
    expect(done?.reply).toContain("Echo: stream this please");
  });

  it("buildTurnInput constructs a multimodal ContentPart[] for a data-URL / https image, else a plain string", () => {
    // data URL → text part + base64 image part (mime + data extracted).
    const fromData = buildTurnInput("describe", "data:image/png;base64,AAAB");
    expect(Array.isArray(fromData)).toBe(true);
    const parts = fromData as unknown as Array<Record<string, unknown>>;
    expect(parts[0]).toMatchObject({ type: "text", text: "describe" });
    expect(parts[1]).toMatchObject({ type: "image", mimeType: "image/png", data: "AAAB" });
    // https URL → text + image-url part.
    const fromUrl = buildTurnInput("x", "https://ex.com/a.png") as unknown as Array<Record<string, unknown>>;
    expect(fromUrl[1]).toMatchObject({ type: "image", url: "https://ex.com/a.png" });
    // no image → a plain string (text path, unchanged).
    expect(buildTurnInput("hi", undefined)).toBe("hi");
    expect(buildTurnInput("hi", "")).toBe("hi");
  });

  it("native multimodal: an attached image reaches the model as an image content part (vision fixture)", async () => {
    const vision = new VisionCaptureProvider();
    handle = await createWebChatServer({ provider: vision });
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAAA";
    const resp = await apiFetch(handle, `/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "what is in this image?", sessionId: "mm", image: png })
    });
    expect(resp.status).toBe(200);
    // The provider received a ContentPart[] with a text part AND an image part (real multimodal turn).
    expect(Array.isArray(vision.lastParts)).toBe(true);
    const parts = vision.lastParts as Array<Record<string, unknown>>;
    expect(parts.some((p) => p.type === "text")).toBe(true);
    expect(parts.some((p) => p.type === "image")).toBe(true);
  });

  it("the page exposes an image-attach control (native multimodal input)", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const html = await (await fetch(`${handle.url}/`)).text();
    expect(html).toContain('id="img"');
    expect(html).toContain('accept="image/*"');
    expect(html).toMatch(/Attach an image/);
  });

  it("the trace viewer: /api/traces is empty initially, then records each completed run (run id + tokens)", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const empty = (await (await apiFetch(handle, `/api/traces`)).json()) as { traces: unknown[] };
    expect(empty.traces).toEqual([]);
    // Run a turn (non-stream + stream), then the traces log both, newest first.
    await apiFetch(handle, `/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "first run", sessionId: "t" }) });
    await apiFetch(handle, `/api/chat/stream`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "second run", sessionId: "t" }) });
    const data = (await (await apiFetch(handle, `/api/traces`)).json()) as { traces: Array<{ runId: string; input: string; reply: string }> };
    expect(data.traces.length).toBe(2);
    expect(data.traces[0]!.input).toBe("second run"); // newest first
    expect(typeof data.traces[0]!.runId).toBe("string");
    expect(data.traces[1]!.input).toBe("first run");
  });

  it("the page exposes a Traces tab", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const html = await (await fetch(`${handle.url}/`)).text();
    expect(html).toContain('id="tab-trace"');
    expect(html).toContain("/api/traces");
  });

  it("retires the standalone Builder surface and routes from omega web", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const html = await (await fetch(`${handle.url}/`)).text();
    expect(html).not.toContain('id="tab-build"');
    expect(html).not.toContain("/api/build");
    expect(html).not.toMatch(/Build agent|Visual Agent Builder/);

    const retiredRoutes = [
      { method: "GET", path: "/builder/canvas" },
      { method: "GET", path: "/api/agents" },
      { method: "POST", path: "/api/agent/save" },
      { method: "POST", path: "/api/build" },
      { method: "POST", path: "/api/build/round-trip" },
      { method: "POST", path: "/api/build-canvas" }
    ] as const;
    for (const route of retiredRoutes) {
      const response = await apiFetch(handle, `${route.path}`, route.method === "POST"
        ? { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }
        : undefined);
      expect(response.status).toBe(404);
    }
  });

  // The browser surface used to call `createOmega` with no organ wiring at all, so the GUI answered
  // out of a strictly leaner agent than `omega chat` — same runtime, same toolkit, no cognition, and
  // nothing anywhere that said so. This asserts CONSTRUCTION on the live runtime, not a claim in a
  // manifest: each flag is the presence of the actual runtime member in this process.
  it("builds the same cognitive organs the terminal chat builds", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const response = await apiFetch(handle, `/api/organs`);
    expect(response.status).toBe(200);
    const { organs } = await response.json() as {
      organs: { constructed: Record<string, boolean> };
    };

    expect(organs.constructed).toMatchObject({
      contextManager: true,
      curiosity: true,
      toolSkill: true,
      toolForge: false,
      pressure: true,
      embodiment: true,
      rotDetector: true
    });
    // Declared surface-specific, with a reason: ambient foraging and the EXECUTABLE tool forge are
    // off in the shared local profile (`CHAT_FLAGSHIP_ORGANS`), so the GUI matching the terminal
    // means matching those exclusions too — not quietly enabling more than the terminal has.
    expect(organs.constructed.foraging).toBe(false);
    expect(organs.constructed.toolForgeEngine).toBe(false);
  });

  it("still answers a turn with the organ stack wired in", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const response = await apiFetch(handle, `/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello" })
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { reply?: string; error?: string };
    expect(body.error).toBeUndefined();
    expect(typeof body.reply).toBe("string");
    expect(body.reply?.length ?? 0).toBeGreaterThan(0);
  });

  it("rejects an empty message + a bad path (bounded, fail-safe)", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const empty = await apiFetch(handle, `/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "   " })
    });
    expect(empty.status).toBe(400);
    const notFound = await fetch(`${handle.url}/nope`);
    expect(notFound.status).toBe(404);
  });

});

/** fetch an /api/ route on a started server, carrying its per-start session cookie. */
function apiFetch(h: WebChatServerHandle, apiPath: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cookie", h.cookie);
  return fetch(`${h.url}${apiPath}`, { ...init, headers });
}

/** Redeem the printed `running at <launchUrl>` once: the plain origin plus the session header from its URL fragment. */
async function redeemLaunchUrl(printed: string): Promise<{ readonly base: string; readonly headers: Record<string, string> }> {
  const resp = await fetch(printed, { redirect: "manual" });
  const loc = resp.headers.get("location") ?? "";
  const token = /^\/#s=([A-Za-z0-9_-]+)$/.exec(loc)?.[1] ?? "";
  return { base: new URL(printed).origin, headers: { "x-omega-web-session": token } };
}

/** A raw HTTP call to the local server with full header control (fetch cannot forge Host). */
function rawRequest(
  port: number,
  options: { readonly method: string; readonly path: string; readonly headers?: Record<string, string>; readonly body?: string }
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: options.method, path: options.path, headers: options.headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        data += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

// F-007: a hostile page could drive agent turns (grep + web_fetch) on the operator's machine, either
// cross-site (a text/plain POST needs no preflight) or through DNS rebinding (Host = the attacker's name).
describe("omega web — refuses cross-origin and DNS-rebinding requests", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  const chatBody = JSON.stringify({ message: "x", sessionId: "s" });

  async function traceCount(h: WebChatServerHandle): Promise<number> {
    const traces = await rawRequest(h.port, { method: "GET", path: "/api/traces", headers: { cookie: h.cookie } });
    return (JSON.parse(traces.body) as { traces: unknown[] }).traces.length;
  }

  it("a cross-site POST /api/chat (Origin https://evil.example, text/plain) is 403 and runs no turn", async () => {
    handle = await createWebChatServer({ backend: "echo", port: 0 });
    const resp = await rawRequest(handle.port, {
      method: "POST",
      path: "/api/chat",
      headers: { origin: "https://evil.example", cookie: handle.cookie, "content-type": "text/plain" },
      body: chatBody
    });
    expect(resp.status).toBe(403);
    expect(await traceCount(handle)).toBe(0);
  });

  it("a DNS-rebinding request (Host attacker.example) is 403 for both a turn and a read", async () => {
    handle = await createWebChatServer({ backend: "echo", port: 0 });
    const turn = await rawRequest(handle.port, {
      method: "POST",
      path: "/api/chat",
      headers: { host: `attacker.example:${handle.port}`, cookie: handle.cookie, origin: `http://attacker.example:${handle.port}`, "content-type": "text/plain" },
      body: chatBody
    });
    expect(turn.status).toBe(403);
    const read = await rawRequest(handle.port, { method: "GET", path: "/api/memory", headers: { host: "attacker.example", cookie: handle.cookie } });
    expect(read.status).toBe(403);
    expect(await traceCount(handle)).toBe(0);
  });

  it("a same-origin POST still runs the turn (127.0.0.1 and localhost), and GET / is still 200", async () => {
    handle = await createWebChatServer({ backend: "echo", port: 0 });
    const sameOrigin = await rawRequest(handle.port, {
      method: "POST",
      path: "/api/chat",
      headers: { origin: `http://127.0.0.1:${handle.port}`, cookie: handle.cookie, "content-type": "application/json" },
      body: JSON.stringify({ message: "hello same origin", sessionId: "s" })
    });
    expect(sameOrigin.status).toBe(200);
    expect((JSON.parse(sameOrigin.body) as { reply: string }).reply).toContain("Echo: hello same origin");
    const viaLocalhost = await rawRequest(handle.port, {
      method: "POST",
      path: "/api/chat",
      headers: { host: `localhost:${handle.port}`, cookie: handle.cookie, origin: `http://localhost:${handle.port}`, "content-type": "application/json" },
      body: JSON.stringify({ message: "hello localhost", sessionId: "s" })
    });
    expect(viaLocalhost.status).toBe(200);
    const page = await rawRequest(handle.port, { method: "GET", path: "/" });
    expect(page.status).toBe(200);
  });

  it("a non-loopback bind (--host 0.0.0.0) keeps the Origin check but cannot pin the Host", () => {
    expect(webRequestForbiddenReason({ bindHost: "0.0.0.0", host: "192.168.1.5:8919" })).toBeUndefined();
    expect(webRequestForbiddenReason({ bindHost: "0.0.0.0", host: "192.168.1.5:8919", origin: "http://192.168.1.5:8919" })).toBeUndefined();
    expect(webRequestForbiddenReason({ bindHost: "0.0.0.0", host: "192.168.1.5:8919", scheme: "https", origin: "https://192.168.1.5:8919" })).toBeUndefined();
    expect(webRequestForbiddenReason({ bindHost: "0.0.0.0", host: "192.168.1.5:8919", scheme: "https", origin: "http://192.168.1.5:8919" })).toMatch(/cross-origin/);
    expect(webRequestForbiddenReason({ bindHost: "0.0.0.0", host: "192.168.1.5:8919", origin: "https://evil.example" })).toMatch(/cross-origin/);
    // Plain HTTP behind a TLS-terminating proxy: the page, and so its Origin, is https://<host>.
    expect(webRequestForbiddenReason({ bindHost: "0.0.0.0", host: "chat.example.com", origin: "https://chat.example.com" })).toBeUndefined();
    expect(webRequestForbiddenReason({ bindHost: "127.0.0.1", host: "127.0.0.1@evil.example:8919" })).toMatch(/Host/);
    expect(webRequestForbiddenReason({ bindHost: "127.0.0.1", host: "[::1]:8919", origin: "http://[::1]:8919" })).toBeUndefined();
    expect(webRequestForbiddenReason({ bindHost: "127.0.0.1", host: "localhost:8919", origin: "null" })).toMatch(/cross-origin/);
  });
});

/** An OMEGA_HOME that does not exist, so no stored Connect credential or config leaks into a test. */
function isolatedWebEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { OMEGA_HOME: "/tmp/omega-web-env-" + Math.random().toString(36).slice(2), ...extra } as NodeJS.ProcessEnv;
}

describe("omega web — gateway model options", () => {
  async function captureGatewayOptions(options: Parameters<typeof createWebChatServer>[0]) {
    const stopped = new Error("gateway options captured");
    // Stop at the factory boundary: no server binding, transport, or live model is needed.
    const gateway = vi.spyOn(core, "gatewayModel").mockImplementation(() => { throw stopped; });
    try {
      await expect(createWebChatServer(options)).rejects.toBe(stopped);
      expect(gateway).toHaveBeenCalledTimes(1);
      return gateway.mock.calls[0]![0];
    } finally {
      gateway.mockRestore();
    }
  }

  it.each(["environment-model", undefined])("forwards an explicit model when OMEGA_MODEL is %s", async (environmentModel) => {
    const env = isolatedWebEnv({
      OMEGA_MODEL_BASE_URL: "https://gateway.example/v1",
      ...(environmentModel === undefined ? {} : { OMEGA_MODEL: environmentModel })
    });
    const options = await captureGatewayOptions({ backend: "gateway", model: "requested-model", env });
    expect(options).toEqual({ env, model: "requested-model" });
    expect(options?.env).toBe(env);
    expect(env.OMEGA_MODEL).toBe(environmentModel);
  });

  it.each(["environment-model", undefined])("preserves gateway environment/default options without an override when OMEGA_MODEL is %s", async (environmentModel) => {
    const env = isolatedWebEnv({
      OMEGA_MODEL_BASE_URL: "https://gateway.example/v1",
      ...(environmentModel === undefined ? {} : { OMEGA_MODEL: environmentModel })
    });
    const options = await captureGatewayOptions({ backend: "gateway", env });
    expect(options).toEqual({ env });
    expect(options?.env).toBe(env);
    expect(options).not.toHaveProperty("model");
  });
});

// W-014: the gateway backend fell back to the SDK placeholder https://models.example/v1 when no endpoint
// was set, and OMEGA_CHAT_LIVE (any value, even "0") overrode an explicit --backend echo. Terminal chat
// refuses the first (F-034) and ignores OMEGA_CHAT_LIVE whenever --backend is given.
describe("omega web — gateway backend resolution matches omega chat", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it("--backend gateway with no (or a blank) OMEGA_MODEL_BASE_URL is refused before binding", async () => {
    await expect(createWebChatServer({ backend: "gateway", env: isolatedWebEnv() }))
      .rejects.toThrow(/The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL/);
    await expect(createWebChatServer({ backend: "gateway", env: isolatedWebEnv({ OMEGA_MODEL_BASE_URL: "   " }) }))
      .rejects.toThrow(/needs an OpenAI-compatible endpoint/);
  });

  it("--backend gateway with OMEGA_MODEL_BASE_URL set still starts on the gateway model", async () => {
    handle = await createWebChatServer({
      backend: "gateway",
      env: isolatedWebEnv({ OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL: "local-model" })
    });
    const data = (await (await apiFetch(handle, `/api/overview`)).json()) as { overview: { model: string } };
    expect(data.overview.model).toBe("gateway");
  });

  it("an explicit --backend echo wins over OMEGA_CHAT_LIVE (set to 1 or 0)", async () => {
    for (const live of ["1", "0"]) {
      handle = await createWebChatServer({
        backend: "echo",
        env: isolatedWebEnv({ OMEGA_CHAT_LIVE: live, OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1" })
      });
      const data = (await (await apiFetch(handle, `/api/overview`)).json()) as { overview: { model: string } };
      expect(data.overview.model, `OMEGA_CHAT_LIVE=${live}`).toBe("echo");
      await handle.close();
      handle = undefined;
    }
  });

  it("OMEGA_CHAT_LIVE selects gateway only when --backend is absent, and needs the endpoint too", async () => {
    handle = await createWebChatServer({
      env: isolatedWebEnv({ OMEGA_CHAT_LIVE: "1", OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1" })
    });
    const data = (await (await apiFetch(handle, `/api/overview`)).json()) as { overview: { model: string } };
    expect(data.overview.model).toBe("gateway");
    await handle.close();
    handle = undefined;
    await expect(createWebChatServer({ env: isolatedWebEnv({ OMEGA_CHAT_LIVE: "1" }) }))
      .rejects.toThrow(/needs an OpenAI-compatible endpoint/);
  });
});

/** Environment variables `webCommand` reads from process.env; cleared for each CLI-level test. */
const WEB_COMMAND_ENV_KEYS = ["OMEGA_CHAT_LIVE", "OMEGA_MODEL_BASE_URL", "OMEGA_CODE_WORKER_MIND_DIR"] as const;

interface WebCommandRun {
  /** Resolves with the exit code once `webCommand` returns. */
  readonly done: Promise<number>;
  readonly stdout: () => string;
  readonly stderr: () => string;
  /** True once the server announced its URL (it is listening and waiting for a signal). */
  readonly started: () => boolean;
  /** Signal listeners this run registered (the process's own listeners are left out). */
  readonly addedListeners: (signal: "SIGINT" | "SIGTERM") => Array<(...args: unknown[]) => void>;
  /** How many stop listeners this run had registered at the moment it printed "running at". */
  readonly listenersAtAnnounce: () => { SIGINT: number; SIGTERM: number } | undefined;
  readonly restore: () => void;
}

/**
 * Run `webCommand` in-process with stdout/stderr captured. Signals are delivered by calling the
 * listeners this run added, never by `process.emit`/`kill`, so the test worker's own handlers never fire.
 */
function startWebCommand(args: readonly string[]): WebCommandRun {
  const out: string[] = [];
  const err: string[] = [];
  const baseline = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  let atAnnounce: { SIGINT: number; SIGTERM: number } | undefined;
  const added = (signal: "SIGINT" | "SIGTERM") =>
    process.listeners(signal).filter((listener) => !baseline[signal].includes(listener)) as Array<(...args: unknown[]) => void>;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    if (atAnnounce === undefined && text.includes("running at")) {
      atAnnounce = { SIGINT: added("SIGINT").length, SIGTERM: added("SIGTERM").length };
    }
    out.push(text);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  const restore = (): void => {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  };
  let done: Promise<number>;
  try {
    done = webCommand(args);
  } catch (error) {
    restore();
    throw error;
  }
  return {
    done,
    stdout: () => out.join(""),
    stderr: () => err.join(""),
    started: () => out.join("").includes("running at"),
    addedListeners: added,
    listenersAtAnnounce: () => atAnnounce,
    restore
  };
}

/** Wait until `webCommand` returns or its server starts, whichever is first. */
async function settleOrStart(run: WebCommandRun, timeoutMs = 20_000): Promise<number | "started"> {
  let code: number | undefined;
  void run.done.then((value) => {
    code = value;
  });
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (code !== undefined) return code;
    if (run.started()) return "started";
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`webCommand neither returned nor started within ${timeoutMs}ms`);
}

/** Stop a started run through its own SIGINT listener (the pre-existing shutdown path). */
async function stopStartedRun(run: WebCommandRun): Promise<void> {
  if (!run.started()) return;
  for (const listener of run.addedListeners("SIGINT")) listener("SIGINT");
  await run.done;
}

describe("omega web — CLI entry (webCommand)", () => {
  const saved: Record<string, string | undefined> = {};
  let run: WebCommandRun | undefined;
  beforeEach(() => {
    for (const key of WEB_COMMAND_ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(async () => {
    if (run !== undefined) {
      await stopStartedRun(run).finally(() => run?.restore());
      run = undefined;
    }
    for (const key of WEB_COMMAND_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("W-014: --backend gateway with no OMEGA_MODEL_BASE_URL exits 1 with the endpoint message and never listens", async () => {
    run = startWebCommand(["--backend", "gateway", "--port", "0"]);
    const outcome = await settleOrStart(run);
    expect(outcome).toBe(1);
    expect(run.stderr()).toContain("The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL");
    expect(run.stdout()).not.toContain("running at");
  });

  it("W-046: --port that is not an integer 0-65535 exits 1 with a message instead of binding a random port", async () => {
    for (const bad of ["abc", "70000", "-1", "1e3", "8.5", ""]) {
      run = startWebCommand(["--backend", "echo", "--port", bad]);
      const outcome = await settleOrStart(run);
      expect(outcome, `--port ${JSON.stringify(bad)}`).toBe(1);
      expect(run.stderr()).toContain("--port must be a number from 0 to 65535");
      run.restore();
      run = undefined;
    }
    run = startWebCommand(["--backend", "echo", "--port"]);
    expect(await settleOrStart(run)).toBe(1);
    expect(run.stderr()).toContain("--port must be a number from 0 to 65535");
  });

  it("a non-loopback --host without --allow-remote exits 1 and never listens", async () => {
    for (const host of ["0.0.0.0", "192.0.2.1", "::"]) {
      run = startWebCommand(["--backend", "echo", "--host", host, "--port", "0"]);
      expect(await settleOrStart(run), `--host ${host}`).toBe(1);
      expect(run.stderr()).toMatch(/is not a loopback address[\s\S]*--allow-remote/);
      expect(run.stdout()).not.toContain("running at");
      run.restore();
      run = undefined;
    }
  });

  it("--spec serves the agent the spec file names", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-web-spec-"));
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      const specPath = path.join(dir, "omega.agent.json");
      writeFileSync(specPath, JSON.stringify({ id: "billing", name: "Billing Desk", instructions: "Billing only.", model: "echo" }));
      run = startWebCommand(["--backend", "echo", "--port", "0", "--spec", specPath]);
      expect(await settleOrStart(run)).toBe("started");
      const session = await redeemLaunchUrl(/running at (\S+)/.exec(run.stdout())?.[1] ?? "");
      const data = (await (await fetch(`${session.base}/api/overview`, { headers: session.headers })).json()) as { overview: { agent: string } };
      expect(data.overview.agent).toBe("Billing Desk");
    } finally {
      if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--spec with a file that is missing or not a spec exits 1 and never listens", async () => {
    run = startWebCommand(["--backend", "echo", "--port", "0", "--spec", "/no/such/omega.agent.json"]);
    expect(await settleOrStart(run)).toBe(1);
    expect(run.stderr()).toContain("/no/such/omega.agent.json");
    expect(run.stdout()).not.toContain("running at");
    run.restore();
    run = startWebCommand(["--backend", "echo", "--port", "0", "--spec"]);
    expect(await settleOrStart(run)).toBe(1);
    expect(run.stderr()).toContain("--spec requires a path");
  });

  it("W-046: a non-loopback --host with --allow-remote writes a one-line stderr warning before binding", async () => {
    // Intercept the exact HTTP server method reached by createWebChatServer.
    // Even a rejected real bind can attempt DNS: never call the native listener.
    const listen = vi.spyOn(HttpServer.prototype, "listen").mockImplementation(function () {
      process.stderr.write("fixture: listen intercepted\n");
      throw new Error("fixture bind failure");
    });
    try {
      run = startWebCommand(["--backend", "echo", "--host", "192.0.2.1", "--port", "0", "--allow-remote"]);
      const outcome = await settleOrStart(run);
      expect(outcome).toBe(1);
      expect(listen).toHaveBeenCalledTimes(1);
      expect(listen).toHaveBeenCalledWith(0, "192.0.2.1", expect.any(Function));
      const stderr = run.stderr();
      const warnings = stderr.split("\n").filter((line) => line.startsWith("warning:"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/--allow-remote exposes the unauthenticated web GUI \(authenticates no one\) over plain HTTP, with no TLS here/);
      expect(warnings[0]).toMatch(/TLS-terminating proxy/);
      expect(warnings[0]).not.toContain("192.0.2.1");
      expect(stderr).toContain("fixture bind failure");
      expect(stderr.indexOf(warnings[0]!)).toBeLessThan(stderr.indexOf("fixture: listen intercepted"));
      expect(stderr.indexOf("fixture: listen intercepted")).toBeLessThan(stderr.indexOf("fixture bind failure"));
      expect(run.stdout()).not.toContain("running at");
    } finally {
      listen.mockRestore();
    }
  });

  it("W-046: a loopback --host writes no warning", async () => {
    run = startWebCommand(["--backend", "echo", "--host", "127.0.0.1", "--port", "0"]);
    expect(await settleOrStart(run)).toBe("started");
    expect(run.stderr()).not.toMatch(/not a loopback address/);
  });

  it("W-046: SIGTERM closes the server and webCommand returns 0 (it had no SIGTERM handler before)", async () => {
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      run = startWebCommand(["--backend", "echo", "--port", "0"]);
      expect(await settleOrStart(run)).toBe("started");
      const printed = /running at (\S+)/.exec(run.stdout())?.[1];
      expect(printed).toBeDefined();
      const { base: url, headers } = await redeemLaunchUrl(printed!);
      expect((await fetch(`${url}/api/overview`, { headers })).status).toBe(200);
      const sigterm = run.addedListeners("SIGTERM");
      expect(sigterm).toHaveLength(1);
      sigterm[0]!("SIGTERM");
      expect(await run.done).toBe(0);
      await expect(fetch(`${url}/api/overview`, { headers })).rejects.toThrow();
      // Both listeners are removed once the server closes, so nothing leaks into the next run.
      expect(run.addedListeners("SIGTERM")).toHaveLength(0);
      expect(run.addedListeners("SIGINT")).toHaveLength(0);
      run.restore();
      run = undefined;
    } finally {
      if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    }
  });

  it("the stop handlers are in place before the address is printed, so a supervisor that signals on that line never meets the default action", async () => {
    run = startWebCommand(["--backend", "echo", "--port", "0"]);
    expect(await settleOrStart(run)).toBe("started");
    expect(run.listenersAtAnnounce()).toEqual({ SIGINT: 1, SIGTERM: 1 });
    run.addedListeners("SIGTERM")[0]!("SIGTERM");
    expect(await run.done).toBe(0);
    run.restore();
    run = undefined;
  });

  it("W-058: --help names every flag and backend it accepts and no longer says gateway requires OMEGA_CHAT_LIVE", async () => {
    run = startWebCommand(["--help"]);
    expect(await settleOrStart(run)).toBe(0);
    const help = run.stdout();
    for (const flag of ["--backend", "--model", "--max-output-tokens", "--spec", "--tools", "--port", "--host", "--allow-remote", "--workspace", "--confine-shell", "--mind-dir", "--token-file"]) {
      expect(help.split("\n")[0], flag).toContain(flag); // the usage line
      expect(help, flag).toMatch(new RegExp(`^ {2}${flag}\\b`, "m")); // its own entry
    }
    // The printed address is a login, and the file it can be written to outlives the server.
    expect(help).not.toContain("has no authentication");
    expect(help).toMatch(/login token that works once, within 10 minutes/);
    expect(help).toMatch(/stays on disk when omega web stops/);
    expect(help).toMatch(/Omega Connect vendor/);
    expect(help).toContain("OMEGA_MODEL_BASE_URL");
    expect(help).not.toContain("OMEGA_CHAT_LIVE + OMEGA_MODEL_*");
    expect(help).toMatch(/OMEGA_CHAT_LIVE[^\n]*only when --backend is not given/);
  });

  it("a client that disconnects mid-turn aborts the model call on /api/chat (no spend on an answer nobody reads)", async () => {
    let started!: () => void;
    const modelStarted = new Promise<void>((resolve) => { started = resolve; });
    let observedAbort: (value: boolean) => void = () => undefined;
    const aborted = new Promise<boolean>((resolve) => { observedAbort = resolve; });
    const slow: ModelProvider = {
      id: "slow-fixture",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (request.messages.some((m) => typeof m.content === "string" && m.content.includes("VERDICT:"))) return { content: "VERDICT: CORRECT" };
        started();
        return new Promise<ModelResponse>((resolve) => {
          const timer = setTimeout(() => { observedAbort(false); resolve({ content: "late" }); }, 4000);
          request.signal?.addEventListener("abort", () => { clearTimeout(timer); observedAbort(true); resolve({ content: "aborted" }); });
        });
      }
    };
    const handle = await createWebChatServer({ provider: slow });
    const ctl = new AbortController();
    const pending = apiFetch(handle, `/api/chat`, {
      method: "POST", signal: ctl.signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "long", sessionId: "gone" })
    }).catch(() => undefined);
    await modelStarted;
    ctl.abort();
    await pending;
    try {
      expect(await aborted).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it("a client that disconnects mid-turn aborts the model call on /api/chat/stream (no spend on an answer nobody reads)", async () => {
    let started!: () => void;
    const modelStarted = new Promise<void>((resolve) => { started = resolve; });
    let observedAbort: (value: boolean) => void = () => undefined;
    const aborted = new Promise<boolean>((resolve) => { observedAbort = resolve; });
    const slow: ModelProvider = {
      id: "slow-fixture",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (request.messages.some((m) => typeof m.content === "string" && m.content.includes("VERDICT:"))) return { content: "VERDICT: CORRECT" };
        started();
        return new Promise<ModelResponse>((resolve) => {
          const timer = setTimeout(() => { observedAbort(false); resolve({ content: "late" }); }, 4000);
          request.signal?.addEventListener("abort", () => { clearTimeout(timer); observedAbort(true); resolve({ content: "aborted" }); });
        });
      }
    };
    const handle = await createWebChatServer({ provider: slow });
    const ctl = new AbortController();
    const pending = apiFetch(handle, `/api/chat/stream`, {
      method: "POST", signal: ctl.signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "long", sessionId: "gone-stream" })
    }).catch(() => undefined);
    await modelStarted;
    ctl.abort();
    await pending;
    try {
      expect(await aborted).toBe(true);
    } finally {
      await handle.close();
    }
  });
});
