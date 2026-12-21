// Item B on L4h (RL, with): a live record whose running server's stop could not be read reads "unknown", never "live"; a
// stop it holds still folds in as stopped with stoppedBy, and the record's own stop keeps precedence. Pure: the builders and parser.
import { expect, it } from "vitest";
import { parseStudioLocalDeployments, studioLocalDeploymentDetailOf, studioLocalDeploymentOf } from "./local-deployments.js";

const live = { name: "walk", port: 18761, current: 1, revisions: [{ revision: 1, createdAt: "2026-11-29T09:00:00.000Z", status: "live", image: "omega-deploy-walk:r1" }] };
const stopped = { ...live, stopped: { at: "2026-11-29T10:00:00.000Z", by: "omega deploy", cancelInFlight: false } };
const actor = { actor: "token", actorDisplayName: "the deployment token (Studio or the API)" };

it("UNKNOWN-STATUS: an unreadable runtime stop on a live record reads unknown, in the list item and the detail, and the parser takes it", () => {
  const item = studioLocalDeploymentOf(live as never, [], "p", undefined, true);
  expect(item.status).toBe("unknown");
  expect(Object.hasOwn(item, "stoppedBy")).toBe(false);
  expect(studioLocalDeploymentDetailOf(live as never, [], "p", undefined, true).status).toBe("unknown");
  expect(parseStudioLocalDeployments([item])[0]!.status).toBe("unknown");
});

it("UNKNOWN-PRECEDENCE: a held stop is stopped with stoppedBy; the record's own stop stays stopped; no read and a readable no-stop stay live", () => {
  expect(studioLocalDeploymentOf(live as never, [], "p", actor).status).toBe("stopped");
  expect(studioLocalDeploymentOf(stopped as never, [], "p", undefined, true).status).toBe("stopped");
  expect(studioLocalDeploymentOf(live as never, [], "p").status).toBe("live");
  expect(studioLocalDeploymentOf(live as never, [], "p", undefined, false).status).toBe("live");
});
