import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decideAndRun, parseRequest, resolveModel, stepWithRetries, labelFor } from '../src/draft.mjs';
import { classifyError } from '../../../../platform/jobs/lib/failover.mjs';

const policy = { ...JSON.parse(fs.readFileSync(new URL('../policy.json', import.meta.url), 'utf8')), cooldownWaitSec: 0 };
const noSleep = async () => {};

// fake models: behaviour keyed by alias name or agent; value 'ok' | error class | per-call array
function fakeStep(behaviour) {
  const calls = [];
  const seen = {};
  const step = async (who, role) => {
    calls.push(`${who.name}${who.thinking !== 'low' ? ':' + who.thinking : ''}/${role}`);
    let b = behaviour[who.name] ?? behaviour[who.agent] ?? 'ok';
    if (Array.isArray(b)) { const k = who.name; seen[k] = seen[k] ?? 0; b = b[Math.min(seen[k]++, b.length - 1)]; }
    if (b === 'ok') return { ok: true, content: { title: `${role} by ${who.name}` } };
    return { ok: false, cls: b, error: `${b} from ${who.name}` };
  };
  return { step, calls };
}
const run = async (behaviour, req = {}) => {
  const f = fakeStep(behaviour);
  const r = await decideAndRun({ policy, mode: parseRequest(req, policy), step: f.step, sleep: noSleep });
  return { ...r, calls: f.calls, label: labelFor(r) };
};

test('model specs: aliases, family names, thinking levels', () => {
  assert.deepEqual(resolveModel('opus:high', policy), { name: 'opus', agent: 'claude', model: 'anthropic/claude-opus-5-5', family: 'claude', thinking: 'high' });
  assert.equal(resolveModel('codex', policy).name, 'sol');
  assert.equal(resolveModel('Claude', policy).name, 'opus');
  assert.equal(resolveModel('astra:medium', policy).model, 'openai/gpt-6.2-astra');
  assert.equal(resolveModel('gemini', policy).agent, 'review-gemini');
  assert.throws(() => resolveModel('gpt-9', policy), /unknown model/);
  assert.throws(() => resolveModel('opus:extreme', policy), /unknown thinking level/);
  assert.throws(() => parseRequest({ only: 'opus', writer: 'sol' }, policy), /only one of/);
  assert.throws(() => parseRequest({ prefer: 'opus', reviewer: 'sol' }, policy), /reviewer can be named/);
});

test('default path 1: opus writes, sol reviews', async () => {
  const r = await run({});
  assert.deepEqual([r.path, r.writer.name, r.reviewer.name, r.label], [1, 'opus', 'sol', '검토됨']);
});

test('default path 2: claude blocked → sol writes, gemini reviews', async () => {
  const r = await run({ claude: 'blocked' });
  assert.deepEqual([r.path, r.writer.name, r.reviewer.name, r.label], [2, 'sol', 'gemini', '검토됨(무료 검수)']);
  assert.deepEqual(r.calls, ['opus/write', 'sol/write', 'gemini/review']);
});

test('default path 2: sol blocked as reviewer → gemini reviews opus\'s draft', async () => {
  const r = await run({ codex: 'limit' });
  assert.deepEqual([r.path, r.writer.name, r.reviewer.name], [2, 'opus', 'gemini']);
});

test('default path 3 and 4', async () => {
  const p3 = await run({ claude: 'blocked', 'review-gemini': 'timeout' });
  assert.deepEqual([p3.path, p3.writer.name, p3.reviewer, p3.label], [3, 'sol', null, '미검토']);
  const p4 = await run({ claude: 'blocked', codex: 'limit' });
  assert.deepEqual([p4.status, p4.path, p4.label], ['waiting', 4, '대기']);
  assert.ok(!p4.calls.some((c) => c.startsWith('gemini')));
});

