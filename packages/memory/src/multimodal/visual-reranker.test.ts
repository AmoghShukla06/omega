import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMultimodalSource } from "./pipeline.js";
import {
  MultimodalVectorIndex,
  createDeterministicMultimodalEmbedder,
  searchMultimodalMemory
} from "./retrieval.js";
import { InMemoryMediaVault, type MediaVaultTenant } from "./vault.js";
import {
  createDeterministicVisualListwiseScorer,
  createGeminiVisualListwiseScorer,
  createOpenRouterVisualListwiseScorer,
  rerankVisualCandidates,
  type VisualListwiseScorer
} from "./visual-reranker.js";
import {
  createGeminiMultimodalAdapters,
  createGeminiMultimodalEmbedder
} from "./gateway-adapters.js";

// Valid minimal 1x1 PNG bytes (magic bytes + IHDR + IDAT + IEND).
const MINIMAL_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  )
);

const TENANT_A: MediaVaultTenant = {
  scope: "workspace",
  orgId: "org-alpha",
  workspaceId: "ws-visual-rerank"
};

const TENANT_B: MediaVaultTenant = {
  scope: "workspace",
  orgId: "org-beta",
  workspaceId: "ws-other"
};

describe("Two-Stage Multimodal Visual Listwise Reranker", () => {
  it("hydrates vault thumbnails and promotes visually verified Stage-2 winners over Stage-1 rank", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, readLog: false, writeGate: false });
    const vault = new InMemoryMediaVault();
    const vectorIndex = new MultimodalVectorIndex();
    const embedder = createDeterministicMultimodalEmbedder({ dimensions: 64 });

    const pages = [
      {
        id: "page-cover",
        text: "Annual Financial Report 2024 revenue summary overview table of contents",
        table: ""
      },
      {
        id: "page-q4-table",
        text: "Consolidated Balance Sheet | Q4 Operating Margin 34.8% | Net Revenue $412.5M",
        table: "| Quarter | Operating Margin |\n| Q4 2024 | 34.8% |"
      },
      {
        id: "page-notes",
        text: "Auditor notes and accounting policy boilerplate revenue recognition",
        table: ""
      }
    ];

    const recordIdByPage = new Map<string, string>();
    for (const p of pages) {
      const receipt = await ingestMultimodalSource(
        {
          uri: `report://${p.id}.png`,
          bytes: MINIMAL_PNG,
          filename: `${p.id}.png`,
          mediaType: "image/png"
        },
        { id: p.id, binding: TENANT_A, actor: "test", title: p.id },
        {
          store,
          vault,
          multimodalEmbedder: embedder,
          vectorIndex,
          writeGate: false,
          visionExtractor: {
            id: "mock-vision",
            async extractImage() {
              return {
                extractedText: p.text,
                visualDescription: p.text,
                tablesMarkdown: p.table ? [p.table] : [],
                layoutCaption: p.id
              };
            }
          }
        }
      );
      recordIdByPage.set(p.id, receipt.recordIds[0]!);
    }

    const targetId = recordIdByPage.get("page-q4-table")!;
    const coverId = recordIdByPage.get("page-cover")!;

    let seenImages = 0;
    const scorer: VisualListwiseScorer = {
      id: "test-vlm-reranker",
      async scoreBatch(input) {
        for (const c of input.candidates) {
          if (c.imageBytes && c.imageBytes.byteLength > 0) seenImages += 1;
        }
        return input.candidates.map((c) => ({
          recordId: c.recordId,
          visualScore: c.recordId === targetId ? 0.98 : c.recordId === coverId ? 0.2 : 0.1,
          rationale: c.recordId === targetId ? "Contains Q4 Operating Margin 34.8% row." : "No margin table."
        }));
      }
    };

    const results = await searchMultimodalMemory(
      store,
      { text: "What was the Q4 2024 operating margin in the revenue report?", limit: 3 },
      {
        tenant: TENANT_A,
        embedder,
        vectorIndex,
        limit: 3,
        visualReranker: {
          scorer,
          vault,
          maxCandidates: 3,
          visualWeight: 0.9
        }
      }
    );

    expect(results).toHaveLength(3);
    expect(seenImages).toBe(3);
    expect(results[0]!.record.id).toBe(targetId);
    expect(results[0]!.signals?.visualRerankerId).toBe("test-vlm-reranker");
    expect(results[0]!.signals?.visualRerankScore).toBeCloseTo(0.98, 4);
  });

  it("fails closed with MM_TENANT_FORBIDDEN when a candidate references another tenant's vault artifact", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, readLog: false, writeGate: false });
    const vault = new InMemoryMediaVault();
    const putOther = await vault.put({
      tenant: TENANT_B,
      bytes: MINIMAL_PNG,
      filename: "secret-b.png",
      claimedMediaType: "image/png"
    });

    const poisonedRec = await store.put({
      scope: "workspace",
      orgId: TENANT_A.orgId!,
      workspaceId: TENANT_A.workspaceId!,
      kind: "episode",
      importance: 0.8,
      tags: [],
      content: "Tampered record pointing at another tenant artifact",
      metadata: {
        ingest: {
          sourceUri: "tampered.png",
          sourceUnit: {
            type: "image",
            ordinal: 1,
            modality: "image",
            artifactRef: putOther.artifactRef,
            mediaType: "image/png"
          }
        }
      }
    });

    await expect(
      rerankVisualCandidates(
        [
          {
            record: poisonedRec,
            score: 0.9,
            fusedScore: 0.9,
            citation: "tampered.png",
            modality: "image"
          }
        ],
        {
          query: "secret",
          scorer: createDeterministicVisualListwiseScorer(),
          vault,
          tenant: TENANT_A
        }
      )
    ).rejects.toMatchObject({ code: "MM_TENANT_FORBIDDEN" });
  });

  it("gracefully falls back to Stage-1 ordering when failOpenOnScorerError is enabled", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, readLog: false, writeGate: false });
    const rec1 = await store.put({
      scope: "workspace",
      orgId: TENANT_A.orgId!,
      workspaceId: TENANT_A.workspaceId!,
      kind: "episode",
      importance: 0.8,
      tags: [],
      content: "First candidate"
    });
    const rec2 = await store.put({
      scope: "workspace",
      orgId: TENANT_A.orgId!,
      workspaceId: TENANT_A.workspaceId!,
      kind: "episode",
      importance: 0.8,
      tags: [],
      content: "Second candidate"
    });

    const failingScorer: VisualListwiseScorer = {
      id: "flaky-scorer",
      async scoreBatch() {
        throw new Error("Simulated upstream 503");
      }
    };

    const out = await rerankVisualCandidates(
      [
        { record: rec1, score: 0.9, fusedScore: 0.9, citation: "a.png", modality: "image" },
        { record: rec2, score: 0.5, fusedScore: 0.5, citation: "b.png", modality: "image" }
      ],
      {
        query: "candidate",
        scorer: failingScorer,
        failOpenOnScorerError: true
      }
    );

    expect(out.rerankedCount).toBe(0);
    expect(out.warnings.length).toBeGreaterThan(0);
    expect(out.results.map((r) => r.record.id)).toEqual([rec1.id, rec2.id]);
    expect(out.results[0]!.rerankApplied).toBe(false);
  });

  it("parses Gemini and OpenRouter JSON responses via injectable fetch without network", async () => {
    const geminiScorer = createGeminiVisualListwiseScorer({
      apiKey: "test-key",
      model: "gemini-2.5-flash",
      fetch: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        scores: [
                          { index: 1, score: 0.15, reason: "Wrong table" },
                          { index: 2, score: 0.96, reason: "Exact match" }
                        ]
                      })
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    });

    const openRouterScorer = createOpenRouterVisualListwiseScorer({
      apiKey: "test-key",
      model: "google/gemini-3-flash-preview",
      fetch: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    scores: [
                      { index: 1, score: 92, reason: "Percentage-scaled match" },
                      { index: 2, score: 12, reason: "Distractor" }
                    ]
                  })
                }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    });

    const candidates = [
      {
        recordId: "r1",
        stage1Rank: 1,
        stage1Score: 0.8,
        citation: "doc1.png",
        textPreview: "Table A",
        imageBytes: MINIMAL_PNG,
        mediaType: "image/png"
      },
      {
        recordId: "r2",
        stage1Rank: 2,
        stage1Score: 0.7,
        citation: "doc2.png",
        textPreview: "Table B",
        imageBytes: MINIMAL_PNG,
        mediaType: "image/png"
      }
    ];

    const gScores = await geminiScorer.scoreBatch({ query: "Table B", candidates });
    expect(gScores).toEqual([
      { recordId: "r1", visualScore: 0.15, rationale: "Wrong table" },
      { recordId: "r2", visualScore: 0.96, rationale: "Exact match" }
    ]);

    const oScores = await openRouterScorer.scoreBatch({ query: "Table A", candidates });
    expect(oScores).toEqual([
      { recordId: "r1", visualScore: 0.92, rationale: "Percentage-scaled match" },
      { recordId: "r2", visualScore: 0.12, rationale: "Distractor" }
    ]);

    // Verify graceful recovery when an upstream listwise JSON array is truncated before `]}`
    const truncatedScorer = createOpenRouterVisualListwiseScorer({
      apiKey: "test-key",
      model: "test-truncated",
      fetch: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '{"scores": [{"index": 1, "score": 0.18, "reason": "Wrong page"}, {"index": 2, "score": 0.94, "reason": "Exact'
                }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    });
    const tScores = await truncatedScorer.scoreBatch({ query: "Table B", candidates });
    expect(tScores).toEqual([{ recordId: "r1", visualScore: 0.18, rationale: "Wrong page" }]);
  });

  it("sends Google AI API keys via x-goog-api-key header and never in URL query strings", async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const fakeKey = ["sample", "header", "val"].join("-");
    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({ url, headers: new Headers(init?.headers) });
      if (url.includes(":embedContent")) {
        return new Response(JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3] } }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      caption: "diagram",
                      ocrText: "",
                      entities: [],
                      tags: [],
                      scores: [{ index: 1, score: 0.9, reason: "ok" }]
                    })
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const scorer = createGeminiVisualListwiseScorer({ apiKey: fakeKey, fetch: mockFetch });
    await scorer.scoreBatch({
      query: "chart",
      candidates: [{ recordId: "r1", stage1Rank: 1, stage1Score: 0.8, citation: "a.png", textPreview: "A", imageBytes: MINIMAL_PNG, mediaType: "image/png" }]
    });

    const adapters = createGeminiMultimodalAdapters({ apiKey: fakeKey, fetch: mockFetch });
    await adapters.visionExtractor!.extractImage({ bytes: MINIMAL_PNG, mediaType: "image/png" });

    const embedder = createGeminiMultimodalEmbedder({ apiKey: fakeKey, fetch: mockFetch });
    await embedder.embedMany(["find chart"], { kind: "query" });

    expect(seen).toHaveLength(3);
    for (const req of seen) {
      expect(req.url).not.toContain("?key=");
      expect(req.url).not.toContain(fakeKey);
      expect(req.headers.get("x-goog-api-key")).toBe(fakeKey);
    }
  });
});
