import { describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import {
  chatHeadlessContractVerifierOption,
  isChatContractVerifierExplicitlyOff,
  resolveChatContractVerifierSetting,
} from "./headless-contract-verifier.js";
import { OFFLINE_ECHO_PROVIDER_ID } from "./omega-runtime.js";
import { resolveVerifyTreeMode } from "./verify-tree.js";

describe("opt-in deep verify mode inside omega chat", () => {
  const realProvider: ModelProvider = {
    id: "gateway",
    supports: ["text"],
    async generate() {
      return { content: "ok" };
    },
  };
  const echoProvider: ModelProvider = {
    id: OFFLINE_ECHO_PROVIDER_ID,
    supports: ["text"],
    async generate() {
      return { content: "ok" };
    },
  };

  it("activates executable contract verification with bounded repair cycles only when verifyMode=deep", () => {
    expect(resolveVerifyTreeMode({ env: { OMEGA_DEEP_VERIFY: "1" } as NodeJS.ProcessEnv })).toBe(
      "deep",
    );
    expect(resolveVerifyTreeMode({ config: { verifyMode: "deep" } })).toBe("deep");
    expect(
      resolveVerifyTreeMode({
        args: ["--verify-tree", "fast"],
        env: { OMEGA_DEEP_VERIFY: "1" } as NodeJS.ProcessEnv,
      }),
    ).toBe("fast");

    const fastOpt = chatHeadlessContractVerifierOption({
      oneShot: true,
      setting: "off",
      verifyMode: "fast",
      provider: realProvider,
      workspaceRoot: "/tmp",
    });
    expect(fastOpt.contractVerifier).toBeUndefined();

    const deepOpt = chatHeadlessContractVerifierOption({
      oneShot: true,
      setting: resolveChatContractVerifierSetting([], {} as NodeJS.ProcessEnv),
      explicitlyOff: isChatContractVerifierExplicitlyOff([], {} as NodeJS.ProcessEnv),
      verifyMode: "deep",
      provider: realProvider,
      workspaceRoot: "/tmp",
    });
    expect(deepOpt.contractVerifier).toEqual(
      expect.objectContaining({
        allowShellProbes: true,
        maxRepairCycles: 2,
        maxTurns: 8,
        timeoutMs: 240_000,
      }),
    );
  });

  it("respects explicit --contract-verifier off even under deep verify mode and keeps echo provider guarded", () => {
    expect(
      isChatContractVerifierExplicitlyOff(["--contract-verifier", "off"], {} as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      isChatContractVerifierExplicitlyOff([], {
        OMEGA_CONTRACT_VERIFIER: "off",
      } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      chatHeadlessContractVerifierOption({
        oneShot: true,
        setting: "off",
        explicitlyOff: true,
        verifyMode: "deep",
        provider: realProvider,
        workspaceRoot: "/tmp",
      }).contractVerifier,
    ).toBeUndefined();
    expect(
      chatHeadlessContractVerifierOption({
        oneShot: true,
        setting: "off",
        verifyMode: "deep",
        provider: echoProvider,
        workspaceRoot: "/tmp",
      }).contractVerifier,
    ).toBeUndefined();
    expect(
      isChatContractVerifierExplicitlyOff(["--contract-verifier", "on"], {
        OMEGA_CONTRACT_VERIFIER: "off",
      } as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      isChatContractVerifierExplicitlyOff(["--contract-verifier=on"], {
        OMEGA_CONTRACT_VERIFIER: "off",
      } as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      chatHeadlessContractVerifierOption({
        oneShot: true,
        setting: "off",
        verifyGateSetting: "off",
        verifyMode: "deep",
        provider: realProvider,
        workspaceRoot: "/tmp",
      }).contractVerifier,
    ).toBeUndefined();
  });
});
