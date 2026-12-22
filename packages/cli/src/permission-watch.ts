import type { JsonObject } from "@omega/core";
import type { DesktopNotification } from "./desktop-notifications.js";
import { ownField } from "./own-fields.js";

export interface SseEvent {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
}

export interface PersonalProcessPermissionEvent {
  readonly id: string;
  readonly kind: string;
  readonly severity: string;
  readonly message: string;
  readonly createdAt: string;
  readonly sessionId?: string;
  readonly metadata?: JsonObject;
}

export class SseDecoder {
  private buffer = "";

  push(chunk: string): SseEvent[] {
    this.buffer += chunk.replace(/\r\n/g, "\n");
    const events: SseEvent[] = [];
    let boundary = this.buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const frame = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const event = parseSseFrame(frame);
      if (event) {
        events.push(event);
      }
      boundary = this.buffer.indexOf("\n\n");
    }
    return events;
  }
}

export function parsePersonalProcessPermissionEvent(event: SseEvent): PersonalProcessPermissionEvent | undefined {
  if (event.event !== "permission.prompt" && event.event !== "permission.resolved") {
    return undefined;
  }
  try {
    const parsed = JSON.parse(event.data) as Partial<PersonalProcessPermissionEvent>;
    if (typeof parsed.id !== "string" || typeof parsed.kind !== "string" || typeof parsed.message !== "string") {
      return undefined;
    }
    // The event's own session, never Object.prototype's: an event without one prints session=unknown (PPOLL-GRANTS-c).
    const sessionId = ownField(parsed, "sessionId");
    return {
      id: parsed.id,
      kind: parsed.kind,
      severity: typeof parsed.severity === "string" ? parsed.severity : "info",
      message: parsed.message,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
      ...(typeof sessionId === "string" ? { sessionId } : {}),
      ...(isJsonObject(parsed.metadata) ? { metadata: parsed.metadata } : {})
    };
  } catch {
    return undefined;
  }
}

export function permissionRequestIdFromEvent(event: PersonalProcessPermissionEvent): string | undefined {
  const value = event.metadata?.permissionRequestId;
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function formatPermissionWatchEvent(event: PersonalProcessPermissionEvent): string {
  const permissionId = permissionRequestIdFromEvent(event) ?? event.id;
  const toolName = typeof event.metadata?.toolName === "string" ? event.metadata.toolName : "unknown-tool";
  const risk = typeof event.metadata?.risk === "string" ? event.metadata.risk : event.severity;
  const argumentKeys = Array.isArray(event.metadata?.argumentKeys) ? event.metadata.argumentKeys.map(String).join(", ") : "";
  const permissions = Array.isArray(event.metadata?.permissions) ? event.metadata.permissions.map(String).join(", ") : "";
  return [
    `[${event.kind}] ${consentText(event.message)}`,
    `  permission=${permissionId} tool=${toolName} risk=${risk} session=${ownField(event, "sessionId") ?? "unknown"}`,
    argumentKeys ? `  arguments=${consentText(argumentKeys)}` : undefined,
    permissions ? `  permissions=${permissions}` : undefined
  ].filter((line): line is string => line !== undefined).map(printableName).join("\n");
}

export function permissionEventDesktopNotification(event: PersonalProcessPermissionEvent): DesktopNotification {
  const permissionId = permissionRequestIdFromEvent(event) ?? event.id;
  const toolName = typeof event.metadata?.toolName === "string" ? event.metadata.toolName : "unknown-tool";
  const risk = typeof event.metadata?.risk === "string" ? event.metadata.risk : event.severity;
  const permissions = Array.isArray(event.metadata?.permissions) ? event.metadata.permissions.map(String).join(", ") : "";
  const title = event.kind === "permission.prompt" ? "Omega permission needed" : "Omega permission resolved";
  const subtitle = `${toolName} (${risk})`;
  const body = [
    event.message,
    `Permission: ${permissionId}`,
    permissions ? `Scope: ${permissions}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n");
  return {
    title,
    subtitle,
    body,
    urgency: event.kind === "permission.prompt" && (risk === "high" || risk === "critical") ? "critical" : "normal"
  };
}

function parseSseFrame(frame: string): SseEvent | undefined {
  let id: string | undefined;
  let event = "message";
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const rawValue = separator === -1 ? "" : line.slice(separator + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "id") {
      id = value;
    } else if (field === "event") {
      event = value || "message";
    } else if (field === "data") {
      data.push(value);
    }
  }
  if (!data.length) {
    return undefined;
  }
  return {
    ...(id !== undefined ? { id } : {}),
    event,
    data: data.join("\n")
  };
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { consentText } from "./consent-text.js";
import { printableName } from "./chat/terminal-text-sanitizer.js";
