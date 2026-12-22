/**
 * The provider and model a session last sent a message to. It is saved with that message, so a chat that reopens the
 * session on another one can say so before the history goes there. Ids only: no key, account or address.
 */
import type { DurableRunRecord, JsonObject } from "@omega/core";
import { ownField } from "../own-fields.js";

const CHAT_ROUTE_METADATA_KEY = "chatRoute";
const ROUTE_ID_MAX_CHARS = 200;

export interface ChatSessionRoute {
  readonly provider: string;
  readonly model: string;
}

export function sessionRouteMetadata(route: ChatSessionRoute | undefined): JsonObject {
  return route === undefined
    ? {}
    : { [CHAT_ROUTE_METADATA_KEY]: { provider: route.provider, model: route.model } };
}

export function savedSessionRoute(record: DurableRunRecord): ChatSessionRoute | undefined {
  const raw =
    record.metadata === undefined ? undefined : ownField(record.metadata, CHAT_ROUTE_METADATA_KEY);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const provider = routeId(ownField(raw as JsonObject, "provider"));
  const model = routeId(ownField(raw as JsonObject, "model"));
  return provider === undefined || model === undefined ? undefined : { provider, model };
}

const routeId = (value: unknown): string | undefined =>
  typeof value === "string" && /^[\w./:@+=~-]+$/u.test(value) && value.length <= ROUTE_ID_MAX_CHARS
    ? value
    : undefined;

const routeName = ({ provider, model }: ChatSessionRoute): string =>
  model === provider || model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;

/**
 * Said when a session reopens on another provider or model than its last message went to; undefined when nothing
 * changed. The offline echo sends nothing, so there the line says only what the session needs.
 */
export function sessionRouteChangeNote(
  saved: ChatSessionRoute | undefined,
  current: ChatSessionRoute,
): string | undefined {
  if (
    saved === undefined ||
    saved.provider === "echo" ||
    (saved.provider === current.provider && saved.model === current.model)
  )
    return undefined;
  return current.provider === "echo"
    ? `This session last ran on ${routeName(saved)}, and this chat has no model connected. To use it again: /model ${routeName(saved)}. If you removed that provider, add it first: omega providers add.`
    : `This session last ran on ${routeName(saved)}. Your next message sends its history to ${routeName(current)}. To go back first: /model ${routeName(saved)}.`;
}
