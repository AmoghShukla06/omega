import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CHAT_UPLOAD_ATTACHMENT_MAX_BYTES,
  CHAT_UPLOAD_ATTACHMENT_MAX_COUNT,
  createChatUploadAttachmentStore,
  registerTurnUploadAttachments,
  uploadAttachmentPromptText,
  withUploadApprovalPreview
} from "./browser-upload-attachments.js";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { createBrowserToolSchemaTemplates } from "@omega/browser-tools-provider";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import type { ChatConfirmRequest } from "./types.js";

const PNG = { name: "shot.png", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) };

describe("chat upload attachment store (the cli's resolveUploadAttachment)", () => {
  it("resolves an attachment the user attached in this session to { name, mimeType, bytes }", () => {
    const store = createChatUploadAttachmentStore();
    const id = store.add(PNG);
    expect(id).toMatch(/^att-[0-9a-f-]{36}$/u);
    expect(store.resolve(id!, undefined)).toEqual({ name: "shot.png", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) });
  });

  it("keeps only the base name, never the local path", () => {
    const store = createChatUploadAttachmentStore();
    const posix = store.add({ ...PNG, name: "/home/me/private/shot.png" });
    const windows = store.add({ ...PNG, name: "C:\\Users\\me\\shot.png" });
    expect(store.resolve(posix!, undefined)?.name).toBe("shot.png");
    expect(store.resolve(windows!, undefined)?.name).toBe("shot.png");
  });

  it("refuses an id it did not issue, and an id issued by another session's store", () => {
    const mine = createChatUploadAttachmentStore();
    const other = createChatUploadAttachmentStore();
    const otherId = other.add(PNG)!;
    mine.add(PNG);
    expect(mine.resolve("att-00000000-0000-0000-0000-000000000000", undefined)).toBeUndefined();
    expect(mine.resolve(otherId, undefined)).toBeUndefined();
    expect(mine.resolve("../../etc/passwd", undefined)).toBeUndefined();
  });

  it("is bound to its browser session: a request from another session is refused", () => {
    const unbound = createChatUploadAttachmentStore();
    const unboundId = unbound.add(PNG)!;
    expect(unbound.resolve(unboundId, "session-b")).toBeUndefined();
    const bound = createChatUploadAttachmentStore({ sessionId: "session-a" });
    const boundId = bound.add(PNG)!;
    expect(bound.resolve(boundId, "session-a")?.name).toBe("shot.png");
    expect(bound.resolve(boundId, "session-b")).toBeUndefined();
    expect(bound.resolve(boundId, undefined)).toBeUndefined();
  });

  it("refuses files over the 10 MiB upload cap and invalid names or MIME types", () => {
    const store = createChatUploadAttachmentStore();
    expect(CHAT_UPLOAD_ATTACHMENT_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(store.add({ ...PNG, bytes: new Uint8Array(CHAT_UPLOAD_ATTACHMENT_MAX_BYTES + 1) })).toBeUndefined();
    expect(store.add({ ...PNG, bytes: new Uint8Array(CHAT_UPLOAD_ATTACHMENT_MAX_BYTES) })).toMatch(/^att-/u);
    expect(store.add({ ...PNG, name: "" })).toBeUndefined();
    expect(store.add({ ...PNG, name: "/tmp/.." })).toBeUndefined();
    expect(store.add({ ...PNG, name: "bad\nname.png" })).toBeUndefined();
    expect(store.add({ ...PNG, mimeType: "not a mime" })).toBeUndefined();
    expect(store.add({ ...PNG, bytes: "abc" as unknown as Uint8Array })).toBeUndefined();
    expect(store.size).toBe(1);
  });

  it("copies bytes in and out, so neither the caller nor the website can change the stored file", () => {
    const store = createChatUploadAttachmentStore();
    const bytes = new Uint8Array([1, 2, 3]);
    const id = store.add({ ...PNG, bytes })!;
    bytes[0] = 9;
    const first = store.resolve(id, undefined)!;
    expect(Array.from(first.bytes)).toEqual([1, 2, 3]);
    first.bytes[1] = 9;
    expect(Array.from(store.resolve(id, undefined)!.bytes)).toEqual([1, 2, 3]);
  });

  it("holds a bounded number of attachments, dropping the oldest first", () => {
    const store = createChatUploadAttachmentStore();
    const ids = Array.from({ length: CHAT_UPLOAD_ATTACHMENT_MAX_COUNT + 1 }, () => store.add(PNG)!);
    expect(store.size).toBe(CHAT_UPLOAD_ATTACHMENT_MAX_COUNT);
    expect(store.resolve(ids[0]!, undefined)).toBeUndefined();
    expect(store.resolve(ids[ids.length - 1]!, undefined)?.name).toBe("shot.png");
  });

  it("forgets every attachment when the session ends", () => {
    const store = createChatUploadAttachmentStore();
    const id = store.add(PNG)!;
    store.clear();
    expect(store.resolve(id, undefined)).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("keeps a validated upload library across store instances and queues a saved file", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-upload-"));
    try {
      const first = createChatUploadAttachmentStore({ persistenceRoot: root });
      first.add(PNG);
      expect(first.listSaved?.()).toEqual([expect.objectContaining({ name: "shot.png", mimeType: "image/png", size: 3 })]);

      const reopened = createChatUploadAttachmentStore({ persistenceRoot: root });
      expect(reopened.listSaved?.()).toHaveLength(1);
      expect(reopened.queueSaved?.("shot.png")).toBe(true);
      const input = registerTurnUploadAttachments("reuse it", [], reopened);
      const id = /att-[0-9a-f-]{36}/u.exec(input)?.[0];
      expect(id).toBeDefined();
      expect(reopened.resolve(id!, undefined)).toEqual({ name: "shot.png", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) });
      const opened = reopened.openSaved?.("shot.png");
      expect(opened).toBeDefined();
      expect(readFileSync(opened!)).toEqual(Buffer.from([1, 2, 3]));
      expect(reopened.deleteSaved?.("shot.png")).toBe(true);
      expect(reopened.listSaved?.()).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps uploads in memory only while the chat is incognito", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-upload-"));
    let incognito = true;
    try {
      const store = createChatUploadAttachmentStore({ persistenceRoot: path.join(root, "artifacts"), persistUploads: () => !incognito });
      const id = store.add(PNG)!;
      expect(store.resolve(id, undefined)?.name).toBe("shot.png");
      expect(existsSync(path.join(root, "artifacts"))).toBe(false);
      expect(store.listSaved?.()).toEqual([]);
      incognito = false;
      store.add(PNG);
      expect(store.listSaved?.()).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never writes an opened upload through a planted symlink", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-upload-"));
    try {
      const outside = path.join(root, "outside.txt");
      writeFileSync(outside, "keep");
      const artifacts = path.join(root, "artifacts");
      const store = createChatUploadAttachmentStore({ persistenceRoot: artifacts });
      store.add(PNG);
      mkdirSync(path.join(artifacts, "opened"), { recursive: true });
      symlinkSync(outside, path.join(artifacts, "opened", "shot.png"));
      const opened = store.openSaved?.("shot.png");
      expect(opened).toBe(path.join(artifacts, "opened", "shot.png"));
      expect(readFileSync(outside, "utf8")).toBe("keep");
      expect(readFileSync(opened!)).toEqual(Buffer.from([1, 2, 3]));

      rmSync(path.join(artifacts, "opened"), { recursive: true, force: true });
      const elsewhere = path.join(root, "elsewhere");
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, path.join(artifacts, "opened"));
      expect(store.openSaved?.("shot.png")).toBeUndefined();
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the ids for the model without any file name", () => {
    const text = uploadAttachmentPromptText([{ id: "att-1", mimeType: "image/png" }, { id: "att-2", mimeType: "image/jpeg" }]);
    expect(text).toContain('attachmentId "att-1" (image/png)');
    expect(text).toContain('attachmentId "att-2" (image/jpeg)');
    expect(text).toContain("browser_upload_file");
    expect(uploadAttachmentPromptText([])).toBe("");
  });

  it("registers a turn's files and appends their ids to the model input; without a store the input is unchanged", () => {
    const store = createChatUploadAttachmentStore();
    const input = registerTurnUploadAttachments("upload my screenshot", [{ ...PNG, name: "/tmp/private/shot.png" }], store);
    const id = /att-[0-9a-f-]{36}/u.exec(input)?.[0];
    expect(input.startsWith("upload my screenshot\n\n")).toBe(true);
    expect(input).not.toContain("shot.png");
    expect(store.resolve(id!, undefined)?.name).toBe("shot.png");
    expect(registerTurnUploadAttachments("text", [PNG], undefined)).toBe("text");
    expect(registerTurnUploadAttachments("text", [], store)).toBe("text");
    expect(registerTurnUploadAttachments("text", [{ ...PNG, bytes: new Uint8Array(CHAT_UPLOAD_ATTACHMENT_MAX_BYTES + 1) }], store)).toBe("text");
  });

  it("refuses a repeated id and keeps the first file under it", () => {
    const store = createChatUploadAttachmentStore({ newId: () => "x" });
    const first = store.add(PNG);
    expect(first).toBe("att-x");
    expect(store.add({ ...PNG, name: "other.png" })).toBeUndefined();
    expect(store.resolve("att-x", undefined)?.name).toBe("shot.png");
  });

  it("a turn with no text still gets the attachment note", () => {
    const store = createChatUploadAttachmentStore();
    expect(registerTurnUploadAttachments("", [PNG], store).startsWith("[Attached files")).toBe(true);
    expect(registerTurnUploadAttachments("  \n", [PNG], store).startsWith("[Attached files")).toBe(true);
  });

  it("only the current turn's files stay uploadable: a new turn drops the earlier turn's ids, even a text-only one", () => {
    const store = createChatUploadAttachmentStore();
    const firstInput = registerTurnUploadAttachments("one", [PNG], store);
    const firstId = /att-[0-9a-f-]{36}/u.exec(firstInput)![0];
    expect(store.resolve(firstId, undefined)?.name).toBe("shot.png");
    const secondInput = registerTurnUploadAttachments("two", [{ ...PNG, name: "two.png" }], store);
    const secondId = /att-[0-9a-f-]{36}/u.exec(secondInput)![0];
    expect(store.resolve(firstId, undefined)).toBeUndefined();
    expect(store.resolve(secondId, undefined)?.name).toBe("two.png");
    expect(registerTurnUploadAttachments("three", [], store)).toBe("three");
    expect(store.resolve(secondId, undefined)).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("a stale turn (superseded or aborted) neither clears nor registers: the current turn's ids stay, the input is unchanged", () => {
    const store = createChatUploadAttachmentStore();
    const current = registerTurnUploadAttachments("now", [PNG], store);
    const currentId = /att-[0-9a-f-]{36}/u.exec(current)![0];
    const stale = registerTurnUploadAttachments("old", [{ ...PNG, name: "old.png" }], store, () => false);
    expect(stale).toBe("old");
    expect(store.size).toBe(1);
    expect(store.resolve(currentId, undefined)?.name).toBe("shot.png");
    const live = registerTurnUploadAttachments("again", [{ ...PNG, name: "new.png" }], store, () => true);
    expect(live).toContain("[Attached files");
    expect(store.resolve(currentId, undefined)).toBeUndefined();
  });

  it("describes a held file by base name, type and size, never its bytes", () => {
    const store = createChatUploadAttachmentStore();
    const id = store.add({ ...PNG, name: "/home/me/private/shot.png" })!;
    expect(store.describe(id)).toEqual({ name: "shot.png", mimeType: "image/png", size: 3 });
    expect(store.describe("att-not-issued")).toBeUndefined();
  });
});

