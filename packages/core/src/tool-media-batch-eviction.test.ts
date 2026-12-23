import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { OMEGA_TOOL_MEDIA_EVICTED_REASON, resolveToolMediaBudget } from "./tool-media-window.js";
import {
  OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN,
  OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
  ToolRegistry,
  type ToolMediaAdmissionLimits,
  createToolMediaAdmissionBudget,
  defineTool,
} from "./tools.js";
import type { ContentPart, Message, ToolDefinition } from "./types.js";

const MIB = 1024 * 1024;
const image = (data: string): ContentPart => ({ type: "image", mimeType: "image/png", data });
const label = (text: string): ContentPart => ({
  type: "text",
  text,
  metadata: { imageLabel: true },
});
const dataOf = (parts: readonly ContentPart[]): string[] =>
  parts.flatMap((part) =>
    part.type === "image" && typeof part.data === "string" ? [part.data] : [],
  );

/** A budget that records what it evicts, as the data of each evicted image, in order. */
function recordingBudget(limits: ToolMediaAdmissionLimits) {
  const evicted: string[] = [];
  const calls: (readonly ContentPart[])[] = [];
  const budget = createToolMediaAdmissionBudget(limits, {
    onEvict: (parts) => {
      calls.push(parts);
      evicted.push(...dataOf(parts));
    },
  });
  const reserve = (parts: readonly ContentPart[], replaceable = true) => {
    const reservation = budget.reserve(parts, replaceable ? { replaceable: true } : undefined);
    if (!reservation.accepted) throw new Error(reservation.reason);
    return budget.snapshot().admittedParts;
  };
  return { budget, evicted, calls, reserve };
}

const shots = (count: number, from = 1): string[] =>
  Array.from({ length: count }, (_, index) => `shot-${from + index}`);

