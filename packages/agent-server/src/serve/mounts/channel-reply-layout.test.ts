// How a reply's text and files are laid out: captions for one file, refusals carried into the next file, and the two cursor forms.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OutboundFile, SendResult } from "@omega/gateway";
import { StudioDevStore } from "@omega/studio";
import { ChannelInbox, replyCarryKey, replyProgressKey } from "./channel-inbox.js";
import { sendReplyChunks } from "./channel-send.js";

afterEach(() => { vi.restoreAllMocks(); });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("chart")]);
const PDF = Buffer.from("%PDF-1.7 report");
const part = (type: string, filename: string, bytes: Buffer, mimeType: string) => ({ type, data: bytes.toString("base64"), mimeType, filename });
const image = (name: string) => part("image", name, PNG, "image/png");
const pdf = (name: string) => part("file", name, PDF, "application/pdf");
function admitted(inbox: ChannelInbox, eventId = "event-one") {
  const item = inbox.admit({ channel: "whatsapp", installation: "installation-one", eventId, threadKey: "thread-key", payload: { text: "question" } });
  inbox.recordRun(item, "run-1", "thread-1");
  return inbox.get(item)!;
}
const fail = () => new Error("refused");
interface Log { kind: "text" | "file"; value: string; caption?: string | undefined; first: boolean }
function rig(options: { refuse?: (file: OutboundFile) => SendResult | undefined; max?: number } = {}) {
  const log: Log[] = [];
  return { log, options: {
    platform: "WhatsApp", captionMaxLength: options.max ?? 1024, signal: new AbortController().signal, fail,
    send: async (text: string, _index: number, extra?: { first: boolean }): Promise<SendResult> => { log.push({ kind: "text", value: text, first: extra?.first === true }); return { success: true }; },
    sendFile: async (file: OutboundFile, extra: { caption?: string; first: boolean }): Promise<SendResult> => {
      const refused = options.refuse?.(file);
      if (refused !== undefined) return refused;
      log.push({ kind: "file", value: file.filename, caption: extra.caption, first: extra.first }); return { success: true };
    } } };
}
const REFUSED: SendResult = { success: false, error: "provider body", retryable: false, refusal: "upload" };

