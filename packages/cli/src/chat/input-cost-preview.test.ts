import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { describe, expect, it } from "vitest";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import {
  estimateInputCost,
  estimateInputTokens,
  previewInputCost,
} from "./input-cost-preview.js";
import { formatInputCostPreview } from "./input-cost-text.js";

describe("input cost preview", () => {
  it("uses a stable conservative four-characters-per-token estimate", () => {
    expect(estimateInputTokens(0)).toBe(0);
    expect(estimateInputTokens(1)).toBe(1);
    expect(estimateInputTokens(8)).toBe(2);
    expect(estimateInputCost(8, { inputPerMillionUsd: 2, outputPerMillionUsd: 4 })).toEqual({
      chars: 8,
      tokens: 2,
      costUsd: 0.000004,
    });
    expect(
      formatInputCostPreview({
        chars: 8,
        tokens: 2,
        priceUnknownReason: "price unknown for this model",
      }),
    ).toContain("~2 tokens");
  });

  it("previews both /load content and @file context without reading a model", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-input-preview-"));
    try {
      await writeFile(path.join(root, "prompt.txt"), "12345678", "utf8");
      const sandbox = new LocalSandbox(chatSandboxPolicy(root));
      const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 1 };
      await expect(previewInputCost("/load prompt.txt", sandbox, price)).resolves.toEqual({
        chars: 8,
        tokens: 2,
        costUsd: 0.000002,
      });
      await expect(previewInputCost("summarize @prompt.txt", sandbox, price)).resolves.toEqual({
        chars: expect.any(Number),
        tokens: expect.any(Number),
        costUsd: expect.any(Number),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
