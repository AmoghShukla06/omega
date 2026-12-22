/**
 * The session record: a numbered log of everything that happened on the desktop, in order. Every
 * action the agent asked for (run, refused or failed), every screenshot, and every take-over start and
 * end gets the next sequence number. Screenshots are stored through a {@link ComputerUseScreenshotStore}
 * and referenced by id, size and SHA-256, so the log stays small and each image can be checked.
 *
 * It mirrors the browser session's event log (`seq`, `kind`, a protocol tag, artifacts by reference)
 * for a desktop instead of a page.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ToolRiskLevel } from "@omega/core";
import type { ComputerAction } from "./actions.js";
import { pngSize } from "./desktop.js";
import { redactTypedAction, redactTypedTextFromEnvironment } from "./typed-text.js";

/** The protocol tag on every {@link ComputerUseEvent}. */
export const OMEGA_COMPUTER_USE_EVENT_PROTOCOL = "omega-computer-use-event/v1" as const;

/** What an event records. */
export type ComputerUseEventKind =
  | "session.started"
  | "action"
  | "action.refused"
  | "action.failed"
  | "screenshot"
  | "takeover.started"
  | "takeover.ended"
  | "session.stopped";

/** A stored screenshot, by reference. */
export interface ComputerUseScreenshotRef {
  /** The store's id for the image. */
  readonly id: string;
  readonly mimeType: "image/png";
  /** Size of the PNG in bytes. */
  readonly bytes: number;
  /** SHA-256 of the PNG, hex. */
  readonly sha256: string;
  readonly width?: number;
  readonly height?: number;
  /** Where the store wrote it, for a directory store. */
  readonly path?: string;
}

/** One entry of the record. */
export interface ComputerUseEvent {
  readonly protocol: typeof OMEGA_COMPUTER_USE_EVENT_PROTOCOL;
  /** 1 for the first event, then one more for each event. */
  readonly seq: number;
  /** ISO time the event was recorded. */
  readonly at: string;
  readonly kind: ComputerUseEventKind;
  /** The tool the action came through, such as `computer_click` or `computer`. */
  readonly tool?: string;
  /** The action, for `action`, `action.refused` and `action.failed`. */
  readonly action?: ComputerAction;
  /** The action's risk level. */
  readonly risk?: ToolRiskLevel;
  /** Why an action was refused or failed, or a take-over's reason. */
  readonly detail?: string;
  /** The stored image, for `screenshot`. */
  readonly screenshot?: ComputerUseScreenshotRef;
  /** The focused window's title after the action, when known. */
  readonly activeWindow?: string;
  /**
   * Set when the record removed the action's text before storing it: what the action did, such as
   * `type (12 characters)`. The stored `action` then has an empty `text` or `keys`.
   */
  readonly redacted?: string;
}

/** Where screenshots go. */
export interface ComputerUseScreenshotStore {
  /** Stores one PNG and returns its id (and path, for a file store). */
  save(seq: number, png: Uint8Array): Promise<{ readonly id: string; readonly path?: string }>;
  /** Reads a stored PNG back, when the store keeps them. */
  load(id: string): Promise<Uint8Array | undefined>;
}

/** Keeps every screenshot in memory, by id `shot-<seq>`. The default store. */
export function createMemoryScreenshotStore(): ComputerUseScreenshotStore {
  const images = new Map<string, Uint8Array>();
  return {
    async save(seq, png) {
      const id = `shot-${seq}`;
      images.set(id, png);
      return { id };
    },
    async load(id) {
      return images.get(id);
    }
  };
}

/**
 * Writes each screenshot to `<dir>/<seq, 4 digits>.png` and reads it back from there. A screen can show secrets, so the
 * folders this creates are owner-only (0700) and so is every screenshot file (0600), a file it replaces included.
 */
export function createDirectoryScreenshotStore(dir: string): ComputerUseScreenshotStore {
  return {
    async save(seq, png) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const id = `${String(seq).padStart(4, "0")}.png`;
      const path = join(dir, id);
      // A file being replaced is narrowed before the new image goes in; a new one is created 0600.
      await chmod(path, 0o600).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      await writeFile(path, png, { mode: 0o600 });
      return { id, path };
    },
    async load(id) {
      if (!/^\d{4,}\.png$/.test(id)) return undefined;
      return new Uint8Array(await readFile(join(dir, id)));
    }
  };
}

