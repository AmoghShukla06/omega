import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { MessageLine } from "./MessageLine.js";
import { plainTuiTheme } from "../theme.js";
import type { TuiMessage } from "../types.js";

const RECOVERY_COMMAND =
  "docker pull node@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e";

describe("G5: actionable tool rows wrap", () => {
  it("keeps a sandbox recovery command readable at 120 columns", () => {
    const message: TuiMessage = {
      id: "sandbox-recovery",
      role: "tool",
      text: "",
      tool: {
        name: "run_orchestration_script",
        state: "failed",
        detail: "sandbox_unavailable",
        output: `refused · sandbox_unavailable\norchestration scripts need an OS sandbox and none passed its probe on this host. Install bubblewrap (bwrap) and util-linux prlimit on a host that permits unprivileged user namespaces, or Docker with the pinned node image (${RECOVERY_COMMAND}). Tried: docker: no docker executable on PATH`,
      },
    };

    const view = render(<MessageLine theme={plainTuiTheme} message={message} columns={120} />);
    try {
      const frame = view.lastFrame() ?? "";
      const cardBody = frame.replace(/[╭╮╰╯│─]/gu, "").replace(/\s+/gu, " ");
      expect(cardBody).toContain(RECOVERY_COMMAND);
      expect(Math.max(...frame.split("\n").map((line) => line.length))).toBeLessThanOrEqual(120);
    } finally {
      view.unmount();
    }
  });
});
