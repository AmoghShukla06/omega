// (JOURNEY-STUDIO steps 5-6): Compare between a run and its fork lists the fields a person changed. A tool's
// idempotency key, a journal step id and a hash or fingerprint are internal ids: they fold into one "internal ids
// changed (N)" line that opens to show them, and the count over the list is the number of bullets in it.

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ComparePanel } from "./ComparePanel.js";

const result = (order: string, key: string, step: string, print: string) => ({
  content: { input: { orderId: order } },
  metadata: {
    idempotencyKey: `dtsk-${key}`,
    journalStepId: `tool-${step}-1`,
    toolFingerprint: step,
    resultHash: print,
  },
});
const state = (
  order: string,
  ids: readonly [string, string, string, string, string, string, string, string],
) => ({
  nodes: {
    input: `Where is my order ${order}?`,
    support: {
      content: `Order ${order} has shipped with Example Post and should arrive on 2 December.`,
      toolResults: [result(order, ids[0], ids[1], ids[2]), result(order, ids[3], ids[4], ids[5])],
    },
    final: `Order ${order} has shipped.`,
  },
  state: { requestDigest: ids[6], cacheKeyHash: ids[7] },
});
const before = state("42", [
  "d540a62da40ba77124dbd81b",
  "c8c29de5ee6d553f757ccc5ead2baea2",
  "aa11bb22cc33dd44ee55ff6677889900",
  "8075604fcf49fdc658866f9a",
  "aed335a0eb3467d301548cbaab3800cb",
  "0011223344556677889900aabbccddee",
  "f00dfeedf00dfeedf00d",
  "beadbeadbeadbeadbead",
]);
const after = state("77", [
  "fc43946b7653744fcfb4858d",
  "0ddac243834b27123df59bb1279338b3",
  "99aa88bb77cc66dd55ee44ff33001122",
  "20f1eb8db04712ad22343414",
  "3b4b05571f2030be78593d830a78d60a",
  "ffeeddccbbaa00998877665544332211",
  "cafebabecafebabecafe",
  "deaddeaddeaddeaddead",
]);

const html = () =>
  renderToStaticMarkup(
    <ComparePanel
      from={{ label: "Branch 1" }}
      to={{ label: "Fork: input changed at Input" }}
      before={before}
      after={after}
      testPrefix="panel"
      words="checkpoint"
    />,
  );
const bullets = (text: string) =>
  [...text.matchAll(/<li[^>]*data-testid="panel-change"[^>]*>([\s\S]*?)<\/li>/g)].map(
    (match) => match[1]!,
  );

describe("Compare lists the fields a person changed", () => {
  it("lists no idempotency key, hash or fingerprint among its changed fields", () => {
    const said = bullets(html());
    expect(said.length).toBeGreaterThan(0);
    for (const line of said)
      expect(line).not.toMatch(
        /idempotency|fingerprint|hash|digest|journalStepId|dtsk-|tool-[0-9a-f]{8}/i,
      );
    expect(said.some((line) => line.includes("orderId"))).toBe(true);
  });

  it("folds the internal ids into one line that says how many and opens to show them", () => {
    const text = html();
    const fold = text.match(/<details[^>]*data-testid="panel-ids"[^>]*>([\s\S]*?)<\/details>/);
    expect(fold, "one internal ids line").not.toBeNull();
    expect(fold![1]).toMatch(/<summary[^>]*>internal ids changed \(10\)<\/summary>/);
    expect(fold![1]).toContain("idempotencyKey");
    expect(fold![1]).toContain("toolFingerprint");
  });

  it("counts the bullets it lists", () => {
    const text = html();
    const count = text.match(/(\d+) (?:fields? changed|changes?)</);
    expect(count).not.toBeNull();
    expect(Number(count![1])).toBe(bullets(text).length);
  });

  it("keeps the full raw diff one click away", () => {
    expect(html()).toContain("Show raw changes");
  });
});
