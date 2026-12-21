import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const chcp = vi.hoisted(() => ({ calls: 0, output: "Active code page: 437\r\n" }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: () => {
    chcp.calls += 1;
    return chcp.output;
  },
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

async function freshCapture() {
  vi.resetModules();
  return (await import("./sandbox-output-capture.js")).SandboxOutputCapture;
}

function decode(
  Capture: Awaited<ReturnType<typeof freshCapture>>,
  ...chunks: readonly number[][]
): { live: string; kept: string } {
  const capture = new Capture("stdout", 1024, "auto");
  let live = "";
  for (const chunk of chunks) live += capture.push(Buffer.from(chunk));
  live += capture.endLive();
  return { live, kept: capture.finish().text };
}

describe("sandbox output decoding when no encoding is set", () => {
  beforeEach(() => {
    chcp.calls = 0;
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platformDescriptor);
  });
  const stubWindows = (): void => {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
  };

  it("keeps valid UTF-8 intact on a Windows console whose code page is 437, without asking for the page", async () => {
    stubWindows();
    const Capture = await freshCapture();
    // "café" from git, rg or Git Bash: UTF-8 whatever the console page is. The é is split across chunks.
    const result = decode(Capture, [0x63, 0x61, 0x66, 0xc3], [0xa9, 0x0a]);
    expect(result).toEqual({ live: "café\n", kept: "café\n" });
    expect(chcp.calls).toBe(0);
  });

  it("decodes output that is not UTF-8 with the console code page, asking for it once per process", async () => {
    stubWindows();
    const Capture = await freshCapture();
    // 0x9B is "¢" in code page 437 and is never valid UTF-8.
    expect(decode(Capture, [0x70, 0x72, 0x69, 0x63, 0x65, 0x20, 0x9b, 0x35])).toEqual({
      live: "price ¢5",
      kept: "price ¢5",
    });
    expect(decode(Capture, [0x9b])).toEqual({ live: "¢", kept: "¢" });
    expect(chcp.calls).toBe(1);
  });

  it("keeps the replacement character for invalid bytes off Windows", async () => {
    const Capture = await freshCapture();
    expect(decode(Capture, [0x61, 0x9b, 0x62]).kept).toBe("a\uFFFDb");
    expect(chcp.calls).toBe(0);
  });

  it("ends a character cut at the end of the stream as U+FFFD, not as code page text", async () => {
    stubWindows();
    const Capture = await freshCapture();
    expect(decode(Capture, [0x61, 0xc3]).kept).toBe("a\uFFFD");
    expect(chcp.calls).toBe(0);
  });
});
