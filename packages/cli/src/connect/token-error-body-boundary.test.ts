import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { TOKEN_ERROR_BODY_READ_LIMIT, TOKEN_ERROR_BODY_WITHHELD, readTokenErrorBody, screenedTokenErrorText } from "./token-error-body.js";

// Values are built at run time (random hex around a fixed "Ab/+=" fragment), so no secret-shaped literal is committed.
function valueOfLength(length: number): string {
  const head = `${randomBytes(12).toString("hex")}Ab/+=`;
  return `${head}${randomBytes(Math.ceil(length / 2)).toString("hex")}`.slice(0, length);
}

const CHUNK = 16 * 1024;

/** A response whose stream yields `chunks` chunks of 16 KiB on demand, counting pulls, cancels and text() calls. */
function countedResponse(chunks: number): { response: Response; pulls: () => number; cancelled: () => boolean; texts: () => number } {
  let pulls = 0;
  let cancelled = false;
  let texts = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls > chunks) controller.close();
      else controller.enqueue(new TextEncoder().encode("y ".repeat(CHUNK / 2)));
    },
    cancel() {
      cancelled = true;
    }
  }, { highWaterMark: 0 });
  class Counted extends Response {
    override async text(): Promise<string> {
      texts += 1;
      return await super.text();
    }
  }
  return { response: new Counted(stream, { status: 400 }), pulls: () => pulls, cancelled: () => cancelled, texts: () => texts };
}

describe("token-error-body: boundaries", () => {
  it("a value of which only a prefix sits before the 64 KiB read cap, after heavy masking, leaves no prefix", async () => {
    // The first copy fills the read up to 10 bytes before the cap and is masked whole; the second copy starts 9 bytes
    // before the cap, so only its first 9 characters are read: no full match, nothing to mask, nothing to withhold.
    const value = valueOfLength(TOKEN_ERROR_BODY_READ_LIMIT - 10);
    const body = `${value} ${value} after`;
    expect(body.indexOf(value, 1)).toBe(TOKEN_ERROR_BODY_READ_LIMIT - 9);
    const out = await screenedTokenErrorText(new Response(body, { status: 400 }), [value], 300);
    expect(out.length).toBeLessThan(300);
    expect(out).not.toContain(value.slice(0, 6));
    expect(out).not.toContain("after");
  });

  it("a value that straddles the display cut leaves no prefix", async () => {
    // Ordinary text up to 10 characters before the cut, then a value the request did not send (so it is not masked).
    const padding = "word ".repeat(58);
    const value = valueOfLength(40);
    const out = await screenedTokenErrorText(new Response(`${padding}${value} end`, { status: 400 }), [], 300);
    expect(out).not.toContain(value.slice(0, 6));
    expect(out).toBe(padding);
  });

  it("a large streamed body is read through its stream up to the cap and the rest is cancelled, without text()", async () => {
    const counted = countedResponse(64);
    const text = await readTokenErrorBody(counted.response);
    expect(text).toHaveLength(TOKEN_ERROR_BODY_READ_LIMIT);
    expect(counted.texts()).toBe(0);
    expect(counted.pulls()).toBeLessThanOrEqual(TOKEN_ERROR_BODY_READ_LIMIT / CHUNK + 1);
    await Promise.resolve();
    expect(counted.cancelled()).toBe(true);
  });

  it("control: a short body ending in a word is kept whole (no cap, no cut)", async () => {
    const body = '{"error":"invalid_grant","error_description":"grant expired"} retry later';
    expect(await screenedTokenErrorText(new Response(body, { status: 400 }), [valueOfLength(40)], 300)).toBe(body);
  });

  it("control: a small streamed body is read whole", async () => {
    const counted = countedResponse(2);
    expect(await readTokenErrorBody(counted.response)).toBe("y ".repeat(CHUNK));
  });
});

