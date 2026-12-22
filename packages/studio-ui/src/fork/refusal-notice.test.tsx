// @vitest-environment jsdom
// JOURNEY-STUDIO step 7, path B: Edit output and fork at the run's last step, Preview. The refusal (Can't fork
// here, why, and Edit Support at step 2) is the takeover's notice, a box set apart from the body text (border, tint,
// padding), not a plain line; it is still an alert, so it is read out when it comes. The same box holds History's
// Finished point (path A, threads/history-ended-step-before.test.tsx), so both paths read alike.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForkPreview } from "./ForkPreview.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const css = (file: string) => readFileSync(`${process.cwd()}/${file}`, "utf8").replace(/\s+/g, " ");
const rule = (sheet: string, selector: string) =>
  sheet.match(
    new RegExp(`(?:^|[}\\s,])${selector.replace(/[.-]/g, "\\$&")}\\s*(?:,[^{]*)?\\{([^}]*)\\}`),
  )?.[1] ?? "";

describe("JOURNEY-STUDIO step 7, path B: the refusal is the takeover's notice", () => {
  it("sets Can't fork here, why and Edit Support at step 2 in the notice box, as an alert", () => {
    const openStep = vi.fn();
    act(() =>
      root.render(
        <ForkPreview
          preview={{
            state: "refused",
            refusal: {
              text: "Can't fork here: the run ended at this step, so nothing runs after it.",
              before: { step: 2, nodeId: "support" },
            },
          }}
          acknowledged={false}
          acknowledge={() => undefined}
          moveTo={() => undefined}
          nameOf={(id) => (id === "support" ? "Support" : id)}
          openStep={openStep}
        />,
      ),
    );
    const refusal = host.querySelector<HTMLElement>('[data-testid="fork-refusal"]');
    expect(refusal).not.toBeNull();
    expect(refusal!.getAttribute("role")).toBe("alert");
    expect(refusal!.classList.contains("fork-notice"), "the notice box, not plain body text").toBe(
      true,
    );
    const link = refusal!.querySelector<HTMLButtonElement>('[data-testid="fork-step-before"]');
    expect(link?.textContent).toBe("Edit Support at step 2");
    act(() => {
      link!.click();
    });
    expect(openStep).toHaveBeenCalledWith(2, "support");
  });

  it("the notice box is set apart: a border, a tint and room inside, and wraps at 390", () => {
    const box = rule(css("src/fork/fork.css"), ".fork-notice");
    expect(box, "a .fork-notice rule").not.toBe("");
    expect(box).toMatch(/border: 1px solid var\(--warning-line, var\(--warning\)\)/);
    expect(box).toMatch(/background: var\(--warning-soft\)/);
    expect(box).toMatch(/padding: \d+px \d+px/);
    expect(box).toMatch(/border-radius: var\(--radius\)/);
    expect(box).toMatch(/overflow-wrap: anywhere/);
  });
});
