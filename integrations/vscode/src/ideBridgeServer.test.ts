import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaDiffProvider } from "./diffProvider.js";
import { activateWithApi } from "./extension.js";
import { startIdeBridgeServer, type IdeBridgeServerHandle } from "./ideBridgeServer.js";
import type { AcpClient } from "./acpClient.js";
import type {
  VsCodeApi,
  VsCodeDisposable,
  VsCodeExtensionContext,
  VsCodeUri,
} from "./vscode-types.js";

function makeUri(p: string): VsCodeUri {
  return { fsPath: p, scheme: "file", toString: () => p } as unknown as VsCodeUri;
}

function mockVsCode(workspaceRoot: string): {
  vscode: VsCodeApi;
  executeCommand: ReturnType<typeof vi.fn>;
  showInformationMessage: ReturnType<typeof vi.fn>;
} {
  class Emitter<T> {
    readonly event = (_listener: (data: T) => void): VsCodeDisposable => ({
      dispose: () => undefined,
    });
    fire(_data: T): void {
      /* no listeners */
    }
    dispose(): void {
      /* nothing */
    }
  }
  const executeCommand = vi.fn(async () => undefined);
  const showInformationMessage = vi.fn(async () => undefined);
  const vscode = {
    Uri: {
      file: (p: string) => makeUri(p),
      parse: (v: string) => makeUri(v),
      from: (parts: { scheme: string; path: string; query?: string }) =>
        makeUri(`${parts.scheme}:${parts.path}?${parts.query ?? ""}`),
    },
    EventEmitter: Emitter,
    workspace: {
      workspaceFolders: [{ uri: makeUri(workspaceRoot), name: "demo" }],
      fs: { writeFile: async () => undefined, readFile: async () => Buffer.from("") },
      getConfiguration: () => ({
        get: <T>(_key: string, defaultValue?: T) => defaultValue,
        inspect: () => undefined,
      }),
      registerTextDocumentContentProvider: () => ({ dispose: () => undefined }),
    },
    languages: {
      getDiagnostics: () => [
        [
          makeUri(path.join(workspaceRoot, "src", "app.ts")),
          [
            {
              severity: 0,
              message: "Type 'string' is not assignable to type 'number'.",
              range: { start: { line: 6 } },
            },
            {
              severity: 1,
              message: "Unused variable 'value'.",
              range: { start: { line: 8 } },
            },
          ],
        ],
      ],
    },
    window: {
      activeTextEditor: {
        document: {
          uri: makeUri(path.join(workspaceRoot, "src", "app.ts")),
          languageId: "typescript",
          getText: () => "const a = 1;",
        },
        selection: { isEmpty: false, start: { line: 2 }, end: { line: 4 } },
      },
      registerWebviewViewProvider: () => ({ dispose: () => undefined }),
      showInformationMessage,
      showWarningMessage: vi.fn(async () => undefined),
      showErrorMessage: vi.fn(async () => undefined),
    },
    commands: {
      registerCommand: () => ({ dispose: () => undefined }),
      executeCommand,
    },
  } as unknown as VsCodeApi;
  return { vscode, executeCommand, showInformationMessage };
}

const roots: string[] = [];
const handles: IdeBridgeServerHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) handle.dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-ide-bridge-"));
  roots.push(root);
  return root;
}