describe("a value that holds a run-ending character, cut by the read cap, shows no part of itself", () => {
  /**
   * A body of masked copies of `spelled` (the value as the body spells it), padded by a second masked value so the last
   * copy of `spelled` starts 15 bytes before the read cap: only its first 15 characters are read.
   */
  function capBody(prefix: string, spelled: string, after: string): { body: string; pad: string } {
    const n = Math.floor((TOKEN_ERROR_BODY_READ_LIMIT - 24 - prefix.length) / (spelled.length + 1));
    const padLength = TOKEN_ERROR_BODY_READ_LIMIT - 15 - prefix.length - n * (spelled.length + 1) - 1;
    const pad = randomBytes(padLength).toString("hex").slice(0, padLength);
    const body = `${prefix}${`${spelled} `.repeat(n)}${pad} ${spelled}${after}`;
    expect(body.lastIndexOf(spelled)).toBe(TOKEN_ERROR_BODY_READ_LIMIT - 15);
    return { body, pad };
  }

  it("a value with a bracket inside, cut by the cap after heavy masking, is withheld", async () => {
    const head = randomBytes(4).toString("hex");
    const value = `${head}(${"r".repeat(3000)}`;
    const { body, pad } = capBody("", value, " end");
    const out = await screenedTokenErrorText(new Response(body, { status: 400 }), [value, pad], 300);
    expect(out).not.toContain(head);
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("a value with a quote inside, JSON-escaped and cut by the cap after heavy masking, is withheld", async () => {
    const head = randomBytes(4).toString("hex");
    const value = `${head}"${"Q".repeat(3000)}`;
    const { body, pad } = capBody('{"error_description":"', JSON.stringify(value).slice(1, -1), '"}');
    const out = await screenedTokenErrorText(new Response(body, { status: 400 }), [value, pad], 300);
    expect(out).not.toContain(head);
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("control: a capped body whose tail is not the start of a value is shown", async () => {
    const head = randomBytes(4).toString("hex");
    const value = `${head}(${"r".repeat(3000)}`;
    const other = `${randomBytes(4).toString("hex")}(${"r".repeat(3000)}`;
    const { body: masked, pad } = capBody("", value, " end");
    // The masked copies stay; the copy cut by the cap is replaced by text that is not the value.
    const body = `${masked.slice(0, TOKEN_ERROR_BODY_READ_LIMIT - 15)}${other} end`;
    const out = await screenedTokenErrorText(new Response(body, { status: 400 }), [value, pad], 300);
    expect(out).not.toBe(TOKEN_ERROR_BODY_WITHHELD);
    expect(out).not.toContain(head);
    expect(out).toContain(other.slice(0, 9));
  });
});

describe("a value cut by the read cap inside an escape shows no part of itself", () => {
  /** A run-time value of letters and digits, so each character maps to one reference or one interleave step. */
  function plain(): string {
    return `Zq${randomBytes(8).toString("hex")}`;
  }

  /** Every character of `text` as an HTML decimal reference (`&#NN;`). */
  function decimalReferences(text: string): string[] {
    return [...text].map((char) => `&#${char.charCodeAt(0)};`);
  }

  /** `text` with HTML decimal references and ANSI SGR sequences undone, as a page or a terminal shows it. */
  function shown(text: string): string {
    return text.replace(/&#([0-9]+);/gu, (_, dec: string) => String.fromCharCode(Number(dec))).replace(/\u001b\[[0-9;]*m/gu, "");
  }

  /**
   * Ordinary words, then `spelled`, placed so the read cap falls `kept` characters into `spelled` (the rest of `spelled`
   * and `after` are past the cap). ASCII only, so characters and bytes agree.
   */
  function capInside(spelled: string, kept: number, after: string): { body: string; padding: string } {
    const start = TOKEN_ERROR_BODY_READ_LIMIT - kept;
    const padding = `${"plain words here ".repeat(Math.ceil(start / 17)).slice(0, start - 1)} `;
    const body = `${padding}${spelled}${after}`;
    expect(body.indexOf(spelled)).toBe(start);
    return { body, padding };
  }

  it("a value spelled as HTML decimal references, cut by the cap inside a reference after 12 characters, is withheld", async () => {
    const value = plain();
    const references = decimalReferences(value);
    // Twelve whole references, then "&#" and the first digit of the thirteenth: the cap falls inside "&#NN;".
    const whole = references.slice(0, 12).join("");
    const { body } = capInside(references.join(""), whole.length + 3, " end");
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 3, TOKEN_ERROR_BODY_READ_LIMIT)).toBe(references[12]!.slice(0, 3));
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 3 - whole.length, TOKEN_ERROR_BODY_READ_LIMIT - 3)).toBe(whole);
    expect(body.indexOf(value)).toBe(-1);
    const out = await screenedTokenErrorText(new Response(body, { status: 400 }), [value], TOKEN_ERROR_BODY_READ_LIMIT);
    expect(shown(out)).not.toContain(value.slice(0, 3));
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("a value interleaved with SGR sequences, cut by the cap inside ESC [ 0, is withheld", async () => {
    const value = plain();
    const interleaved = [...value].join("\u001b[0m");
    // Twelve characters with their SGR sequences between them, then ESC [ 0: the cap falls inside "ESC [ 0 m".
    const whole = [...value].slice(0, 12).join("\u001b[0m");
    const { body } = capInside(interleaved, whole.length + 3, " end");
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 3, TOKEN_ERROR_BODY_READ_LIMIT)).toBe("\u001b[0");
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 3 - whole.length, TOKEN_ERROR_BODY_READ_LIMIT - 3)).toBe(whole);
    expect(body.indexOf(value)).toBe(-1);
    const out = await screenedTokenErrorText(new Response(body, { status: 400 }), [value], TOKEN_ERROR_BODY_READ_LIMIT);
    expect(shown(out)).not.toContain(value.slice(0, 3));
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("control: a capped body cut inside a reference of ordinary text, not near any value, is shown", async () => {
    const value = plain();
    const references = decimalReferences("ordinary text here");
    const whole = references.slice(0, 12).join("");
    const { body, padding } = capInside(references.join(""), whole.length + 3, " end");
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 3, TOKEN_ERROR_BODY_READ_LIMIT)).toBe(references[12]!.slice(0, 3));
    const out = await screenedTokenErrorText(new Response(body, { status: 400 }), [value], TOKEN_ERROR_BODY_READ_LIMIT);
    // The partial reference goes (its "&" may stay or go); the whole references before it are kept.
    expect([`${padding}${whole}`, `${padding}${whole}&`]).toContain(out);
  });

  it("control: a capped body cut inside an SGR sequence of ordinary text, not near any value, is shown", async () => {
    const value = plain();
    const coloured = "\u001b[1;31minvalid\u001b[0m grant\u001b[0m";
    const kept = coloured.length - 2;
    const { body, padding } = capInside(coloured, kept, " end");
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 2, TOKEN_ERROR_BODY_READ_LIMIT)).toBe("\u001b[");
    const out = await screenedTokenErrorText(new Response(body, { status: 400 }), [value], TOKEN_ERROR_BODY_READ_LIMIT);
    expect(out).not.toBe(TOKEN_ERROR_BODY_WITHHELD);
    // r5: the body is normalised before the mask, so its whole SGR sequences are deleted there (a later sanitizer can rejoin nothing).
    expect([`${padding}invalid grant`, `${padding}invalid grant\u001b[`]).toContain(out);
  });
});

