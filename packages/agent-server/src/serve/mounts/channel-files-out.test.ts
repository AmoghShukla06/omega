// A run output of content parts goes out as reply text plus files; the inbox commits both before sending.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildAgentTeam, createOmega, InMemoryTraceSink } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createTeamsAdapter, createTelegramAdapter, teamsFileRefusal } from "@omega/gateway";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentStepRecord } from "../../../fixtures/agent-step-record.js";
import { ChannelInbox, replyCarryKey, replyProgressKey } from "./channel-inbox.js";
import { sendReplyChunks } from "./channel-send.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
async function database() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-channel-files-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  return store;
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("chart")]);
const PDF = Buffer.from("%PDF-1.7 report");
const image = (filename: string, bytes: Buffer = PNG, mimeType = "image/png") => ({ type: "image", data: bytes.toString("base64"), mimeType, filename });
const file = (filename: string, bytes: Buffer = PDF, mimeType = "application/pdf") => ({ type: "file", data: bytes.toString("base64"), mimeType, filename });
const MiB = 1024 * 1024;
function admitted(inbox: ChannelInbox, channel: "telegram" | "teams" = "telegram", eventId = "event-one") {
  const item = inbox.admit({ channel, installation: "installation-one", eventId, threadKey: "thread-key", payload: { text: "question" } });
  inbox.recordRun(item, "run-1", "thread-1");
  return inbox.get(item)!;
}
// outputFiles is added with the files table; at the base it is missing, so these read an empty list instead of throwing.
const filesOf = (inbox: ChannelInbox, item: ReturnType<typeof admitted>) =>
  ((inbox as { outputFiles?: (value: typeof item) => Array<{ filename: string; mimeType: string; data: Uint8Array }> }).outputFiles?.(item) ?? []);
const never = () => new Error("refused");