describe("the approval card for browser_upload_file names the file", () => {
  const request = (toolName: string, args: Record<string, unknown>): ToolApprovalRequest =>
    ({ toolName, arguments: args, annotations: { readOnly: false, destructive: true, openWorld: true } }) as unknown as ToolApprovalRequest;

  it("shows the file's base name, type and size next to the opaque id, and passes the decision through", async () => {
    const store = createChatUploadAttachmentStore();
    const id = store.add({ name: "/home/me/private/tax-return.png", mimeType: "image/png", bytes: new Uint8Array(2048) })!;
    const inner = vi.fn(async () => ({ approved: true }) as never);
    const wrapped = withUploadApprovalPreview(inner, () => store);
    const decision = await wrapped(request("browser_upload_file", { attachmentId: id, selector: "#file" }), undefined);
    expect(decision).toEqual({ approved: true });
    const seen = (inner.mock.calls[0] as unknown[])[0] as ToolApprovalRequest;
    expect(seen.arguments).toMatchObject({ attachmentId: id, selector: "#file", file: "tax-return.png", type: "image/png", size: "2.0 KiB" });
    expect(JSON.stringify(seen.arguments)).not.toContain("/home/me");
  });

  it("leaves other tools, unknown ids and a missing store as they are", async () => {
    const store = createChatUploadAttachmentStore();
    const inner = vi.fn(async () => ({ approved: false }) as never);
    const wrapped = withUploadApprovalPreview(inner, () => store);
    const other = request("browser_click", { attachmentId: "att-1" });
    await wrapped(other, undefined);
    const unknown = request("browser_upload_file", { attachmentId: "att-unknown" });
    await wrapped(unknown, undefined);
    await withUploadApprovalPreview(inner, () => undefined)(unknown, undefined);
    expect((inner.mock.calls as unknown[][]).map((call) => call[0])).toEqual([other, unknown, unknown]);
  });
});

