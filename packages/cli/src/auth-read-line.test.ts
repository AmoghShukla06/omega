import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeInteractivePrompt, PromptInterruptedError, readLine } from "./auth-command.js";

const PROMPT = "Paste your key: ";
const ONE_LINE = "That was more than one line, so none of it was used.";
let input: PassThrough & { isTTY?: boolean; setRawMode?: (on: boolean) => void };
let shown: string;
let stdin: PropertyDescriptor;

beforeEach(() => {
  stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
  input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
  Object.defineProperty(process, "stdin", { configurable: true, value: input });
  shown = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    shown += String(text);
    return true;
  });
});
afterEach(() => {
  closeInteractivePrompt();
  vi.restoreAllMocks();
  Object.defineProperty(process, "stdin", stdin);
});
const promptsShown = (): number => shown.split(PROMPT).length - 1;

describe("readLine at a hidden prompt", () => {
  it.each([
    ["one piece", ["first-part\rSECOND-part\rTHIRD-part\r"]],
    ["one piece whose last line has no end", ["first-part\nSECOND-part\nTHIRD-part"]],
    ["pieces", ["first-part\r", "SECOND-part\r", "THIRD-part"]],
  ])("shows nothing of a paste of several lines and uses none of it: %s", async (_how, pieces) => {
    const reading = readLine(PROMPT, { masked: true });
    for (const piece of pieces) {
      input.write(piece);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    await vi.waitFor(() => expect(shown).toContain(ONE_LINE));
    await vi.waitFor(() => expect(promptsShown()).toBe(2));
    input.write("the-key\r");
    expect(await reading).toBe("the-key");
    expect(shown).not.toMatch(/part|the-key/u);
  });

  it.each(["the-key\r", "the-key\r\n", "the-key\n\n", " the-key \n"])(
    "takes a single line, whatever ends it: %j",
    async (typed) => {
      const reading = readLine(PROMPT, { masked: true });
      input.write(typed);
      expect(await reading).toBe("the-key");
      expect(shown).not.toContain("the-key");
      expect(shown).not.toContain(ONE_LINE);
    },
  );

  it("asks the next question with an empty line", async () => {
    const first = readLine(PROMPT, { masked: true });
    input.write("the-key\r");
    await first;
    const second = readLine("Port: ");
    input.write("8123\r");
    expect(await second).toBe("8123");
  });

  it("keeps the answer when the input ends right after it, and stops on Ctrl-C", async () => {
    const last = readLine(PROMPT, { masked: true });
    input.end("the-key\r");
    expect(await last).toBe("the-key");
    closeInteractivePrompt();
    input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    const stopped = readLine(PROMPT, { masked: true });
    input.write("half\u0003");
    await expect(stopped).rejects.toThrow(PromptInterruptedError);
    expect(shown).not.toContain("half");
  });
});

describe("readLine elsewhere", () => {
  it("answers one question after another from piped input, a hidden one included", async () => {
    input.isTTY = false;
    const answers: string[] = [];
    const reading = (async () => {
      answers.push(await readLine(PROMPT, { masked: true }));
      answers.push(await readLine("Make it the default? "));
    })();
    input.write("the-key\n");
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    input.write("yes\n");
    await reading;
    expect(answers).toEqual(["the-key", "yes"]);
  });
});