describe("channel reply files", () => {
  it("restart after text chunks resends only the remaining files", async () => {
    const store = await database(), first = new ChannelInbox({ store }), item = admitted(first);
    expect(first.recordOutput(item, [{ type: "text", text: "Here are two" }, image("a.png"), file("b.pdf")])).toBe("Here are two");
    first.setCursor("telegram", replyProgressKey(item), "2"); // the text chunk and the first file were accepted, then the process stopped
    const second = new ChannelInbox({ store }), texts: string[] = [], files: string[] = [];
    await sendReplyChunks({ inbox: second, item: second.get(item)!, platform: "Telegram", chunks: ["Here are two"], signal: new AbortController().signal, fail: never,
      send: async text => { texts.push(text); return { success: true }; },
      sendFile: async value => { files.push(value.filename); return { success: true }; } });
    expect(texts).toEqual([]);
    expect(files).toEqual(["b.pdf"]);
    expect(second.getCursor("telegram", replyProgressKey(item))).toBe("3");
    second.deliver(second.get(item)!);
    expect(filesOf(second, item)).toEqual([]); // the files go with the delivered item
  });

  it("url-only part is never fetched", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const text = inbox.recordOutput(item, [{ type: "text", text: "See the chart" }, { type: "image", url: "https://example.test/chart.png", mimeType: "image/png" },
      { type: "file", url: "data:application/pdf;base64,JVBERi0=" }]);
    expect(text).toBe("See the chart\n\nImage: [chart.png](https://example.test/chart.png)");
    expect(filesOf(inbox, item)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("link lines: a colon before drops the kind prefix, the label is sanitized, the href is encoded, and plain mounts get Link to label: href", () => {
    const inbox = new ChannelInbox(), one = admitted(inbox);
    expect(inbox.recordOutput(one, [{ type: "text", text: "The live dashboard chart is here:" }, { type: "image", url: "https://dashboards.example.test/lakeside/visits.png" }]))
      .toBe("The live dashboard chart is here:\n\n[visits.png](https://dashboards.example.test/lakeside/visits.png)");
    const hostile = admitted(inbox, "telegram", "event-two");
    const line = inbox.recordOutput(hostile, [{ type: "file", url: "https://example.test/files/a(1).pdf", filename: "a](javascript:x)" }]);
    expect(line).toBe("File: [ajavascript:x](https://example.test/files/a%281%29.pdf)");
    expect(line).not.toContain("](javascript");
    const plain = admitted(inbox, "telegram", "event-three");
    expect(inbox.recordOutput(plain, [{ type: "image", url: "https://example.test/c.png" }], { links: "plain" })).toBe("Link to c.png: https://example.test/c.png");
  });

  it("an over-limit file keeps its label and size from the base64 prefix without decoding it", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(21 * MiB - 4, 7)]);
    expect(inbox.recordOutput(item, [{ type: "text", text: "Last night's export." }, file("lakeside-export-archive.zip", zip, "application/zip"), image("chart.png")]))
      .toBe("Last night's export.\n\nNot attached: lakeside-export-archive\u200b.zip (ZIP archive, 21.0 MB). It is over this app's 20 MB limit for one file. Ask me for a smaller or split copy.");
    const unknown = admitted(inbox, "telegram", "event-two");
    expect(inbox.recordOutput(unknown, [file("blob.bin", Buffer.alloc(21 * MiB, 7), "application/octet-stream")])).toBe(
      "Not attached: blob\u200b.bin (file, 21.0 MB). It is over this app's 20 MB limit for one file. Ask me for a smaller or split copy.");
    expect(filesOf(inbox, unknown)).toEqual([]);
  });

  it("damaged base64 is a damaged notice with no size", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    expect(inbox.recordOutput(item, [{ type: "file", data: "***not base64***", filename: "broken.pdf" }])).toBe(
      "Not attached: broken\u200b.pdf (file). The file data was damaged. Ask me to make it again.");
  });

  it("over-limit file is replaced by the fixed line", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const text = inbox.recordOutput(item, [{ type: "text", text: "Report" }, file("big.bin", Buffer.alloc(20 * MiB + 1), "application/octet-stream"), file("small.pdf")]);
    expect(text).toBe("Report\n\nNot attached: big\u200b.bin (file, 20.0 MB). It is over this app's 20 MB limit for one file. Ask me for a smaller or split copy.");
    expect(filesOf(inbox, item).map(value => value.filename)).toEqual(["small.pdf"]);
  });

  it("an eleventh file is replaced by the fixed line", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const text = inbox.recordOutput(item, Array.from({ length: 11 }, (_unused, index) => image(`chart-${index + 1}.png`)));
    expect(text).toBe("Not attached: chart-11\u200b.png (PNG image). This app sends at most 10 files in one reply. Ask me for the rest in another message.");
    expect(filesOf(inbox, item)).toHaveLength(10);
  });

  it("files past the 25 MiB reply total are replaced by the fixed line", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), part = Buffer.alloc(13 * MiB, 1);
    const text = inbox.recordOutput(item, [file("one.bin", part, "application/octet-stream"), file("two.bin", part, "application/octet-stream")]);
    expect(text).toBe("Not attached: two\u200b.bin (file, 13 MB). This app sends at most 25 MB of files in one reply. Ask me to send it in a separate message.");
    expect(filesOf(inbox, item).map(value => value.filename)).toEqual(["one.bin"]);
  });

  it("a MIME type is read from the bytes, not taken as declared", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    inbox.recordOutput(item, [image("looks.png", PDF, "image/png"), image("noise.png", Buffer.from("not an image"), "image/png"), file("plot.pdf", PNG, "application/pdf")]);
    expect(filesOf(inbox, item).map(value => [value.filename, value.mimeType])).toEqual([
      ["looks.png", "application/pdf"], ["noise.png", "application/octet-stream"], ["plot.pdf", "image/png"]]);
  });

  it("an object whose own content is a part array is split the same way, with unsafe name characters removed", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const text = inbox.recordOutput(item, { content: [{ type: "text", text: "Done" }, file("../reports/<q3>.pdf")], usage: { tokens: 3 } });
    expect(text).toBe("Done");
    expect(filesOf(inbox, item).map(value => value.filename)).toEqual(["q3.pdf"]);
    // Any other shape keeps its JSON text.
    const other = admitted(inbox, "telegram", "event-two");
    expect(inbox.recordOutput(other, { content: "plain", files: [] })).toBe('{"content":"plain","files":[]}');
  });

  it("an agent step's record replies with its answer, and its files, not its ids", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), long = "A long answer. ".repeat(20_000);
    expect(inbox.recordOutput(item, agentStepRecord("Hello, Ada"))).toBe("Hello, Ada");
    expect(inbox.recordOutput(admitted(inbox, "telegram", "event-long"), agentStepRecord(long))).toBe(long);
    const withFile = admitted(inbox, "telegram", "event-file");
    expect(inbox.recordOutput(withFile, agentStepRecord([{ type: "text", text: "Your chart" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }]))).toBe("Your chart");
    expect(filesOf(inbox, withFile).map(value => value.filename)).toEqual(["chart.png"]);
    const cited = agentStepRecord([{ type: "text", text: "Rows: 3" }, { type: "search_result", source: "kb-1", title: "Rows", content: [{ type: "text", text: "a source" }] }]);
    expect(inbox.recordOutput(admitted(inbox, "telegram", "event-cited"), cited)).toBe("Rows: 3");
    const checked = agentStepRecord("Plan A.", "pricing", { guardrails: [{ guardrailId: "tone", stage: "output", severity: "warn", action: "redacted", reason: "tone" }] });
    expect(checked).toHaveProperty("guardrails"); expect(inbox.recordOutput(admitted(inbox, "telegram", "event-checked"), checked)).toBe("Plan A.");
  });

  it("an agent step's record with no text is recorded as an empty answer, which each channel already handles", () => {
    const inbox = new ChannelInbox();
    for (const [index, content] of ["", " \n", []].entries()) expect(inbox.recordOutput(admitted(inbox, "telegram", `event-${index}`), agentStepRecord(content))).toBe("");
  });

  it("an object a workflow returns on purpose keeps its JSON text", () => {
    const inbox = new ChannelInbox(), record = agentStepRecord("Hello, Ada");
    // Each record that misses one field core always writes, or has it as another type, is the author's own object.
    const partial = Object.keys(record).flatMap(key => [Object.fromEntries(Object.entries(record).filter(([name]) => name !== key)), { ...record, [key]: null }]);
    const outputs = [{ answer: "Hello, Ada" }, { id: "ticket-7", agentId: "greeter", content: "Hello, Ada" }, { inputs: [] }, { inputs: [record, "Hello"] }, { inputs: [record, { answer: "Hello" }] }, { inputs: [record], note: "both" }, { inputs: record }, { ...record, confidence: 0.4 }, { inputs: [record, { ...record, confidence: 0.4 }] }, [record], Object.create(record), ...partial];
    outputs.forEach((output, index) => { expect(inbox.recordOutput(admitted(inbox, "telegram", `event-${index}`), output)).toBe(JSON.stringify(output)); });
  });

  it("joined agent answers go out in the order of the inputs, each under its agent, with their files", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const text = inbox.recordOutput(item, { inputs: [agentStepRecord("Plan A is cheaper.", "pricing"), agentStepRecord([{ type: "text", text: "Your chart" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }], "charts"), agentStepRecord("", "quiet")] });
    expect(text).toBe("**pricing**\n\nPlan A is cheaper.\n\n**charts**\n\nYour chart");
    expect(filesOf(inbox, item).map(value => value.filename)).toEqual(["chart.png"]);
    expect(inbox.recordOutput(admitted(inbox, "telegram", "event-none"), { inputs: [agentStepRecord(""), agentStepRecord(" ")] })).toBe("");
  });

  it("an answer cut at a length limit says so on a line of its own, outside an open code block", () => {
    const inbox = new ChannelInbox(), model = { outputTruncation: { reason: "output_limit", providerStopReason: "max_tokens" } } as const;
    const reply = (id: string, output: unknown) => inbox.recordOutput(admitted(inbox, "telegram", id), output);
    expect(reply("model", agentStepRecord("Plan A is", "pricing", model))).toBe("Plan A is\n\nCut at the model's output limit.");
    expect(reply("bytes", agentStepRecord("Plan A is", "pricing", { outputTruncation: { reason: "byte_limit", limitBytes: 9, keptBytes: 9, originalBytes: 40 } }))).toBe("Plan A is\n\nOutput cut at 9 bytes (of 40)");
    expect(reply("code", agentStepRecord("Run:\n```sh\nnpm te", "pricing", model))).toBe("Run:\n```sh\nnpm te\n\n```\n\nCut at the model's output limit.");
    expect(reply("joined", { inputs: [agentStepRecord("Plan A is", "pricing", model), agentStepRecord("It is legal.", "legal")] }))
      .toBe("**pricing**\n\nPlan A is\n\nCut at the model's output limit.\n\n**legal**\n\nIt is legal.");
    // With no answer the channel's own no-answer line goes out, and a marker core does not write is not a cut.
    expect(reply("empty", agentStepRecord("", "pricing", model))).toBe("");
    expect(reply("other", { ...agentStepRecord("Plan A."), outputTruncation: { reason: "output_limit" } })).toBe("Plan A.");
  });

  it("a generated parallel team replies under its members' names, without the team run's id", async () => {
    const plan = { architecture: "parallel", agents: ["pricing", "european-market-research-lead"].map(id => ({ id, description: `Role ${id}`, instructions: `Answer as ${id}.` })) };
    const model = functionModel({ id: "team-script", respond: request => request.agent.id === "planner" ? JSON.stringify(plan) : `${request.agent.name} answered` });
    const app = createOmega({ providers: [model], trace: new InMemoryTraceSink(), agents: [{ id: "planner", name: "Planner", model: "team-script", instructions: "Plan a team.", tools: [] }] });
    const { result } = await buildAgentTeam("Compare", { app, plannerAgentId: "planner", maxAgents: 2, execute: true });
    const inbox = new ChannelInbox();
    // The execution id core gives a member keeps the first 20 characters of its id.
    expect(JSON.stringify(result?.output)).toContain(":team_");
    expect(inbox.recordOutput(admitted(inbox), result?.output)).toBe("**pricing**\n\npricing answered\n\n**european-market-rese**\n\neuropean-market-research-lead answered");
  });

  it("a restart sends the recorded answer of an agent step again", async () => {
    const store = await database(), item = admitted(new ChannelInbox({ store }));
    new ChannelInbox({ store }).recordOutput(item, agentStepRecord("Hello, Ada"));
    const reopened = new ChannelInbox({ store }), [pending] = reopened.pending("telegram", "installation-one");
    expect(pending?.output).toBe("Hello, Ada");
    expect(reopened.recordOutput(pending!, agentStepRecord("Another answer"))).toBe("Hello, Ada");
  });

  it("a reply an earlier version recorded as JSON is sent as it was recorded", async () => {
    const store = await database(), first = new ChannelInbox({ store }), item = admitted(first), json = JSON.stringify(agentStepRecord("Hello, Ada"));
    first.recordOutput(item, json);
    expect(new ChannelInbox({ store }).recordOutput(item, agentStepRecord("Hello, Ada"))).toBe(json);
  });

  it("a file the platform refuses for good is replaced by the not-sent line and the reply completes", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), texts: string[] = [];
    inbox.recordOutput(item, [{ type: "text", text: "Here" }, file("report.pdf")]);
    await sendReplyChunks({ inbox, item, platform: "Slack", chunks: ["Here"], signal: new AbortController().signal, fail: never,
      send: async text => { texts.push(text); return { success: true }; },
      sendFile: async () => ({ success: false, error: "missing_scope", retryable: false, refusal: "permission" as const }) });
    expect(texts).toEqual(["Here", "Not attached: report\u200b.pdf (PDF document). This Slack app is not allowed to upload files. Ask an admin to allow file uploads, or ask me to put the content here as text."]);
  });

  it("telegram: one file with short text is one sendDocument with the text as its caption, in the same topic and quoting the inbound message", async () => {
    const calls: Array<{ method: string; body: unknown }> = [];
    const adapter = createTelegramAdapter({ botToken: "123:fixture", format: "plain", fetch: (async (input: string | URL, init?: RequestInit) => {
      calls.push({ method: new URL(String(input)).pathname.split("/").at(-1)!, body: init?.body });
      return Response.json({ ok: true, result: { message_id: calls.length } });
    }) as typeof fetch });
    const inbox = new ChannelInbox(), item = admitted(inbox), topic = { threadId: "7" };
    const reply = inbox.recordOutput(item, [{ type: "text", text: "The weekly ops report is attached." }, file("report.pdf")]);
    await sendReplyChunks({ inbox, item, platform: "Telegram", captionMaxLength: adapter.captionMaxLength, chunks: [reply], signal: new AbortController().signal, fail: never,
      send: text => adapter.send("-100", text, "42", topic),
      sendFile: (value, extra) => adapter.sendFile!("-100", value, "42", { ...topic, ...(extra.caption === undefined ? {} : { caption: extra.caption }) }) });
    expect(calls.map(call => call.method)).toEqual(["sendDocument"]);
    const form = calls[0]!.body as FormData;
    expect([form.get("chat_id"), form.get("message_thread_id"), form.get("caption"), form.get("reply_parameters")]).toEqual(["-100", "7", "The weekly ops report is attached.", '{"message_id":42}']);
    expect((form.get("document") as File).name).toBe("report.pdf");
    expect(Buffer.from(await (form.get("document") as File).arrayBuffer()).equals(PDF)).toBe(true);
    expect(inbox.getCursor("telegram", replyProgressKey(item))).toBe("c1");
  });

  async function teams(output: unknown) {
    const activities: Array<Record<string, unknown>> = [];
    const adapter = createTeamsAdapter({ appId: "app-one", appPassword: "app-password-fixture", serviceUrl: "https://smba.trafficmanager.net/teams/",
      fetch: (async (input: string | URL, init?: RequestInit) => {
        if (new URL(String(input)).hostname === "login.microsoftonline.com") return Response.json({ access_token: "teams-token", expires_in: 3600, token_type: "Bearer" });
        activities.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ id: `activity-${activities.length}` });
      }) as typeof fetch });
    const inbox = new ChannelInbox(), item = admitted(inbox, "teams"), reply = inbox.recordOutput(item, output, { refuse: teamsFileRefusal });
    await sendReplyChunks({ inbox, item, platform: "Teams", chunks: [reply], signal: new AbortController().signal, fail: never,
      send: text => adapter.send("conversation-1", text, "inbound-1"),
      sendFile: value => adapter.sendFile!("conversation-1", value, "inbound-1") });
    return activities;
  }

  it("teams: a non-image file is one activity, the notice first because no file goes out", async () => {
    const activities = await teams([{ type: "text", text: "The report" }, file("report.pdf")]);
    expect(activities.map(activity => activity.text)).toEqual([
      "I couldn't attach report\u200b.pdf: this app sends only PNG, JPEG or GIF images (up to 1 MB) in Teams. Want me to paste its content here as text?\n\nThe report"]);
    expect(activities.some(activity => activity.attachments !== undefined)).toBe(false);
  });

  it("teams: the model's own sentence that claims the refused file is attached is dropped, and no other model text is touched", async () => {
    const activities = await teams([{ type: "text", text: "The weekly ops report is attached." }, file("lakeside-weekly-report.pdf")]);
    expect(activities.map(activity => activity.text)).toEqual([
      "I couldn't attach lakeside-weekly-report\u200b.pdf: this app sends only PNG, JPEG or GIF images (up to 1 MB) in Teams. Want me to paste its content here as text?"]);
  });

  it("teams: an image over 1 MB is a platform_size notice and the small image still goes inline, notice after the text", async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024 + 5)]);
    const activities = await teams([{ type: "text", text: "Charts" }, image("big.png", big), image("small.png")]);
    expect(activities[0]!.text).toBe("Charts\n\nNot attached: big\u200b.png (PNG image, 1.0 MB). It is over this app's 1 MB limit for images in Teams. Ask me for a smaller image.");
    expect(activities).toHaveLength(2);
  });

  it("teams: a small PNG goes inline as an image attachment", async () => {
    const activities = await teams([{ type: "text", text: "The chart" }, image("chart.png")]);
    expect(activities[1]).toMatchObject({ type: "message", replyToId: "inbound-1",
      attachments: [{ contentType: "image/png", contentUrl: `data:image/png;base64,${PNG.toString("base64")}`, name: "chart.png" }] });
  });
});

