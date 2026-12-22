// Files a reply carries out: each adapter's upload call, against the shapes in the platforms' API references.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { OutboundFile, PlatformAdapter } from "../types.js";
import { createGmailAdapter, type GmailInboundMessage } from "./gmail.js";
import { createSlackAdapter } from "./slack.js";
import { createTelegramAdapter } from "./telegram.js";
import { createWhatsAppAdapter } from "./whatsapp.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("chart")]);
const PDF = new Uint8Array(Buffer.from("%PDF-1.7 report"));
const png: OutboundFile = { filename: "chart.png", mimeType: "image/png", data: PNG };
const pdf: OutboundFile = { filename: "report.pdf", mimeType: "application/pdf", data: PDF };
type Call = { url: URL; init: RequestInit | undefined };
// At the base these adapters have no sendFile, so the optional call answers undefined.
const sendFile = (adapter: PlatformAdapter, ...args: Parameters<NonNullable<PlatformAdapter["sendFile"]>>) =>
  (adapter as { sendFile?: PlatformAdapter["sendFile"] }).sendFile?.(...args);

describe("adapter file uploads", () => {
  it("slack adapter: getUploadURLExternal, the bytes to the upload URL without the token, then completeUploadExternal in the thread", async () => {
    const calls: Call[] = [];
    const adapter = createSlackAdapter({ botToken: "xoxb-fixture", fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input)); calls.push({ url, init });
      if (url.pathname.endsWith("files.getUploadURLExternal")) return Response.json({ ok: true, upload_url: "https://files.slack.com/upload/v1/ABC", file_id: "F1" });
      if (url.hostname === "files.slack.com") return new Response("OK - 13", { status: 200 });
      return Response.json({ ok: true });
    }) as typeof fetch });
    expect(await sendFile(adapter, "C1", png, undefined, { threadId: "1700000000.001" })).toEqual({ success: true });
    expect(calls.map(call => call.url.href)).toEqual(["https://slack.com/api/files.getUploadURLExternal", "https://files.slack.com/upload/v1/ABC",
      "https://slack.com/api/files.completeUploadExternal"]);
    expect(new Headers(calls[0]!.init?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(String(calls[0]!.init?.body)))).toEqual({ filename: "chart.png", length: String(PNG.byteLength) });
    expect(new Headers(calls[1]!.init?.headers).get("authorization")).toBeNull();
    expect(JSON.parse(String(calls[2]!.init?.body))).toEqual({ files: [{ id: "F1", title: "chart.png" }], channel_id: "C1", thread_ts: "1700000000.001" });
  });

  it("slack adapter: a caption goes as the upload's initial_comment, so the text and the file are one post", async () => {
    const calls: Call[] = [];
    const adapter = createSlackAdapter({ botToken: "xoxb-fixture", fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input)); calls.push({ url, init });
      if (url.pathname.endsWith("files.getUploadURLExternal")) return Response.json({ ok: true, upload_url: "https://files.slack.com/upload/v1/ABC", file_id: "F1" });
      if (url.hostname === "files.slack.com") return new Response("OK - 13", { status: 200 });
      return Response.json({ ok: true });
    }) as typeof fetch });
    expect(await sendFile(adapter, "C1", png, undefined, { threadId: "1700000000.001", caption: "Attached: chart.png." })).toEqual({ success: true });
    expect(JSON.parse(String(calls[2]!.init?.body))).toEqual({ files: [{ id: "F1", title: "chart.png" }], channel_id: "C1", thread_ts: "1700000000.001",
      initial_comment: "Attached: chart.png." });
    expect(calls.some(call => call.url.pathname.endsWith("chat.postMessage"))).toBe(false);
  });

  it("slack adapter: an upload URL outside https://files.slack.com is refused before any bytes leave", async () => {
    const calls: string[] = [];
    const adapter = createSlackAdapter({ botToken: "xoxb-fixture", fetch: (async (input: string | URL) => {
      calls.push(String(input));
      return Response.json({ ok: true, upload_url: "https://attacker.example/upload", file_id: "F1" });
    }) as typeof fetch });
    expect(await sendFile(adapter, "C1", png)).toMatchObject({ success: false, retryable: false });
    expect(calls).toEqual(["https://slack.com/api/files.getUploadURLExternal"]);
  });

  it("telegram adapter: a PNG goes with sendPhoto, multipart, in the topic and as a reply", async () => {
    const calls: Call[] = [];
    const adapter = createTelegramAdapter({ botToken: "123:fixture", fetch: (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: new URL(String(input)), init }); return Response.json({ ok: true, result: { message_id: 9 } });
    }) as typeof fetch });
    expect(await sendFile(adapter, "-100", png, "42", { threadId: "7" })).toEqual({ success: true, messageId: "9" });
    expect(calls[0]!.url.pathname).toBe("/bot123:fixture/sendPhoto");
    const form = calls[0]!.init?.body as FormData;
    expect([form.get("chat_id"), form.get("message_thread_id"), form.get("reply_parameters")]).toEqual(["-100", "7", JSON.stringify({ message_id: 42 })]);
    expect((form.get("photo") as File).name).toBe("chart.png");
  });

  it("whatsapp adapter: a JPEG or PNG of at most 5 MB goes as an image message by its media id", async () => {
    const calls: Call[] = [];
    const adapter = createWhatsAppAdapter({ accessToken: "fixture-token", phoneNumberId: "123456789", fetch: (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: new URL(String(input)), init });
      return new URL(String(input)).pathname.endsWith("/media") ? Response.json({ id: "media-1" }) : Response.json({ messages: [{ id: "wamid-1" }] });
    }) as typeof fetch });
    expect(await sendFile(adapter, "15550001111", png)).toEqual({ success: true, messageId: "wamid-1" });
    expect(JSON.parse(String(calls[1]!.init?.body))).toMatchObject({ to: "15550001111", type: "image", image: { id: "media-1" } });
  });

  it("gmail: reply carries the file as an attachment", async () => {
    const calls: Call[] = [];
    const accessToken = randomBytes(16).toString("hex");
    const adapter = createGmailAdapter({ address: "agent@example.test", pushAudience: "https://deployment.example/channels/gmail/greet",
      pushServiceAccount: "push@fixture.iam.gserviceaccount.com", clientId: "client", clientSecret: "secret-value", refreshToken: "refresh-value",
      fetch: (async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input)); calls.push({ url, init });
        if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: accessToken, expires_in: 3600, token_type: "Bearer" });
        return Response.json({ id: "sent-1", threadId: "gmail-thread" });
      }) as typeof fetch });
    const message: GmailInboundMessage = { id: "m1", threadId: "gmail-thread", from: "ada@example.test", subject: "A question",
      messageId: "<m1@example.test>", references: "<root@example.test>", text: "Hello" };
    await adapter.reply(message, "Here is the report", { format: "plain", files: [pdf] } as Parameters<typeof adapter.reply>[2]);
    const send = calls.find(call => call.url.hostname === "gmail.googleapis.com")!;
    expect(send.url.href).toBe("https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart");
    const contentType = new Headers(send.init?.headers).get("content-type")!;
    expect(contentType).toMatch(/^multipart\/related; boundary=/);
    const body = String(send.init?.body);
    expect(body).toContain(JSON.stringify({ threadId: "gmail-thread" }));
    expect(body).toContain("Content-Type: message/rfc822");
    expect(body).toMatch(/Content-Type: multipart\/mixed; boundary="omega-mixed-[0-9a-f]+"/);
    expect(body).toContain('Content-Disposition: attachment; filename="report.pdf"');
    expect(body).toContain(Buffer.from(PDF).toString("base64"));
    expect(body).toContain(Buffer.from("Here is the report").toString("base64"));
  });

  const tgAdapter = (calls: Array<{ method: string; body: FormData }>, answers: Array<Record<string, unknown>>) => createTelegramAdapter({ botToken: "123:fixture", fetch: (async (input: string | URL, init?: RequestInit) => {
    calls.push({ method: new URL(String(input)).pathname.split("/").at(-1)!, body: init?.body as FormData });
    const answer = answers.shift() ?? { ok: true, result: { message_id: 1 } };
    return Response.json(answer, { status: answer.ok === true ? 200 : 400 });
  }) as typeof fetch });

  it("telegram adapter: a caption goes with the file, as HTML when it holds markup", async () => {
    const calls: Array<{ method: string; body: FormData }> = [], adapter = tgAdapter(calls, []);
    expect(adapter.captionMaxLength).toBe(1024);
    await sendFile(adapter, "-100", pdf, "41", { caption: "The weekly ops report is attached." } as never);
    expect(calls.map(call => call.method)).toEqual(["sendDocument"]);
    expect([calls[0]!.body.get("caption"), calls[0]!.body.get("parse_mode"), calls[0]!.body.get("reply_parameters")]).toEqual(["The weekly ops report is attached.", null, '{"message_id":41}']);
    const marked = tgAdapter(calls, []);
    await sendFile(marked, "-100", pdf, undefined, { caption: "<b>Done</b> &amp; sent" } as never);
    expect(calls[1]!.body.get("parse_mode")).toBe("HTML");
  });

  it("telegram adapter: a caption Telegram cannot parse is sent once more as plain text", async () => {
    const calls: Array<{ method: string; body: FormData }> = [];
    const adapter = tgAdapter(calls, [{ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag" }]);
    expect(await sendFile(adapter, "-100", pdf, undefined, { caption: "<b>Done</b> &amp; sent" } as never)).toMatchObject({ success: true });
    expect(calls).toHaveLength(2);
    expect([calls[1]!.body.get("caption"), calls[1]!.body.get("parse_mode")]).toEqual(["Done & sent", null]);
  });

  it("whatsapp adapter: caption and quote go on an image and on a document; a refused quote is retried without it", async () => {
    const calls: Call[] = [];
    let refuseQuote = false;
    const adapter = createWhatsAppAdapter({ accessToken: "fixture-token", phoneNumberId: "123456789", fetch: (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: new URL(String(input)), init });
      if (new URL(String(input)).pathname.endsWith("/media")) return Response.json({ id: "media-1" });
      if (refuseQuote && String(init?.body).includes("context")) return Response.json({ error: { message: "invalid", code: 131009 } }, { status: 400 });
      return Response.json({ messages: [{ id: "wamid-1" }] });
    }) as typeof fetch });
    await sendFile(adapter, "15550001111", png, "wamid.WALK-INBOUND-1", { caption: "Chart" } as never);
    expect(JSON.parse(String(calls[1]!.init?.body))).toMatchObject({ type: "image", image: { id: "media-1", caption: "Chart" }, context: { message_id: "wamid.WALK-INBOUND-1" } });
    await sendFile(adapter, "15550001111", pdf, "wamid.WALK-INBOUND-1", { caption: "Report" } as never);
    expect(JSON.parse(String(calls[3]!.init?.body))).toMatchObject({ type: "document", document: { id: "media-1", filename: "report.pdf", caption: "Report" }, context: { message_id: "wamid.WALK-INBOUND-1" } });
    await sendFile(adapter, "15550001111", pdf, "not-quotable", { caption: "Report" } as never);
    expect(JSON.parse(String(calls[5]!.init?.body))).not.toHaveProperty("context");
    refuseQuote = true; calls.length = 0;
    expect(await sendFile(adapter, "15550001111", pdf, "wamid.WALK-INBOUND-1")).toMatchObject({ success: true });
    expect(calls.filter(call => !call.url.pathname.endsWith("/media"))).toHaveLength(2);
    expect(JSON.parse(String(calls.at(-1)!.init?.body))).not.toHaveProperty("context");
  });

  it("whatsapp adapter: a media upload refused for good is refusal upload, a transient one is retryable", async () => {
    const refusal = (status: number, error: Record<string, unknown>) => createWhatsAppAdapter({ accessToken: "fixture-token", phoneNumberId: "1",
      fetch: (async () => Response.json({ error }, { status })) as typeof fetch });
    expect(await sendFile(refusal(400, { message: "bad media", code: 100 }), "1", pdf)).toMatchObject({ success: false, retryable: false, refusal: "upload" });
    expect(await sendFile(refusal(500, { message: "oops", code: 2 }), "1", pdf)).toMatchObject({ success: false, retryable: true });
  });

  describe("polish", () => {
    const refusal = (status: number, error: Record<string, unknown>) => createWhatsAppAdapter({ accessToken: "fixture-token", phoneNumberId: "1",
      fetch: (async () => Response.json({ error }, { status })) as typeof fetch });
    const uploadError = (details?: unknown) => ({ message: "(#131053) Media upload error", type: "OAuthException", code: 131053,
      ...(details === undefined ? {} : { error_data: { messaging_product: "whatsapp", details } }) });

    it("polish T6: whatsapp code 100 'Param file must be a file with one of the following types' is refusal type", async () => {
      const error = { message: "(#100) Param file must be a file with one of the following types: audio/aac, audio/mp4, audio/mpeg, image/jpeg, image/png, video/mp4. Received file of type 'application/x-msdownload'.", type: "OAuthException", code: 100 };
      expect(await sendFile(refusal(400, error), "1", pdf)).toMatchObject({ success: false, retryable: false, refusal: "type" });
    });

    it.each(["Unsupported file type", "Invalid MIME type for this media", "Unsupported media format"])(
      "polish T6: whatsapp error_data.details %j is refusal type", async details => {
        expect(await sendFile(refusal(400, uploadError(details)), "1", pdf)).toMatchObject({ success: false, retryable: false, refusal: "type" });
      });

    it.each(["File is too large", "Media file too big", "Uploaded media exceeds the maximum allowed size"])(
      "polish T6: whatsapp error_data.details %j is refusal size", async details => {
        expect(await sendFile(refusal(400, uploadError(details)), "1", pdf)).toMatchObject({ success: false, retryable: false, refusal: "size" });
      });

    it("polish T6: whatsapp message text that says the file is too large is refusal size", async () => {
      expect(await sendFile(refusal(400, { message: "(#100) The file exceeds the maximum allowed size", code: 100 }), "1", pdf))
        .toMatchObject({ success: false, retryable: false, refusal: "size" });
    });

    it("polish T6: a bare (#131053) Media upload error, or details that do not say why, stays refusal upload", async () => {
      expect(await sendFile(refusal(400, uploadError()), "1", pdf)).toMatchObject({ success: false, retryable: false, refusal: "upload" });
      expect(await sendFile(refusal(400, uploadError("Something went wrong")), "1", pdf)).toMatchObject({ refusal: "upload" });
      expect(await sendFile(refusal(400, { ...uploadError(), error_data: "not an object" }), "1", pdf)).toMatchObject({ refusal: "upload" });
    });

    it("polish T6: a transient upload failure whose details name the type or size carries no refusal", async () => {
      const result = await sendFile(refusal(503, uploadError("Unsupported file type")), "1", pdf);
      expect(result).toMatchObject({ success: false, retryable: true });
      expect(result).not.toHaveProperty("refusal");
    });
  });

  it("slack adapter: a missing scope is refusal permission, another final failure is upload, and a transient one has none", async () => {
    const adapterFor = (answer: () => Response) => createSlackAdapter({ botToken: "xoxb-fixture", fetch: (async () => answer()) as typeof fetch });
    expect(await sendFile(adapterFor(() => Response.json({ ok: false, error: "missing_scope" })), "C1", png)).toMatchObject({ success: false, retryable: false, refusal: "permission" });
    expect(await sendFile(adapterFor(() => Response.json({ ok: false, error: "not_allowed_token_type" })), "C1", png)).toMatchObject({ refusal: "permission" });
    expect(await sendFile(adapterFor(() => Response.json({ ok: false, error: "invalid_auth" })), "C1", png)).toMatchObject({ refusal: "upload" });
    expect((await sendFile(adapterFor(() => new Response("{}", { status: 503 })), "C1", png))).not.toHaveProperty("refusal");
  });

  it("teams: fileRefusal gives platform_type for a PDF and platform_size for an image over 1 MB, and nothing for a small image", async () => {
    const { fileRefusal, createTeamsAdapter } = await import("./teams.js");
    expect(fileRefusal(pdf)).toMatchObject({ filename: "report.pdf", reason: "platform_type", platform: "Teams", accepted: "PNG, JPEG or GIF images (up to 1 MB)" });
    expect(fileRefusal({ ...png, data: new Uint8Array(1024 * 1024 + 1) })).toMatchObject({ reason: "platform_size", limitBytes: 1024 * 1024 });
    expect(fileRefusal(png)).toBeUndefined();
    const adapter = createTeamsAdapter({ appId: "a", appPassword: "p", serviceUrl: "https://smba.trafficmanager.net/teams/", fetch: (async () => { throw new Error("no request"); }) as typeof fetch });
    expect(await sendFile(adapter, "c", pdf)).toMatchObject({ success: false, retryable: false, refusal: "type" });
    expect(await sendFile(adapter, "c", { ...png, data: new Uint8Array(1024 * 1024 + 1) })).toMatchObject({ refusal: "size" });
  });

  async function gmailBody(text: string, files: OutboundFile[]) {
    const calls: Call[] = [];
    const adapter = createGmailAdapter({ address: "agent@example.test", pushAudience: "https://deployment.example/channels/gmail/greet",
      pushServiceAccount: "push@fixture.iam.gserviceaccount.com", clientId: "client", clientSecret: "secret-value", refreshToken: "refresh-value",
      fetch: (async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input)); calls.push({ url, init });
        if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "t", expires_in: 3600, token_type: "Bearer" });
        return Response.json({ id: "sent-1", threadId: "gmail-thread" });
      }) as typeof fetch });
    await adapter.reply({ id: "m1", threadId: "gmail-thread", from: "ada@example.test", subject: "Q", messageId: "<m1@example.test>", references: "", text: "Hello" },
      text, { format: "plain", files } as Parameters<typeof adapter.reply>[2]);
    const sent = String(calls.find(call => call.url.hostname === "gmail.googleapis.com")!.init?.body);
    const mime = sent.startsWith("{") ? Buffer.from((JSON.parse(sent) as { raw: string }).raw, "base64url").toString() : sent;
    const encoded = /Content-Type: text\/plain[^\r\n]*\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(mime)![1]!;
    return Buffer.from(encoded.replace(/\s+/g, ""), "base64").toString();
  }

  it("gmail: files past the 20 MiB total are a platform_total notice, after the text when something is attached and before it when nothing is", async () => {
    const big = (name: string, mib: number): OutboundFile => ({ filename: name, mimeType: "application/pdf", data: new Uint8Array(mib * 1024 * 1024) });
    expect(await gmailBody("Here are the files", [big("one.pdf", 15), big("two.pdf", 6)])).toBe(
      "Here are the files\n\nNot attached: two\u200b.pdf (PDF document, 6 MB). This app attaches at most 20 MB of files to one Gmail email. Ask me to send it in a separate email.");
    expect(await gmailBody("Here is the file", [big("huge.pdf", 21)])).toBe(
      "Not attached: huge\u200b.pdf (PDF document, 21.0 MB). This app attaches at most 20 MB of files to one Gmail email. Ask me to send it in a separate email.\n\nHere is the file");
  });
});
