import { describe, expect, it } from "vitest";
import { CHAT_APP_PARTS, loadInParts } from "./load-app.js";

describe("the app behind the first chat screen loads a part at a time", () => {
  it("runs waiting timers and input callbacks after each part, before the next one", async () => {
    const order: string[] = [];
    const part = (name: string) =>
      [
        name,
        async () => {
          order.push(name);
          setTimeout(() => order.push(`timer after ${name}`), 0);
          setImmediate(() => order.push(`input after ${name}`));
        },
      ] as const;
    await loadInParts([part("one"), part("two")]);
    expect(order.filter((step) => step === "one" || step === "two")).toEqual(["one", "two"]);
    expect(order.slice(0, order.indexOf("two")).sort()).toEqual([
      "input after one",
      "one",
      "timer after one",
    ]);
  });

  it("stops at a part that fails, so the start reports it", async () => {
    const loaded: string[] = [];
    await expect(
      loadInParts([
        ["bad", () => Promise.reject(new Error("unreadable"))],
        ["next", async () => loaded.push("next")],
      ]),
    ).rejects.toThrow("unreadable");
    expect(loaded).toEqual([]);
  });

  it("names each part once", () => {
    const files = CHAT_APP_PARTS.map(([file]) => file);
    expect(new Set(files).size).toBe(files.length);
  });
});
