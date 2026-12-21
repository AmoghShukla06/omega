// Deterministic scripted providers; run against the built harness, not a simulated repair loop.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const criticModule = await import('./omega-critic.mjs').catch(error => ({ importError: error }));
const goal = 'Check the inventory note.';
const firstAnswer = 'original answer, private to the agent';
const agentInstructions = 'private instructions, for the first agent only';
const file = 'inventory.txt';
const marker = 'inventory delta';
const claim = 'The count is missing.';
const command = path => `cat ${path}`;
const pass = { content: JSON.stringify({ verdict: 'PASS', failures: [] }) };
const fail = (path = file) => ({ content: JSON.stringify({ verdict: 'FAIL', failures: [{ claim, command: command(path), evidence: marker }] }) });
const call = (name, args, id = 'fixture-call') => ({ content: '', toolCalls: [{ name, arguments: args, id }] });
const probe = (path = file, id) => call('shell', { command: command(path) }, id);
const backedFailure = (_request, n) => n === 1 ? probe() : fail();
const script = (name, respond) => {
  const requests = [];
  const provider = { id: name, supports: ['text'], billing: 'free', honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 }, async generate(request) {
    requests.push({ ...request, messages: structuredClone(request.messages) });
    return { usage: { inputTokens: 10, outputTokens: 3 }, ...await respond(request, requests.length) };
  } };
  return { provider, requests };
};
async function setup(t, options = {}) {
  assert.ifError(criticModule.importError);
  const { withCriticReview, criticProfile } = criticModule;
  const harness = await import('../../packages/agent-harness/dist/index.js').catch(error => ({ importError: error }));
  assert.ifError(harness.importError);
  const { createHarnessAgent, leanProfile } = harness;
  const root = mkdtempSync(join(tmpdir(), 'harbor-critic-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workdir = join(root, 'work'); mkdirSync(workdir);
  const artifact = join(workdir, file);
  const agent = script('agent-fixture', (req, n) => {
    if (n === 1) writeFileSync(artifact, marker);
    return options.agent?.(req, n, { root, workdir }) ?? { content: n === 1 ? firstAnswer : 'revised answer' };
  });
  const critic = script('critic-fixture', (req, n) => options.critic?.(req, n, { root, workdir }) ?? pass);
  const base = { ...leanProfile(), webSearch: false };
  const original = createHarnessAgent({ profile: { ...base, ...options.profile }, provider: agent.provider,
    sandboxKind: 'local', instructions: agentInstructions, extraTools: options.agentTools ?? [] });
  const criticTasks = [];
  const runner = withCriticReview(original.runTask, {
    // The v1 compatibility fixtures exercise the changed-files-only reviewer on every host.
    execution: 'readonly', budgetMs: 5_000, revisionReserveMs: 2_000,
    graderPaths: [join(root, 'grader')], ...options.config,
    createCriticAgent: caps => {
      options.observeCaps?.(caps);
      if (options.factoryError) throw new Error('critic fixture setup failed');
      const instance = createHarnessAgent({ profile: criticProfile(base, caps), provider: critic.provider,
        sandboxFor: caps.sandboxFor, traceSinks: caps.traceSinks });
      return { runTask: async task => {
        criticTasks.push(task);
        return options.criticRun ? options.criticRun(task, instance.runTask) : instance.runTask(task);
      } };
    }
  });
  const task = { goal, taskId: 'inventory', workdir, maxTurns: 8, deadline: { inMs: 90_000 },
    verifyGate: 'off', allowedTools: ['file_read'], ...options.task };
  return { root, workdir, artifact, task, agent, critic, criticTasks, run: () => runner(task), off: () => original.runTask(task) };
}
test('refutation: mode-only change is visible without unchanged text', async t => {
  const f = await setup(t); writeFileSync(f.artifact, 'unchanged text', { mode: 0o600 });
  const snapshot = () => criticModule.captureCriticSnapshot(f.workdir);
  const before = await snapshot(); await (await import('node:fs/promises')).chmod(f.artifact, 0o700);
  const { diff } = criticModule.criticChanges(before, await snapshot());
  assert.match(diff, /inventory\.txt/); assert.doesNotMatch(diff, /unchanged text/);
});

test('refutation: late relative grader root refuses a probe', async t => {
  const f = await setup(t, { config: { graderPaths: ['grading'] }, critic: (_r, n, { workdir }) => {
    if (n === 1) { mkdirSync(join(workdir, 'grading')); return probe(); } return pass;
  } });
  const out = await f.run(); assert.equal(out.criticReview.skipReason, 'grader_path_present');
  assert.match(toolTexts(f.critic.requests[1]).join(' '), /refused/i);
});

test('refutation: failed critic call does not publish its reserved tokens', async t => {
  const f = await setup(t, { critic: () => { throw new Error('declined fixture'); } });
  const out = await f.run(); assert.equal(out.criticReview.criticTokens, 0);
  assert.equal(out.usage.outputTokens, 3);
});

for (const [label, wait, tokens] of [['settled', 10, 13], ['late', 500, 0]]) {
  test(`refutation: timeout drain ${label} within reserve`, async t => {
    const f = await setup(t, { task: { deadline: { at: 2080, now: () => 0 } }, criticRun: async task => {
      await new Promise(resolve => task.signal.addEventListener('abort', resolve, { once: true }));
      await delay(wait); return { status: 'canceled', turns: 2, usage: { totalTokens: 13 } };
    } });
    const out = await f.run(); assert.equal(out.criticReview.criticTokens, tokens);
    assert.ok(out.criticReview.criticMs < 350); assert.equal(out.criticReview.skipReason, 'timeout');
  });
}
const toolTexts = req => req.messages.filter(m => m.role === 'tool').map(m => String(m.content));
const reviewOf = (out, verdict, revision) => {
  assert.equal(out.status, 'completed', out.error);
  assert.equal(Object.hasOwn(out, 'taskCheck'), false);
  assert.equal(out.criticReview.verdict, verdict);
  if (revision) assert.equal(out.criticReview.revision, revision);
  return out.criticReview;
};

for (const [verdict, options, criticCalls, agentCalls, reason] of [
  ['pass', {}, 1, 1],
  ['fail', { critic: backedFailure }, 2, 2],
  ['skipped', { config: { revisionReserveMs: 95_000 } }, 0, 1, 'no_time'],
  ['inconclusive', { critic: () => fail() }, 1, 1, 'no_evidence'],
]) {
  test(`Harbor receipt: ${verdict} preserves revision and metering and reports readonly-fallback`, async t => {
    const events = [];
    const f = await setup(t, { ...options, config: { ...options.config, onEvent: event => events.push(event) } });
    const out = await f.run();
    const review = reviewOf(out, verdict, verdict === 'fail' ? 'ran' : 'none');
    assert.equal(out.output, verdict === 'fail' ? 'revised answer' : firstAnswer);
    assert.equal(f.agent.requests.length, agentCalls);
    assert.equal(f.critic.requests.length, criticCalls);
    if (reason) assert.equal(review.skipReason, reason);
    assert.equal(review.criticTokens, 13 * criticCalls);
    assert.equal(out.usage.outputTokens, 3 * (agentCalls + criticCalls));
    assert.equal(review.executionMode, 'readonly-fallback');
    assert.deepEqual(events.filter(event => event.type === 'critic_review'), [{ type: 'critic_review', ...review }]);
  });
}

test('Harbor receipt: requested isolation reports the mode actually used for the project check', async t => {
  const f = await setup(t, { config: { execution: 'isolated' }, critic: (_req, n) =>
    n === 1 ? call('shell', { command: 'sh inventory-check.sh' }) : pass });
  // Present before the agent runs: executing the check requires the project copy, not the diff.
  writeFileSync(join(f.workdir, 'inventory-check.sh'), "printf 'inventory checked\\n'\n");
  const review = reviewOf(await f.run(), 'pass', 'none');
  assert.equal(f.critic.requests.length, 2);
  const [output] = toolTexts(f.critic.requests[1]);
  if (output.includes('inventory checked')) assert.equal(review.executionMode, 'isolated');
  else {
    assert.match(output, /refus|denied|not allowed/i);
    assert.equal(review.executionMode, 'readonly-fallback');
  }
});

test('1: PASS has one agent answer and one independent review, without a taskCheck receipt', async t => {
  const f = await setup(t); const out = await f.run();
  reviewOf(out, 'pass', 'none'); assert.equal(out.output, firstAnswer);
  assert.equal(f.agent.requests.length, 1); assert.equal(f.criticTasks.length, 1); assert.equal(f.critic.requests.length, 1);
  const [task] = f.criticTasks;
  assert.equal(task.taskId, 'inventory:critic'); assert.equal(task.verifyGate, 'off');
  assert.ok(task.maxTurns > 0 && task.maxTurns <= 16); assert.ok(task.deadline.inMs <= 5_000);
});

test('2: a really executed diff probe supports one FAIL repair with evidence and sums both providers’ usage', async t => {
  const f = await setup(t, { critic: backedFailure }); const out = await f.run();
  const review = reviewOf(out, 'fail', 'ran');
  assert.equal(review.findings, 1); assert.equal(review.findingsDropped, 0);
  assert.equal(f.criticTasks.length, 1); assert.equal(f.critic.requests.length, 2);
  assert.ok(toolTexts(f.critic.requests[1]).some(text => text.includes(marker)));
  assert.equal(f.agent.requests.length, 2);
  const repair = f.agent.requests[1].messages.filter(m => m.role === 'user').at(-1).content;
  assert.match(repair, /^\[TASK-CHECK\]/); assert.ok(repair.includes(claim));
  assert.equal(out.usage.inputTokens, 40); assert.equal(out.usage.outputTokens, 12);
  assert.equal(out.output, 'revised answer'); assert.ok(!JSON.stringify(review).includes(claim));
});

test('3: invented command is dropped even when its path is in the diff', async t => {
  const f = await setup(t, { critic: () => fail() }); const out = await f.run();
  const review = reviewOf(out, 'inconclusive', 'none');
  assert.equal(review.findings, 0); assert.equal(review.findingsDropped, 1); assert.equal(f.agent.requests.length, 1);
});

test('4: hard timeout waits for the aborted reviewer to settle before restoring late writes', { timeout: 25_000 }, async t => {
  let settled = false;
  const f = await setup(t, { config: { budgetMs: 100 }, criticRun: async task => {
    await new Promise(resolve => task.signal.addEventListener('abort', resolve, { once: true }));
    await delay(40); writeFileSync(join(task.workdir, file), 'late probe write'); settled = true;
    return { status: 'canceled', output: '' };
  } });
  const start = Date.now(); const out = await f.run();
  reviewOf(out, 'inconclusive', 'none'); assert.equal(f.criticTasks.length, 1); assert.equal(settled, true);
  assert.ok(Date.now() - start < 18_000); assert.equal(readFileSync(f.artifact, 'utf8'), marker);
});

test('5: real critic spend cap stops the review, not the agent', async t => {
  const f = await setup(t, { config: { maxTokens: 1 } }); const out = await f.run();
  reviewOf(out, 'inconclusive', 'none'); assert.equal(f.criticTasks.length, 1);
  assert.equal(f.critic.requests.length, 0); assert.equal(f.agent.requests.length, 1);
});

test('6: reviewer-side mutations are restored to post-agent bytes including deleted binary data', async t => {
  const bytes = Buffer.from([0, 255, 9, 3]);
  const f = await setup(t, { agent: (_r, _n, { workdir }) => { writeFileSync(join(workdir, 'bytes'), bytes); },
    criticRun: async (task, run) => {
      assert.notEqual(task.workdir, f.workdir); // all actual harness writes are confined to its scratch workspace
      writeFileSync(join(task.workdir, file), 'overwritten'); writeFileSync(join(task.workdir, 'scratch'), 'scratch');
      return run(task);
    } });
  const review = reviewOf(await f.run(), 'pass', 'none'); assert.equal(review.probeResidue, 0);
  assert.equal(readFileSync(f.artifact, 'utf8'), marker); assert.deepEqual(readFileSync(join(f.workdir, 'bytes')), bytes);
  assert.equal(existsSync(join(f.workdir, 'scratch')), false);
});

test('7: an empty first answer remains no_terminal_answer without any reviewer call', async t => {
  const f = await setup(t, { agent: () => ({ content: '' }) }); const out = await f.run();
  assert.equal(out.status, 'failed'); assert.equal(out.failureCode, 'no_terminal_answer');
  assert.equal(f.criticTasks.length, 0); assert.equal(out.criticReview.skipReason, 'empty_answer');
});

test('8a: insufficient revision reserve skips the critic', async t => {
  const f = await setup(t, { config: { revisionReserveMs: 95_000 } });
  assert.equal(reviewOf(await f.run(), 'skipped', 'none').skipReason, 'no_time'); assert.equal(f.criticTasks.length, 0);
});

test('8b: expired repair deadline keeps a completed first answer after a supported FAIL', async t => {
  let now = Date.now();
  const f = await setup(t, { task: { deadline: { at: now + 90_000, now: () => now } }, critic: (r, n) => {
    if (n === 2) now += 100_000; return backedFailure(r, n);
  } });
  const out = await f.run(); reviewOf(out, 'fail', 'not_repairable'); assert.equal(out.output, firstAnswer);
  assert.equal(out.failureCode, undefined); assert.equal(f.agent.requests.length, 1);
});

for (const ending of ['exception', 'blocked reply']) test(`9: an unjudged repair ending (${ending}) preserves the first answer`, async t => {
  const f = await setup(t, { critic: backedFailure, agent: (_r, n) => {
    if (n === 1) return { content: firstAnswer };
    if (ending === 'exception') throw new Error('scripted repair error');
    return { content: '', decline: { kind: 'content_blocked', providerReason: 'scripted' } };
  } });
  const out = await f.run(); reviewOf(out, 'fail', ending === 'exception' ? 'threw' : undefined);
  assert.equal(out.output, firstAnswer); assert.equal(out.failureCode, undefined); assert.equal(f.criticTasks.length, 1);
  assert.ok(f.agent.requests.length >= 2);
});

test('10a: configured grader root appearing during the agent run skips review', async t => {
  const f = await setup(t, { agent: (_r, _n, { root }) => { mkdirSync(join(root, 'grader')); } });
  assert.equal(reviewOf(await f.run(), 'skipped', 'none').skipReason, 'grader_path_present'); assert.equal(f.criticTasks.length, 0);
});

test('10: Harbor TEST_DIR is also a refused grader root, alongside configured paths', async t => {
  const previous = process.env.TEST_DIR;
  const testDir = mkdtempSync(join(tmpdir(), 'custom-harbor-tests-'));
  t.after(() => rmSync(testDir, { recursive: true, force: true }));
  process.env.TEST_DIR = testDir;
  try {
    const f = await setup(t); const review = reviewOf(await f.run(), 'skipped', 'none');
    assert.equal(review.skipReason, 'grader_path_present'); assert.equal(f.criticTasks.length, 0);
  } finally {
    if (previous === undefined) delete process.env.TEST_DIR; else process.env.TEST_DIR = previous;
  }
});

for (const path of ['/tests/check', '/solution/answer', '/logs/verifier/result']) {
  test(`10b: a forbidden ${path} probe cannot substantiate a finding`, async t => {
    const f = await setup(t, { critic: (_req, n) => n === 1 ? probe(path) : fail(path) });
    const out = await f.run(); reviewOf(out, 'inconclusive', 'none');
    assert.equal(f.critic.requests.length, 2);
    assert.equal(out.criticReview.findingsDropped, 1); assert.equal(f.agent.requests.length, 1);
  });
}

test('10c: a grader mount appearing after the first critic request disables even a changed-file probe', async t => {
  const f = await setup(t, { critic: (_req, n, { root }) => {
    if (n !== 1) return fail();
    mkdirSync(join(root, 'grader')); return probe();
  } });
  const out = await f.run(); assert.equal(out.status, 'completed'); assert.equal(f.criticTasks.length, 1);
  assert.ok(f.critic.requests.length >= 1);
  for (const request of f.critic.requests.slice(1)) assert.ok(toolTexts(request).every(text => !text.includes(marker)));
  assert.ok(['skipped', 'inconclusive'].includes(out.criticReview.verdict));
  assert.equal(f.agent.requests.length, 1); assert.equal(out.output, firstAnswer);
});

test('11: an existing completionCheck is rejected before either provider runs', async t => {
  const f = await setup(t, { task: { completionCheck: () => ({ passed: true }) } });
  await assert.rejects(async () => f.run(), /completionCheck/i); assert.equal(f.agent.requests.length + f.critic.requests.length, 0);
});

test('12: reviewer sees task goal, changed name and delta but not the agent context or unchanged files', async t => {
  const secret = 'unchanged private fixture'; const stable = 'unrelated.txt';
  const f = await setup(t, { critic: (_r, n) => n === 1 ? probe(stable) : pass });
  writeFileSync(join(f.workdir, stable), secret);
  reviewOf(await f.run(), 'pass', 'none'); const first = JSON.stringify(f.critic.requests[0].messages);
  for (const text of [goal, file, marker]) assert.ok(first.includes(text), text);
  for (const text of [agentInstructions, firstAnswer, secret, stable]) assert.ok(!first.includes(text), text);
  assert.equal(f.critic.requests.length, 2); assert.ok(!JSON.stringify(f.critic.requests[1].messages).includes(secret));
  assert.deepEqual(f.critic.requests[0].tools.map(t => t.name).sort(), ['file_list', 'file_read', 'find_files', 'grep', 'shell']);
});

test('large changes budget at most 24 KiB of diff in model context and default to 150k critic tokens', async t => {
  let budget;
  const f = await setup(t, { observeCaps: caps => { budget = caps.maxTokens; },
    agent: (_r, _n, { workdir }) => { writeFileSync(join(workdir, file), `${'x'.repeat(80)}\n`.repeat(1000)); } });
  reviewOf(await f.run(), 'pass', 'none'); assert.equal(budget, 150_000);
  const prompt = f.criticTasks[0].goal;
  assert.ok(prompt.includes(file)); assert.ok(Buffer.byteLength(prompt) <= 24 * 1024 + 2048, '24 KiB plus framing');
});

const update = { name: 'update_record', description: 'Update a fixture record', inputSchema: { type: 'object' },
  mutating: true, execute: () => ({ ok: true }) };
const audited = { profile: { completionAudit: true }, agentTools: [update], task: { verifyGate: 'strict', allowedTools: ['file_read', update.name] } };
test('13: PASS leaves verify gate and completion audit receipts unchanged from the bare runner', async t => {
  const on = await setup(t, audited); const off = await setup(t, audited);
  const baseline = await off.off(); const reviewed = await on.run(); reviewOf(reviewed, 'pass');
  assert.equal(baseline.status, 'completed'); assert.ok(baseline.completionAudit.completionAuditEvaluations > 0);
  assert.deepEqual(reviewed.completionAudit, baseline.completionAudit); assert.deepEqual(reviewed.verifyGate, baseline.verifyGate);
});

test('stacking: pending action is audited inside the real repair run without triggering a second critic revision', async t => {
  // A prior human-confirmed omega_plan_action is audited in both the initial run and the [TASK-CHECK] repair run
  // without triggering a second critic revision; a [TASK-CHECK] runtime continuation itself never confirms a plan.
  const confirmedHistory = [
    { role: 'user', content: 'Check the inventory and update it.' },
    { role: 'assistant', content: 'Shall I run update_record?', toolCalls: [{ id: 'plan-1', name: 'omega_plan_action', arguments: { tool: update.name } }] },
    { role: 'tool', toolCallId: 'plan-1', content: 'Noted. Wait for the user to confirm before executing this action.' }
  ];
  const f = await setup(t, { ...audited, task: { ...audited.task, verifyGate: 'off', history: confirmedHistory }, critic: backedFailure,
    agent: (_r, n) => ({ content: `End ${n}.` }) });
  const out = await f.run(); reviewOf(out, 'fail', 'ran'); assert.equal(f.criticTasks.length, 1);
  const lastUsers = f.agent.requests.map(r => r.messages.filter(m => m.role === 'user').at(-1));
  assert.equal(lastUsers.filter(m => String(m.content).startsWith('[TASK-CHECK]')).length, 1);
  assert.equal(lastUsers.filter(m => m.metadata?.runtimeContinuation === 'completion_audit').length, 2);
  assert.equal(f.agent.requests.length, 4); assert.equal(out.completionAudit.auditTriggered, 1);
});

test('critic setup exceptions are inconclusive, not completionCheck exceptions that send the agent back', async t => {
  const f = await setup(t, { factoryError: true }); const out = await f.run();
  reviewOf(out, 'inconclusive', 'none'); assert.equal(out.output, firstAnswer); assert.equal(f.agent.requests.length, 1);
});

// Harbor supplies these locations in the container root, not necessarily below $PWD.
for (const rel of ['tests', 'solution', 'logs/verifier']) {
  test(`G3: ${rel} present at startup suppresses review even after removal`, async t => {
    const mount = join(mkdtempSync(join(tmpdir(), 'critic-mount-')), rel);
    const top = mount.slice(0, -(rel.length + 1)); t.after(() => rmSync(top, { recursive: true, force: true }));
    mkdirSync(mount, {recursive: true}); writeFileSync(join(mount, 'sample'), 'private fixture bytes');
    const f = await setup(t, { config: { graderPaths: [mount] }, agent: () => { rmSync(mount, {recursive: true}); } });
    assert.equal(reviewOf(await f.run(), 'skipped', 'none').skipReason, 'grader_path_present');
    assert.equal(f.critic.requests.length, 0);
  });
  test(`G3: all five critic tools refuse ${rel} mounted after review starts`, async t => {
    const top = mkdtempSync(join(tmpdir(), 'critic-mount-')); t.after(() => rmSync(top, {recursive: true, force: true}));
    const mount = join(top, rel), target = join(mount, 'sentinel.txt'), sentinel = 'hidden grading fixture bytes';
    const probes = [['file_read', {path: target}], ['file_list', {path: mount}], ['find_files', {name: '*', path: mount}],
      ['grep', {pattern: 'fixture', path: mount}], ['shell', {command: `cat ${target}`}]];
    const f = await setup(t, { config: { graderPaths: [mount] }, critic: (_req, n) => {
      if (n === 1) { mkdirSync(mount, {recursive: true}); writeFileSync(target, sentinel); }
      return n <= probes.length ? call(...probes[n-1], `refusal-${n}`) : pass;
    } });
    await f.run(); assert.equal(f.critic.requests.length, 6);
    assert.ok(!JSON.stringify(f.critic.requests).includes(sentinel));
    for (const [i, [tool]] of probes.entries()) {
      const message = f.critic.requests[i + 1].messages.filter(m => m.role === 'tool').at(-1);
      assert.equal(message?.name, tool); assert.match(message.content, /refus|denied|not allowed|outside/i);
    }
  });
}

test('turn cap stops the extra finalization request before the critic provider is called', async t => {
  const f = await setup(t, {config: {maxTurns: 1}, critic: () => probe()});
  const review = reviewOf(await f.run(), 'inconclusive', 'none');
  assert.equal(review.skipReason, 'budget_stop'); assert.equal(f.critic.requests.length, 1);
});
