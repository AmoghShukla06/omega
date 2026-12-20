import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { ContentPart } from "@omega/core";
import { loadImagePart, type ImagePart } from "./image-input.js";

/** Maximum number of launch attachments in one submitted turn. */
export const CHAT_ATTACHMENT_MAX_COUNT = 8;
/** Maximum combined raw bytes for launch attachments. */
export const CHAT_ATTACHMENT_MAX_BYTES = 20_000_000;

export interface ChatAttachmentRef {
  readonly kind: "image" | "file";
  readonly path: string;
}

export interface ChatAttachmentInputResult {
  readonly parts: readonly ContentPart[];
  readonly notices: readonly string[];
}

interface AttachmentFile {
  readonly absolutePath: string;
  readonly name: string;
  readonly bytes: Buffer;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".html": "text/html",
  ".htm": "text/html",
  ".json": "application/json",
  ".md": "text/markdown",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".txt": "text/plain",
  ".ts": "text/typescript",
  ".tsx": "text/tsx",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".xml": "application/xml",
};

const TEXT_EXTENSIONS = new Set([
  ".csv",
  ".html",
  ".htm",
  ".json",
  ".md",
  ".txt",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".yaml",
  ".yml",
  ".xml",
]);

function extensionOf(filePath: string): string {
  return path.extname(filePath).toLowerCase();
}

function mimeTypeFor(filePath: string): string {
  return MIME_BY_EXT[extensionOf(filePath)] ?? "application/octet-stream";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function attachmentError(ref: ChatAttachmentRef, message: string): Error {
  return new Error(`could not attach ${ref.kind} "${ref.path}": ${message}`);
}

async function readAttachmentFile(
  ref: ChatAttachmentRef,
  workspaceRoot: string,
): Promise<AttachmentFile> {
  const absolutePath = path.isAbsolute(ref.path) ? ref.path : path.resolve(workspaceRoot, ref.path);
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(absolutePath);
  } catch (error) {
    throw attachmentError(ref, error instanceof Error ? error.message : String(error));
  }
  if (!metadata.isFile()) {
    throw attachmentError(ref, "the path is not a regular file");
  }
  if (metadata.size > CHAT_ATTACHMENT_MAX_BYTES) {
    throw attachmentError(
      ref,
      `the file is ${formatBytes(metadata.size)}; the per-file limit is ${formatBytes(CHAT_ATTACHMENT_MAX_BYTES)}`,
    );
  }
  try {
    const bytes = await readFile(absolutePath);
    if (bytes.byteLength > CHAT_ATTACHMENT_MAX_BYTES) {
      throw attachmentError(
        ref,
        `the file grew past the ${formatBytes(CHAT_ATTACHMENT_MAX_BYTES)} per-file limit while it was read`,
      );
    }
    return { absolutePath, name: path.basename(absolutePath), bytes };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("could not attach ")) throw error;
    throw attachmentError(ref, error instanceof Error ? error.message : String(error));
  }
}

function textPart(file: AttachmentFile, mimeType: string): ContentPart {
  const content = file.bytes.toString("utf8");
  return {
    type: "text",
    text: `<file name=${JSON.stringify(file.name)} mimeType=${JSON.stringify(mimeType)}>\n${content}\n</file>`,
  };
}

function binaryPart(file: AttachmentFile, mimeType: string): ContentPart {
  return {
    type: "file",
    mimeType,
    data: file.bytes.toString("base64"),
    filename: file.name,
  };
}

/**
 * Read launch-level --image/--attach values into provider content parts.
 * Text-like documents become bounded text context so they work on text-only models; binary documents
 * remain file parts and are filtered by the caller when the selected model does not advertise files.
 */
export async function buildChatAttachmentInput(
  refs: readonly ChatAttachmentRef[],
  options: { readonly workspaceRoot: string; readonly signal?: AbortSignal },
): Promise<ChatAttachmentInputResult> {
  if (refs.length === 0) return { parts: [], notices: [] };
  if (refs.length > CHAT_ATTACHMENT_MAX_COUNT) {
    throw new Error(
      `too many chat attachments (${refs.length}); the limit is ${CHAT_ATTACHMENT_MAX_COUNT} files per turn`,
    );
  }

  const parts: ContentPart[] = [];
  const notices: string[] = [];
  let totalBytes = 0;
  for (const ref of refs) {
    if (options.signal?.aborted === true) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("attachment loading was aborted");
    }
    if (ref.kind === "image") {
      try {
        const absolutePath = path.isAbsolute(ref.path)
          ? ref.path
          : path.resolve(options.workspaceRoot, ref.path);
        const part = await loadImagePart(
          { kind: "file", value: absolutePath },
          options.signal === undefined ? {} : { signal: options.signal },
        );
        const bytes = part.data === undefined ? 0 : Buffer.byteLength(part.data, "base64");
        totalBytes += bytes;
        if (totalBytes > CHAT_ATTACHMENT_MAX_BYTES) {
          throw new Error(
            `combined attachments exceed the ${formatBytes(CHAT_ATTACHMENT_MAX_BYTES)} limit`,
          );
        }
        parts.push(part);
        notices.push(`  ↳ attached image ${path.basename(absolutePath)} (${formatBytes(bytes)})`);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("combined attachments")) throw error;
        throw attachmentError(ref, error instanceof Error ? error.message : String(error));
      }
      continue;
    }

    const file = await readAttachmentFile(ref, options.workspaceRoot);
    totalBytes += file.bytes.byteLength;
    if (totalBytes > CHAT_ATTACHMENT_MAX_BYTES) {
      throw attachmentError(
        ref,
        `combined attachments exceed the ${formatBytes(CHAT_ATTACHMENT_MAX_BYTES)} limit`,
      );
    }
    const mimeType = mimeTypeFor(file.name);
    if (TEXT_EXTENSIONS.has(extensionOf(file.name))) {
      parts.push(textPart(file, mimeType));
      notices.push(`  ↳ attached ${file.name} as text (${formatBytes(file.bytes.byteLength)})`);
    } else if (mimeType.startsWith("image/")) {
      const image: ImagePart = {
        type: "image",
        mimeType,
        data: file.bytes.toString("base64"),
        imageDetail: "original",
      };
      parts.push(image);
      notices.push(`  ↳ attached image ${file.name} (${formatBytes(file.bytes.byteLength)})`);
    } else {
      parts.push(binaryPart(file, mimeType));
      notices.push(
        `  ↳ attached ${file.name} (${mimeType}, ${formatBytes(file.bytes.byteLength)})`,
      );
    }
  }
  return { parts, notices };
}