describe("caption layout", () => {
  it("one file with short text is one message: the file with the text as its caption", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig();
    const reply = inbox.recordOutput(item, [{ type: "text", text: "The weekly ops report is attached." }, pdf("report.pdf")]);
    await sendReplyChunks({ inbox, item, chunks: [reply], ...r.options });
    expect(r.log).toEqual([{ kind: "file", value: "report.pdf", caption: "The weekly ops report is attached.", first: true }]);
    expect(inbox.getCursor("whatsapp", replyProgressKey(item))).toBe("c1");
  });

  it("text over the caption length keeps text then file; two files get no caption", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ max: 10 });
    const reply = inbox.recordOutput(item, [{ type: "text", text: "A long reply text" }, pdf("report.pdf")]);
    await sendReplyChunks({ inbox, item, chunks: [reply], ...r.options });
    expect(r.log.map(entry => [entry.kind, entry.value, entry.caption, entry.first])).toEqual([["text", "A long reply text", undefined, true], ["file", "report.pdf", undefined, false]]);
    const two = admitted(inbox, "event-two"), r2 = rig();
    const reply2 = inbox.recordOutput(two, [{ type: "text", text: "Both" }, image("a.png"), image("b.png")]);
    await sendReplyChunks({ inbox, item: two, chunks: [reply2], ...r2.options });
    expect(r2.log.map(entry => [entry.kind, entry.value, entry.caption])).toEqual([["text", "Both", undefined], ["file", "a.png", undefined], ["file", "b.png", undefined]]);
  });

  it("no text and a first file refused at upload: the notice rides on the next file's caption, and that file is first", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: file => file.filename === "lakeside-floor-plan.pdf" ? REFUSED : undefined });
    inbox.recordOutput(item, [pdf("lakeside-floor-plan.pdf"), image("visits-chart.png")]);
    await sendReplyChunks({ inbox, item, chunks: [], ...r.options });
    expect(r.log).toEqual([{ kind: "file", value: "visits-chart.png", first: true,
      caption: "Not attached: lakeside-floor-plan\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again." }]);
    expect(JSON.stringify(r.log)).not.toContain("provider body");
  });

  it("the last file refused: one text message with the notice", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: () => REFUSED });
    inbox.recordOutput(item, [image("a.png"), pdf("b.pdf")]);
    await sendReplyChunks({ inbox, item, chunks: [], ...rig().options, ...r.options });
    expect(r.log).toEqual([{ kind: "text", first: true,
      value: "Not attached: 2 files.\n- a\u200b.png (PNG image): WhatsApp could not accept this file\n- b\u200b.pdf (PDF document): WhatsApp could not accept this file\nAsk me to send just those files again." }]);
  });

  it("a single captioned file that is refused sends the text with the notice after it, not before", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: () => REFUSED });
    const reply = inbox.recordOutput(item, [{ type: "text", text: "Here you go" }, pdf("b.pdf")]);
    await sendReplyChunks({ inbox, item, chunks: [reply], ...r.options });
    expect(r.log).toHaveLength(1);
    expect(r.log[0]!.kind).toBe("text");
    expect(r.log[0]!.value).toBe("Not attached: b\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again.\n\nHere you go");
  });

  it("a caption that would be over the limit with the notice sends the notice as a text right after the file", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ max: 5, refuse: file => file.filename === "a.pdf" ? REFUSED : undefined });
    inbox.recordOutput(item, [pdf("a.pdf"), image("b.png")]);
    await sendReplyChunks({ inbox, item, chunks: [], ...r.options });
    expect(r.log.map(entry => [entry.kind, entry.value, entry.caption, entry.first])).toEqual([
      ["file", "b.png", undefined, true],
      ["text", "Not attached: a\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again.", undefined, false]]);
  });

  it("a restart between steps rebuilds the same caption from the carried notice", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    inbox.recordOutput(item, [pdf("a.pdf"), image("b.png")]);
    const first = rig({ refuse: () => REFUSED });
    // The first process stops after step 0 (refused, carried): its second file fails transiently.
    const stopping = { ...first.options, sendFile: async (file: OutboundFile, extra: { caption?: string; first: boolean }): Promise<SendResult> =>
      file.filename === "a.pdf" ? REFUSED : { success: false, retryable: true, error: "stop" } };
    await expect(sendReplyChunks({ inbox, item, chunks: [], ...stopping })).rejects.toThrow("refused");
    expect(inbox.getCursor("whatsapp", replyProgressKey(item))).toBe("c1");
    expect(JSON.parse(inbox.getCursor("whatsapp", replyCarryKey(item))!)).toMatchObject({ pending: [{ filename: "a.pdf", reason: "upload_refused" }], sentAny: false });
    const second = rig({ refuse: file => file.filename === "a.pdf" ? REFUSED : undefined });
    await sendReplyChunks({ inbox, item: inbox.get(item)!, chunks: [], ...second.options });
    expect(second.log).toEqual([{ kind: "file", value: "b.png", first: true,
      caption: "Not attached: a\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again." }]);
  });

  it("a delivered item drops its carry record", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: file => file.filename === "a.pdf" ? REFUSED : undefined });
    inbox.recordOutput(item, [pdf("a.pdf"), image("b.png")]);
    await sendReplyChunks({ inbox, item, chunks: [], ...r.options });
    expect(inbox.getCursor("whatsapp", replyCarryKey(item))).toBeDefined();
    inbox.deliver(inbox.get(item)!);
    expect(inbox.getCursor("whatsapp", replyCarryKey(item))).toBeUndefined();
    expect(inbox.getCursor("whatsapp", replyProgressKey(item))).toBeUndefined();
  });
});