describe("polish", () => {
  const S4_NOTICE = "Not attached: lakeside-export-archive\u200b.zip (ZIP archive, 21.0 MB). It is over this app's 20 MB limit for one file. Ask me for a smaller or split copy.";
  const zip = () => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(21 * MiB - 4, 7)]);
  it("polish: with notice first one note names the attached file, then the Not attached notice, and the agent's claim is dropped, while the other file goes (s4)", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    expect(inbox.recordOutput(item, [{ type: "text", text: "Here is the export and its chart." }, file("lakeside-export-archive.zip", zip(), "application/zip"), image("chart.png")],
      { notice: "first" })).toBe(`Attached: chart\u200b.png. ${S4_NOTICE}`);
    expect(filesOf(inbox, item).map(value => value.filename)).toEqual(["chart.png"]);
  });
  it("polish: without the option the notice keeps its place after the text when another file goes", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    expect(inbox.recordOutput(item, [{ type: "text", text: "The archive holds last night's rows." }, file("lakeside-export-archive.zip", zip(), "application/zip"), image("chart.png")]))
      .toBe(`The archive holds last night's rows.\n\n${S4_NOTICE}`);
  });
  it("polish: with notice first and no text the note names what arrived and what did not", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    expect(inbox.recordOutput(item, [file("lakeside-export-archive.zip", zip(), "application/zip"), image("chart.png")], { notice: "first" })).toBe(`Attached: chart\u200b.png. ${S4_NOTICE}`);
  });
  it("polish: a Teams type refusal of one file says why, then offers to paste the content (s6)", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox, "teams");
    expect(inbox.recordOutput(item, [{ type: "text", text: "The weekly ops report is attached." }, file("lakeside-weekly-report.pdf")], { refuse: teamsFileRefusal })).toBe(
      "I couldn't attach lakeside-weekly-report\u200b.pdf: this app sends only PNG, JPEG or GIF images (up to 1 MB) in Teams. Want me to paste its content here as text?");
  });
});

