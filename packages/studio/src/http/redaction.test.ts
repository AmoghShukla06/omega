// Manifest env redaction, the rule `omega dev --help` states: every value of STUDIO_MIN_REDACTED_LENGTH or more
// characters is replaced, raw and JSON-escaped; shorter values are left alone.
import { describe, expect, it, vi } from "vitest";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import type { ServerResponse } from "node:http";
import { StudioProtocolError } from "@omega/studio-protocol";
import { createStudioReply } from "./reply.js";
import { createExactValueRedactor, redactStudioValue, redactUnknownCredentials, redactUnknownCredentialsInValue, STUDIO_MIN_REDACTED_LENGTH, StudioSecretValues, StudioStreamRedactor } from "./redaction.js";
import { traceEventOf } from "../calls/local-trace.js";

describe("manifest env redaction", () => {
  it("replaces values at the floor and longer, raw and JSON-escaped, and leaves shorter values alone", () => {
    const atFloor = "k".repeat(STUDIO_MIN_REDACTED_LENGTH);
    const quoted = `say "hi" ${"q".repeat(STUDIO_MIN_REDACTED_LENGTH)}`;
    const short = "s".repeat(STUDIO_MIN_REDACTED_LENGTH - 1);
    const redact = createExactValueRedactor([atFloor, quoted, short]);
    expect(redact(`a ${atFloor} b`)).toBe(`a ${REDACTED_PLACEHOLDER} b`);
    expect(redact(JSON.stringify({ value: quoted }))).toBe(JSON.stringify({ value: REDACTED_PLACEHOLDER }));
    expect(redact(`a ${short} b`)).toBe(`a ${short} b`);
  });

  it("masks alike on every call of one redactor, and a later RegExp.prototype[Symbol.replace] does not answer", () => {
    const value = "r".repeat(STUDIO_MIN_REDACTED_LENGTH);
    const redact = createExactValueRedactor([value]);
    for (let call = 0; call < 3; call += 1) {
      expect(redact(`${value} a ${value}`)).toBe(`${REDACTED_PLACEHOLDER} a ${REDACTED_PLACEHOLDER}`);
      expect(redact("plain")).toBe("plain");
    }
    const original = RegExp.prototype[Symbol.replace];
    Object.defineProperty(RegExp.prototype, Symbol.replace, { configurable: true, writable: true, value: () => "changed" });
    try {
      expect(redact(`a ${value}`)).toBe(`a ${REDACTED_PLACEHOLDER}`);
      expect(redactStudioValue({ echo: value }, new StudioSecretValues([value]))).toEqual({ echo: REDACTED_PLACEHOLDER });
    } finally {
      Object.defineProperty(RegExp.prototype, Symbol.replace, { configurable: true, writable: true, value: original });
    }
  });

  it("resets a reused global regexp between adjacent positive inputs", async () => {
    const canary = "r".repeat(STUDIO_MIN_REDACTED_LENGTH);
    const prefix = "padding ".repeat(4);
    const first = `${prefix}${canary}`;
    const second = `${canary} ${canary}`;
    const patterns = new Set<RegExp>();
    let carriedIndex = 0;
    const original = Object.getOwnPropertyDescriptor(RegExp.prototype, "exec")!;
    const nativeExec = RegExp.prototype.exec;

    vi.resetModules();
    try {
      Object.defineProperty(RegExp.prototype, "exec", {
        ...original,
        value(this: RegExp, input: string) {
          const start = this.lastIndex;
          const match = nativeExec.call(this, input);
          if ((input === first || input === second) && this.global && this.source.includes(canary)) {
            patterns.add(this);
            if (input === first && match === null) {
              // Leave the end of the last match behind, rather than let native exec clear it on exhaustion.
              // The next global replace must start at zero even with this deliberately dirty receiver.
              this.lastIndex = carriedIndex = start;
            }
          }
          return match;
        }
      });
      try {
        // Load only the helper with the spy in place so it captures exec; restore the prototype before redacting.
        await import("../own-fields.js");
      } finally {
        Object.defineProperty(RegExp.prototype, "exec", original);
      }
      const { createExactValueRedactor: createWithObservedExec } = await import("./redaction.js");
      const redact = createWithObservedExec([canary]);
      const firstOutput = redact(first);
      const secondOutput = redact(second);
      expect(carriedIndex).toBeGreaterThan(second.length);
      expect(firstOutput).toBe(`${prefix}${REDACTED_PLACEHOLDER}`);
      expect(secondOutput).toBe(`${REDACTED_PLACEHOLDER} ${REDACTED_PLACEHOLDER}`);
      expect(patterns.size, "both inputs use the same guarded regexp").toBe(1);
    } finally {
      vi.resetModules();
    }
  });

  it("ROW28-S05 explicitly declared inline values bypass the ordinary floor in response fields and streams", () => {
    const short = "v7Q2m9Z";
    const secrets = new StudioSecretValues([short, "short"], [short]);
    expect(secrets.redact(JSON.stringify({ echo: short, ordinary: "short" })))
      .toBe(JSON.stringify({ echo: REDACTED_PLACEHOLDER, ordinary: "short" }));
    for (let cut = 1; cut < short.length; cut += 1) {
      const stream = new StudioStreamRedactor(secrets);
      expect([stream.push(short.slice(0, cut)), stream.push(short.slice(cut)), stream.flush()].join(""))
        .toBe(REDACTED_PLACEHOLDER);
    }
    expect(secrets.add(["short"], ["short"]), "an existing value can be promoted to exact masking").toBe(true);
    expect(secrets.redact("short")).toBe(REDACTED_PLACEHOLDER);
    const markerPrefix = new StudioSecretValues([], ["reda"]);
    expect(markerPrefix.redact(markerPrefix.redact("reda")), "response rendering does not re-mask a placeholder")
      .toBe(REDACTED_PLACEHOLDER);
  });

  it.each(["w", "run", "work", "wait"])("ROW28-R05 masks only eligible values, never JSON keys, identifiers or event kinds (inline=%s)", (inline) => {
    const secrets = new StudioSecretValues([], [inline]);
    const payload = {
      kind: "workflow.started", status: "waiting", workflowRunId: "workflow-run-1", workflowId: "workflow-1",
      inputSchema: { type: "object", properties: { [inline]: { type: "string" } } },
      output: { [inline]: inline, echo: inline }
    };
    const expected = { ...payload, output: { [inline]: inline.length >= 4 ? REDACTED_PLACEHOLDER : inline, echo: inline.length >= 4 ? REDACTED_PLACEHOLDER : inline } };
    expect(redactStudioValue(payload, secrets)).toEqual(expected);
    expect(payload.output.echo, "masking must not mutate execution data").toBe(inline);
    let json = "";
    let stream = "";
    const res = {
      writeHead: () => undefined, end: (text: string) => { json = text; },
      write: (text: string) => { stream += text; return true; }
    } as unknown as ServerResponse;
    const reply = createStudioReply(res, secrets.redact);
    reply.json(200, payload);
    expect(JSON.parse(json)).toEqual(expected);
    reply.stream().write(`id: workflow-run-1\nevent: workflow.started\ndata: ${JSON.stringify(payload)}\n\n`);
    expect(stream).toContain("id: workflow-run-1\nevent: workflow.started\n");
    expect(JSON.parse(stream.split("data: ")[1]!.trim())).toEqual(expected);
  });

  it("ROW28-R10 masks an ordinary manifest value everywhere, keys and identity fields included, while short inline values spare them", () => {
    const secret = "manifest-secret-value";
    const secrets = new StudioSecretValues([secret], ["work"]);
    const payload = { kind: "workflow.started", status: secret, type: secret, id: secret, workflowRunId: "run-1",
      output: { [secret]: "x", note: secret, work: "work", id: "work" } };
    const expected = { kind: "workflow.started", status: REDACTED_PLACEHOLDER, type: REDACTED_PLACEHOLDER, id: REDACTED_PLACEHOLDER,
      workflowRunId: "run-1", output: { [REDACTED_PLACEHOLDER]: "x", note: REDACTED_PLACEHOLDER, work: REDACTED_PLACEHOLDER, id: "work" } };
    expect(redactStudioValue(payload, secrets)).toEqual(expected);
    let json = "";
    const res = { writeHead: () => undefined, end: (text: string) => { json = text; } } as unknown as ServerResponse;
    createStudioReply(res, secrets.redact).json(200, payload);
    expect(JSON.parse(json)).toEqual(expected);
  });

  it("dispatches computed keys to the secret set's supplied ordinary redactor", () => {
    const canary = "m".repeat(STUDIO_MIN_REDACTED_LENGTH);
    const ordinary = vi.fn(createExactValueRedactor([canary]));
    const redact = Object.assign(vi.fn((text: string) => text), { ordinary });
    const secrets = { forms: () => [canary], redact };

    expect(redactStudioValue({ [canary]: "body" }, secrets)).toEqual({ [REDACTED_PLACEHOLDER]: "body" });
    expect(ordinary).toHaveBeenCalledExactlyOnceWith(canary);
    expect(redact).toHaveBeenCalledExactlyOnceWith("body");
  });

  it("falls back to ordinary forms for keys and identifiers when the secret set supplies no ordinary redactor", () => {
    const canary = "m".repeat(STUDIO_MIN_REDACTED_LENGTH);
    const inline = "work";
    const values = new StudioSecretValues([canary], [inline]);
    const secrets = { forms: () => values.forms(), redact: (text: string) => values.redact(text) };

    expect(redactStudioValue({ [canary]: inline, [inline]: canary, id: inline, runId: canary }, secrets)).toEqual({
      [REDACTED_PLACEHOLDER]: REDACTED_PLACEHOLDER,
      [inline]: REDACTED_PLACEHOLDER,
      id: inline,
      runId: REDACTED_PLACEHOLDER
    });
  });

  it("ignores an inherited ordinary callback when masking keys", () => {
    const canary = "m".repeat(STUDIO_MIN_REDACTED_LENGTH);
    const redact = createExactValueRedactor([canary]);
    const inherited = vi.fn((text: string) => text);
    Object.setPrototypeOf(redact, { ordinary: inherited });

    expect(redactStudioValue({ [canary]: "body" }, { forms: () => [canary], redact })).toEqual({ [REDACTED_PLACEHOLDER]: "body" });
    expect(inherited).not.toHaveBeenCalled();
  });

  it("ROW28-R11 short inline values spare protocol literals and the HTML shell, ordinary values do not", () => {
    const secrets = new StudioSecretValues(["ordinary-secret-1"], ["studio", "root"]);
    const body = { protocol: "studio-run-evaluations/1", note: "studio" };
    expect(redactStudioValue(body, secrets)).toEqual({ protocol: "studio-run-evaluations/1", note: REDACTED_PLACEHOLDER });
    let html = "";
    const res = { writeHead: () => undefined, end: (text: string) => { html = text; } } as unknown as ServerResponse;
    createStudioReply(res, secrets.redact).html(200, '<div id="root"></div><p>ordinary-secret-1</p>');
    expect(html).toBe(`<div id="root"></div><p>${REDACTED_PLACEHOLDER}</p>`);
  });

  it("keeps every value a session has seen, so a value rotated out stays redacted", () => {
    const secrets = new StudioSecretValues(["first-value-123"]);
    expect(secrets.add(["second-value-456"])).toBe(true);
    expect(secrets.add(["first-value-123"])).toBe(false);
    expect(secrets.redact("first-value-123 second-value-456")).toBe(`${REDACTED_PLACEHOLDER} ${REDACTED_PLACEHOLDER}`);
  });

  it("redacts a value split over the pieces of one streamed text, holds a possible start until it is known, and loses no byte", () => {
    const secret = "stream-value-0123456789abcdefSECRET";
    const run = (pieces: readonly string[]) => {
      const stream = new StudioStreamRedactor(new StudioSecretValues([secret]));
      const out = pieces.map((piece) => stream.push(piece));
      return [...out, stream.flush()];
    };
    // Split at every point: no returned piece, nor any two joined, shows the value or more of it than a prefix the next piece decides.
    const text = `key=${secret} done`;
    for (let cut = 1; cut < text.length; cut += 1) {
      const out = run([text.slice(0, cut), text.slice(cut)]);
      expect(out.join("")).toBe(`key=${REDACTED_PLACEHOLDER} done`);
      expect(out.some((piece) => piece.includes("stream-value-0"))).toBe(false);
    }
    // With no value in sight every piece comes back as it was; a held possible start comes back with the next piece or at the end.
    expect(run(["The fast ", "lane, ", "{\"route\":\"fast\"}"])).toEqual(["The fast ", "lane, ", "{\"route\":\"fast\"}", ""]);
    expect(run(["thanks, str", "eam is a word"])).toEqual(["thanks, ", "stream is a word", ""]);
    expect(run(["see you, s"])).toEqual(["see you, ", "s"]);
    // A short value that begins a longer one is not let through on its own when the longer one may follow.
    const nested = new StudioStreamRedactor(new StudioSecretValues(["abcdefgh", "abcdefgh-longer-1"]));
    expect([nested.push("x abcdefgh"), nested.push("-longer-1 y"), nested.flush()].join("")).toBe(`x ${REDACTED_PLACEHOLDER} y`);
  });
});

