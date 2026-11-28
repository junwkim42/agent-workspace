import test from 'node:test';
import assert from 'node:assert/strict';
import { decideAndRun, parseMode, stepWithRetries } from '../src/draft.mjs';
import { classifyError } from '../../../../platform/jobs/lib/failover.mjs';

const policy = { primary: { writer: 'claude', reviewer: 'codex' }, freeReviewer: 'review-gemini', cooldownWaitSec: 0 };
const noSleep = async () => {};

// fake models: behaviour[agent] = 'ok' | error class | array of per-call outcomes
function fakeStep(behaviour) {
  const calls = [];
  const seen = {};
  const step = async (agent, role) => {
    calls.push(`${agent}:${role}`);
    let b = behaviour[agent] ?? 'ok';
    if (Array.isArray(b)) { seen[agent] = (seen[agent] ?? 0); b = b[Math.min(seen[agent]++, b.length - 1)]; }
    if (b === 'ok') return { ok: true, content: { title: `${role} by ${agent}` } };
    return { ok: false, cls: b, error: `${b} from ${agent}` };
  };
  return { step, calls };
}
const run = (behaviour, mode = 'auto') => {
  const f = fakeStep(behaviour);
  return decideAndRun({ policy, mode: parseMode(mode), step: f.step, sleep: noSleep }).then((r) => ({ ...r, calls: f.calls }));
};

test('path 1: claude writes, codex reviews', async () => {
  const r = await run({});
  assert.deepEqual([r.path, r.writer, r.reviewer, r.reviewed], [1, 'claude', 'codex', true]);
  assert.deepEqual(r.calls, ['claude:write', 'codex:review']);
});

test('path 2: claude blocked → codex writes, Gemini reviews', async () => {
  const r = await run({ claude: 'blocked' });
  assert.deepEqual([r.path, r.writer, r.reviewer, r.reviewed], [2, 'codex', 'review-gemini', true]);
  assert.deepEqual(r.calls, ['claude:write', 'codex:write', 'review-gemini:review']);
});

test('path 2: codex blocked as reviewer → Gemini reviews claude\'s draft', async () => {
  const r = await run({ codex: 'limit' });
  assert.deepEqual([r.path, r.writer, r.reviewer], [2, 'claude', 'review-gemini']);
});

test('path 3: a primary and Gemini both unavailable → unreviewed draft', async () => {
  const r = await run({ claude: 'blocked', 'review-gemini': 'timeout' });
  assert.deepEqual([r.status, r.path, r.writer, r.reviewer, r.reviewed], ['final', 3, 'codex', null, false]);
  assert.deepEqual(r.final, r.draft);
});

test('path 4: both primaries unavailable → wait (Gemini never writes)', async () => {
  const r = await run({ claude: 'blocked', codex: 'limit' });
  assert.deepEqual([r.status, r.path], ['waiting', 4]);
  assert.ok(!r.calls.some((c) => c.startsWith('review-gemini')));
});

test('pin:claude never switches; blocked → wait', async () => {
  const ok = await run({}, 'pin:claude');
  assert.deepEqual([ok.path, ok.writer, ok.reviewer, ok.selfReview], [1, 'claude', 'claude', true]);
  const blocked = await run({ claude: 'blocked' }, 'pin:claude');
  assert.deepEqual([blocked.status, blocked.path], ['waiting', 4]);
  assert.deepEqual(blocked.calls, ['claude:write']);
});

test('prefer:codex writes with codex, claude reviews; prefer switches when blocked', async () => {
  const r = await run({}, 'prefer:codex');
  assert.deepEqual([r.writer, r.reviewer, r.path], ['codex', 'claude', 1]);
  const s = await run({ codex: 'blocked' }, 'prefer:codex');
  assert.deepEqual([s.writer, s.reviewer, s.path], ['claude', 'review-gemini', 2]);
});

test('retries inside one model: transient and cooldown retry once, invalid gets feedback, blocked switches', async () => {
  const t = await run({ claude: ['transient', 'ok'] });
  assert.deepEqual(t.calls, ['claude:write', 'claude:write', 'codex:review']);
  const c = await run({ codex: ['cooldown', 'ok'] });
  assert.deepEqual([c.reviewer, c.path], ['codex', 1]);
  const i = await run({ claude: ['invalid', 'invalid'] });
  assert.deepEqual([i.writer, i.path], ['codex', 2]);
  const b = await run({ claude: ['blocked', 'ok'] });
  assert.deepEqual(b.calls.slice(0, 2), ['claude:write', 'codex:write']);
});

test('invalid answers are retried with the rejection reason', async () => {
  const seen = [];
  const r = await stepWithRetries(async (a, role, { feedback }) => { seen.push(feedback); return seen.length === 1 ? { ok: false, cls: 'invalid', error: 'validation failed: comment 300/280' } : { ok: true, content: {} }; }, 'claude', 'write', { sleep: noSleep });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, [null, 'validation failed: comment 300/280']);
});

test('error classification from real OpenClaw messages', () => {
  assert.equal(classifyError('Claude Code started without the OpenClaw MCP server (status failed). The CLI process was retired; retry the request'), 'transient');
  assert.equal(classifyError('No route-compatible authentication source is configured for openai. Selected model route requires api-key authentication'), 'cooldown');
  assert.equal(classifyError('google credential resolution timed out at the run deadline (147653ms)'), 'timeout');
  assert.equal(classifyError('This model was not found. Choose another model in the OpenClaw app.'), 'blocked');
  assert.equal(classifyError('You have reached your usage limit. Resets in 3h'), 'limit');
  assert.equal(classifyError('Purchase more credits to continue (extra usage)'), 'blocked');
  assert.equal(classifyError('agent answer rejected: validation failed: length:comment 301/280'), 'invalid');
  assert.equal(classifyError('agent answer rejected: not json: Unexpected token'), 'invalid');
  assert.equal(classifyError('something odd'), 'other');
});

test('mode parsing', () => {
  assert.deepEqual(parseMode('auto'), { type: 'auto' });
  assert.deepEqual(parseMode('pin:claude'), { type: 'pin', agent: 'claude' });
  assert.deepEqual(parseMode('prefer:codex'), { type: 'prefer', agent: 'codex' });
  assert.throws(() => parseMode('claude'));
});
