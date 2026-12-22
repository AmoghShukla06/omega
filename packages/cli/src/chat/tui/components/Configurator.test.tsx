import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { Configurator, configuratorInitialIndex, type ConfiguratorOption } from "./Configurator.js";
import { defaultTuiTheme } from "../theme.js";

const options: readonly ConfiguratorOption[] = [
  { name: "color", label: "color", detail: "neutral greyscale — one blue accent" },
  { name: "nebula", label: "nebula", detail: "dusk ember" },
  { name: "matrix", label: "matrix", detail: "ember on coal", sample: "⠋ ⠙ ⠹" },
];

const DOWN = "\x1B[B";
const UP = "\x1B[A";
const ENTER = "\r";
const ESC = "\x1B";

/** Let the freshly-mounted useInput settle before the first escape-sequence key (ink harness quirk). */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 90));
/**
 * A macrotask wait after a LONE arrow write. `vi.waitFor`'s tight poll loop doesn't let ink flush a
 * single buffered escape sequence (a subsequent key would flush it in real use); a plain timer does.
 */
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 160));

describe("configuratorInitialIndex (pure)", () => {
  it("opens on the current value's row", () => {
    expect(configuratorInitialIndex(options, "nebula")).toBe(1);
    expect(configuratorInitialIndex(options, "matrix")).toBe(2);
  });

  it("falls back to the first row when the current value is not listed", () => {
    expect(configuratorInitialIndex(options, "does-not-exist")).toBe(0);
    expect(configuratorInitialIndex([], "anything")).toBe(0);
  });
});

describe("Configurator (render)", () => {
  it("keeps every rendered row within narrow terminals", () => {
    for (const columns of [40, 20, 16]) {
      const frame = render(
        <Configurator theme={defaultTuiTheme} title="theme — live preview" options={options} currentName="default" columns={columns} onPreview={() => {}} onCommit={() => {}} onCancel={() => {}} />
      ).lastFrame() ?? "";
      for (const line of frame.split("\n")) expect(line.length, line).toBeLessThanOrEqual(columns);
    }
  });

  it("renders the title, every option, the live-preview line, and marks the current value", () => {
    const { lastFrame } = render(
      <Configurator
        theme={defaultTuiTheme}
        title="theme — live preview"
        options={options}
        currentName="nebula"
        onPreview={() => {}}
        onCommit={() => {}}
        onCancel={() => {}}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("theme — live preview");
    expect(frame).toContain("live preview — arrow to try each");
    expect(frame).toContain("color");
    expect(frame).toContain("nebula");
    expect(frame).toContain("matrix");
    expect(frame).toContain("dusk ember"); // detail
    expect(frame).toContain("⠋ ⠙ ⠹"); // static spinner-style sample
    expect(frame).toContain("● current");
    expect(frame).toContain("esc restore");
  });
});

describe("Configurator (keystrokes)", () => {
  it("arrowing previews the newly highlighted value live and does NOT commit or cancel", async () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const { stdin } = render(
      <Configurator
        theme={defaultTuiTheme}
        title="theme"
        options={options}
        currentName="color" // opens on row 0
        onPreview={onPreview}
        onCommit={onCommit}
        onCancel={onCancel}
      />,
    );
    await settle();
    stdin.write(DOWN); // row 0 → row 1 (nebula)
    await tick();
    expect(onPreview).toHaveBeenCalledWith("nebula");
    stdin.write(DOWN); // row 1 → row 2 (matrix)
    await tick();
    expect(onPreview).toHaveBeenCalledWith("matrix");
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("does not preview past the last row (bounded)", async () => {
    const onPreview = vi.fn();
    const { stdin } = render(
      <Configurator
        theme={defaultTuiTheme}
        title="theme"
        options={options}
        currentName="matrix" // opens on the LAST row
        onPreview={onPreview}
        onCommit={() => {}}
        onCancel={() => {}}
      />,
    );
    await settle();
    stdin.write(DOWN); // already at the bottom → no move, no preview
    stdin.write(UP); // back to nebula
    await vi.waitFor(() => expect(onPreview).toHaveBeenCalledWith("nebula"));
    expect(onPreview).toHaveBeenCalledTimes(1); // the bottom DOWN produced nothing
  });

  it("Enter commits the highlighted value (after previewing to it)", async () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    const { stdin } = render(
      <Configurator
        theme={defaultTuiTheme}
        title="theme"
        options={options}
        currentName="color"
        onPreview={onPreview}
        onCommit={onCommit}
        onCancel={() => {}}
      />,
    );
    await settle();
    stdin.write(DOWN); // → nebula (previews)
    await tick(); // the move landed → sel is now nebula
    expect(onPreview).toHaveBeenCalledWith("nebula");
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onCommit).toHaveBeenCalledWith("nebula"));
  });

  it("a 1-9 quick-pick commits that row directly", async () => {
    const onCommit = vi.fn();
    const { stdin } = render(
      <Configurator
        theme={defaultTuiTheme}
        title="theme"
        options={options}
        currentName="color"
        onPreview={() => {}}
        onCommit={onCommit}
        onCancel={() => {}}
      />,
    );
    stdin.write("3"); // matrix
    await vi.waitFor(() => expect(onCommit).toHaveBeenCalledWith("matrix"));
  });

  it("Esc cancels (restore) without committing", async () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const { stdin } = render(
      <Configurator
        theme={defaultTuiTheme}
        title="theme"
        options={options}
        currentName="color"
        onPreview={() => {}}
        onCommit={onCommit}
        onCancel={onCancel}
      />,
    );
    await settle();
    stdin.write(ESC); // restore without touching anything
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    expect(onCommit).not.toHaveBeenCalled();
  });
});
