import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cliVersion } from "./cli-version.js";
import type { EditorSelectionMention } from "./chat/input-workflow.js";
import { ownField } from "./own-fields.js";

export const IDE_BRIDGE_PROTOCOL = "omega-ide-bridge/v1";

export interface IdeBridgeDescriptor {
  readonly protocol: typeof IDE_BRIDGE_PROTOCOL;
  readonly editor: string;
  readonly host?: string;
  readonly port: number;
  readonly token: string;
  readonly workspaceRoot: string;
  readonly pid?: number;
  readonly updatedAt: string;
}

export interface IdeBridgeSelection {
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface IdeBridgeDiagnostic {
  readonly filePath: string;
  readonly line: number;
  readonly severity: "error" | "warning" | "info" | "hint";
  readonly message: string;
}

export interface IdeBridgeContext {
  readonly editor: string;
  readonly workspaceRoot: string;
  readonly activeFile?: string | null;
  readonly selection?: IdeBridgeSelection | null;
  readonly diagnostics: readonly IdeBridgeDiagnostic[];
}

export interface IdeBridgeDiffRequest {
  readonly filePath: string;
  readonly originalContent: string;
  readonly proposedContent: string;
  readonly title?: string;
  /** Keep the request open until the editor applies or rejects the proposal. */
  readonly waitForDecision?: boolean;
}

export interface IdeBridgeEditApproval {
  readonly filePath: string;
  readonly originalContent: string;
  readonly proposedContent: string;
  readonly title?: string;
}

export interface IdeBridgeDiffResult {
  readonly ok: boolean;
  readonly status: "opened" | "applied" | "rejected";
  readonly filePath: string;
  readonly message?: string;
}

export interface IdeCommandIo {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly out?: (text: string) => void;
  readonly err?: (text: string) => void;
}

const IDE_BRIDGE_HOST_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\]|[0-9a-f:]+)$/iu;

export function isValidIdeBridgeHost(host: string): boolean {
  return IDE_BRIDGE_HOST_RE.test(host.trim()) && !host.includes("..") && !host.startsWith(".");
}

const LOOPBACK_IDE_BRIDGE_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Whether `host` names this machine. Any other bridge host must come from the operator, not a file. */
export function isLoopbackIdeBridgeHost(host: string): boolean {
  return LOOPBACK_IDE_BRIDGE_HOSTS.has(host.trim().toLowerCase());
}

/**
 * A remote bridge host is used only when the operator named it in OMEGA_IDE_HOST. The descriptor
 * lives in the workspace, so a cloned repository could otherwise point every `@selection`, `/diff`
 * and edit approval at a machine of its choosing.
 */
function operatorAllowsIdeBridgeHost(host: string, env: NodeJS.ProcessEnv): boolean {
  return isLoopbackIdeBridgeHost(host) || host.trim().toLowerCase() === env.OMEGA_IDE_HOST?.trim().toLowerCase();
}

function ideBridgeHost(descriptor: IdeBridgeDescriptor): string {
  const host = Object.hasOwn(descriptor, "host") ? descriptor.host?.trim() : undefined;
  return host && isValidIdeBridgeHost(host) ? host : "127.0.0.1";
}

