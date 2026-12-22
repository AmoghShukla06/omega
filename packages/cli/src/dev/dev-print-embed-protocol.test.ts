// CREDSTORE delta-5 (site claims gate credstore-1101, activation-007-delta5, unit 14e71bdb090df8d27d): omega dev's
// start listing says what Omega does to frame Studio. The embed protocol hands a framed page its key over postMessage
// (studio-protocol embed.ts; studio-ui connection/embed.ts). It makes no claim about a third-party host's behaviour.
import type { StudioServerHandle } from "@omega/studio";
import { expect, it } from "vitest";
import { printStudioDevStart } from "./dev-print.js";

const server = (embedOrigins: readonly string[]) => ({
  url: "http://127.0.0.1:4100", pageUrl: `http://127.0.0.1:4100/#t=${"k".repeat(43)}`, token: "k".repeat(43), allowedOrigins: [], embedOrigins,
  project: { entries: [] }, retention: { deletedRunIds: [] }, recoveredRunIds: []
}) as unknown as StudioServerHandle;

it("names what the embed protocol does when pages may frame Studio", () => {
  const lines: string[] = [];
  printStudioDevStart(server(["https://app.embed.test"]), "/p/.omega/studio/studio.sqlite", (line) => lines.push(line), undefined, undefined, {});
  expect(lines).toContain("  Pages on https://app.embed.test may frame Studio; the embed protocol hands a framed page its key over postMessage");
  expect(lines.join("\n")).not.toContain("Future AGI hands the framed page its key");
});
