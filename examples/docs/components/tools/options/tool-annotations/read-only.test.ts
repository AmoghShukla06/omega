// readOnly lets consecutive calls fan out under toolConcurrency; a call without it, or one marked
// executionOrder: "serial", runs alone and in order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./read-only.ts";

const MODEL = "openai:gpt-4o-mini";
const recorded = () => [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [
      { id: "call_1", name: "get_price", arguments: { sku: "SKU-1" } },
      { id: "call_2", name: "get_price", arguments: { sku: "SKU-2" } },
      { id: "call_3", name: "read_page", arguments: {} },
      { id: "call_4", name: "save_note", arguments: { text: "both 10" } }
    ]
  }),
  replyExchange(MODEL, { id: "02", text: "Both cost 10." })
];

test("with toolConcurrency 4 the two read-only calls overlap; the serial read and the write run alone", async () => {
  const { result } = await withReplay({ exchanges: recorded() }, () => main(4));
  assert.deepEqual(result, [
    "start get_price SKU-1",
    "start get_price SKU-2",
    "end get_price SKU-1",
    "end get_price SKU-2",
    "start read_page",
    "end read_page",
    "start save_note",
    "end save_note"
  ]);
});

test("with the default toolConcurrency 1 every call runs in turn", async () => {
  const { result } = await withReplay({ exchanges: recorded() }, () => main(1));
  assert.deepEqual(result, [
    "start get_price SKU-1",
    "end get_price SKU-1",
    "start get_price SKU-2",
    "end get_price SKU-2",
    "start read_page",
    "end read_page",
    "start save_note",
    "end save_note"
  ]);
});