describe("a value whose three-layer spelling the read cap cuts inside an escape shows no part of itself", () => {
  it("a value with a space, as HTML references inside JSON escapes inside HTML references, cut inside a layer, is withheld", async () => {
    const head = randomBytes(3).toString("hex");
    const value = `${head} ${randomBytes(3).toString("hex")}`;
    // Layer 1: the space as "&#32;". Layer 2: each of [a-z0-9&#;] as a JSON \u00XX escape. Layer 3: each backslash as "&#92;".
    const layer1 = value.replace(" ", "&#32;");
    const layer2 = layer1.replace(/[a-z0-9&#;]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const spelled = layer2.replaceAll("\\", "&#92;");
    // Each character of layer 1 is 10 characters here; the cap falls 8 characters into the "#" after the head and "&".
    const cutAt = 10 * (head.length + 1) + 8;
    const padLength = TOKEN_ERROR_BODY_READ_LIMIT - cutAt;
    const body = `${"word ".repeat(Math.ceil(padLength / 5)).slice(0, padLength - 1)} ${spelled} end`;
    expect(body.indexOf(spelled)).toBe(padLength);
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 8, TOKEN_ERROR_BODY_READ_LIMIT)).toBe("&#92;u00");
    const out = await screenedTokenErrorText(new Response(body, { status: 400 }), [value], TOKEN_ERROR_BODY_READ_LIMIT);
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });
});
