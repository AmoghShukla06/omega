/**
 * Rendered-output proofs for skins (T2) + the mono/NO_COLOR path (T3). Ink emits ANSI only when the terminal
 * reports color, so we force 24-bit color for the render, then read the raw SGR codes out of the frame. Truecolor
 * hex renders as `ESC[38;2;R;G;Bm`; the plain theme writes no colour code at all (dim and bold only) — which is
 * exactly how we prove the mono theme carries no hex to leak. FORCE_COLOR is set only for these tests and restored after, and the file uses
 * dynamic imports so Ink initializes its color level AFTER the env is in place.
 */
import { describe, it, expect, afterEach } from "vitest";

const RGB_TRUECOLOR = "38;2;"; // the prefix of a 24-bit foreground SGR code

describe("skin + color rendered output (T2/T3)", () => {
  const prevForceColor = process.env.FORCE_COLOR;
  afterEach(() => {
    if (prevForceColor === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForceColor;
  });

  it("a skin changes ACTUAL rendered colors — neon's brand hue appears only in the skinned banner (T2)", async () => {
    process.env.FORCE_COLOR = "3";
    const { render } = await import("ink-testing-library");
    const React = await import("react");
    const { Branding } = await import("./components/Branding.js");
    const { defaultTuiTheme } = await import("./theme.js");
    const { applySkin, resolveSkin } = await import("./skin.js");

    const neon = resolveSkin("neon")!;
    const neonBrandRgb = `${RGB_TRUECOLOR}57;255;20`;      // #39ff14 → RGB(57,255,20)

    const base = render(React.createElement(Branding, { theme: defaultTuiTheme, model: "m", sandbox: false, columns: 64 })).lastFrame() ?? "";
    const skinned = render(React.createElement(Branding, {
      theme: applySkin(defaultTuiTheme, neon), mark: neon.mark, wordmark: neon.wordmark, model: "m", sandbox: false, columns: 64
    })).lastFrame() ?? "";

    expect(base).not.toEqual(skinned);              // the render genuinely differs, not just a label
    expect(skinned).toContain(neonBrandRgb);        // neon's brand hue is in the actual output
    expect(base).not.toContain(neonBrandRgb);       // ...and only there
    // The un-skinned brand is the terminal's own foreground (X02): no colour code to carry a hue.
    expect(defaultTuiTheme.brand).toBe("");
  }, 20_000);

  it("the mono/NO_COLOR theme strips hex — no truecolor codes in the rendered output (T3)", async () => {
    process.env.FORCE_COLOR = "3";
    const { render } = await import("ink-testing-library");
    const React = await import("react");
    const { Branding } = await import("./components/Branding.js");
    const { defaultTuiTheme, plainTuiTheme } = await import("./theme.js");

    const colored = render(React.createElement(Branding, { theme: defaultTuiTheme, model: "m", sandbox: false, columns: 64 })).lastFrame() ?? "";
    const mono = render(React.createElement(Branding, { theme: plainTuiTheme, model: "m", sandbox: false, columns: 64 })).lastFrame() ?? "";

    expect(colored).toContain(RGB_TRUECOLOR);   // the forge theme's hex → 24-bit codes
    expect(mono).not.toContain(RGB_TRUECOLOR);  // the plain theme carries no colour at all (X13)
  });
});
