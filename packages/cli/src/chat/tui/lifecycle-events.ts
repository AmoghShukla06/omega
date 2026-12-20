import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { redactSecretsInText } from "@omega/core";
import { maskKnownSecretValuesInJson } from "../../environment-variable-name.js";
import type { LiveControllerLifecycleEvent } from "./live-controller.js";

/** Versioned JSONL protocol emitted by an opted-in full-screen TUI session. */
export const TUI_LIFECYCLE_EVENTS_PROTOCOL = "omega-tui-lifecycle/v1" as const;

export interface TuiLifecycleEventRecord {
  readonly protocol: typeof TUI_LIFECYCLE_EVENTS_PROTOCOL;
  /** `session.start`, `session.end`, or a live controller lifecycle stage. */
  readonly event: string;
  readonly at: string;
  readonly sessionId: string;
  readonly workspace: string;
  /** Monotonic within this TUI process, starting at 1. */
  readonly sequence: number;
  readonly detail?: string;
}

export interface TuiLifecycleEventSink {
  readonly start: () => void;
  readonly observe: (event: LiveControllerLifecycleEvent) => void;
  readonly close: () => void;
}

/**
 * Create the best-effort JSONL sink for `omega chat --events-file`.
 *
 * The sink never changes session behavior: an unwritable path disables further writes, and a
 * malformed observer detail is replaced rather than allowed to escape into the stream. The path is
 * opened lazily so the session id has been assigned by the controller before `session.start` lands.
 */
export function createTuiLifecycleEventSink(input: {
  readonly filePath: string;
  readonly workspace: string;
  readonly sessionId: () => string | undefined;
  readonly now?: () => Date;
}): TuiLifecycleEventSink {
  const filePath = path.resolve(input.filePath);
  const now = input.now ?? (() => new Date());
  let sequence = 0;
  let started = false;
  let closed = false;
  let writable = true;

  const currentSessionId = (): string => {
    try {
      const value = input.sessionId();
      return typeof value === "string" && value.trim().length > 0 ? value : "unknown";
    } catch {
      return "unknown";
    }
  };

  const write = (event: string, detail?: string): void => {
    if (closed || !writable) return;
    const record: TuiLifecycleEventRecord = {
      protocol: TUI_LIFECYCLE_EVENTS_PROTOCOL,
      event,
      at: now().toISOString(),
      sessionId: currentSessionId(),
      workspace: input.workspace,
      sequence: ++sequence,
      ...(detail !== undefined ? { detail: redactSecretsInText(detail).slice(0, 512) } : {}),
    };
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      appendFileSync(
        filePath,
        `${JSON.stringify(maskKnownSecretValuesInJson(record, "mask"))}\n`,
        { encoding: "utf8", mode: 0o600, flag: "a" },
      );
    } catch {
      writable = false;
    }
  };

  const start = (): void => {
    if (started || closed) return;
    started = true;
    write("session.start");
  };

  return {
    start,
    observe: (event) => {
      start();
      write(event.stage, event.detail);
    },
    close: () => {
      if (closed) return;
      start();
      write("session.end");
      closed = true;
    },
  };
}
