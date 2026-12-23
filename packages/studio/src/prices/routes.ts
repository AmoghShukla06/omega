// `/studio/v1/prices`: the price table Studio prices model calls with (`GET`), and your price for a model (`PUT` to set
// it, `DELETE` to remove it; price-book.ts keeps it in .omega/studio/prices.json).

import { parseStudioPriceModel, parseStudioPriceRates } from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import { changeStudioPrices, requireYourPrice } from "./price-book.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";

const modelOf = (context: StudioRouteContext) => decodePathSegment(context.params.model ?? "", "model id");

export const priceRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/prices", group: "api", operationId: "getPrices", handle: (context) => context.reply.json(200, context.state.calls.prices.table()) },
  {
    method: "PUT", path: "/studio/v1/prices/{model}", group: "api", operationId: "setPrice",
    handle: async (context) => {
      const model = modelOf(context);
      const body = parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
      const { prices } = context.state.calls;
      // A wrong model or price is refused at once: only a change to the file waits for another process.
      parseStudioPriceModel(model);
      parseStudioPriceRates(body);
      context.reply.json(200, await changeStudioPrices(prices, () => prices.set(model, body)));
    }
  },
  {
    method: "DELETE", path: "/studio/v1/prices/{model}", group: "api", operationId: "removePrice",
    handle: async (context) => {
      const model = modelOf(context);
      const { prices } = context.state.calls;
      requireYourPrice(prices, model); // a price you never set is a 404 at once, and nothing is created on disk
      context.reply.json(200, await changeStudioPrices(prices, () => prices.remove(model)));
    }
  }
];