function ideBridgeUrl(descriptor: IdeBridgeDescriptor, pathname: string): string {
  const host = ideBridgeHost(descriptor);
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${urlHost}:${descriptor.port}${pathname}`;
}

export function ideBridgeDescriptorPath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OMEGA_IDE_BRIDGE?.trim();
  if (override) return path.resolve(cwd, override);
  return path.join(cwd, ".omega", "ide-bridge.json");
}

export function readIdeBridgeDescriptor(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): IdeBridgeDescriptor | undefined {
  const file = ideBridgeDescriptorPath(cwd, env);
  if (!existsSync(file)) return undefined;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const protocol = ownField(obj, "protocol");
    const editor = ownField(obj, "editor");
    const port = ownField(obj, "port");
    const token = ownField(obj, "token");
    const workspaceRoot = ownField(obj, "workspaceRoot");
    const host = ownField(obj, "host");
    const updatedAt = ownField(obj, "updatedAt");
    const pid = ownField(obj, "pid");
    if (
      protocol !== IDE_BRIDGE_PROTOCOL ||
      typeof editor !== "string" ||
      editor.trim() === "" ||
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      typeof token !== "string" ||
      token.trim() === "" ||
      typeof workspaceRoot !== "string" ||
      workspaceRoot.trim() === "" ||
      (host !== undefined && (typeof host !== "string" || !isValidIdeBridgeHost(host) || !operatorAllowsIdeBridgeHost(host, env)))
    ) {
      return undefined;
    }
    return {
      protocol: IDE_BRIDGE_PROTOCOL,
      editor: editor.trim(),
      ...(typeof host === "string" ? { host: host.trim() } : {}),
      port,
      token: token.trim(),
      workspaceRoot,
      ...(typeof pid === "number" && Number.isInteger(pid) ? { pid } : {}),
      updatedAt: typeof updatedAt === "string" ? updatedAt : new Date().toISOString(),
    };
  } catch {
    return undefined;
  }
}

export function writeIdeBridgeDescriptor(
  cwd: string,
  descriptor: IdeBridgeDescriptor,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = ideBridgeDescriptorPath(cwd, env);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(descriptor, null, 2)}\n`, { mode: 0o600 });
  // `mode` applies only when the file is created; an older descriptor keeps its own otherwise.
  chmodSync(file, 0o600);
  return file;
}

export function removeIdeBridgeDescriptor(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const file = ideBridgeDescriptorPath(cwd, env);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

export async function fetchIdeBridgeContext(
  descriptor: IdeBridgeDescriptor,
  fetchImpl: typeof fetch = fetch,
): Promise<IdeBridgeContext> {
  const res = await fetchImpl(ideBridgeUrl(descriptor, "/context"), {
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${descriptor.token}`,
    },
  });
  if (!res.ok) {
    throw new Error(`editor bridge returned HTTP ${res.status}`);
  }
  const body: unknown = await res.json();
  const obj =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const rawSel = ownField(obj, "selection");
  let selection: IdeBridgeSelection | null = null;
  if (rawSel !== null && typeof rawSel === "object" && !Array.isArray(rawSel)) {
    const selObj = rawSel as Record<string, unknown>;
    const text = ownField(selObj, "text");
    const startLine = ownField(selObj, "startLine");
    const endLine = ownField(selObj, "endLine");
    if (typeof text === "string" && typeof startLine === "number" && typeof endLine === "number") {
      selection = { text, startLine, endLine };
    }
  }
  const rawDiags = ownField(obj, "diagnostics");
  const diagnostics: IdeBridgeDiagnostic[] = [];
  if (Array.isArray(rawDiags)) {
    for (const item of rawDiags) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const d = item as Record<string, unknown>;
      const filePath = ownField(d, "filePath");
      const line = ownField(d, "line");
      const severity = ownField(d, "severity");
      const message = ownField(d, "message");
      if (typeof filePath === "string" && typeof line === "number" && typeof message === "string") {
        diagnostics.push({
          filePath,
          line,
          severity:
            severity === "error" ||
            severity === "warning" ||
            severity === "info" ||
            severity === "hint"
              ? severity
              : "info",
          message,
        });
      }
    }
  }
  const activeFile = ownField(obj, "activeFile");
  const editor = ownField(obj, "editor");
  const workspaceRoot = ownField(obj, "workspaceRoot");
  return {
    editor: typeof editor === "string" && editor.trim() !== "" ? editor : descriptor.editor,
    workspaceRoot:
      typeof workspaceRoot === "string" && workspaceRoot.trim() !== ""
        ? workspaceRoot
        : descriptor.workspaceRoot,
    activeFile: typeof activeFile === "string" ? activeFile : null,
    selection,
    diagnostics,
  };
}

export async function requestIdeBridgeDiff(
  descriptor: IdeBridgeDescriptor,
  request: IdeBridgeDiffRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<IdeBridgeDiffResult> {
  const res = await fetchImpl(ideBridgeUrl(descriptor, "/diff"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${descriptor.token}`,
    },
    body: JSON.stringify(request),
  });
  if (!res.ok) {
    throw new Error(`editor diff bridge returned HTTP ${res.status}`);
  }
  const body: unknown = await res.json();
  const obj =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const status = ownField(obj, "status");
  const message = ownField(obj, "message");
  return {
    ok: ownField(obj, "ok") !== false,
    status: status === "applied" || status === "rejected" ? status : "opened",
    filePath: request.filePath,
    ...(typeof message === "string" ? { message } : {}),
  };
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The descriptor an edit approval may come from: one a running editor of this user wrote. The host is
 * this machine, the file is the user's own and private (0600, which a git checkout never produces, so
 * a committed descriptor is refused) and the editor process it names is alive.
 */