/** Options for {@link ComputerUseSessionRecord}. */
export interface ComputerUseSessionRecordOptions {
  /** Where screenshots go. @default an in-memory store */
  readonly store?: ComputerUseScreenshotStore;
  /** The clock for `at`. @default `() => new Date()` */
  readonly clock?: () => Date;
  /**
   * Store `type` actions as `type (N characters)` and key actions that could be typed text as
   * `key (N keys)`, so the record holds none of what was typed. `OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT=1`
   * turns it on for every record in the process; once on, nothing turns it off. A `type` action with
   * `sensitive: true` is stored redacted either way. Set it for a run that types credentials. @default false
   */
  readonly redactTypedText?: boolean;
}

/** The numbered record of one desktop session. */
export class ComputerUseSessionRecord {
  private readonly entries: ComputerUseEvent[] = [];
  private readonly listeners = new Set<(event: ComputerUseEvent) => void>();
  private readonly store: ComputerUseScreenshotStore;
  private readonly clock: () => Date;
  private redactTypedText: boolean;

  constructor(options: ComputerUseSessionRecordOptions = {}) {
    this.store = options.store ?? createMemoryScreenshotStore();
    this.clock = options.clock ?? (() => new Date());
    this.redactTypedText = (Object.hasOwn(options, "redactTypedText") && options.redactTypedText === true) || redactTypedTextFromEnvironment();
  }

  /** True when every `type` action and typed-text-like `key` action is stored redacted (the option, or the environment variable, was on). */
  get redactsTypedText(): boolean {
    return this.redactTypedText || redactTypedTextFromEnvironment();
  }

  /** Appends an event with the next sequence number and tells every subscriber. */
  append(fields: Omit<ComputerUseEvent, "protocol" | "seq" | "at">): ComputerUseEvent {
    // The environment variable is read on each append and latches, so setting it later still applies.
    if (!this.redactTypedText && redactTypedTextFromEnvironment()) this.redactTypedText = true;
    // Copy the action's own fields once: the decision and the stored value then come from the same read,
    // so a getter or a later mutation cannot pass the check and keep text.
    const action = typeof fields.action === "object" && fields.action !== null ? ({ ...fields.action } as ComputerAction) : fields.action;
    const redaction = redactTypedAction(action, this.redactTypedText);
    // A refused or failed call with no parsed action can echo what was typed in its reason.
    const hideUnparsedDetail = this.redactTypedText && action === undefined && fields.detail !== undefined && (fields.kind === "action.refused" || fields.kind === "action.failed");
    const event: ComputerUseEvent = {
      protocol: OMEGA_COMPUTER_USE_EVENT_PROTOCOL,
      seq: this.entries.length + 1,
      at: this.clock().toISOString(),
      ...fields,
      ...(action !== undefined ? { action } : {}),
      // The record keeps an opened address without its query and fragment, which can carry tokens.
      ...(action?.type === "open_url" ? { action: { type: "open_url" as const, url: stripUrlQuery(action.url) } } : {}),
      ...(hideUnparsedDetail ? { detail: "detail hidden" } : {}),
      // A redacted row keeps no text anywhere: not in the action and not in a detail that could echo it.
      ...(redaction !== undefined
        ? { action: redaction.action, redacted: redaction.marker, ...(fields.detail !== undefined ? { detail: "detail hidden" } : {}) }
        : {})
    };
    this.entries.push(event);
    for (const listener of this.listeners) listener(event);
    return event;
  }

  /** Stores a screenshot and appends its `screenshot` event. */
  async appendScreenshot(png: Uint8Array, fields: { readonly tool?: string; readonly activeWindow?: string } = {}): Promise<ComputerUseEvent> {
    const seq = this.entries.length + 1;
    const saved = await this.store.save(seq, png);
    const size = pngSize(png);
    return this.append({
      kind: "screenshot",
      ...fields,
      screenshot: {
        id: saved.id,
        mimeType: "image/png",
        bytes: png.length,
        sha256: createHash("sha256").update(png).digest("hex"),
        ...(size !== undefined ? { width: size.width, height: size.height } : {}),
        ...(saved.path !== undefined ? { path: saved.path } : {})
      }
    });
  }

