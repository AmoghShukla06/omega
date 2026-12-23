import { sumCallUsage, type ModelCallRecord } from "./model-call-account.js";
import { priceChatTurn, type ModelCallsCost } from "./turn-cost.js";

/**
 * The price of `calls`, each on the provider, model and route that served it, as `--max-budget-usd` prices them. Calls
 * on one route are priced as one sum: a gateway route with one call the gateway gave no cost for is unpriced whole.
 */
export function priceModelCalls(calls: readonly ModelCallRecord[]): ModelCallsCost {
  const routes = new Map<string, ModelCallRecord[]>();
  for (const call of calls) {
    const key = JSON.stringify([
      call.providerId,
      call.model,
      call.route?.providerId,
      call.route?.endpointId,
      call.route?.accountId,
    ]);
    const group = routes.get(key);
    if (group === undefined) routes.set(key, [call]);
    else group.push(call);
  }
  let usd: number | undefined;
  let cacheSavingsUsd: number | undefined;
  let unpricedReason: string | undefined;
  for (const group of routes.values()) {
    const { providerId, model, route } = group[0]!;
    const cost = priceChatTurn({
      providerId,
      model,
      usage: sumCallUsage(group),
      ...(route !== undefined ? { route } : {}),
    });
    if (cost?.usd !== undefined) usd = (usd ?? 0) + cost.usd;
    if (cost?.cacheSavingsUsd !== undefined)
      cacheSavingsUsd = (cacheSavingsUsd ?? 0) + cost.cacheSavingsUsd;
    unpricedReason ??= cost?.unpricedReason;
  }
  return {
    ...(usd !== undefined ? { usd } : {}),
    ...(cacheSavingsUsd !== undefined ? { cacheSavingsUsd } : {}),
    ...(unpricedReason !== undefined ? { unpricedReason } : {}),
  };
}