describe("IDE bridge server", () => {
  it("opens a real diff preview for POST /diff and serves the active selection", async () => {
    const root = await workspace();
    const { vscode, executeCommand } = mockVsCode(root);
    const diffProvider = new OmegaDiffProvider(vscode, root);
    const handle = await startIdeBridgeServer({ vscode, workspaceRoot: root, diffProvider });
    handles.push(handle);
    const auth = { authorization: `Bearer ${handle.token}`, "content-type": "application/json" };

    const res = await fetch(`http://127.0.0.1:${handle.port}/diff`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        filePath: "src/app.ts",
        originalContent: "a\n",
        proposedContent: "b\n",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; status: string; diffId: string };
    expect(body).toMatchObject({ ok: true, status: "opened" });
    expect(executeCommand).toHaveBeenCalledWith(
      "vscode.diff",
      expect.anything(),
      expect.anything(),
      expect.any(String),
      { preserveFocus: true, preview: true },
    );
    expect(diffProvider.getDiff(body.diffId)).toMatchObject({
      oldText: "a\n",
      newText: "b\n",
      filePath: path.join(root, "src", "app.ts"),
    });

    const ctx = (await (
      await fetch(`http://127.0.0.1:${handle.port}/context`, { headers: auth })
    ).json()) as { selection: unknown; diagnostics: unknown };
    expect(ctx.selection).toEqual({ text: "const a = 1;", startLine: 3, endLine: 5 });
    expect(ctx.diagnostics).toEqual([
      {
        filePath: path.join(root, "src", "app.ts"),
        line: 7,
        severity: "error",
        message: "Type 'string' is not assignable to type 'number'.",
      },
      {
        filePath: path.join(root, "src", "app.ts"),
        line: 9,
        severity: "warning",
        message: "Unused variable 'value'.",
      },
    ]);

    const denied = await fetch(`http://127.0.0.1:${handle.port}/context`);
    expect(denied.status).toBe(401);
  });

  it("returns the editor's apply/reject decision to the waiting terminal", async () => {
    const root = await workspace();
    const { vscode, showInformationMessage } = mockVsCode(root);
    showInformationMessage.mockResolvedValue("Apply");
    const diffProvider = new OmegaDiffProvider(vscode, root);
    const handle = await startIdeBridgeServer({ vscode, workspaceRoot: root, diffProvider });
    handles.push(handle);
    const response = await fetch(`http://127.0.0.1:${handle.port}/diff`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${handle.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        filePath: "src/app.ts",
        originalContent: "before\n",
        proposedContent: "after\n",
        waitForDecision: true,
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, status: "applied" });
    expect(showInformationMessage).toHaveBeenCalledWith(
      "Omega proposed an edit to app.ts",
      "Apply",
      "Reject",
    );
    expect(diffProvider.listPendingDiffs()).toHaveLength(0);
  });

  it("records a public host for remote and reverse-proxy clients", async () => {
    const root = await workspace();
    const { vscode } = mockVsCode(root);
    const diffProvider = new OmegaDiffProvider(vscode, root);
    const handle = await startIdeBridgeServer({
      vscode,
      workspaceRoot: root,
      diffProvider,
      publicHost: "editor.example.test"
    });
    handles.push(handle);
    const descriptor = JSON.parse(await readFile(path.join(root, ".omega", "ide-bridge.json"), "utf8")) as {
      host: string;
    };
    expect(descriptor.host).toBe("editor.example.test");
    const health = await fetch(`http://127.0.0.1:${handle.port}/health`, {
      headers: { authorization: `Bearer ${handle.token}` }
    });
    expect(health.status).toBe(200);
  });

  it("is started by extension activation and publishes the descriptor `omega ide` reads", async () => {
    const root = await workspace();
    const { vscode } = mockVsCode(root);
    const context: VsCodeExtensionContext = { extensionPath: "/ext", subscriptions: [] };
    const acpClient = {
      on: () => undefined,
      dispose: async () => undefined,
      isConnected: false,
    } as unknown as AcpClient;
    activateWithApi(vscode, context, { acpClient });
    const descriptorPath = path.join(root, ".omega", "ide-bridge.json");
    for (let i = 0; i < 100 && !existsSync(descriptorPath); i++)
      await new Promise((r) => setTimeout(r, 10));
    const descriptor = JSON.parse(await readFile(descriptorPath, "utf8")) as {
      protocol: string;
      host: string;
      port: number;
      token: string;
    };
    expect(descriptor.protocol).toBe("omega-ide-bridge/v1");
    expect(descriptor.host).toBe("127.0.0.1");
    const health = await fetch(`http://127.0.0.1:${descriptor.port}/health`, {
      headers: { authorization: `Bearer ${descriptor.token}` },
    });
    expect(health.status).toBe(200);
    for (const sub of context.subscriptions) sub.dispose();
    expect(existsSync(descriptorPath)).toBe(false);
  });
});