describe("cursors", () => {
  it("resumes a c<n> cursor in the caption layout", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ max: 5 });
    const reply = inbox.recordOutput(item, [{ type: "text", text: "Long text here" }, pdf("a.pdf")]);
    inbox.setCursor("whatsapp", replyProgressKey(item), "c1"); // the text chunk went; the file did not
    await sendReplyChunks({ inbox, item, chunks: [reply], ...r.options });
    expect(r.log.map(entry => [entry.kind, entry.value])).toEqual([["file", "a.pdf"]]);
    expect(inbox.getCursor("whatsapp", replyProgressKey(item))).toBe("c2");
  });

  it("keeps the legacy layout for a bare integer cursor above 0: text, then file, a bare count written", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig();
    const reply = inbox.recordOutput(item, [{ type: "text", text: "The report" }, pdf("a.pdf")]);
    inbox.setCursor("whatsapp", replyProgressKey(item), "1"); // an item in flight across the upgrade: the text went
    await sendReplyChunks({ inbox, item, chunks: [reply], ...r.options });
    expect(r.log.map(entry => [entry.kind, entry.value, entry.caption])).toEqual([["file", "a.pdf", undefined]]);
    expect(inbox.getCursor("whatsapp", replyProgressKey(item))).toBe("2");
  });

  it("a platform without a caption length always uses the legacy layout and bare integers", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig();
    const reply = inbox.recordOutput(item, [{ type: "text", text: "The report" }, pdf("a.pdf")]);
    const { captionMaxLength: _unused, ...plain } = r.options;
    await sendReplyChunks({ inbox, item, chunks: [reply], ...plain });
    expect(r.log.map(entry => [entry.kind, entry.value])).toEqual([["text", "The report"], ["file", "a.pdf"]]);
    expect(inbox.getCursor("whatsapp", replyProgressKey(item))).toBe("2");
  });
});

describe("graded fix F3: a not-sent notice is not made the whole caption of another file (noticeOwnMessage)", () => {
  const NOTICE = "Not attached: lakeside-floor-plan\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again.";
  const refusePlan = (file: OutboundFile) => file.filename === "lakeside-floor-plan.pdf" ? REFUSED : undefined;
  it("F3: no text and a first file refused: the notice goes as its own first text, then the next file with no caption and no quote", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: refusePlan });
    inbox.recordOutput(item, [pdf("lakeside-floor-plan.pdf"), image("visits-chart.png")]);
    await sendReplyChunks({ inbox, item, chunks: [], noticeOwnMessage: true, ...r.options });
    expect(r.log).toEqual([{ kind: "text", value: NOTICE, first: true }, { kind: "file", value: "visits-chart.png", caption: undefined, first: false }]);
    expect(JSON.stringify(r.log)).not.toContain("provider body");
  });
  it("F3: with reply text, the notice is its own unquoted text between the text and the next file", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: refusePlan });
    const reply = inbox.recordOutput(item, [{ type: "text", text: "Here are the plan and the chart." }, pdf("lakeside-floor-plan.pdf"), image("visits-chart.png")]);
    await sendReplyChunks({ inbox, item, chunks: [reply], noticeOwnMessage: true, ...r.options });
    expect(r.log).toEqual([{ kind: "text", value: "Here are the plan and the chart.", first: true }, { kind: "text", value: NOTICE, first: false },
      { kind: "file", value: "visits-chart.png", caption: undefined, first: false }]);
  });
  it("F3: a retry after the notice went out sends the file without the notice again", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    inbox.recordOutput(item, [pdf("lakeside-floor-plan.pdf"), image("visits-chart.png")]);
    const first = rig({ refuse: refusePlan });
    const stopping = { ...first.options, sendFile: async (file: OutboundFile): Promise<SendResult> =>
      file.filename === "lakeside-floor-plan.pdf" ? REFUSED : { success: false, retryable: true, error: "stop" } };
    await expect(sendReplyChunks({ inbox, item, chunks: [], noticeOwnMessage: true, ...stopping })).rejects.toThrow("refused");
    expect(first.log).toEqual([{ kind: "text", value: NOTICE, first: true }]);
    const second = rig({ refuse: refusePlan });
    await sendReplyChunks({ inbox, item: inbox.get(item)!, chunks: [], noticeOwnMessage: true, ...second.options });
    expect(second.log).toEqual([{ kind: "file", value: "visits-chart.png", caption: undefined, first: false }]);
  });
  it("F3: the last file refused keeps one text with the notice; without the option the caption layout is unchanged", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: () => REFUSED });
    inbox.recordOutput(item, [image("a.png")]);
    await sendReplyChunks({ inbox, item, chunks: [], noticeOwnMessage: true, ...r.options });
    expect(r.log).toEqual([{ kind: "text", first: true, value: "Not attached: a\u200b.png (PNG image). WhatsApp could not accept this file. Ask me to send just this file again." }]);
    const other = admitted(inbox, "event-two"), plain = rig({ refuse: refusePlan });
    inbox.recordOutput(other, [pdf("lakeside-floor-plan.pdf"), image("visits-chart.png")]);
    await sendReplyChunks({ inbox, item: other, chunks: [], ...plain.options });
    expect(plain.log).toEqual([{ kind: "file", value: "visits-chart.png", first: true, caption: NOTICE }]);
  });
});

