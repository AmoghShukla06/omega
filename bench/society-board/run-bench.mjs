import { strict as assert } from "node:assert";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MEMBERS = 5_000;
const EVENTS_PER_MEMBER = 60;
const VIEWPORT_ROWS = 40;
const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z");

function event(sequence, member, kind, metadata = {}) {
  return {
    protocol: "omega-society-tree-event/v0",
    runId: "board-proof",
    sequence,
    timestamp: new Date(BASE_TIME + sequence).toISOString(),
    kind,
    nodeId: "team-board-proof",
    metadata: {
      memberId: `member-${member}`,
      role: member % 2 === 0 ? "builder" : "reviewer",
      ...metadata,
    },
  };
}

export function buildEvents(memberCount = MEMBERS) {
  const events = [];
  let sequence = 0;
  for (let member = 0; member < memberCount; member += 1) {
    const memberId = `member-${member}`;
    events.push(
      event(sequence++, member, "agent.task.delegated", {
        taskId: `task-${member}`,
        objective: `synthetic task ${member}`,
        placement: "local",
        tokensDelta: 4,
        usdDelta: 0.0001,
      }),
    );
    for (let delta = 0; delta < EVENTS_PER_MEMBER - 2; delta += 1) {
      events.push(
        event(sequence++, member, "agent.task.progress", {
          text: `${memberId} progress ${delta}`,
          tokensDelta: 1,
          usdDelta: 0.0001,
        }),
      );
    }
    events.push(
      event(sequence++, member, "agent.task.completed", {
        ok: member % 10 !== 0,
        summary: member % 10 === 0 ? "synthetic failure" : "synthetic completion",
        tokensDelta: 2,
        usdDelta: 0.0002,
      }),
    );
  }
  assert.equal(events.length, memberCount * EVENTS_PER_MEMBER);
  return events;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function loadBoardModel() {
  const modulePath = path.join(ROOT, "packages/studio-protocol/dist/society-board.js");
  const module = await import(pathToFileURL(modulePath).href);
  return module.SocietyBoardModel;
}

function fold(SocietyBoardModel, events) {
  const model = new SocietyBoardModel({ clock: () => BASE_TIME + events.length + 1, lineCap: 12 });
  const started = performance.now();
  for (const item of events) model.apply(item);
  const elapsedMs = performance.now() - started;
  return { model, elapsedMs };
}

async function measureApply(SocietyBoardModel, memberCount, repeats) {
  const events = buildEvents(memberCount);
  const samplesMs = [];
  let lastModel;
  for (let repeat = 0; repeat < repeats; repeat += 1) {
    const result = fold(SocietyBoardModel, events);
    samplesMs.push(result.elapsedMs);
    lastModel = result.model;
  }
  const medianMs = median(samplesMs);
  return {
    members: memberCount,
    events: events.length,
    samplesMs: samplesMs.map((sample) => Number(sample.toFixed(3))),
    medianMs: Number(medianMs.toFixed(3)),
    microsecondsPerEvent: Number(((medianMs * 1_000) / events.length).toFixed(4)),
    model: lastModel,
  };
}

async function inkRenderProof(model) {
  const { render } = await import(
    pathToFileURL(path.join(ROOT, "packages/cli/node_modules/ink-testing-library/build/index.js"))
      .href
  );
  const React = await import(
    pathToFileURL(path.join(ROOT, "packages/cli/node_modules/react/index.js")).href
  );
  const { SocietyWatchOverlay } = await import(
    pathToFileURL(path.join(ROOT, "packages/cli/dist/chat/tui/components/SocietyWatchOverlay.js"))
      .href
  );
  const { defaultTuiTheme } = await import(
    pathToFileURL(path.join(ROOT, "packages/cli/dist/chat/tui/theme.js")).href
  );
  const started = performance.now();
  const rendered = render(
    React.createElement(SocietyWatchOverlay, {
      theme: defaultTuiTheme,
      board: model,
      viewportRows: VIEWPORT_ROWS,
      onClose: () => {},
    }),
  );
  let frame = "";
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    frame = rendered.lastFrame() ?? "";
    if (frame.includes("society board")) break;
  }
  rendered.unmount();
  const rows = frame
    .split("\n")
    .filter((line) => line.includes("team-board-proof") || line.includes("synthetic task "));
  assert.ok(
    rows.length <= VIEWPORT_ROWS,
    `Ink drew ${rows.length} board rows for a ${VIEWPORT_ROWS}-row viewport`,
  );
  return {
    renderedRows: rows.length,
    frameLines: frame.split("\n").length,
    elapsedMs: Number((performance.now() - started).toFixed(3)),
  };
}

export async function runBoardProof({ includeInk = true } = {}) {
  const SocietyBoardModel = await loadBoardModel();
  // Warm up the same hot apply path before comparing the small and large replays.
  fold(SocietyBoardModel, buildEvents(100));
  const small = await measureApply(SocietyBoardModel, 500, 3);
  const large = await measureApply(SocietyBoardModel, MEMBERS, 3);
  assert.equal(large.events, 300_000);
  assert.equal(large.model.view({ rows: VIEWPORT_ROWS }).totalRows, MEMBERS);
  assert.ok(large.model.view({ rows: VIEWPORT_ROWS }).rows.length <= VIEWPORT_ROWS);
  assert.equal(large.model.view({ rows: VIEWPORT_ROWS }).totals.failed, MEMBERS / 10);
  assert.ok([...large.model.members.values()].every((member) => member.lines.length <= 12));
  assert.ok(
    large.microsecondsPerEvent <= small.microsecondsPerEvent * 5,
    `apply cost grew from ${small.microsecondsPerEvent}µs/event to ${large.microsecondsPerEvent}µs/event`,
  );

  const result = {
    synthetic: {
      members: MEMBERS,
      eventsPerMember: EVENTS_PER_MEMBER,
      totalEvents: large.events,
      failures: MEMBERS / 10,
      viewportRows: VIEWPORT_ROWS,
      apply: {
        at500: { ...small, model: undefined },
        at5000: { ...large, model: undefined },
        perEventRatio: Number((large.microsecondsPerEvent / small.microsecondsPerEvent).toFixed(3)),
      },
      maxMemberLines: Math.max(
        ...[...large.model.members.values()].map((member) => member.lines.length),
      ),
    },
  };
  if (includeInk) result.ink = await inkRenderProof(large.model);
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await runBoardProof();
  console.log(JSON.stringify(result, null, 2));
}
