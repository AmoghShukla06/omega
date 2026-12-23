/**
 * JSON-RPC 2.0 Agent Client Protocol (ACP) stdio client for VS Code / Cursor.
 *
 * Spawns the Omega ACP server (or binds to arbitrary Readable/Writable streams in tests),
 * negotiates `initialize`, manages sessions (`session/new`, `session/list`, `session/load`, `session/set_mode`, `session/prompt`,
 * `session/cancel`), streams `session/update` notifications, and answers bidirectional
 * `session/request_permission` prompts from the agent.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";

export type AcpMode = "default" | "auto-edit" | "plan" | "read-only" | "full-access";

export interface AcpSessionSummary {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type AcpPromptBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "resource";
      readonly resource: { readonly uri: string; readonly text?: string; readonly mimeType?: string };
    }
  | { readonly type: "resource_link"; readonly uri: string; readonly name?: string; readonly mimeType?: string };

export interface AcpDiffPayload {
  readonly type: "diff";
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
}

export interface AcpPlanEntry {
  readonly content: string;
  readonly priority: "high" | "medium" | "low";
  readonly status: "pending" | "in_progress" | "completed";
}

export interface AcpSessionUpdateNotification {
  readonly sessionId: string;
  readonly update: {
    readonly sessionUpdate: string;
    readonly content?:
      | { readonly type: "text"; readonly text: string }
      | ReadonlyArray<AcpDiffPayload | { readonly type: "content"; readonly content: { readonly type: "text"; readonly text: string } }>;
    readonly entries?: ReadonlyArray<AcpPlanEntry>;
    readonly toolCallId?: string;
    readonly title?: string;
    readonly kind?: string;
    readonly status?: string;
    readonly currentModeId?: AcpMode;
  };
}

export interface AcpPermissionPromptEvent {
  readonly requestId: string | number;
  readonly sessionId: string;
  readonly toolCall: {
    readonly toolCallId: string;
    readonly title: string;
    readonly kind?: string;
    readonly rawInput?: Record<string, unknown>;
  };
  readonly options: ReadonlyArray<{
    readonly optionId: string;
    readonly name: string;
    readonly kind: string;
  }>;
}

export interface AcpClientOptions {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly streams?: { readonly input: Readable; readonly output: Writable };
  readonly requestTimeoutMs?: number;
}

export class AcpRequestError extends Error {
  readonly code: number | undefined;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "AcpRequestError";
    this.code = code;
  }
}

interface PendingRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class AcpClient extends EventEmitter {
  private readonly options: AcpClientOptions;
  private child: ChildProcessWithoutNullStreams | undefined;
  private input: Readable | undefined;
  private output: Writable | undefined;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, PendingRequest>();
  private sessionId: string | undefined;
  private currentMode: AcpMode | undefined;
  private connected = false;
  private connecting = false;

  constructor(options: AcpClientOptions = {}) {
    super();
    this.options = options;
  }

  get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  get currentModeId(): AcpMode | undefined {
    return this.currentMode;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  async connect(): Promise<{ protocolVersion: number | string; agentInfo?: { name?: string; version?: string } }> {
    if (this.connected) {
      return { protocolVersion: 1 };
    }

    this.connecting = true;
    this.connected = false;
    this.sessionId = undefined;
    this.currentMode = undefined;
    this.buffer = "";

    let spawnError: Error | undefined;
    let rejectSpawnWaiter: ((err: Error) => void) | undefined;

    if (this.options.streams) {
      this.input = this.options.streams.input;
      this.output = this.options.streams.output;
      this.output.on("error", () => {
        this.connected = false;
        this.sessionId = undefined;
        this.currentMode = undefined;
      });
    } else {
      const command = this.options.command ?? "node";
      const args = [...(this.options.args ?? [])];
      const child = spawn(command, args, {
        cwd: this.options.cwd ?? process.cwd(),
        env: this.options.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"]
      });
      this.child = child;
      this.input = child.stdout;
      this.output = child.stdin;

      // Attach error listeners BEFORE any async work so ENOENT / EPIPE never become uncaughtException.
      child.stdin.on("error", () => {
        // Ignore EPIPE when child fails to spawn or exits early; handled via child error/exit.
      });
      child.on("error", (err: NodeJS.ErrnoException) => {
        if (this.child !== child) return;
        const wrapped = new Error(
          `Failed to start Omega ACP server ("${command}"): ${err.message}. Check "omega.acp.command" or ensure Node.js is installed on PATH.`
        );
        spawnError = wrapped;
        this.connected = false;
        this.connecting = false;
        this.sessionId = undefined;
        this.currentMode = undefined;
        this.child = undefined;
        this.rejectAllPending(wrapped);
        rejectSpawnWaiter?.(wrapped);
        if (this.listenerCount("error") > 0) {
          this.emit("error", wrapped);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        this.emit("stderr", chunk.toString("utf8"));
      });
      const handleDisconnect = (code: number | null) => {
        if (this.child !== child) return;
        this.child = undefined;
        this.connected = false;
        this.connecting = false;
        this.sessionId = undefined;
        this.currentMode = undefined;
        const exitErr = new Error(`ACP server exited (code ${code ?? "null"})`);
        this.rejectAllPending(exitErr);
        rejectSpawnWaiter?.(exitErr);
        this.emit("exit", code);
      };
      child.once("exit", handleDisconnect);
      child.once("close", handleDisconnect);
    }

    this.input.on("data", (chunk: Buffer | string) => {
      this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.drainBuffer();
    });

    try {
      if (spawnError) {
        throw spawnError;
      }
      const spawnFailurePromise = new Promise<never>((_resolve, reject) => {
        rejectSpawnWaiter = reject;
      });
      const init = (await Promise.race([
        this.sendRequestInternal(
          "initialize",
          {
            protocolVersion: 1,
            clientInfo: { name: "omega-vscode", version: "1.0.0" },
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } }
          },
          true
        ),
        spawnFailurePromise
      ])) as { protocolVersion: number | string; agentInfo?: { name?: string; version?: string } };

      this.connected = true;
      this.connecting = false;
      return init;
    } catch (err) {
      this.connected = false;
      this.connecting = false;
      this.sessionId = undefined;
      this.currentMode = undefined;
      if (this.child && !this.child.killed) {
        try {
          this.child.kill("SIGTERM");
        } catch {
          // ignore kill failures on already-failed spawn
        }
      }
      this.child = undefined;
      throw err;
    }
  }

  async newSession(cwd: string, mode: AcpMode = "default"): Promise<string> {
    const result = (await this.sendRequest("session/new", { cwd, mode, mcpServers: [] })) as {
      sessionId: string;
      modes?: { currentModeId?: AcpMode };
    };
    this.sessionId = result.sessionId;
    this.currentMode = result.modes?.currentModeId ?? mode;
    return result.sessionId;
  }

  async listSessions(cwd?: string): Promise<readonly AcpSessionSummary[]> {
    const result = (await this.sendRequest("session/list", cwd === undefined ? {} : { cwd })) as {
      sessions?: unknown;
    };
    return Array.isArray(result.sessions) ? (result.sessions as AcpSessionSummary[]) : [];
  }

  async loadSession(sessionId: string): Promise<{ sessionId: string; cwd?: string; title?: string; mode?: AcpMode }> {
    const result = (await this.sendRequest("session/load", { sessionId })) as {
      sessionId?: unknown;
      cwd?: string;
      title?: string;
      modes?: { currentModeId?: AcpMode };
    };
    const loadedId = typeof result.sessionId === "string" ? result.sessionId : sessionId;
    this.sessionId = loadedId;
    if (result.modes?.currentModeId !== undefined) this.currentMode = result.modes.currentModeId;
    return {
      sessionId: loadedId,
      ...(result.cwd !== undefined ? { cwd: result.cwd } : {}),
      ...(result.title !== undefined ? { title: result.title } : {}),
      ...(result.modes?.currentModeId !== undefined ? { mode: result.modes.currentModeId } : {})
    };
  }

  async setMode(modeId: AcpMode, sessionId = this.sessionId): Promise<void> {
    if (!sessionId) throw new Error("No active ACP session");
    await this.sendRequest("session/set_mode", { sessionId, modeId });
    this.currentMode = modeId;
  }

  async prompt(
    blocks: readonly AcpPromptBlock[],
    sessionId = this.sessionId
  ): Promise<{ stopReason: string; usage?: { inputTokens?: number; outputTokens?: number } }> {
    if (!sessionId) throw new Error("No active ACP session");
    return (await this.sendRequest("session/prompt", { sessionId, prompt: blocks })) as {
      stopReason: string;
      usage?: { inputTokens?: number; outputTokens?: number };
    };
  }

  cancel(sessionId = this.sessionId): void {
    if (!sessionId || !this.connected) return;
    this.writeRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  }

  respondPermission(requestId: string | number, optionId: string | null): void {
    if (!this.connected) return;
    const outcome =
      optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId };
    this.writeRaw({ jsonrpc: "2.0", id: requestId, result: { outcome } });
  }

  async dispose(): Promise<void> {
    if (this.connected) {
      try {
        await Promise.race([
          this.sendRequest("shutdown", {}),
          new Promise((resolve) => setTimeout(resolve, 300))
        ]);
      } catch {
        // Ignore shutdown errors during teardown.
      }
    }
    this.connected = false;
    this.connecting = false;
    this.sessionId = undefined;
    this.currentMode = undefined;
    this.rejectAllPending(new Error("ACP client disposed"));
    if (this.child && !this.child.killed) {
      this.child.kill("SIGTERM");
    }
    this.child = undefined;
  }

  private sendRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    return this.sendRequestInternal(method, params, false);
  }

  private sendRequestInternal(
    method: string,
    params: Record<string, unknown>,
    allowConnecting: boolean
  ): Promise<unknown> {
    if ((!this.connected && !(allowConnecting && this.connecting)) || !this.output) {
      return Promise.reject(new Error("ACP client is not connected"));
    }
    const id = this.nextId++;
    const timeoutMs = this.options.requestTimeoutMs ?? 60_000;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.writeRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  private writeRaw(payload: Record<string, unknown>): void {
    if (!this.output || this.output.destroyed || this.output.writableEnded) return;
    try {
      this.output.write(`${JSON.stringify(payload)}\n`, () => {
        // Swallow async EPIPE errors; lifecycle handled by child error/exit listeners.
      });
    } catch {
      // ignore write failures during teardown
    }
  }

  private drainBuffer(): void {
    while (this.buffer.includes("\n")) {
      const idx = this.buffer.indexOf("\n");
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line.length === 0) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (typeof msg["method"] === "string") {
        if (msg["method"] === "session/update" && msg["params"]) {
          const notification = msg["params"] as AcpSessionUpdateNotification;
          if (notification.update.sessionUpdate === "current_mode_update" && notification.update.currentModeId) {
            this.currentMode = notification.update.currentModeId;
          }
          this.emit("update", notification);
        } else if (msg["method"] === "session/request_permission" && msg["id"] !== undefined && msg["params"]) {
          const p = msg["params"] as Record<string, unknown>;
          const event: AcpPermissionPromptEvent = {
            requestId: msg["id"] as string | number,
            sessionId: String(p["sessionId"] ?? ""),
            toolCall: (p["toolCall"] as AcpPermissionPromptEvent["toolCall"]) ?? {
              toolCallId: "unknown",
              title: "Approve tool action"
            },
            options: Array.isArray(p["options"])
              ? (p["options"] as AcpPermissionPromptEvent["options"])
              : []
          };
          this.emit("permissionRequest", event);
        }
        continue;
      }

      if (typeof msg["id"] === "number") {
        const entry = this.pending.get(msg["id"]);
        if (!entry) continue;
        clearTimeout(entry.timer);
        this.pending.delete(msg["id"]);
        if (msg["error"] && typeof msg["error"] === "object") {
          const err = msg["error"] as { code?: unknown; message?: unknown };
          entry.reject(
            new AcpRequestError(
              typeof err.message === "string" ? err.message : "ACP JSON-RPC error",
              typeof err.code === "number" ? err.code : undefined
            )
          );
        } else {
          entry.resolve(msg["result"]);
        }
      }
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