describe("evictToParts on the admission budget", () => {
  it("leaves the default one-at-a-time eviction as it was", () => {
    const { evicted, reserve } = recordingBudget({ maxParts: 16, maxEncodedBytes: 16 * MIB });
    const held = shots(24).map((data) => reserve([image(data)]));
    expect(held).toEqual([
      ...Array.from({ length: 16 }, (_, index) => index + 1),
      ...Array.from({ length: 8 }, () => 16),
    ]);
    expect(evicted).toEqual(shots(8));
  });

  it("evicts down to the low-water mark at once, then nothing until the budget is full again", () => {
    const { evicted, calls, reserve } = recordingBudget({
      maxParts: 16,
      maxEncodedBytes: 16 * MIB,
      evictToParts: 8,
    });
    const all = shots(30).map((data) => [image(data)]);
    const held: number[] = [];
    const evictedAfter: number[] = [];
    for (const parts of all) {
      held.push(reserve(parts));
      evictedAfter.push(evicted.length);
    }
    // The 9 to 16 sawtooth: the 17th and the 25th reservations each evict the 8 oldest.
    expect(held).toEqual([
      ...Array.from({ length: 16 }, (_, index) => index + 1),
      ...Array.from({ length: 8 }, (_, index) => index + 9),
      ...Array.from({ length: 6 }, (_, index) => index + 9),
    ]);
    expect(evictedAfter.slice(15, 17)).toEqual([0, 8]);
    expect(evictedAfter.slice(17, 24)).toEqual(Array.from({ length: 7 }, () => 8));
    expect(evictedAfter[24]).toBe(16);
    expect(evicted).toEqual(shots(16));
    // onEvict gets the exact arrays that were reserved, oldest first.
    expect(calls).toEqual(all.slice(0, 16));
    for (const [index, parts] of calls.entries()) expect(parts).toBe(all[index]);
  });

  it("does not evict while a reservation still fits", () => {
    const { evicted, reserve } = recordingBudget({
      maxParts: 16,
      maxEncodedBytes: 16 * MIB,
      evictToParts: 4,
    });
    for (const data of shots(11)) reserve([image(data)]);
    expect(evicted).toEqual([]);
  });

  it("keeps every admission within maxParts for multi-part emissions, with the new emission on top of the mark", () => {
    for (const [width, evictsEvery] of [
      [2, 4],
      [4, 2],
    ] as const) {
      const { budget, calls, reserve } = recordingBudget({
        maxParts: 16,
        maxEncodedBytes: 16 * MIB,
        evictToParts: 8,
      });
      const held: number[] = [];
      const evictedOn: number[] = [];
      for (let call = 1; call <= 20; call += 1) {
        const before = calls.length;
        const parts = Array.from({ length: width / 2 }, (_, page) => [
          label(`Screenshot ${page + 1} (call ${call})`),
          image(`call-${call}-page-${page + 1}`),
        ]).flat();
        held.push(reserve(parts));
        if (calls.length > before) evictedOn.push(call);
        expect(budget.snapshot().admittedParts).toBeLessThanOrEqual(16);
      }
      // After each eviction the budget holds the mark (8) plus the new emission.
      for (const call of evictedOn) expect(held[call - 1]).toBe(8 + width);
      const fillCall = 16 / width + 1;
      expect(evictedOn[0]).toBe(fillCall);
      expect(evictedOn.slice(1).map((call, index) => call - evictedOn[index]!)).toEqual(
        Array.from({ length: evictedOn.length - 1 }, () => evictsEvery),
      );
    }
  });

  it("lowers the byte ceiling in the same proportion when bytes overflow first", () => {
    const one = createToolMediaAdmissionBudget().reserve([image("A".repeat(1_000))]);
    if (!one.accepted) throw new Error(one.reason);
    const letters = Array.from({ length: 16 }, (_, index) => String.fromCharCode(65 + index));
    const run = (evictToParts?: number) => {
      const { budget, evicted, reserve } = recordingBudget({
        maxParts: 16,
        maxEncodedBytes: one.encodedBytes * 8,
        ...(evictToParts === undefined ? {} : { evictToParts }),
      });
      const held = letters.map((letter) => reserve([image(letter.repeat(1_000))]));
      expect(budget.snapshot().admittedEncodedBytes).toBeLessThanOrEqual(one.encodedBytes * 8);
      return { held, evicted: evicted.map((data) => data.slice(0, 1)) };
    };
    // Unset: one out per call once 8 images fill the bytes.
    const fifo = run();
    expect(fifo.held).toEqual([1, 2, 3, 4, 5, 6, 7, 8, ...Array.from({ length: 8 }, () => 8)]);
    expect(fifo.evicted).toEqual(letters.slice(0, 8));
    // evictToParts 8 of 16 halves the byte ceiling too: 4 images stay besides the new one.
    const batched = run(8);
    expect(batched.held).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 5, 6, 7, 8, 5, 6, 7, 8]);
    expect(batched.evicted).toEqual(letters.slice(0, 8));
  });

  it("evicts one of two 6 MiB images for a third, as the half-size byte mark holds one besides the new one", () => {
    const big = (letter: string) => image(letter.repeat(6 * MIB));
    for (const evictToParts of [undefined, 8]) {
      const { budget, evicted, reserve } = recordingBudget({
        maxParts: 16,
        maxEncodedBytes: 16 * MIB,
        ...(evictToParts === undefined ? {} : { evictToParts }),
      });
      for (const letter of ["A", "B", "C"]) reserve([big(letter)]);
      expect(evicted.map((data) => data.slice(0, 1))).toEqual(["A"]);
      expect(budget.snapshot().admittedParts).toBe(2);
    }
  });

  it("counts media that cannot be evicted toward the mark: past it, each overflow evicts every older replaceable reservation", () => {
    const { budget, evicted, reserve } = recordingBudget({
      maxParts: 16,
      maxEncodedBytes: 16 * MIB,
      evictToParts: 4,
    });
    for (const data of shots(6, 101)) reserve([image(data)], false);
    for (const data of shots(10)) reserve([image(data)]);
    expect(budget.snapshot().admittedParts).toBe(16);
    // The mark (4 + 1) cannot be reached: the 6 kept parts alone exceed it, so all 10 screenshots go.
    expect(reserve([image("shot-11")])).toBe(7);
    expect(evicted).toEqual(shots(10));
    for (const data of shots(9, 12)) reserve([image(data)]);
    expect(budget.snapshot().admittedParts).toBe(16);
    expect(reserve([image("shot-21")])).toBe(7);
    expect(evicted).toEqual(shots(20));
    // Media that cannot be evicted is never released, and the early refusal is unchanged.
    expect(evicted.filter((data) => shots(6, 101).includes(data))).toEqual([]);
    const refused = budget.reserve(
      Array.from({ length: 11 }, (_, index) => image(`wide-${index}`)),
      { replaceable: true },
    );
    expect(refused).toMatchObject({ accepted: false });
    if (!refused.accepted) expect(refused.reason).toContain("part count");
    expect(evicted).toHaveLength(20);
  });

  it("never reaches onEvict without one: overflow is refused and a fitting reservation evicts nothing", () => {
    const budget = createToolMediaAdmissionBudget({
      maxParts: 4,
      maxEncodedBytes: 16 * MIB,
      evictToParts: 1,
    });
    for (const data of shots(4))
      expect(budget.reserve([image(data)], { replaceable: true }).accepted).toBe(true);
    let refused: ReturnType<typeof budget.reserve> | undefined;
    expect(() => {
      refused = budget.reserve([image("shot-5")], { replaceable: true });
    }).not.toThrow();
    expect(refused).toMatchObject({ accepted: false });
    expect(budget.snapshot().admittedParts).toBe(4);
  });

  it("treats a value that is not a finite number as unset, and clamps a finite one into 0..maxParts", () => {
    const evictionsFor = (evictToParts: number) => {
      const { evicted, reserve } = recordingBudget({
        maxParts: 4,
        maxEncodedBytes: 16 * MIB,
        evictToParts,
      });
      for (const data of shots(5)) reserve([image(data)]);
      return evicted.length;
    };
    expect(evictionsFor(Number.POSITIVE_INFINITY)).toBe(1);
    expect(evictionsFor(Number.NaN)).toBe(1);
    expect(evictionsFor(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(evictionsFor(40)).toBe(1); // clamped to maxParts: the same as unset
    expect(evictionsFor(4)).toBe(1);
    expect(evictionsFor(2.7)).toBe(2); // floor: 2 stay besides the new one
    expect(evictionsFor(-3)).toBe(4); // clamped to 0: only the new one stays
    expect(evictionsFor(0)).toBe(4);
  });
});