describe("file names go through one sanitizer", () => {
  const KEY = "fixtureCredentialValueABCDEFGHIJKLMNOP0123456789";
  const splitKey = (ext: string) => `${KEY.slice(0, 20)}\u200b${KEY.slice(20)}${ext}`;
  const visible = (text: string) => text.replace(/[\p{Cf}]/gu, "");
  afterEach(() => { vi.unstubAllEnvs(); });

  async function telegram(output: unknown) {
    const calls: Array<{ method: string; body: unknown }> = [];
    const adapter = createTelegramAdapter({ botToken: "123:fixture", format: "plain", fetch: (async (input: string | URL, init?: RequestInit) => {
      calls.push({ method: new URL(String(input)).pathname.split("/").at(-1)!, body: init?.body });
      return Response.json({ ok: true, result: { message_id: calls.length } });
    }) as typeof fetch });
    const inbox = new ChannelInbox(), item = admitted(inbox), reply = inbox.recordOutput(item, output);
    await sendReplyChunks({ inbox, item, platform: "Telegram", captionMaxLength: adapter.captionMaxLength, chunks: [reply], signal: new AbortController().signal, fail: never,
      send: text => adapter.send("-100", text, "42"),
      sendFile: (value, extra) => adapter.sendFile!("-100", value, "42", extra.caption === undefined ? {} : { caption: extra.caption }) });
    const documents = calls.filter(call => call.body instanceof FormData && (call.body as FormData).get("document") !== null)
      .map(call => ((call.body as FormData).get("document") as File).name);
    const texts = calls.filter(call => !(call.body instanceof FormData)).map(call => String(call.body));
    return { reply, documents, texts };
  }

  async function teamsSend(output: unknown) {
    const activities: Array<Record<string, unknown>> = [];
    const adapter = createTeamsAdapter({ appId: "app-one", appPassword: "app-password-fixture", serviceUrl: "https://smba.trafficmanager.net/teams/",
      fetch: (async (input: string | URL, init?: RequestInit) => {
        if (new URL(String(input)).hostname === "login.microsoftonline.com") return Response.json({ access_token: "teams-token", expires_in: 3600, token_type: "Bearer" });
        activities.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ id: `activity-${activities.length}` });
      }) as typeof fetch });
    const inbox = new ChannelInbox(), item = admitted(inbox, "teams"), reply = inbox.recordOutput(item, output, { refuse: teamsFileRefusal });
    await sendReplyChunks({ inbox, item, platform: "Teams", chunks: [reply], signal: new AbortController().signal, fail: never,
      send: text => adapter.send("conversation-1", text, "inbound-1"),
      sendFile: value => adapter.sendFile!("conversation-1", value, "inbound-1") });
    const names = activities.flatMap(activity => ((activity.attachments ?? []) as Array<{ name?: string }>).map(attachment => String(attachment.name)));
    const texts = activities.map(activity => String(activity.text ?? ""));
    return { reply, names, texts };
  }

  it("generic: the Not attached text for a damaged part with a split known key hides the key", () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const text = inbox.recordOutput(item, [{ type: "file", data: "***not base64***", filename: splitKey(".pdf") }]);
    expect(text.startsWith("Not attached: ")).toBe(true);
    expect(visible(text)).not.toContain(KEY);
    expect(text).toContain("redacted");
  });

  it("telegram: a right-to-left override in a sent name is removed", async () => {
    const { documents } = await telegram([{ type: "text", text: "Invoice" }, file("invoice\u202efdp.exe")]);
    expect(documents).toHaveLength(1);
    expect(documents[0]).not.toContain("\u202e");
    expect(documents[0]).toBe("invoicefdp.exe");
  });

  it("telegram: a sent name with a split known key hides the key", async () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const { documents } = await telegram([{ type: "text", text: "Report" }, file(splitKey(".pdf"))]);
    expect(documents).toHaveLength(1);
    expect(visible(documents[0]!)).not.toContain(KEY);
    expect(documents[0]).toContain("redacted");
  });

  it("telegram: the Not attached notice for a damaged part with a split known key hides the key", async () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const { reply, texts } = await telegram([{ type: "text", text: "Report" }, { type: "file", data: "***not base64***", filename: splitKey(".pdf") }]);
    expect(reply).toContain("Not attached: ");
    expect(visible(reply)).not.toContain(KEY);
    expect(reply).toContain("redacted");
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(visible(text)).not.toContain(KEY);
  });

  it("teams: a right-to-left override in an attachment name is removed", async () => {
    const { names } = await teamsSend([{ type: "text", text: "Invoice" }, image("invoice\u202efdp.exe")]);
    expect(names).toHaveLength(1);
    expect(names[0]).not.toContain("\u202e");
    expect(names[0]).toBe("invoicefdp.exe");
  });

  it("teams: an attachment name with a split known key hides the key", async () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const { names } = await teamsSend([{ type: "text", text: "Chart" }, image(splitKey(".png"))]);
    expect(names).toHaveLength(1);
    expect(visible(names[0]!)).not.toContain(KEY);
    expect(names[0]).toContain("redacted");
  });

  it("teams: the refusal notice for a file with a split known key hides the key", async () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const { reply, texts } = await teamsSend([{ type: "text", text: "Report" }, file(splitKey(".pdf"))]);
    // One file refused for its type says it was not attached, then offers to paste its content (T8), in place of "Not attached: ".
    expect(texts.some(text => text.startsWith("I couldn't attach ") && text.includes("Want me to paste its content here as text?"))).toBe(true);
    for (const text of [reply, ...texts]) expect(visible(text)).not.toContain(KEY);
    expect(texts.join("\n")).toContain("redacted");
  });
});

