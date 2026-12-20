import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { OmegaDiffProvider } from "./diffProvider.js";
import type { VsCodeApi } from "./vscode-types.js";

const MAX_IDE_BRIDGE_BODY_BYTES = 4 * 1024 * 1024;
const IDE_BRIDGE_HOST_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\]|[0-9a-f:]+)$/iu;

function isValidBridgeHost(host: string): boolean {
  return IDE_BRIDGE_HOST_RE.test(host.trim()) && !host.includes("..") && !host.startsWith(".");
}

function hostWithoutPort(hostHeader: string): string {
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    return end >= 0 ? hostHeader.slice(0, end + 1) : hostHeader;
  }
  const colon = hostHeader.lastIndexOf(":");
  return colon > 0 && hostHeader.indexOf(":") === colon ? hostHeader.slice(0, colon) : hostHeader;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("payload_too_large");
  }
}

export interface IdeBridgeServerHandle {
  readonly port: number;
  readonly token: string;
  readonly descriptorPath: string;
  dispose(): void;
}

function isTokenEqual(actual: string | undefined, expected: string): boolean {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isWithinWorkspaceRoot(workspaceRoot: string, filePath: string): boolean {
  if (!filePath || filePath.includes("\0")) return false;
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.resolve(resolvedRoot, filePath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertNotSymlinkIfExists(targetPath: string): void {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`refusing to access symlink: ${targetPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_IDE_BRIDGE_BODY_BYTES,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        req.pause();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        resolve(
          parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {},
        );
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readDiagnostics(vscode: VsCodeApi): Array<{
  readonly filePath: string;
  readonly line: number;
  readonly severity: "error" | "warning" | "info" | "hint";
  readonly message: string;
}> {
  const getDiagnostics = vscode.languages?.getDiagnostics;
  if (getDiagnostics === undefined) return [];

  const diagnostics: Array<{
    readonly filePath: string;
    readonly line: number;
    readonly severity: "error" | "warning" | "info" | "hint";
    readonly message: string;
  }> = [];
  for (const [uri, entries] of getDiagnostics()) {
    if (!uri.fsPath) continue;
    for (const diagnostic of entries) {
      const startLine = diagnostic.range?.start?.line;
      const line = typeof startLine === "number" && Number.isFinite(startLine) ? startLine + 1 : 1;
      const severity =
        diagnostic.severity === 0
          ? "error"
          : diagnostic.severity === 1
            ? "warning"
            : diagnostic.severity === 3
              ? "hint"
              : "info";
      diagnostics.push({
        filePath: uri.fsPath,
        line,
        severity,
        message: diagnostic.message,
      });
    }
  }
  return diagnostics;
}

/**
 * HTTP bridge started by the Omega VS Code extension so `omega ide` in the terminal can read the
 * active file and selection and open inline diffs. It remains loopback-only by default; remote
 * workspaces can opt into a bind host and a separate public host for SSH or reverse-proxy routing.
 */
export async function startIdeBridgeServer(options: {
  readonly vscode: VsCodeApi;
  readonly workspaceRoot: string;
  readonly diffProvider: OmegaDiffProvider;
  readonly editor?: string;
  readonly host?: string;
  readonly publicHost?: string;
}): Promise<IdeBridgeServerHandle> {
  const token = randomBytes(32).toString("base64url");
  const expectedAuth = `Bearer ${token}`;
  const editorName = options.editor ?? "vscode";
  const bindHost = (options.host ?? "127.0.0.1").trim();
  const publicHost = (options.publicHost ?? bindHost).trim();
  if (!isValidBridgeHost(bindHost) || !isValidBridgeHost(publicHost)) {
    throw new Error("invalid IDE bridge host; use a hostname or IP address");
  }
  const allowedHosts = new Set([bindHost, publicHost, "127.0.0.1", "localhost", "[::1]"]);
  const server: Server = createServer(async (req, res) => {
    const hostHeader = req.headers.host;
    if (hostHeader !== undefined && !allowedHosts.has(hostWithoutPort(hostHeader))) {
      sendJson(res, 403, { error: "forbidden_host" });
      return;
    }
    if (!isTokenEqual(req.headers.authorization, expectedAuth)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, editor: editorName, workspaceRoot: options.workspaceRoot });
      return;
    }
    if (req.method === "GET" && url.pathname === "/context") {
      const editor = options.vscode.window.activeTextEditor;
      const activeFile = editor?.document?.uri?.fsPath ?? null;
      const sel = editor?.selection;
      const selection =
        editor && sel && !sel.isEmpty && sel.start !== undefined && sel.end !== undefined
          ? {
              text: editor.document.getText(sel),
              startLine: sel.start.line + 1,
              endLine: sel.end.line + 1,
            }
          : null;
      sendJson(res, 200, {
        editor: editorName,
        workspaceRoot: options.workspaceRoot,
        activeFile,
        selection,
        diagnostics: readDiagnostics(options.vscode),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/diff") {
      try {
        const body = await readJsonBody(req);
        const filePath = typeof body.filePath === "string" ? body.filePath : "";
        const originalContent =
          typeof body.originalContent === "string" ? body.originalContent : "";
        const proposedContent =
          typeof body.proposedContent === "string" ? body.proposedContent : "";
        const waitForDecision = body.waitForDecision === true;
        const title =
          typeof body.title === "string" ? body.title : `Omega Diff: ${path.basename(filePath)}`;
        if (!filePath) {
          sendJson(res, 400, { ok: false, error: "filePath is required" });
          return;
        }
        if (!isWithinWorkspaceRoot(options.workspaceRoot, filePath)) {
          sendJson(res, 400, { ok: false, error: "filePath must stay within workspaceRoot" });
          return;
        }
        const diff = options.diffProvider.registerDiff({
          filePath: path.resolve(options.workspaceRoot, filePath),
          oldText: originalContent,
          newText: proposedContent,
          title,
        });
        const opened = await options.diffProvider.previewDiff(diff.id);
        if (!opened) {
          sendJson(res, 500, { ok: false, error: "failed to open diff preview" });
          return;
        }
        if (!waitForDecision) {
          sendJson(res, 200, { ok: true, status: "opened", filePath, diffId: diff.id });
          return;
        }
        const choice = await options.vscode.window.showInformationMessage(
          `Omega proposed an edit to ${path.basename(filePath)}`,
          "Apply",
          "Reject",
        );
        if (choice === "Apply") {
          const accepted = options.diffProvider.acceptDiff(diff.id);
          sendJson(res, 200, {
            ok: accepted,
            status: accepted ? "applied" : "rejected",
            filePath,
            ...(accepted ? {} : { message: "Edit was no longer pending." }),
          });
        } else {
          options.diffProvider.rejectDiff(diff.id);
          sendJson(res, 200, { ok: false, status: "rejected", filePath, message: "Edit rejected in editor." });
        }
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          sendJson(res, 413, { ok: false, error: "payload too large" });
          return;
        }
        sendJson(res, 500, { ok: false, error: "failed to open diff preview" });
      }
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, bindHost, () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr) reject(new Error("failed to bind IDE bridge"));
      else resolve(addr.port);
    });
  });

  const omegaDir = path.join(options.workspaceRoot, ".omega");
  const descriptorPath = path.join(omegaDir, "ide-bridge.json");
  try {
    assertNotSymlinkIfExists(omegaDir);
    mkdirSync(omegaDir, { recursive: true });
    assertNotSymlinkIfExists(descriptorPath);
    writeFileSync(
      descriptorPath,
      `${JSON.stringify(
        {
          protocol: "omega-ide-bridge/v1",
          editor: editorName,
          host: publicHost,
          port,
          token,
          workspaceRoot: options.workspaceRoot,
          pid: process.pid,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    // Without a descriptor no terminal can reach this server, so do not leave it listening.
    server.close();
    throw error;
  }

  return {
    port,
    token,
    descriptorPath,
    dispose() {
      server.close();
      try {
        assertNotSymlinkIfExists(omegaDir);
        assertNotSymlinkIfExists(descriptorPath);
        rmSync(descriptorPath, { force: true });
      } catch {
        /* ignore */
      }
    },
  };
}