describe("resolveToolMediaBudget with evictToParts", () => {
  it("passes it through, and leaves it out when unset", () => {
    expect(resolveToolMediaBudget(undefined)).toEqual({
      maxParts: OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
      maxEncodedBytes: OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN,
    });
    expect(Object.keys(resolveToolMediaBudget({ maxParts: 4 }))).toEqual([
      "maxParts",
      "maxEncodedBytes",
    ]);
    expect(resolveToolMediaBudget({ evictToParts: 8 })).toEqual({
      maxParts: 16,
      maxEncodedBytes: 16 * MIB,
      evictToParts: 8,
    });
    expect(resolveToolMediaBudget({ maxParts: 4, evictToParts: 0 })).toMatchObject({
      evictToParts: 0,
    });
    expect(resolveToolMediaBudget({ maxParts: 4, evictToParts: 4 })).toMatchObject({
      evictToParts: 4,
    });
    expect(new OmegaRuntime({ toolMediaBudget: { evictToParts: 8 } }).toolMediaBudget).toEqual({
      maxParts: 16,
      maxEncodedBytes: 16 * MIB,
      evictToParts: 8,
    });
  });

  it("refuses a value that is not a whole number from 0 to maxParts, naming the field", () => {
    expect(() => resolveToolMediaBudget({ evictToParts: 17 })).toThrow(
      "toolMediaBudget.evictToParts must be at most maxParts (16), got 17.",
    );
    expect(() => resolveToolMediaBudget({ maxParts: 4, evictToParts: 5 })).toThrow(
      "at most maxParts (4)",
    );
    expect(() => resolveToolMediaBudget({ evictToParts: -1 })).toThrow(
      "toolMediaBudget.evictToParts must be a whole number of 0 or more, got -1.",
    );
    expect(() => resolveToolMediaBudget({ evictToParts: 2.5 })).toThrow(
      "toolMediaBudget.evictToParts must be a whole number",
    );
    expect(() => resolveToolMediaBudget({ evictToParts: Number.NaN })).toThrow(
      "toolMediaBudget.evictToParts",
    );
    expect(
      () => new OmegaRuntime({ toolMediaBudget: { evictToParts: Number.POSITIVE_INFINITY } }),
    ).toThrow("toolMediaBudget.evictToParts");
  });
});

/** A computer_screenshot-like tool: each call emits one image, tagged with its call number. */
function screenshotTool(): ToolDefinition {
  let calls = 0;
  return defineTool({
    name: "screenshot",
    description: "Take a screenshot of the desktop.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnly: true, resultMedia: ["image"], resultMediaRetention: "recent" },
    execute(_input, context) {
      calls += 1;
      context.emitMedia?.([image(`shot-${calls}`)]);
      return { shot: calls };
    },
  });
}

