import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memoryMultimodalCommand } from "./memory-multimodal.js";

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde
]);

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function captureIo() {
  let out = "";
  return {
    io: { stdout: { write(chunk: string) { out += chunk; } } },
    read: () => out
  };
}

describe("memory-multimodal standalone CLI command", () => {
  it("inspects, ingests, recalls with visual hydration, and cryptographically erases a PNG end-to-end", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-cli-mm-"));
    tempDirs.push(dir);
    const pngPath = path.join(dir, "card.png");
    const storePath = path.join(dir, "memory.json");
    const vaultDir = path.join(dir, "vault");
    writeFileSync(pngPath, PNG_BYTES);

    // 1. inspect
    const c1 = captureIo();
    expect(await memoryMultimodalCommand(["inspect", pngPath, "--json"], c1.io)).toBe(0);
    const inspected = JSON.parse(c1.read()) as { detected: { format: string; mediaType: string } };
    expect(inspected.detected.format).toBe("png");
    expect(inspected.detected.mediaType).toBe("image/png");

    // 2. ingest with injected multimodal adapter bundle
    const c2 = captureIo();
    const exitIngest = await memoryMultimodalCommand(
      ["ingest", pngPath, "--scope", "workspace", "--org", "org-cli", "--workspace", "ws-cli", "--store", storePath, "--vault", vaultDir, "--json"],
      c2.io,
      {
        adapters: {
          visionExtractor: {
            id: "cli-test-vision",
            async extractImage() {
              return {
                extractedText: "Omega Pro Subscription 29 USD monthly",
                visualDescription: "Clean dark-mode subscribe card"
              };
            }
          },
          audioTranscriber: { id: "noop", async transcribeAudio() { return { segments: [] }; } },
          videoAnalyzer: { id: "noop", async analyzeVideo() { return { scenes: [] }; } }
        }
      }
    );
    expect(exitIngest).toBe(0);
    const ingestReceipt = JSON.parse(c2.read()) as { recordIds: string[]; artifactRef: string };
    expect(ingestReceipt.recordIds).toHaveLength(1);
    expect(ingestReceipt.artifactRef).toMatch(/^mmv1:/);

    // 3. recall with multimodal visual hydration
    const c3 = captureIo();
    expect(
      await memoryMultimodalCommand(
        ["recall", "Omega Pro Subscription", "--scope", "workspace", "--org", "org-cli", "--workspace", "ws-cli", "--hydrate", "--multimodal", "--store", storePath, "--vault", vaultDir, "--json"],
        c3.io
      )
    ).toBe(0);
    const recalled = JSON.parse(c3.read()) as { hits: Array<{ citation: string }>; hydrated: { hydratedVisualCount: number } };
    expect(recalled.hits).toHaveLength(1);
    expect(recalled.hydrated.hydratedVisualCount).toBe(1);

    // An erase that has to leave an artifact's files says so and does not succeed (on a copy: the steps below use the original).
    const copy = mkdtempSync(path.join(tmpdir(), "omega-cli-mm-copy-"));
    tempDirs.push(copy);
    cpSync(dir, copy, { recursive: true });
    const metaPath = path.join(copy, readdirSync(copy, { recursive: true }).map(String).find((file) => file.endsWith(".meta.json"))!);
    writeFileSync(metaPath, JSON.stringify({ ...(JSON.parse(readFileSync(metaPath, "utf8")) as object), tenantKey: "another tenant" }));
    const partial = captureIo();
    const exitPartial = await memoryMultimodalCommand(
      ["erase", ...ingestReceipt.recordIds, "--scope", "workspace", "--org", "org-cli", "--workspace", "ws-cli", "--store", path.join(copy, "memory.json"), "--vault", path.join(copy, "vault")],
      partial.io
    );
    expect(partial.read()).toContain(`NOT erased (its metadata names another tenant or cannot be read): ${ingestReceipt.artifactRef}`);
    expect(partial.read()).toContain("(verified=false)");
    expect(exitPartial).toBe(1);

    // 4. cryptographic erase cascades to vault blob
    const c4 = captureIo();
    expect(
      await memoryMultimodalCommand(
        ["erase", ...ingestReceipt.recordIds, "--scope", "workspace", "--org", "org-cli", "--workspace", "ws-cli", "--store", storePath, "--vault", vaultDir, "--json"],
        c4.io
      )
    ).toBe(0);
    const eraseReceipt = JSON.parse(c4.read()) as { allVerified: boolean; vaultErasure: { erasedArtifactRefs: string[] } };
    expect(eraseReceipt.allVerified).toBe(true);
    expect(eraseReceipt.vaultErasure.erasedArtifactRefs).toEqual([ingestReceipt.artifactRef]);
  });
});
