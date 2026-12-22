/**
 * The provider and model a session last sent a message to. It is saved with that message, so a chat that reopens the
 * session on another one can say so before the history goes there. Ids only: no key, account or address.
 */
import type { DurableRunRecord, JsonObject, ModelProvider } from "@omega/core";
import { ownField } from "../own-fields.js";
import { isPassthroughProvider } from "./backend-resolution.js";
import { startedModelProvider } from "./managed-launch-policy.js";
import { shellWord } from "./one-shot-turn-failure.js";
import { chatProviderBackendId } from "./provider-catalog.js";

const CHAT_ROUTE_METADATA_KEY = "chatRoute";
const ROUTE_ID_MAX_CHARS = 200;

export interface ChatSessionRoute {
  readonly provider: string;
  readonly model: string;
}

/** What the route needs of the started chat. Its own shape: `omega code-worker` loads this file, never the chat's launch. */
interface StartedRuntime extends Omit<Parameters<typeof startedModelProvider>[0], "provider"> {
  readonly provider: Pick<ModelProvider, "id" | "route">;
  readonly chatVendor: string | undefined;
  readonly model: string;
}
/** The route a chat starts on, by the names `--backend` and `--model` take: `openai` and `gpt-5-mini` for `--model openai/gpt-5-mini`. */
function startedSessionRoute(started: StartedRuntime): ChatSessionRoute {
  const provider = chatProviderBackendId(startedModelProvider(started) ?? started.provider.id);
  const named = started.requestedBackend !== undefined;
  // A provider added by hand, or a proxy such as OpenRouter, can serve a model whose own id starts with its name.
  const wholeId = named && (started.chatVendor === undefined || isPassthroughProvider(provider));
  const prefix = `${provider}/`;
  const model =
    !wholeId && started.model.startsWith(prefix)
      ? started.model.slice(prefix.length)
      : started.model;
  return { provider, model };
}
/**
 * The route of the next message, read the same way by line mode and the full-screen chat: the one the chat started
 * on until `live` (what a `/model` switch, a failover or auto model changes) names another one.
 */
export function trackSessionRoute(
  started: StartedRuntime,
  live: () => ChatSessionRoute,
): () => ChatSessionRoute {
  const route = startedSessionRoute(started);
  const atStart = live();
  return () => {
    const now = live();
    return now.provider === atStart.provider && now.model === atStart.model
      ? route
      : { provider: chatProviderBackendId(now.provider), model: now.model };
  };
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
  model === provider ? model : `${provider}/${model}`;
/** How this chat gets back to the saved route; absent in the full-screen chat, whose `/model` changes provider. */
export interface SessionRouteRelaunch {
  /** Line mode stays on the provider it was launched with, so the way back is a new launch of this session. */
  readonly sessionId: string;
  /** The message was given with the launch and is on its way already. */
  readonly oneShot?: boolean;
}
/**
 * Said when a session reopens on another provider or model than its last message went to; undefined when nothing
 * changed. The offline echo sends nothing, so there the line says only what the session needs.
 */
export function sessionRouteChangeNote(
  saved: ChatSessionRoute | undefined,
  current: ChatSessionRoute,
  relaunch?: SessionRouteRelaunch,
): string | undefined {
  if (
    saved === undefined ||
    saved.provider === "echo" ||
    (saved.provider === current.provider && saved.model === current.model)
  )
    return undefined;
  const back =
    relaunch === undefined
      ? `/model ${routeName(saved)}`
      : `omega chat --session ${shellWord(relaunch.sessionId)} --backend ${saved.provider} --model ${saved.model}`;
  const lastRan = `This session last ran on ${routeName(saved)}`;
  if (current.provider === "echo")
    return `${lastRan}, and this chat has no model connected. If you removed that provider, add it first: omega providers add. To use it again: ${back}`;
  if (relaunch?.oneShot === true)
    return `${lastRan}. This message sends its history to ${routeName(current)}. To use ${routeName(saved)} again: ${back}`;
  return relaunch === undefined
    ? `${lastRan}. Your next message sends its history to ${routeName(current)}. To go back first: ${back}`
    : `${lastRan}. Your next message sends its history to ${routeName(current)}. To go back, leave with /exit before you send one, then run: ${back}`;
}