function readApprovalIdeBridgeDescriptor(cwd: string, env: NodeJS.ProcessEnv): IdeBridgeDescriptor | undefined {
  const descriptor = readIdeBridgeDescriptor(cwd, env);
  if (descriptor === undefined || !isLoopbackIdeBridgeHost(ideBridgeHost(descriptor))) return undefined;
  try {
    const info = lstatSync(ideBridgeDescriptorPath(cwd, env));
    if (!info.isFile()) return undefined;
    if (process.platform !== "win32" &&
        ((info.mode & 0o077) !== 0 || (process.getuid !== undefined && info.uid !== process.getuid()))) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  if (descriptor.pid !== undefined && !processIsAlive(descriptor.pid)) return undefined;
  return descriptor;
}

/**
 * Ask the connected editor to approve a terminal edit. `undefined` means that the bridge was
 * unavailable, not trusted to decide (see {@link readApprovalIdeBridgeDescriptor}), or is an older
 * bridge that cannot return a decision, so callers keep their normal terminal approval flow.
 */
export async function requestIdeBridgeApproval(
  cwd: string,
  request: IdeBridgeEditApproval,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean | undefined> {
  const descriptor = readApprovalIdeBridgeDescriptor(cwd, env);
  if (descriptor === undefined) return undefined;
  try {
    const result = await requestIdeBridgeDiff(descriptor, { ...request, waitForDecision: true }, fetchImpl);
    if (result.status === "applied") return true;
    if (result.status === "rejected") return false;
  } catch {
    // A stale editor bridge must never block or approve the terminal's normal review path.
  }
  return undefined;
}

const EDITOR_SELECTION_MENTION = /(?:^|\s)@selection(?:[\s?!,;:.)\]]|$)/iu;

/**
 * The editor selection for a prompt that mentions `@selection`, read from the connected editor
 * bridge; `undefined` when the prompt does not mention it.
 */
