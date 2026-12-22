// @vitest-environment jsdom
// (journey step S3, files out): an agent that answers with content parts, a text part and a file part, reads in
// the thread as its text and one file row per file (name, decoded size, who sent it, Open and Download), not as the
// parts' JSON or their base64 data. Open and Download use an object URL built from the data and its type, revoked when
// the row unmounts; a file by URL, one with no name and one whose data is not base64 read safely. The step view's
// AnswerBody reads the same output the same way, and Export turn still saves the whole turn record (base64 included).
// Component test in jsdom with URL.createObjectURL stubbed: not browser evidence.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerShape, answerText } from "../render/answer-shape.js";
import { AnswerBody, AnswerView } from "./AnswerView.js";
import { TurnMenu } from "./TurnMenu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DATA = "dGVhbSByb29tIHJlcG9ydAo=";
const OUTPUT = [
  { type: "text", text: "Here is report.txt." },
  { type: "file", filename: "report.txt", mimeType: "text/plain", data: DATA },
];

let root: Root | undefined;
let host: HTMLElement | undefined;
let made: Blob[] = [];
let revoked: string[] = [];
beforeEach(() => {
  made = [];
  revoked = [];
  Object.assign(URL, {
    createObjectURL: vi.fn((blob: Blob) => {
      made.push(blob);
      return `blob:studio/${made.length}`;
    }),
    revokeObjectURL: vi.fn((url: string) => {
      revoked.push(url);
    }),
  });
});
afterEach(async () => {
  if (root !== undefined)
    await act(async () => {
      root!.unmount();
    });
  host?.remove();
  root = undefined;
  host = undefined;
});

async function mount(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
  for (let tick = 0; tick < 8; tick += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  return host;
}
const rows = () => [...host!.querySelectorAll<HTMLElement>('[data-testid="answer-file"]')];
const blobText = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });

describe("an answer that sends a file", () => {
  it("reads as its text and one file with its decoded size, not as JSON or base64", () => {
    const shape = answerShape(OUTPUT);
    expect(shape).toMatchObject({
      kind: "text",
      text: "Here is report.txt.",
      files: [{ name: "report.txt", mimeType: "text/plain", bytes: 17 }],
    });
    expect(answerText(shape)).toBe("Here is report.txt.\nFile: report.txt (17 bytes)");
    expect(answerText(shape)).not.toContain(DATA);
  });

  it("shows the file in the thread as a row with its name, size, who sent it, and Open and Download", async () => {
    await mount(<AnswerView agent="Desk" output={OUTPUT} turn />);
    expect(host!.textContent).not.toContain(DATA);
    expect(host!.textContent).not.toContain('"type"');
    expect(host!.querySelector('[data-testid="answer-text"]')?.textContent).toBe(
      "Here is report.txt.",
    );
    expect(rows()).toHaveLength(1);
    const row = rows()[0]!;
    expect(row.querySelector('[data-testid="answer-file-name"]')?.textContent).toBe("report.txt");
    expect(row.textContent).toContain("17 bytes");
    expect(row.textContent).toContain("Sent by Desk in this turn");
    const download = row.querySelector<HTMLAnchorElement>('[data-testid="answer-file-download"]')!;
    const open = row.querySelector<HTMLAnchorElement>('[data-testid="answer-file-open"]')!;
    expect(download.getAttribute("download")).toBe("report.txt");
    expect(download.getAttribute("href")).toMatch(/^blob:/);
    expect(open.getAttribute("href")).toBe(download.getAttribute("href"));
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toContain("noopener");
    expect(made).toHaveLength(1);
    expect(made[0]!.type).toMatch(/^text\/plain/);
    expect(await blobText(made[0]!)).toBe("team room report\n");
    const url = download.getAttribute("href")!;
    await act(async () => {
      root!.unmount();
    });
    root = undefined;
    expect(revoked).toContain(url);
  });

  it("reads a file by URL, a file with no name, and data that is not base64 safely", async () => {
    await mount(
      <AnswerView
        agent="Desk"
        turn
        output={[
          { type: "text", text: "Three files." },
          {
            type: "file",
            filename: "remote.pdf",
            mimeType: "application/pdf",
            url: "https://example.test/remote.pdf",
          },
          { type: "file", mimeType: "text/plain", data: DATA },
          {
            type: "file",
            filename: "broken.txt",
            mimeType: "text/plain",
            data: "%%% not base64 %%%",
          },
        ]}
      />,
    );
    const [remote, unnamed, broken] = rows();
    expect(rows()).toHaveLength(3);
    const remoteOpen = remote!.querySelector<HTMLAnchorElement>(
      '[data-testid="answer-file-open"]',
    )!;
    expect(remoteOpen.getAttribute("href")).toBe("https://example.test/remote.pdf");
    expect(remoteOpen.getAttribute("rel")).toContain("noopener");
    expect(unnamed!.querySelector('[data-testid="answer-file-name"]')?.textContent).toBe(
      "Unnamed file",
    );
    expect(unnamed!.textContent).toContain("17 bytes");
    expect(
      unnamed!.querySelector('[data-testid="answer-file-download"]')?.getAttribute("download"),
    ).toBe("file.txt");
    expect(broken!.querySelector('[data-testid="answer-file-name"]')?.textContent).toBe(
      "broken.txt",
    );
    expect(broken!.textContent).toContain("Studio could not read this file's data.");
    expect(broken!.querySelector("a")).toBeNull();
    expect(host!.textContent).not.toContain(DATA);
    expect(host!.textContent).not.toContain("not base64");
  });

  it("opens only types a browser shows as data: an HTML file is a download only", async () => {
    await mount(
      <AnswerView
        agent="Desk"
        turn
        output={[
          { type: "file", filename: "page.html", mimeType: "text/html", data: "PGI+aGk8L2I+" },
        ]}
      />,
    );
    const row = rows()[0]!;
    expect(row.querySelector('[data-testid="answer-file-open"]')).toBeNull();
    expect(
      row.querySelector('[data-testid="answer-file-download"]')?.getAttribute("download"),
    ).toBe("page.html");
    expect(made[0]!.type).toBe("application/octet-stream");
  });

  it("reads the same in the step view, without saying the turn sent it", async () => {
    await mount(<AnswerBody output={OUTPUT} whole />);
    expect(host!.textContent).toContain("Here is report.txt.");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.textContent).toContain("17 bytes");
    expect(host!.textContent).not.toContain("Sent by");
    expect(host!.textContent).not.toContain(DATA);
  });
});

describe("Export turn with a file answer", () => {
  it("saves the whole turn record, the file's data included", async () => {
    const view = { id: "run_2", status: "succeeded", output: OUTPUT };
    await mount(
      <TurnMenu
        answer={answerText(answerShape(OUTPUT))}
        link="#/t/thread_1?run=run_2"
        level="answers"
        setLevel={() => undefined}
        runId="run_2"
        exported={{ name: "desk-turn-2.json", view }}
      />,
    );
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="turn-menu"]')!.click();
    });
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="turn-export"]')!.click();
    });
    expect(made).toHaveLength(1);
    expect(JSON.parse(await blobText(made[0]!))).toEqual(view);
    expect(host!.querySelector('[role="status"]')?.textContent).toBe("Saved desk-turn-2.json");
  });
});