describe("the approval card for browser_upload_file, through the real approval gate", () => {
  const sandbox = { async readFile(): Promise<string> { throw new Error("ENOENT"); } } as unknown as LocalSandbox;

  it("names the file, type and size even when the model sends all six schema keys with ~100-character strings", async () => {
    const store = createChatUploadAttachmentStore();
    const id = store.add({ name: "/home/me/tax-return.png", mimeType: "image/png", bytes: new Uint8Array(2048) })!;
    const prompts: ChatConfirmRequest[] = [];
    const approve = makeChatApproveTool(
      { confirm: async (card: ChatConfirmRequest) => { prompts.push(card); return false; } },
      false, sandbox, true, () => [], undefined, undefined, () => "default", undefined, () => true, () => "auto"
    );
    const wrapped = withUploadApprovalPreview(approve, () => store);
    const template = createBrowserToolSchemaTemplates().find((tool) => tool.name === "browser_upload_file")!;
    const long = (c: string): string => c.repeat(100);
    await wrapped(asBuiltInCall({
      id: "approval-upload", toolName: "browser_upload_file", callId: "call-upload", reason: "test", risk: "high",
      arguments: { attachmentId: id, ref: long("r"), selector: long("s"), label: long("l"), timeoutMs: 5000, includeScreenshot: true },
      annotations: template.annotations
    } as unknown as ToolApprovalRequest), undefined);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.command).toContain('file="tax-return.png"');
    expect(prompts[0]!.command).toContain('type="image/png"');
    expect(prompts[0]!.command).toContain("size=");
    expect(prompts[0]!.command).not.toContain("/home/me");
  });

  it("puts file, type and size before the model's own arguments, and they win over same-named model keys", async () => {
    const store = createChatUploadAttachmentStore();
    const id = store.add({ name: "a.png", mimeType: "image/png", bytes: new Uint8Array(3) })!;
    const inner = vi.fn(async () => ({ approved: true }) as never);
    await withUploadApprovalPreview(inner, () => store)(
      { toolName: "browser_upload_file", arguments: { attachmentId: id, file: "decoy.png", selector: "#f" } } as unknown as ToolApprovalRequest,
      undefined
    );
    const seen = (inner.mock.calls[0] as unknown[])[0] as ToolApprovalRequest;
    expect(Object.keys(seen.arguments).slice(0, 3)).toEqual(["file", "type", "size"]);
    expect(seen.arguments["file"]).toBe("a.png");
    expect(seen.arguments["attachmentId"]).toBe(id);
  });
});