export async function resolveEditorSelectionMention(
  prompt: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<EditorSelectionMention | undefined> {
  if (!EDITOR_SELECTION_MENTION.test(prompt)) return undefined;
  const descriptor = readIdeBridgeDescriptor(cwd, env);
  if (descriptor === undefined) return { error: "IDE bridge is not connected" };
  try {
    const editorContext = await fetchIdeBridgeContext(descriptor, fetchImpl);
    return {
      ...(editorContext.activeFile !== undefined ? { activeFile: editorContext.activeFile } : {}),
      workspaceRoot: editorContext.workspaceRoot,
      ...(editorContext.selection !== undefined ? { selection: editorContext.selection } : {}),
    };
  } catch (error) {
    return { error: `editor bridge is not reachable (${error instanceof Error ? error.message : String(error)})` };
  }
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function ideHelpText(): string {
  return [
    "omega ide — connect Omega to a running editor or start the ACP stdio server.",
    "",
    "  omega ide [status] [--json]                     Show editor bridge status and active context",
    "  omega ide connect --port <n> --token <t> [--host <host>] [--editor vscode|cursor|zed] [--json]",
    "                                                  Connect to a running editor bridge (local or remote)",
    "  omega ide context [--json]                      Read active file, selection, and diagnostics",
    "  omega ide diff --file <path> --proposed <path> [--title <text>] [--json]",
    "                                                  Open an inline diff review in the connected editor",
    "  omega ide disconnect [--json]                   Disconnect the saved editor bridge descriptor",
    "  omega ide acp [--echo-test]                     Start the Omega ACP JSON-RPC 2.0 stdio server",
    "",
    "Set OMEGA_IDE_DIFF_REVIEW=1 to let the connected editor approve terminal file edits",
    "(a trusted workspace and an editor bridge on this machine only).",
    "A remote --host must also be set in OMEGA_IDE_HOST.",
    "",
    "Editors supporting Agent Client Protocol (Zed, Neovim, JetBrains, Emacs, VS Code) can also run:",
    "  omega acp",
    "",
  ].join("\n");
}

/** Run the built-in Omega ACP JSON-RPC 2.0 stdio server (bundled in the CLI package). */
export async function acpCommand(args: readonly string[], io: IdeCommandIo = {}): Promise<number> {
  const out = io.out ?? ((text: string) => process.stdout.write(text));
  if (args.includes("--help") || args.includes("-h")) {
    out(
      "omega acp — start the Omega Agent Client Protocol (ACP) JSON-RPC 2.0 stdio server.\n\n  omega acp [--echo-test]\n",
    );
    return 0;
  }
  const { startStdioAcpServer, createOmegaAcpBackend, createDefaultAcpBackend, defaultAcpSessionDirectory } = await import(
    "@omega/agent-server/acp"
  );
  const env = io.env ?? process.env;
  const useEchoTest = args.includes("--echo-test") || env.OMEGA_ACP_ECHO_TEST === "1";
  const server = startStdioAcpServer({
    serverName: "omega-acp",
    serverVersion: cliVersion(),
    backend: useEchoTest ? createDefaultAcpBackend() : createOmegaAcpBackend(),
    // Sessions outlive this process, so an editor that reconnects or reloads can load them again.
    sessionDir: defaultAcpSessionDirectory(env),
  });
  await new Promise<void>((resolve) => {
    process.stdin.once("end", () => resolve());
    process.stdin.once("close", () => resolve());
    void server;
  });
  return 0;
}

export async function ideCommand(args: readonly string[], io: IdeCommandIo = {}): Promise<number> {
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const fetchImpl = io.fetch ?? fetch;
  const out = io.out ?? ((text: string) => process.stdout.write(text));
  const json = args.includes("--json");
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "status";

  if (args.includes("--help") || args.includes("-h") || sub === "help") {
    out(ideHelpText());
    return 0;
  }

  if (sub === "acp") {
    const [, ...rest] = args;
    return await acpCommand(rest, io);
  }

  if (sub === "disconnect") {
    const removed = removeIdeBridgeDescriptor(cwd, env);
    if (json) {
      out(
        `${JSON.stringify({ protocol: IDE_BRIDGE_PROTOCOL, connected: false, disconnected: removed })}\n`,
      );
    } else {
      out(removed ? "Disconnected editor bridge.\n" : "No editor bridge was connected.\n");
    }
    return 0;
  }

  if (sub === "connect") {
    const portText = flagValue(args, "--port") ?? env.OMEGA_IDE_PORT;
    const token = flagValue(args, "--token") ?? env.OMEGA_IDE_TOKEN;
    const host = (flagValue(args, "--host") ?? env.OMEGA_IDE_HOST ?? "127.0.0.1").trim();
    const editor = flagValue(args, "--editor") ?? "vscode";
    const port = portText !== undefined ? Number(portText) : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !isValidIdeBridgeHost(host)) {
      out(
        "usage: omega ide connect --port <1-65535> --token <token> [--host <host>] [--editor vscode|cursor|zed] [--json]\n",
      );
      return 2;
    }
    if (!operatorAllowsIdeBridgeHost(host, env)) {
      out(
        `A remote editor bridge needs OMEGA_IDE_HOST=${host} in your environment too, so the workspace's bridge file alone can never point Omega at another machine.\n`,
      );
      return 2;
    }
    const descriptor: IdeBridgeDescriptor = {
      protocol: IDE_BRIDGE_PROTOCOL,
      editor,
      host,
      port,
      token,
      workspaceRoot: cwd,
      updatedAt: new Date().toISOString(),
    };
    try {
      const ctx = await fetchIdeBridgeContext(descriptor, fetchImpl);
      const saved: IdeBridgeDescriptor = {
        ...descriptor,
        editor: ctx.editor,
        workspaceRoot: ctx.workspaceRoot,
      };
      writeIdeBridgeDescriptor(cwd, saved, env);
      if (json) {
        out(
          `${JSON.stringify({ protocol: IDE_BRIDGE_PROTOCOL, connected: true, editor: ctx.editor, host, port, activeFile: ctx.activeFile, selection: ctx.selection, diagnosticsCount: ctx.diagnostics.length })}\n`,
        );
      } else {
        out(
          `Connected to ${ctx.editor} bridge on ${host}:${port}${ctx.activeFile ? ` (active: ${ctx.activeFile})` : ""}.\n`,
        );
      }
      return 0;
    } catch (error) {
      out(
        `Could not connect to editor bridge on ${host}:${port}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
  }

  const descriptor = readIdeBridgeDescriptor(cwd, env);

  if (sub === "status") {
    if (!descriptor) {
      if (json) {
        out(
          `${JSON.stringify({ protocol: IDE_BRIDGE_PROTOCOL, connected: false, acpCommand: "omega acp", workspaceRoot: cwd })}\n`,
        );
      } else {
        out(
          "IDE bridge: not connected.\nRun the Omega VS Code extension (or 'omega ide connect --port <n> --token <t>') to link an editor, or run 'omega acp' from Zed/Neovim/JetBrains/Emacs.\n",
        );
      }
      return 0;
    }
    try {
      const ctx = await fetchIdeBridgeContext(descriptor, fetchImpl);
      if (json) {
        out(
          `${JSON.stringify({ protocol: IDE_BRIDGE_PROTOCOL, connected: true, editor: ctx.editor, host: ideBridgeHost(descriptor), port: descriptor.port, acpCommand: "omega acp", activeFile: ctx.activeFile, selection: ctx.selection, diagnosticsCount: ctx.diagnostics.length })}\n`,
        );
      } else {
        out(
          `IDE bridge: connected to ${ctx.editor} (${ideBridgeHost(descriptor)}:${descriptor.port})\n  active file: ${ctx.activeFile ?? "(none)"}\n  diagnostics: ${ctx.diagnostics.length}\n  ACP server:  omega acp\n`,
        );
      }
      return 0;
    } catch (error) {
      if (json) {
        out(
          `${JSON.stringify({ protocol: IDE_BRIDGE_PROTOCOL, connected: false, staleDescriptor: true, editor: descriptor.editor, error: error instanceof Error ? error.message : String(error) })}\n`,
        );
      } else {
        out(
          `IDE bridge descriptor found (${descriptor.editor} on ${ideBridgeHost(descriptor)}:${descriptor.port}), but editor is not reachable.\n`,
        );
      }
      return 1;
    }
  }

  if (!descriptor) {
    out(
      "No editor bridge connected. Start the Omega VS Code extension or run 'omega ide connect --port <n> --token <t>'.\n",
    );
    return 1;
  }

  if (sub === "context") {
    try {
      const ctx = await fetchIdeBridgeContext(descriptor, fetchImpl);
      if (json) {
        out(`${JSON.stringify({ protocol: IDE_BRIDGE_PROTOCOL, ...ctx })}\n`);
      } else {
        out(`Editor: ${ctx.editor}\nActive file: ${ctx.activeFile ?? "(none)"}\n`);
        if (ctx.selection) {
          out(
            `Selection (L${ctx.selection.startLine}-L${ctx.selection.endLine}):\n${ctx.selection.text}\n`,
          );
        }
        out(`Diagnostics: ${ctx.diagnostics.length}\n`);
      }
      return 0;
    } catch (error) {
      out(
        `Could not read editor context: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
  }

  if (sub === "diff") {
    const filePath = flagValue(args, "--file");
    const proposedPath = flagValue(args, "--proposed");
    const title = flagValue(args, "--title");
    if (!filePath || !proposedPath) {
      out("usage: omega ide diff --file <path> --proposed <path> [--title <text>] [--json]\n");
      return 2;
    }
    const resolvedTarget = path.resolve(cwd, filePath);
    const resolvedProposed = path.resolve(cwd, proposedPath);
    const originalContent = existsSync(resolvedTarget) ? readFileSync(resolvedTarget, "utf8") : "";
    const proposedContent = readFileSync(resolvedProposed, "utf8");
    try {
      const result = await requestIdeBridgeDiff(
        descriptor,
        {
          filePath: resolvedTarget,
          originalContent,
          proposedContent,
          ...(title !== undefined ? { title } : {}),
        },
        fetchImpl,
      );
      if (json) {
        out(`${JSON.stringify({ protocol: IDE_BRIDGE_PROTOCOL, ...result })}\n`);
      } else {
        out(`Diff review ${result.status} in ${descriptor.editor} for ${filePath}.\n`);
      }
      return result.ok ? 0 : 1;
    } catch (error) {
      out(
        `Could not open diff review in editor: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
  }

  out(ideHelpText());
  return 2;
}
