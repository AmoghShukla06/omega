import {
  ComputerUseController,
  DockerDesktop,
  createComputerUseTools,
  type ComputerViewerEndpoint,
} from "@omega/computer-use-provider";
import type { ToolDefinition } from "@omega/core";

/** The live computer-use posture exposed by `/status` and TUI self-awareness. */
export interface ChatComputerUseStatus {
  readonly enabled: true;
  readonly desktop: "DockerDesktop";
  readonly image: string;
  readonly running: boolean;
  readonly takeover: "agent" | "person";
  readonly toolCount: number;
}

export interface ChatComputerUseRuntime {
  readonly tools: readonly ToolDefinition[];
  readonly status: () => ChatComputerUseStatus;
  readonly takeOver: (reason?: string) => Promise<ComputerViewerEndpoint | undefined>;
  readonly handBack: (note?: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

/**
 * Build the opt-in desktop integration without starting Docker. The first computer tool call, or
 * `/computer take-over`, starts the desktop. The CLI's normal approval gate owns the prompt, so the
 * provider policy only supplies the fail-safe controller and never creates a second prompt.
 */
export function createChatComputerUseRuntime(): ChatComputerUseRuntime {
  const desktop = new DockerDesktop();
  const controller = new ComputerUseController({
    desktop,
    policy: { approvalThreshold: "never" },
  });
  const tools = createComputerUseTools(controller);
  return {
    tools,
    status: () => ({
      enabled: true,
      desktop: "DockerDesktop",
      image: desktop.image,
      running: desktop.isRunning(),
      takeover: controller.takeoverActive ? "person" : "agent",
      toolCount: tools.length,
    }),
    takeOver: async (reason) => (await controller.startTakeover(reason)).viewer,
    handBack: (note) => controller.endTakeover(note),
    close: () => controller.stop(),
  };
}