describe("names read back from a stored reply go through the sanitizer", () => {
  const KEY = "fixtureCredentialValueABCDEFGHIJKLMNOP0123456789";
  const raw = `invoice\u202e${KEY.slice(0, 20)}\u200b${KEY.slice(20)}fdp.exe`;
  const visible = (text: string) => text.replace(/[\p{Cf}]/gu, "");
  afterEach(() => { vi.unstubAllEnvs(); });
  function telegramRig() {
    const calls: Array<{ method: string; body: unknown }> = [];
    const adapter = createTelegramAdapter({ botToken: "123:fixture", format: "plain", fetch: (async (input: string | URL, init?: RequestInit) => {
      calls.push({ method: new URL(String(input)).pathname.split("/").at(-1)!, body: init?.body });
      return Response.json({ ok: true, result: { message_id: calls.length } });
    }) as typeof fetch });
    return { adapter, calls };
  }

  it("a file row written before the sanitizer is sent without the override or the key", async () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const inbox = new ChannelInbox(), item = admitted(inbox), reply = inbox.recordOutput(item, [{ type: "text", text: "Report" }, file("report.pdf")]);
    // An earlier build stored the name as the run gave it.
    const rows = (inbox as unknown as { replyFiles: Map<string, string> }).replyFiles;
    for (const [key, value] of rows) rows.set(key, value.replace("report.pdf", JSON.stringify(raw).slice(1, -1)));
    expect(filesOf(inbox, item)[0]!.filename).not.toMatch(/\p{Cf}/u);
    const { adapter, calls } = telegramRig();
    await sendReplyChunks({ inbox, item, platform: "Telegram", captionMaxLength: adapter.captionMaxLength, chunks: [reply], signal: new AbortController().signal, fail: never,
      send: text => adapter.send("-100", text, "42"),
      sendFile: (value, extra) => adapter.sendFile!("-100", value, "42", extra.caption === undefined ? {} : { caption: extra.caption }) });
    const names = calls.filter(call => call.body instanceof FormData).map(call => ((call.body as FormData).get("document") as File).name);
    expect(names).toHaveLength(1);
    expect(names[0]).not.toMatch(/\p{Cf}/u);
    expect(names[0]).not.toContain(KEY);
    expect(names[0]).toContain("redacted");
  });

  it("a carried Not attached name written before the sanitizer is shown without the override or the key", async () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const inbox = new ChannelInbox(), item = admitted(inbox), reply = inbox.recordOutput(item, [{ type: "text", text: "Report" }, file("a.pdf"), file("b.pdf")]);
    inbox.setCursor("telegram", replyProgressKey(item), "c2"); // the text and a.pdf were sent; a.pdf's refusal is carried
    inbox.setCursor("telegram", replyCarryKey(item), JSON.stringify({ pending: [{ filename: raw, mimeType: "application/pdf", bytes: 10, platform: "Telegram", reason: "upload_refused" }], sentAny: true }));
    const { adapter, calls } = telegramRig();
    await sendReplyChunks({ inbox, item, platform: "Telegram", captionMaxLength: adapter.captionMaxLength, chunks: [reply], signal: new AbortController().signal, fail: never,
      send: text => adapter.send("-100", text, "42"),
      sendFile: (value, extra) => adapter.sendFile!("-100", value, "42", extra.caption === undefined ? {} : { caption: extra.caption }) });
    const shown = calls.map(call => call.body instanceof FormData ? String(call.body.get("caption") ?? "") : String(call.body)).join("\n");
    expect(shown).toContain("Not attached: ");
    expect(shown).not.toContain("\u202e");
    expect(visible(shown)).not.toContain(KEY);
    expect(shown).toContain("redacted");
  });
});