function screenshotRun(steps: number, options: ConstructorParameters<typeof OmegaRuntime>[0] = {}) {
  const model = scriptedModel({
    id: "scripted-screens",
    supports: ["text", "image"],
    toolResultMedia: ["image"],
    turns: [
      ...Array.from({ length: steps }, (_, index) => ({
        toolCalls: [{ id: `s${index + 1}`, name: "screenshot", arguments: {} }],
      })),
      "checked them all",
    ],
  });
  const registry = new ToolRegistry({ validateInput: true });
  registry.register(screenshotTool());
  const runtime = new OmegaRuntime({
    ...options,
    providers: new ProviderRegistry().register(model),
    tools: registry,
    maxTurns: steps + 5,
  });
  const agent = {
    id: "screens",
    name: "Screens",
    instructions: "Check each screen.",
    model: model.id,
    modalities: ["text", "image"] as ("text" | "image")[],
    tools: ["screenshot"],
    sandbox: { mode: "none" as const },
  };
  return { model, run: () => runtime.run(agent, { input: "Check each widget one by one." }) };
}

const imagesIn = (messages: readonly Message[]): string[] =>
  messages.flatMap((message) => (Array.isArray(message.content) ? dataOf(message.content) : []));

/** The requests (0-based) whose messages do not start with the previous request's messages. */
const prefixBreaks = (requests: readonly { readonly messages: readonly Message[] }[]): number[] =>
  requests.flatMap((request, index) => {
    if (index === 0) return [];
    const previous = requests[index - 1]!.messages;
    const same = previous.every(
      (message, at) => JSON.stringify(message) === JSON.stringify(request.messages[at]),
    );
    return same ? [] : [index];
  });

describe("a 30-step screenshot run with evictToParts", () => {
  it("holds a 9 to 16 sawtooth and changes the earlier messages only on the 2 eviction requests", async () => {
    const { model, run } = screenshotRun(30, {
      toolMediaBudget: { maxParts: 16, evictToParts: 8 },
    });
    const output = await run();
    expect(output.content).toBe("checked them all");
    expect(output.toolResults.every((result) => result.ok && result.media?.length === 1)).toBe(
      true,
    );
    expect(model.requests).toHaveLength(31);
    expect(model.requests.map((request) => imagesIn(request.messages).length)).toEqual([
      ...Array.from({ length: 17 }, (_, index) => index),
      ...Array.from({ length: 8 }, (_, index) => index + 9),
      ...Array.from({ length: 6 }, (_, index) => index + 9),
    ]);
    expect(prefixBreaks(model.requests)).toEqual([17, 25]);
    const last = model.requests.at(-1)!.messages;
    expect(imagesIn(last)).toEqual(shots(14, 17));
    const toolTurns = last.filter((message) => message.role === "tool");
    expect(toolTurns).toHaveLength(30);
    for (const message of toolTurns.slice(0, 16)) {
      expect(JSON.stringify(message.content)).toContain(OMEGA_TOOL_MEDIA_EVICTED_REASON);
    }
  });

  it("without the option, changes the earlier messages on every request after the budget fills", async () => {
    const { model, run } = screenshotRun(30);
    await run();
    expect(model.requests.map((request) => imagesIn(request.messages).length)).toEqual([
      ...Array.from({ length: 17 }, (_, index) => index),
      ...Array.from({ length: 14 }, () => 16),
    ]);
    expect(prefixBreaks(model.requests)).toEqual(
      Array.from({ length: 14 }, (_, index) => index + 17),
    );
  });

  it("sends the same requests with the option left out, set to maxParts, or the default ceilings named", async () => {
    const bodies = async (options: ConstructorParameters<typeof OmegaRuntime>[0]) => {
      const { model, run } = screenshotRun(30, options);
      await run();
      // Wall-clock stamps in message metadata differ between any two runs; everything else must match.
      return JSON.stringify(model.requests.map((request) => request.messages)).replace(
        /"(omega\w*AtMs)":\d+/g,
        '"$1":0',
      );
    };
    const unset = await bodies({});
    expect(await bodies({ toolMediaBudget: { maxParts: 16 } })).toBe(unset);
    expect(
      await bodies({
        toolMediaBudget: { maxParts: 16, maxEncodedBytes: 16 * MIB, evictToParts: 16 },
      }),
    ).toBe(unset);
  });

  it("batches the same way when an afterTool middleware returns the media as new objects", async () => {
    const { model, run } = screenshotRun(30, {
      toolMediaBudget: { evictToParts: 8 },
      middleware: [
        {
          name: "copy-media",
          afterTool: (result) => ({
            ...result,
            ...(result.media ? { media: result.media.map((part) => ({ ...part })) } : {}),
          }),
        },
      ],
    });
    const output = await run();
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
    expect(
      model.requests.map((request) => imagesIn(request.messages).length).slice(15, 27),
    ).toEqual([15, 16, 9, 10, 11, 12, 13, 14, 15, 16, 9, 10]);
    expect(prefixBreaks(model.requests)).toEqual([17, 25]);
    expect(imagesIn(model.requests.at(-1)!.messages)).toEqual(shots(14, 17));
  });
});