  /** Every event so far, oldest first. */
  events(): readonly ComputerUseEvent[] {
    return [...this.entries];
  }

  /** Calls `listener` with each new event; returns the function that stops it. */
  subscribe(listener: (event: ComputerUseEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A stored screenshot's PNG, by its id. */
  screenshot(id: string): Promise<Uint8Array | undefined> {
    return this.store.load(id);
  }
}

/**
 * One line for an event, without its time: `#3 action computer_click click 640,450 -> xedit`. Stable,
 * so it can be printed in docs and compared in tests.
 */
export function formatComputerUseEvent(event: ComputerUseEvent): string {
  const parts = [`#${event.seq}`, event.kind];
  if (event.tool !== undefined) parts.push(event.tool);
  if (event.redacted !== undefined) parts.push(event.redacted);
  else if (event.action !== undefined) parts.push(describeComputerAction(event.action));
  if (event.screenshot !== undefined) {
    const size = event.screenshot.width !== undefined ? `${event.screenshot.width}x${event.screenshot.height ?? 0} ` : "";
    parts.push(`${size}png`);
  }
  if (event.detail !== undefined) parts.push(`(${event.detail})`);
  if (event.activeWindow !== undefined) parts.push(`-> ${event.activeWindow}`);
  return parts.join(" ");
}

/**
 * The description of an action with a `type` action's whole text, newlines and other control
 * characters escaped (`type "ls\\n"`): for an approval prompt, where a person must see everything the
 * action types. {@link describeComputerAction} cuts the text at 40 characters.
 */
export function describeComputerActionInFull(action: ComputerAction): string {
  if (action.type === "open_url") return `open_url ${action.url}`;
  return action.type === "type" ? `type ${JSON.stringify(action.text)}` : describeComputerAction(action);
}

function stripUrlQuery(url: string): string {
  const end = url.search(/[?#]/);
  return end < 0 ? url : url.slice(0, end);
}

/** A URL without its query and fragment, which can carry tokens: `https://example.com/docs?...`. */
function elideUrl(url: string): string {
  return stripUrlQuery(url) === url ? url : `${stripUrlQuery(url)}?...`;
}

function describeModifiers(modifiers: readonly string[] | undefined): string {
  return modifiers?.length ? ` with ${modifiers.join("+")}` : "";
}

/**
 * A short description of an action, for the session record: `click 640,450`, `type "hello"`,
 * `key ctrl+s`. A `type` action's text is cut at 40 characters; an approval prompt should use
 * {@link describeComputerActionInFull}.
 */
export function describeComputerAction(action: ComputerAction): string {
  switch (action.type) {
    case "screenshot":
    case "cursor_position":
      return action.type;
    case "left_mouse_down":
    case "left_mouse_up":
      return Object.hasOwn(action, "x") && Object.hasOwn(action, "y") ? `${action.type} ${action.x},${action.y}` : action.type;
    case "click":
      return `${action.clicks === 2 ? "double-" : action.clicks === 3 ? "triple-" : ""}${action.button === "left" ? "" : `${action.button}-`}click ${action.x},${action.y}${describeModifiers(Object.hasOwn(action, "modifiers") ? action.modifiers : undefined)}`;
    case "move":
      return `move ${action.x},${action.y}`;
    case "drag":
      return `drag ${action.from.x},${action.from.y} to ${action.to.x},${action.to.y}`;
    case "type":
      return `type ${JSON.stringify(action.text.length > 40 ? `${action.text.slice(0, 40)}...` : action.text)}`;
    case "key":
      return `key ${action.keys}`;
    case "hold_key":
      return `hold_key ${action.key} for ${action.duration}s`;
    case "scroll":
      return `scroll ${action.direction} ${action.amount} at ${action.x},${action.y}${describeModifiers(Object.hasOwn(action, "modifiers") ? action.modifiers : undefined)}`;
    case "wait":
      return `wait ${action.ms}ms`;
    case "open_app":
      return `open_app ${action.app}`;
    case "open_url":
      return `open_url ${elideUrl(action.url)}`;
    case "zoom":
      return `zoom ${action.region[0]},${action.region[1]} to ${action.region[2]},${action.region[3]}`;
  }
}