// Blind grade r1 fix b (s4): when some files are held back and others go, the reply leads with one note: what arrived, then what did not.
describe("grade r1 fix b", () => {
  const S4_NOTICE = "Not attached: lakeside-export-archive\u200b.zip (ZIP archive, 21.0 MB). It is over this app's 20 MB limit for one file. Ask me for a smaller or split copy.";
  const zip = () => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(21 * MiB - 4, 7)]);
  it("b: with the notice first, one note leads with the one attached file and the agent's claim that the held file is there is dropped (s4)", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const reply = inbox.recordOutput(item, [{ type: "text", text: "Here is the export and its chart." }, file("lakeside-export-archive.zip", zip(), "application/zip"), image("export-volume.png")], { notice: "first" });
    expect(reply).toBe(`Attached: export-volume\u200b.png. ${S4_NOTICE}`);
    expect(reply).not.toMatch(/\b(never|until|yet|always|still|now)\b|no longer/i);
    expect(filesOf(inbox, item).map(value => value.filename)).toEqual(["export-volume.png"]);
  });
  it("b: the note names every attached file and only those, and other agent text follows it", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const reply = inbox.recordOutput(item, [{ type: "text", text: "Two charts cover the week." }, file("lakeside-export-archive.zip", zip(), "application/zip"), image("chart-a.png"), image("chart-b.png")],
      { notice: "first" });
    expect(reply).toBe(`Attached: chart-a\u200b.png and chart-b\u200b.png. ${S4_NOTICE}\n\nTwo charts cover the week.`);
  });
  it("b: more files than the note can name are counted, and several held files keep their list under the note", () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const four = ["a.png", "b.png", "c.png", "d.png"].map(name => image(name));
    expect(inbox.recordOutput(item, [file("lakeside-export-archive.zip", zip(), "application/zip"), ...four], { notice: "first" })).toBe(`Attached: 4 files. ${S4_NOTICE}`);
    const two = admitted(inbox, "telegram", "event-two");
    const reply = inbox.recordOutput(two, [file("one.zip", zip(), "application/zip"), file("two.zip", zip(), "application/zip"), image("chart.png")], { notice: "first" });
    expect(reply.split("\n")[0]).toBe("Attached: chart\u200b.png.");
    expect(reply.split("\n")[1]).toBe("Not attached: 2 files.");
  });
});


describe("round 4 RED", () => {
  it("described links: kind and name words, PDF noun, no name", () => {
    const inbox = new ChannelInbox(), options = { links: "described" } as const;
    const report = admitted(inbox, "teams", "report");
    expect(inbox.recordOutput(report, [{ type: "file", url: "https://example.test/files/q3 (final).pdf", filename: "q3 [final] (v2).pdf" }], options))
      .toBe("[Open the q3 final v2 PDF](https://example.test/files/q3%20%28final%29.pdf)");
    const unnamed = admitted(inbox, "teams", "unnamed");
    expect(inbox.recordOutput(unnamed, [{ type: "image", url: "https://example.test/" }], options)).toBe("[Open the image](https://example.test/)");
    const hostile = admitted(inbox, "teams", "hostile");
    const link = inbox.recordOutput(hostile, [{ type: "file", url: "https://example.test/a.pdf", filename: "a](javascript:x)" }], options);
    expect(link).not.toContain("](javascript");
    expect(link).toMatch(/^\[Open the [^\]]+\]\(https:\/\/example\.test\/a\.pdf\)$/);
  });
});