describe("file bytes through the reply", () => {
  const capture = () => {
    const sent = { status: 0, headers: {} as Record<string, string>, body: undefined as Buffer | undefined };
    const res = {
      headersSent: false, writableEnded: false, destroyed: false,
      writeHead(status: number, headers: Record<string, string>) { sent.status = status; sent.headers = headers; res.headersSent = true; },
      end(body?: Buffer | string) { sent.body = body === undefined ? undefined : Buffer.from(body); res.writableEnded = true; }
    };
    return { sent, res: res as unknown as ServerResponse };
  };

  it("masks a value in text bytes and in header values, and takes the length after masking", () => {
    const secret = "manifest-file-secret-1";
    const secrets = new StudioSecretValues([secret]);
    const { sent, res } = capture();
    const body = Buffer.from(`token=${secret}\nnext\n`);
    createStudioReply(res, secrets.redact).bytes(200, body, { "content-type": "text/plain", "content-disposition": `attachment; filename="${secret}.txt"` });
    expect(sent.status).toBe(200);
    expect(sent.body?.toString("utf8")).toBe(`token=${REDACTED_PLACEHOLDER}\nnext\n`);
    expect(sent.headers["content-length"]).toBe(String(sent.body?.byteLength));
    expect(sent.headers["content-disposition"]).toBe(`attachment; filename="${REDACTED_PLACEHOLDER}.txt"`);
    expect(body.toString("utf8"), "masking must not change the caller's bytes").toContain(secret);
  });

  it("masks a value inside binary bytes and leaves every other byte as it was; bytes without one go out as given", () => {
    const secret = "manifest-file-secret-2";
    const secrets = new StudioSecretValues([secret], ["root"]);
    const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]), tail = Buffer.from([0xc3, 0x28, 0x00, 0xff]);
    const { sent, res } = capture();
    createStudioReply(res, secrets.redact).bytes(200, Buffer.concat([head, Buffer.from(secret), tail]), { "content-type": "image/png" });
    expect(sent.body?.equals(Buffer.concat([head, Buffer.from(REDACTED_PLACEHOLDER), tail]))).toBe(true);
    const plain = Buffer.concat([head, Buffer.from("root"), tail]);
    const second = capture();
    createStudioReply(second.res, secrets.redact).bytes(200, plain, { "content-type": "image/png" });
    expect(second.sent.body?.equals(plain), "a short inline value does not rewrite binary bytes").toBe(true);
    expect(second.sent.headers["content-length"]).toBe(String(plain.byteLength));
  });

  it("applies a size limit to the masked bytes it sends: a body under the limit that masking grows past it is refused, with nothing of it sent", async () => {
    const short = "v7Q2m9Z";
    const secrets = new StudioSecretValues([short], [short]);
    const limit = 20 * 1024 * 1024;
    const tooLarge = () => new StudioProtocolError("run_file_not_served", "File 0 of this run is not served: it is larger than 20 MiB (limit 20971520 bytes).", 404,
      { index: 0, reason: "too_large", limitBytes: limit });
    const occurrences = `\n${short}`.repeat(40);
    const body = Buffer.concat([Buffer.alloc(limit - 1 - occurrences.length, 0x61), Buffer.from(occurrences)]);
    expect(body.byteLength).toBe(limit - 1);
    const { sent, res } = capture();
    createStudioReply(res, secrets.redact).bytes(200, body, { "content-type": "text/plain", "content-disposition": "attachment; filename=\"big.txt\"" }, { maxBytes: limit, refusal: tooLarge });
    expect(sent.status).toBe(404);
    expect(sent.headers["content-type"]).toMatch(/^application\/json/);
    expect(sent.headers["content-disposition"]).toBeUndefined();
    expect(sent.headers["content-length"]).toBe(String(sent.body?.byteLength));
    expect(JSON.parse(sent.body?.toString("utf8") ?? "")).toEqual({ error: { code: "run_file_not_served",
      message: "File 0 of this run is not served: it is larger than 20 MiB (limit 20971520 bytes).", details: { index: 0, reason: "too_large", limitBytes: limit } } });
    // The same body without the short value, or masked to exactly the limit, is sent.
    const fits = capture();
    const exact = Buffer.concat([Buffer.alloc(limit - 3 * 40 - occurrences.length, 0x61), Buffer.from(occurrences)]);
    createStudioReply(fits.res, secrets.redact).bytes(200, exact, { "content-type": "text/plain" }, { maxBytes: limit, refusal: tooLarge });
    expect([fits.sent.status, fits.sent.body?.byteLength, fits.sent.headers["content-length"]]).toEqual([200, limit, String(limit)]);
    // With a shared mask set the limit is taken on what the reload's masks make of the bytes.
    const shared = new StudioSecretValues();
    const gated = capture();
    let finish!: () => void;
    const reloaded = new Promise<void>((resolve) => { finish = resolve; });
    createStudioReply(gated.res, shared.redact, () => reloaded).bytes(200, body, { "content-type": "text/plain" }, { maxBytes: limit, refusal: tooLarge });
    shared.add([short], [short]);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect([gated.sent.status, JSON.parse(gated.sent.body?.toString("utf8") ?? "").error.details.reason]).toEqual([404, "too_large"]);
  });

  it("with a shared mask set: waits for the reload asked after it, masks with what it brought, and sends nothing but a 503 when it fails", async () => {
    const secrets = new StudioSecretValues();
    let finish!: () => void;
    const reloaded = new Promise<void>((resolve) => { finish = resolve; });
    const { sent, res } = capture();
    let asked = 0;
    createStudioReply(res, secrets.redact, () => { asked += 1; return reloaded; })
      .bytes(200, Buffer.from("value=peer-announced-secret-9"), { "content-type": "text/plain" });
    expect(asked).toBe(1);
    await Promise.resolve();
    expect(sent.status, "nothing is written before the reload settles").toBe(0);
    secrets.add(["peer-announced-secret-9"]);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect([sent.status, sent.body?.toString("utf8")]).toEqual([200, `value=${REDACTED_PLACEHOLDER}`]);
    const failed = capture();
    createStudioReply(failed.res, secrets.redact, () => Promise.reject(new Error("masks unreadable")))
      .bytes(200, Buffer.from("file bytes"), { "content-type": "text/plain" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(failed.sent.status).toBe(503);
    expect(JSON.parse(failed.sent.body?.toString("utf8") ?? "")).toMatchObject({ error: { code: "storage_unavailable" } });
    expect(failed.sent.body?.toString("utf8")).not.toContain("file bytes");
  });

  it("redacts unknown bearer tokens, API keys, and quoted secret assignments in Studio trace/log serializers", () => {
    const raw = `Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig api_key="supersecretvalue123" key=sk-proj-abcdefghijklmnopqrstuvwxyz123456`;
    const masked = redactUnknownCredentials(raw);
    expect(masked).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(masked).not.toContain("supersecretvalue123");
    expect(masked).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz123456");
    expect(masked).toContain(REDACTED_PLACEHOLDER);

    const payload = redactUnknownCredentialsInValue({
      id: "run_123",
      status: "failed",
      error: raw
    });
    expect(payload.id).toBe("run_123");
    expect(payload.status).toBe("failed");
    expect(payload.error).not.toContain("supersecretvalue123");

    const traced = traceEventOf("run_1", {
      kind: "workflow.failed",
      nodeId: "step1",
      error: raw
    });
    expect(traced).toBeDefined();
    expect(String(traced!.data.error)).not.toContain("supersecretvalue123");
    expect(String(traced!.data.error)).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz123456");
  });
});

describe("unknown credentials next to another name", () => {
  it("masks both of two joined values, and keeps the text around them", () => {
    const value = ["correct", "horse"].join("");
    for (const text of [`session_key=evxavkr2x&private_key=${value}`, `key_data=evxavkr2x&token="${value}"`, `MYSQL_PWD=ab1cd2&token='${value}'`]) {
      expect(redactUnknownCredentials(text), text).not.toContain(value);
    }
    const text = String.raw`{"a":"{\u0022m\u0022:\u0022password: Zq8fake0fake0\u0022}","b":"kept"}`;
    const masked = JSON.parse(redactUnknownCredentials(text)) as { a: string; b: string };
    expect(masked.b).toBe("kept");
    expect(Object.keys(JSON.parse(masked.a) as object)).toEqual(["m"]);
  });
});
