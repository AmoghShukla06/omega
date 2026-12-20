import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createHttpWebFetchPort,
  createWebFetchManyTool,
  createWebFetchTool,
  OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
  WEB_FETCH_RESPONSE_MAX_BYTES,
  type WebFetchErrorCode,
} from "./web-research.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

/**
 * A small offline compatibility suite for the model-facing web_fetch contract. These fixtures are
 * deliberately representative rather than vendor-dependent: a content upgrade must not silently
 * change the fields, truncation marker, or error code that a workflow consumes.
 */

let server: Server;
let base: string;

function buildTextPdf(text: string): Buffer {
  const stream = deflateSync(
    Buffer.from(`BT /F1 12 Tf 72 720 Td (${text.replace(/([()\\])/g, "\\$1")}) Tj ET`, "latin1"),
  );
  const objects: Array<string | { readonly dict: string; readonly stream: Buffer }> = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 612 792]>>",
    "<</Type/Page/Parent 2 0 R/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    { dict: `<</Length ${stream.length}/Filter/FlateDecode>>`, stream },
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
  ];
  const parts = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets: number[] = [];
  let length = parts[0]?.length ?? 0;
  objects.forEach((body, index) => {
    offsets.push(length);
    const head = Buffer.from(
      `${index + 1} 0 obj\n${typeof body === "string" ? body : body.dict}\n`,
      "latin1",
    );
    parts.push(head);
    length += head.length;
    if (typeof body !== "string") {
      const open = Buffer.from("stream\n", "latin1");
      const close = Buffer.from("\nendstream\n", "latin1");
      parts.push(open, body.stream, close);
      length += open.length + body.stream.length + close.length;
    }
    const tail = Buffer.from("endobj\n", "latin1");
    parts.push(tail);
    length += tail.length;
  });
  const xrefStart = length;
  const entries = offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}` +
        `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`,
      "latin1",
    ),
  );
  return Buffer.concat(parts);
}

const PDF_TEXT = "The compatibility suite extracts this PDF sentence.";
const PDF = buildTextPdf(PDF_TEXT);
const context = {} as ToolExecutionContext;

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://fixture").pathname;
    if (path === "/article") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(
        "<html><head><title>Compatibility article</title></head><body><article><h1>Stable heading</h1><p>Stable article prose.</p></article></body></html>",
      );
      return;
    }
    if (path === "/shell") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        "<html><head><title>JavaScript shell</title></head><body><div id=app></div><script>document.querySelector('#app').textContent = 'runtime only';</script></body></html>",
      );
      return;
    }
    if (path === "/paper.pdf") {
      response.writeHead(200, {
        "content-type": "application/pdf",
        "content-length": String(PDF.length),
      });
      response.end(PDF);
      return;
    }
    if (path === "/redirect") {
      response.writeHead(302, { location: "/article" });
      response.end();
      return;
    }
    if (path === "/large") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("large-page-token ".repeat(2_000));
      return;
    }
    if (path === "/missing") {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("missing");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function localTool() {
  return createWebFetchTool(createHttpWebFetchPort({ allowPrivateNetworkForTesting: true }));
}

function resultShape(result: JsonObject): void {
  expect(result["protocol"]).toBe(OMEGA_WEB_FETCH_RESPONSE_PROTOCOL);
  expect(typeof result["ok"]).toBe("boolean");
}

describe("web_fetch compatibility contract", () => {
  it("keeps the documented success shape across HTML, JS shells, PDFs, redirects, and limits", async () => {
    const tool = localTool();
    const article = (await tool.execute({ url: `${base}/article` }, context)) as JsonObject;
    const shell = (await tool.execute({ url: `${base}/shell` }, context)) as JsonObject;
    const pdf = (await tool.execute({ url: `${base}/paper.pdf` }, context)) as JsonObject;
    const redirect = (await tool.execute({ url: `${base}/redirect` }, context)) as JsonObject;
    const large = (await tool.execute(
      { url: `${base}/large`, maxChars: 200 },
      context,
    )) as JsonObject;

    for (const result of [article, shell, pdf, redirect, large]) resultShape(result);
    expect(article).toMatchObject({
      ok: true,
      backend: "http-fetch",
      requestUrl: `${base}/article`,
      url: `${base}/article`,
      title: "Compatibility article",
      text: "Compatibility article Stable heading\nStable article prose.",
      truncated: false,
      contentType: "text/html; charset=utf-8",
    });
    expect(shell).toMatchObject({
      ok: true,
      title: "JavaScript shell",
      text: "JavaScript shell",
      truncated: false,
    });
    expect(String(shell["text"])).not.toContain("runtime only");
    expect(pdf).toMatchObject({
      ok: true,
      contentType: "application/pdf",
      pageCount: 1,
      droppedPageCount: 0,
    });
    expect(String(pdf["text"])).toContain(`[Page 1]\n${PDF_TEXT}`);
    expect(redirect).toMatchObject({
      ok: true,
      requestUrl: `${base}/redirect`,
      url: `${base}/article`,
      title: "Compatibility article",
    });
    expect(large).toMatchObject({ ok: true, truncated: true });
    expect(String(large["text"])).toHaveLength(200);
  });

  it("keeps stable error codes for invalid input, invalid queries, and transport failures", async () => {
    const tool = localTool();
    const invalidUrl = (await tool.execute({}, context)) as JsonObject;
    const invalidQuery = (await tool.execute(
      { url: `${base}/article`, query: { ids: [] } },
      context,
    )) as JsonObject;
    const missing = (await tool.execute({ url: `${base}/missing` }, context)) as JsonObject;

    expect(invalidUrl).toMatchObject({
      protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      ok: false,
      code: "invalid_url" satisfies WebFetchErrorCode,
    });
    expect(invalidQuery).toMatchObject({
      protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      ok: false,
      code: "invalid_query" satisfies WebFetchErrorCode,
    });
    expect(missing).toMatchObject({
      protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      ok: false,
      code: "fetch_failed" satisfies WebFetchErrorCode,
    });
    expect(String(missing["error"])).toContain("404");
  });

  it("versions collection envelopes and reports the documented bounds", async () => {
    const tool = createWebFetchManyTool(
      createHttpWebFetchPort({ allowPrivateNetworkForTesting: true }),
    );
    const out = (await tool.execute(
      { requests: [{ url: `${base}/article` }, { url: `${base}/missing` }] },
      context,
    )) as JsonObject;
    resultShape(out);
    expect(out).toMatchObject({
      ok: false,
      complete: false,
      requested: 2,
      succeeded: 1,
      failed: 1,
    });
    expect((out["results"] as JsonObject[]).map((result) => result["protocol"])).toEqual([
      OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
    ]);
    const invalidItem = (await tool.execute({ requests: [null] }, context)) as JsonObject;
    expect(invalidItem).toMatchObject({
      ok: false,
      complete: false,
      requested: 1,
      succeeded: 0,
      failed: 1,
    });
    expect((invalidItem["results"] as JsonObject[])[0]).toMatchObject({
      protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      ok: false,
      code: "invalid_batch" satisfies WebFetchErrorCode,
    });
    const tooMany = (await tool.execute(
      { requests: Array.from({ length: 33 }, () => ({ url: `${base}/article` })) },
      context,
    )) as JsonObject;
    expect(tooMany).toMatchObject({
      protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      ok: false,
      code: "invalid_batch" satisfies WebFetchErrorCode,
    });
    expect(WEB_FETCH_RESPONSE_MAX_BYTES).toBe(8 * 1024 * 1024);
  });
});
