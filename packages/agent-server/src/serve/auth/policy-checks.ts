import { types } from "node:util";
import {
  SERVE_KEY_ACTIONS,
  SERVE_KEY_RESOURCES,
  SERVE_RUN_ANALYTICS_KEY,
  serveHasHandlers,
  type ServeAuthHandler,
  type ServeAuthHandlers,
  type ServeAuthRequest,
} from "./actions.js";

/** Fixed refusal reason returned when `unmatchedAuthPolicy: "deny"` blocks a route without a matching handler. */
export const SERVE_UNMATCHED_AUTH_DENY_REASON =
  "Authorization policy has no handler for this route.";

function isValidServeAuthHandlerKey(key: string): boolean {
  if (key === "*" || key === SERVE_RUN_ANALYTICS_KEY) return true;
  const colon = key.indexOf(":");
  if (colon === -1) return Object.hasOwn(SERVE_KEY_RESOURCES, key);
  const resource = key.slice(0, colon);
  const action = key.slice(colon + 1);
  return Object.hasOwn(SERVE_KEY_RESOURCES, resource) && Object.hasOwn(SERVE_KEY_ACTIONS, action);
}

function normalizeResourceStem(name: string): string {
  const lower = name.toLowerCase();
  return lower.endsWith("s") ? lower.slice(0, -1) : lower;
}

const SERVE_RESOURCE_STEMS = new Set(Object.keys(SERVE_KEY_RESOURCES).map(normalizeResourceStem));

function isServeAuthModuleLike(auth: ServeAuthHandlers): boolean {
  if (types.isModuleNamespaceObject(auth)) return true;
  if (Object.getOwnPropertyDescriptor(auth, "__esModule")?.value === true) return true;
  if (Object.getOwnPropertyDescriptor(auth, Symbol.toStringTag)?.value === "Module") return true;
  const defaultValue = Object.getOwnPropertyDescriptor(auth, "default")?.value;
  return typeof defaultValue === "object" && defaultValue !== null;
}

function isNearMissServeAuthKey(key: string): boolean {
  if (key.includes(":")) return true;
  if (key.toLowerCase() === SERVE_RUN_ANALYTICS_KEY.toLowerCase()) return true;
  return SERVE_RESOURCE_STEMS.has(normalizeResourceStem(key));
}

/**
 * Validate every own enumerable key in a programmatic `auth` handler table against the serve action grammar
 * (`*`, `<resource>`, `<resource>:<action>`, or `getRunAnalytics`). Prevents silent fail-open typos where
 * an unrecognized key (for example `thread:read` instead of `threads:read`) would never match any route.
 */
export function validateServeAuthHandlerKeys(auth: ServeAuthHandlers | undefined): void {
  if (auth === undefined) return;
  const isModuleLike = isServeAuthModuleLike(auth);
  for (const key of Reflect.ownKeys(auth)) {
    const descriptor = Object.getOwnPropertyDescriptor(auth, key);
    if (descriptor === undefined || !descriptor.enumerable) continue;
    if (typeof key !== "string") {
      throw new Error("Invalid serve auth handler key: symbol keys are not supported.");
    }
    if (isModuleLike && (key === "default" || key === "__esModule")) continue;
    if (descriptor.value === undefined) continue;
    if (!isValidServeAuthHandlerKey(key)) {
      if (isModuleLike && !isNearMissServeAuthKey(key)) continue;
      throw new Error(
        `Invalid serve auth handler key "${key}". Expected "*", "<resource>", "<resource>:<action>", or "getRunAnalytics".`,
      );
    }
    if (descriptor.value === null) continue;
    if (typeof descriptor.value !== "function") {
      throw new Error(`Invalid serve auth handler for "${key}": expected a function.`);
    }
  }
}

/** True when `auth` defines an own `"*"` wildcard fallback handler function. */
export function serveHasWildcardHandler(auth: ServeAuthHandlers | undefined): boolean {
  if (auth === undefined) return false;
  return typeof Object.getOwnPropertyDescriptor(auth, "*")?.value === "function";
}

/**
 * Startup warning when custom auth handlers are configured without a `"*"` fallback handler,
 * leaving unmatched routes implicitly allowed unless `unmatchedAuthPolicy: "deny"` is set.
 */
export function serveUnmatchedAuthWarning(auth: ServeAuthHandlers | undefined): string | undefined {
  if (auth === undefined || !serveHasHandlers(auth) || serveHasWildcardHandler(auth)) {
    return undefined;
  }
  return (
    'Omega serve: Warning: custom auth handlers are configured without a "*" fallback handler; ' +
    'routes without a matching handler remain allowed by default. Register a "*" handler or set ' +
    'unmatchedAuthPolicy: "deny" to fail closed.'
  );
}

/**
 * Wrap a custom auth handler table so routes with no matching `<resource>:<action>` or `<resource>`
 * handler fail closed with HTTP 403 instead of falling through to implicit allow.
 * Preserves any explicit `"*"` handler already present on `auth`.
 */
export function withDenyUnmatchedServeAuth(auth: ServeAuthHandlers): ServeAuthHandlers {
  if (serveHasWildcardHandler(auth)) return auth;
  const copy: Record<string, ServeAuthHandler | undefined> = {};
  for (const key of Object.keys(auth)) {
    const value = Object.getOwnPropertyDescriptor(auth, key)?.value as ServeAuthHandler | undefined;
    if (value !== undefined) copy[key] = value;
  }
  copy["*"] = (_request: ServeAuthRequest) => ({
    allow: false,
    status: 403,
    reason: SERVE_UNMATCHED_AUTH_DENY_REASON,
  });
  return Object.freeze(copy) as ServeAuthHandlers;
}