test('"{model} only": writes and self-reviews in a separate step; blocked → wait; never another model', async () => {
  const ok = await run({}, { only: 'astra:high' });
  assert.deepEqual(ok.calls, ['astra:high/write', 'astra:high/review']);
  assert.deepEqual([ok.path, ok.selfReview, ok.label], ['requested', true, '검토됨(같은 모델, 별도 세션)']);
  const blocked = await run({ codex: 'blocked' }, { only: 'sol' });
  assert.deepEqual([blocked.status, blocked.calls], ['waiting', ['sol/write']]);
  const reviewBlocked = await run({ opus: ['ok', 'limit'] }, { only: 'opus' });
  assert.deepEqual([reviewBlocked.status, reviewBlocked.reviewed, reviewBlocked.path, reviewBlocked.label], ['final', false, 'requested', '미검토']);
  assert.match(reviewBlocked.reason, /requested reviewer/);
  assert.ok(!reviewBlocked.calls.some((c) => !c.startsWith('opus')));
});

test('"{model} if possible": that model writes first, switching allowed', async () => {
  const r = await run({}, { prefer: 'sol' });
  assert.deepEqual([r.writer.name, r.reviewer.name, r.path], ['sol', 'opus', 1]);
  const s = await run({ codex: 'blocked' }, { prefer: 'sol' });
  assert.deepEqual([s.writer.name, s.reviewer.name, s.path], ['opus', 'gemini', 2]);
});

test('explicit writer/reviewer with levels, used exactly as asked', async () => {
  const a = await run({}, { writer: 'opus:high', reviewer: 'sol:medium' });
  assert.deepEqual(a.calls, ['opus:high/write', 'sol:medium/review']);
  assert.equal(a.path, 'requested');
  const b = await run({}, { writer: 'astra:medium', reviewer: 'claude' });
  assert.deepEqual(b.calls, ['astra:medium/write', 'opus/review']);
  const c = await run({}, { writer: 'astra:high', reviewer: 'gemini' });
  assert.deepEqual([c.calls, c.label], [['astra:high/write', 'gemini/review'], '검토됨(무료 검수)']);
  // blocked writer → wait (no silent swap); blocked reviewer → unreviewed with reason
  const w = await run({ codex: 'blocked' }, { writer: 'astra', reviewer: 'opus' });
  assert.deepEqual([w.status, w.calls], ['waiting', ['astra/write']]);
  const rv = await run({ 'review-gemini': 'timeout' }, { writer: 'astra', reviewer: 'gemini' });
  assert.deepEqual([rv.status, rv.reviewed, rv.calls], ['final', false, ['astra/write', 'gemini/review']]);
  // with fallback allowed, the default rules take over after the named models
  const fb = await run({ codex: 'blocked' }, { writer: 'astra', reviewer: 'opus', allowFallback: true });
  assert.deepEqual([fb.writer.name, fb.reviewer.name], ['opus', 'gemini']);
  // writer only → default reviewer choice
  const wo = await run({}, { writer: 'sol:high' });
  assert.deepEqual(wo.calls, ['sol:high/write', 'opus/review']);
});

test('retries inside one model', async () => {
  const t = await run({ opus: ['transient', 'ok'] });
  assert.deepEqual(t.calls, ['opus/write', 'opus/write', 'sol/review']);
  const c = await run({ sol: ['cooldown', 'ok'] });
  assert.deepEqual([c.reviewer.name, c.path], ['sol', 1]);
  const i = await run({ opus: ['invalid', 'invalid'] });
  assert.deepEqual([i.writer.name, i.path], ['sol', 2]);
  const b = await run({ opus: ['blocked', 'ok'] });
  assert.deepEqual(b.calls.slice(0, 2), ['opus/write', 'sol/write']);
  const seen = [];
  const who = resolveModel('opus', policy);
  const r = await stepWithRetries(async (w, role, { feedback }) => { seen.push(feedback); return seen.length === 1 ? { ok: false, cls: 'invalid', error: 'validation failed: comment 300/280' } : { ok: true, content: {} }; }, who, 'write', { sleep: noSleep });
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
