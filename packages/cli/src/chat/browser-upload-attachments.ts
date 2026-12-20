/**
 * browser-upload-attachments.ts — the chat host's answer to the browser provider's `resolveUploadAttachment`.
 *
 * The browser's `browser_upload_file` tool takes an `attachmentId`, never a local path. This store is where the
 * chat session records the files the user attached (the `@image.png` refs of a turn): each gets an opaque,
 * unguessable id that the model sees, and the browser provider resolves that id back to `{ name, mimeType, bytes }`.
 *
 * The checks the provider documents for a host resolver are made here:
 *   • ownership: only an id this store issued resolves. One store belongs to one chat session (the tool runtime
 *     makes it), so an id from another session, or an invented one, is refused.
 *   • session binding: the store remembers the browser session it was made for (`undefined` for the cli, which
 *     binds none) and refuses a request from any other session.
 *   • bounded reads: the bytes are held in memory, copied in and out, at most 10 MiB per file (the provider's cap)
 *     and at most {@link CHAT_UPLOAD_ATTACHMENT_MAX_COUNT} files (the oldest is dropped first).
 * `name` is a base file name only; the attached file's directory never leaves the store.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolApprovalDecision, ToolApprovalRequest } from "@omega/core";

/** The largest file the store keeps, in bytes: the browser provider's upload cap (10 MiB). */
export const CHAT_UPLOAD_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** The browser provider's bounded download handoff cap (25 MiB). */
export const CHAT_BROWSER_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;
/** How many attachments one chat session keeps for uploads; adding one more drops the oldest. */
export const CHAT_UPLOAD_ATTACHMENT_MAX_COUNT = 32;

/** One attached file, as the browser provider's `resolveUploadAttachment` returns it. */
export interface ChatUploadAttachment {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

/** A file the user attached, as the chat surface registers it. `name` may be a path; only its base name is kept. */
export interface ChatUploadAttachmentInput {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface ChatUploadAttachmentStore {
  /** Register a file the user attached in this session. Returns its id, or `undefined` when the file is refused. */
  add(file: ChatUploadAttachmentInput): string | undefined;
  /** The browser provider's resolver: the file for an id this store issued, for the session it was made for. */
  resolve(attachmentId: string, sessionId: string | undefined): ChatUploadAttachment | undefined;
  /** What a held file is, for the approval card: base name, MIME type and size in bytes. Never its bytes. */
  describe(attachmentId: string): { readonly name: string; readonly mimeType: string; readonly size: number } | undefined;
  /** Forget every attachment (the session ended, or a new turn began). */
  clear(): void;
  /** How many attachments are held. */
  readonly size: number;
}

export interface ChatUploadAttachmentStoreOptions {
  /** The browser session the store answers for. Omitted: the unbound session (the cli binds none). */
  readonly sessionId?: string;
  /** Maximum bytes accepted by this store. Defaults to the browser upload cap. */
  readonly maxBytes?: number;
  /** Id source, for tests. Default `randomUUID`. */
  readonly newId?: () => string;
}

const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/u;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/u;

function baseName(name: string): string | undefined {
  const base = path.basename(name.replace(/\\/gu, "/"));
  if (base.length === 0 || base.length > 255 || base === "." || base === ".." || CONTROL.test(base)) return undefined;
  return base;
}

/** A per-session store of the files the user attached, for `browser_upload_file`. */
export function createChatUploadAttachmentStore(options: ChatUploadAttachmentStoreOptions = {}): ChatUploadAttachmentStore {
  const boundSessionId = Object.hasOwn(options, "sessionId") ? options.sessionId : undefined;
  const maxBytes = (Object.hasOwn(options, "maxBytes") ? options.maxBytes : undefined) ?? CHAT_UPLOAD_ATTACHMENT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError("Chat attachment store maxBytes must be a non-negative safe integer.");
  }
  const newId = (Object.hasOwn(options, "newId") ? options.newId : undefined) ?? randomUUID;
  const files = new Map<string, ChatUploadAttachment>();
  return {
    add(file) {
      if (typeof file !== "object" || file === null) return undefined;
      const name = typeof file.name === "string" ? baseName(file.name) : undefined;
      if (name === undefined) return undefined;
      if (typeof file.mimeType !== "string" || file.mimeType.length > 255 || !MIME_TYPE.test(file.mimeType)) return undefined;
      if (!(file.bytes instanceof Uint8Array) || file.bytes.byteLength > maxBytes) return undefined;
      const id = `att-${newId()}`;
      if (files.has(id)) return undefined;
      files.set(id, { name, mimeType: file.mimeType, bytes: Uint8Array.from(file.bytes) });
      while (files.size > CHAT_UPLOAD_ATTACHMENT_MAX_COUNT) {
        const oldest = files.keys().next().value;
        if (oldest === undefined) break;
        files.delete(oldest);
      }
      return id;
    },
    resolve(attachmentId, sessionId) {
      if (sessionId !== boundSessionId) return undefined;
      if (typeof attachmentId !== "string") return undefined;
      const file = files.get(attachmentId);
      if (file === undefined) return undefined;
      return { name: file.name, mimeType: file.mimeType, bytes: Uint8Array.from(file.bytes) };
    },
    describe(attachmentId) {
      const file = typeof attachmentId === "string" ? files.get(attachmentId) : undefined;
      return file === undefined ? undefined : { name: file.name, mimeType: file.mimeType, size: file.bytes.byteLength };
    },
    clear() {
      files.clear();
    },
    get size() {
      return files.size;
    }
  };
}

/**
 * The line the model reads to learn the ids of this turn's attachments. Names are left out: the prompt keeps no
 * local file name (the chat history rule), and the ids are listed in the order the files were attached.
 */
export function uploadAttachmentPromptText(attachments: ReadonlyArray<{ readonly id: string; readonly mimeType: string }>): string {
  if (attachments.length === 0) return "";
  const list = attachments.map((attachment, index) => `${index + 1}. attachmentId "${attachment.id}" (${attachment.mimeType})`).join("; ");
  return `[Attached files the browser_upload_file tool can upload, in the order attached: ${list}]`;
}

/** A browser download handed to the chat host after the browser tool's approval. */
export interface ChatBrowserDownloadedFile {
  readonly name: string;
  readonly mimeType?: string;
  readonly bytes: Uint8Array;
  readonly pageUrl: string;
}

export type ChatBrowserDownloadAcceptor = (
  file: ChatBrowserDownloadedFile,
  sessionId: string | undefined
) => string | undefined | Promise<string | undefined>;

/** Store a browser download in the workspace after the browser tool's approval has been granted. */
export function createWorkspaceBrowserDownloadAcceptor(workspaceRoot: string): ChatBrowserDownloadAcceptor {
  return (file) => {
    const name = typeof file?.name === "string" ? baseName(file.name) : undefined;
    if (
      name === undefined ||
      !(file.bytes instanceof Uint8Array) ||
      file.bytes.byteLength > CHAT_BROWSER_DOWNLOAD_MAX_BYTES
    ) return undefined;
    const downloadName = `${randomUUID()}-${name}`;
    const relativePath = `.omega-artifacts/browser-downloads/${downloadName}`;
    try {
      const dir = containedDownloadDir(workspaceRoot);
      if (dir === undefined) return undefined;
      // O_EXCL|O_NOFOLLOW: a new regular file only, never through a link planted at the name.
      const fd = openSync(path.join(dir, downloadName), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        writeFileSync(fd, file.bytes);
      } finally {
        closeSync(fd);
      }
      return relativePath;
    } catch {
      return undefined;
    }
  };
}

/**
 * `<workspace>/.omega-artifacts/browser-downloads`, made one real folder at a time. A repository can commit either
 * folder as a link to anywhere, so a link (or anything that is not a folder) there, or a result outside the
 * workspace, gets no download.
 */
function containedDownloadDir(workspaceRoot: string): string | undefined {
  const root = realpathSync(workspaceRoot);
  let dir = root;
  for (const part of [".omega-artifacts", "browser-downloads"]) {
    dir = path.join(dir, part);
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
    }
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
  }
  return realpathSync(dir).startsWith(`${root}${path.sep}`) ? dir : undefined;
}

