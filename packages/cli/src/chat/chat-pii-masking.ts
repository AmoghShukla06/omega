import { piiRedactionMiddleware, type RuntimeMiddleware } from "@omega/core";

/**
 * Keep the middleware installed for the lifetime of a chat runtime while the operator controls
 * whether it transforms the next request. This lets `/privacy mask` change the session without
 * rebuilding the runtime (or losing its transcript and tool registrations).
 */
export function createChatPiiMaskingMiddleware(isEnabled: () => boolean): RuntimeMiddleware {
  const pii = piiRedactionMiddleware({
    strategy: "mask",
    applyTo: ["input", "toolArguments", "toolResult", "output"],
    name: "chat-pii-masking",
  });
  return {
    name: "chat-pii-masking-toggle",
    beforeModel: (request, context) =>
      isEnabled() ? pii.beforeModel?.(request, context) : undefined,
    beforeTool: (call, context) => (isEnabled() ? pii.beforeTool?.(call, context) : undefined),
    afterTool: (result, context) => (isEnabled() ? pii.afterTool?.(result, context) : undefined),
    afterModel: (response, context) =>
      isEnabled() ? pii.afterModel?.(response, context) : undefined,
  };
}