describe("polish", () => {
  const TYPE: SendResult = { success: false, error: "provider body", retryable: false, refusal: "type" };
  const SIZE: SendResult = { success: false, error: "provider body", retryable: false, refusal: "size" };
  it("polish: a file the platform refuses as an unsupported type says why, then offers to paste its content", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: () => TYPE });
    inbox.recordOutput(item, [pdf("lakeside-floor-plan.pdf")]);
    await sendReplyChunks({ inbox, item, chunks: [], noticeOwnMessage: true, ...r.options });
    expect(r.log).toEqual([{ kind: "text", first: true,
      value: "I couldn't attach lakeside-floor-plan\u200b.pdf: WhatsApp rejected it as an unsupported file type. Want me to paste its content here as text?" }]);
  });
  it("polish: a file the platform refuses as too large says so, with the split copy next step", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: () => SIZE });
    inbox.recordOutput(item, [pdf("lakeside-floor-plan.pdf")]);
    await sendReplyChunks({ inbox, item, chunks: [], noticeOwnMessage: true, ...r.options });
    expect(r.log).toEqual([{ kind: "text", first: true,
      value: "Not attached: lakeside-floor-plan\u200b.pdf (PDF document, 15 bytes). WhatsApp rejected it as too large. Ask me for a smaller or split copy." }]);
  });
  it("polish: an upload refusal that does not say why keeps the generic wording", async () => {
    const inbox = new ChannelInbox(), item = admitted(inbox), r = rig({ refuse: () => REFUSED });
    inbox.recordOutput(item, [pdf("lakeside-floor-plan.pdf")]);
    await sendReplyChunks({ inbox, item, chunks: [], noticeOwnMessage: true, ...r.options });
    expect(r.log).toEqual([{ kind: "text", first: true,
      value: "Not attached: lakeside-floor-plan\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again." }]);
  });
});

describe("round 4 RED", () => {
  const intro = "The review covers weekly visits.";
  const layout = { introCaption: true, noticeOwnMessage: true };
  const setup = (refused = false) => {
    const inbox = new ChannelInbox(), item = admitted(inbox);
    const reply = inbox.recordOutput(item, [{ type: "text", text: intro }, refused ? pdf("a.pdf") : image("a.png"), image("b.png"), pdf("c.pdf")]);
    return { inbox, item, chunks: [reply] };
  };
  const textLog = { kind: "text", value: intro, first: true };
  const fileLog = (value: string, caption?: string) => ({ kind: "file", value, caption, first: caption !== undefined });
  const tail = [fileLog("b.png"), fileLog("c.pdf")];
  const stopAtSecond = (file: OutboundFile): SendResult | undefined => file.filename === "b.png" ? { success: false, retryable: true } : undefined;

  it("r4: text and three files: one caption on the first file, c3 recorded", async () => {
    const s = setup(), r = rig();
    await sendReplyChunks({ ...s, ...r.options, ...layout });
    expect(r.log).toEqual([fileLog("a.png", intro), ...tail]);
    expect(s.inbox.getCursor("whatsapp", replyProgressKey(s.item))).toBe("c3");
  });

  it("r4: a restart after the captioned first file sends only the rest, uncaptioned, and no text", async () => {
    const s = setup(), stop = rig({ refuse: stopAtSecond });
    await expect(sendReplyChunks({ ...s, ...stop.options, ...layout })).rejects.toThrow("refused");
    expect(s.inbox.getCursor("whatsapp", replyProgressKey(s.item))).toBe("c1");
    expect(JSON.parse(s.inbox.getCursor("whatsapp", replyCarryKey(s.item)) ?? "null")).toMatchObject({ intro: "caption" });
    expect(stop.log).toEqual([fileLog("a.png", intro)]);
    const retry = rig();
    await sendReplyChunks({ ...s, item: s.inbox.get(s.item)!, ...retry.options, ...layout });
    expect(retry.log).toEqual(tail);
  });

  it("r4: the first file refused: the intro goes as its own quoted text, the notice as its own text, then the rest; a restart does not send the intro again", async () => {
    const s = setup(true);
    const stop = rig({ refuse: file => file.filename === "a.pdf" ? REFUSED : stopAtSecond(file) });
    await expect(sendReplyChunks({ ...s, ...stop.options, ...layout })).rejects.toThrow("refused");
    expect(s.inbox.getCursor("whatsapp", replyProgressKey(s.item))).toBe("c1");
    expect(JSON.parse(s.inbox.getCursor("whatsapp", replyCarryKey(s.item)) ?? "null")).toMatchObject({ intro: "sent" });
    expect(stop.log).toEqual([textLog, { kind: "text", value: expect.stringMatching(/^Not attached: a​\.pdf\b/), first: false }]);
    const retry = rig();
    await sendReplyChunks({ ...s, item: s.inbox.get(s.item)!, ...retry.options, ...layout });
    expect(retry.log).toEqual(tail);
  });

  it("r4: an item in flight across the upgrade (c1, carry without the mark) keeps text then files", async () => {
    const s = setup(), r = rig();
    s.inbox.setCursor("whatsapp", replyProgressKey(s.item), "c1");
    s.inbox.setCursor("whatsapp", replyCarryKey(s.item), JSON.stringify({ pending: [], sentAny: true }));
    await sendReplyChunks({ ...s, ...r.options, ...layout });
    expect(r.log).toEqual([fileLog("a.png"), ...tail]);
    expect(s.inbox.getCursor("whatsapp", replyProgressKey(s.item))).toBe("c4");
  });

  it("r4: an intro over the caption length keeps text then files", async () => {
    const s = setup(), r = rig({ max: 10 });
    await sendReplyChunks({ ...s, ...r.options, ...layout });
    expect(r.log).toEqual([textLog, fileLog("a.png"), ...tail]);
    expect(s.inbox.getCursor("whatsapp", replyProgressKey(s.item))).toBe("c4");
  });
});