/**
 * Add a turn's attached files to the session's upload store and return the model input with their ids appended.
 * Only the current turn's files stay uploadable: the store is emptied first, so an earlier turn's ids (and a page
 * that talks the model into uploading an earlier private file) stop resolving, also on a turn with no file.
 * No store (uploads off, or no browser) or no file: the input is returned as is. `isCurrent` answers whether this
 * turn still owns the session; a turn that no longer does neither clears nor registers.
 */
export function registerTurnUploadAttachments(
  modelInput: string,
  files: readonly ChatUploadAttachmentInput[],
  store: ChatUploadAttachmentStore | undefined,
  isCurrent: () => boolean = () => true
): string {
  if (store === undefined) return modelInput;
  // A turn that was superseded or aborted while its files loaded leaves the store to the turn that replaced it.
  if (!isCurrent()) return modelInput;
  store.clear();
  if (files.length === 0) return modelInput;
  const added: Array<{ id: string; mimeType: string }> = [];
  for (const file of files) {
    const id = store.add(file);
    if (id !== undefined) added.push({ id, mimeType: file.mimeType });
  }
  const note = uploadAttachmentPromptText(added);
  if (note.length === 0) return modelInput;
  return modelInput.trim().length > 0 ? `${modelInput}\n\n${note}` : note;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * Wrap a chat approval handler so the card for `browser_upload_file` names the file. The model's call carries only
 * the opaque `attachmentId`; the handler is shown the same call plus `file` (base name), `type` and `size` read
 * from the store. The decision is the inner handler's, unchanged, and the call that runs is not altered.
 */
export function withUploadApprovalPreview<TContext>(
  inner: (request: ToolApprovalRequest, context: TContext) => ToolApprovalDecision | Promise<ToolApprovalDecision>,
  getStore: () => ChatUploadAttachmentStore | undefined
): (request: ToolApprovalRequest, context: TContext) => Promise<ToolApprovalDecision> {
  return async (request, context) => {
    if (String(request.toolName) === "browser_upload_file") {
      const id = (request.arguments as Record<string, unknown> | undefined)?.["attachmentId"];
      const held = typeof id === "string" ? getStore()?.describe(id) : undefined;
      if (held !== undefined) {
        // The card shows the first few arguments only, so the store's fields come first and win over a model key of
        // the same name; the model's own arguments follow.
        const rest: Record<string, unknown> = { ...request.arguments };
        for (const key of ["file", "type", "size"]) delete rest[key];
        return inner(
          { ...request, arguments: { file: held.name, type: held.mimeType, size: formatSize(held.size), ...rest } } as ToolApprovalRequest,
          context
        );
      }
    }
    return inner(request, context);
  };
}