describe("a stored reply without the file-notice flag", () => {
  const intro = "The review covers weekly visits.";
  const layout = { introCaption: true, noticeOwnMessage: true };
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
  const textLog = (value: string) => ({ kind: "text", value, first: true });
  const fileLog = (value: string, caption?: string) => ({ kind: "file", value, caption, first: caption !== undefined });
  const refuse = (file: { filename: string; mimeType: string; data: Uint8Array }) => file.filename === "x.pdf"
    ? { filename: file.filename, mimeType: file.mimeType, bytes: file.data.byteLength, platform: "WhatsApp", reason: "upload_refused" as const } : undefined;
  async function open() {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-reply-layout-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    cleanups.push(() => store.close());
    const inbox = new ChannelInbox({ store });
    return { store, inbox, item: admitted(inbox) };
  }
  const rewrite = (store: StudioDevStore, change: (item: Record<string, unknown>) => void) => {
    for (const row of store.sqlite.prepare("SELECT key, record FROM serve_channel_inbox").all()) {
      const item = JSON.parse(String(row.record)) as Record<string, unknown>; change(item);
      store.sqlite.prepare("UPDATE serve_channel_inbox SET record = ? WHERE key = ?").run(JSON.stringify(item), String(row.key));
    }
  };
  const strip = (store: StudioDevStore) => rewrite(store, item => { delete item.outputHasFileNotice; });

  it("several files: a row saved before the flag sends the text with its notice as its own message, then the files", async () => {
    const { store, inbox, item } = await open();
    const reply = inbox.recordOutput(item, [{ type: "text", text: intro }, pdf("x.pdf"), image("a.png"), image("b.png"), pdf("c.pdf")], { refuse });
    expect(reply).toContain("Not attached:");
    strip(store);
    const reopened = new ChannelInbox({ store });
    expect(reopened.get(item)!.outputHasFileNotice).toBeUndefined();
    const r = rig();
    await sendReplyChunks({ inbox: reopened, item: reopened.get(item)!, chunks: [reply], ...r.options, ...layout });
    expect(r.log).toEqual([textLog(reply), fileLog("a.png"), fileLog("b.png"), fileLog("c.pdf")]);
    expect(reopened.getCursor("whatsapp", replyProgressKey(item))).toBe("c4");
  });

  it("one file: a row saved before the flag keeps the text out of the caption", async () => {
    const { store, inbox, item } = await open();
    const reply = inbox.recordOutput(item, [{ type: "text", text: intro }, pdf("x.pdf"), image("a.png")], { refuse });
    expect(reply).toContain("Not attached:");
    strip(store);
    const reopened = new ChannelInbox({ store }), r = rig();
    await sendReplyChunks({ inbox: reopened, item: reopened.get(item)!, chunks: [reply], ...r.options, ...layout });
    expect(r.log).toEqual([textLog(reply), fileLog("a.png")]);
    expect(reopened.getCursor("whatsapp", replyProgressKey(item))).toBe("c2");
  });

  it("a reply with files and no notice records false, and the row loads after a restart", async () => {
    const { store, inbox, item } = await open();
    const reply = inbox.recordOutput(item, [{ type: "text", text: "Both" }, image("a.png"), image("b.png")]);
    expect(inbox.get(item)!.outputHasFileNotice).toBe(false);
    const reopened = new ChannelInbox({ store });
    expect(reopened.get(item)).toBeDefined();
    expect(reopened.get(item)!.outputHasFileNotice).toBe(false);
    const r = rig();
    await sendReplyChunks({ inbox: reopened, item: reopened.get(item)!, chunks: [reply], ...r.options, ...layout });
    expect(r.log).toEqual([fileLog("a.png", "Both"), fileLog("b.png")]);
    expect(reopened.getCursor("whatsapp", replyProgressKey(item))).toBe("c2");
  });

  it("a reply with a notice records true and loads after a restart", async () => {
    const { store, inbox, item } = await open();
    const reply = inbox.recordOutput(item, [{ type: "text", text: intro }, pdf("x.pdf"), image("a.png"), image("b.png"), pdf("c.pdf")], { refuse });
    expect(reply).toContain("Not attached:");
    expect(inbox.get(item)!.outputHasFileNotice).toBe(true);
    const reopened = new ChannelInbox({ store });
    expect(reopened.get(item)!.outputHasFileNotice).toBe(true);
    const r = rig();
    await sendReplyChunks({ inbox: reopened, item: reopened.get(item)!, chunks: [reply], ...r.options, ...layout });
    expect(r.log).toEqual([textLog(reply), fileLog("a.png"), fileLog("b.png"), fileLog("c.pdf")]);
  });

  it("a text-only reply stores no flag", async () => {
    const { inbox, item } = await open();
    inbox.recordOutput(item, "Plain answer");
    expect("outputHasFileNotice" in inbox.get(item)!).toBe(false);
  });

  it("a non-boolean flag is still a dropped row", async () => {
    const { store, inbox, item } = await open();
    inbox.recordOutput(item, [{ type: "text", text: "Both" }, image("a.png"), image("b.png")]);
    rewrite(store, row => { row.outputHasFileNotice = "yes"; });
    expect(new ChannelInbox({ store }).get(item)).toBeUndefined();
  });

  it("without noticeOwnMessage a row saved before the flag keeps the one-file caption", async () => {
    const { store, inbox, item } = await open();
    const reply = inbox.recordOutput(item, [{ type: "text", text: "The weekly ops report is attached." }, image("a.png")]);
    strip(store);
    const reopened = new ChannelInbox({ store }), r = rig();
    await sendReplyChunks({ inbox: reopened, item: reopened.get(item)!, chunks: [reply], ...r.options });
    expect(r.log).toEqual([fileLog("a.png", reply)]);
    expect(reopened.getCursor("whatsapp", replyProgressKey(item))).toBe("c1");
  });

  it("a one-file reply already counted before the flag existed sends nothing again", async () => {
    const { store, inbox, item } = await open();
    const reply = inbox.recordOutput(item, [{ type: "text", text: "The weekly ops report is attached." }, image("a.png")]);
    strip(store);
    inbox.setCursor("whatsapp", replyProgressKey(item), "c1");
    const reopened = new ChannelInbox({ store }), r = rig();
    await sendReplyChunks({ inbox: reopened, item: reopened.get(item)!, chunks: [reply], ...r.options, ...layout });
    expect(r.log).toEqual([]);
    expect(reopened.getCursor("whatsapp", replyProgressKey(item))).toBe("c1");
  });
});
