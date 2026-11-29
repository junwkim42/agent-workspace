import test from 'node:test';
import assert from 'node:assert/strict';
import { planComments, lintComments, longestSharedRun, contentOverlap, checkCommentStyle, describePlan } from '../src/comment.mjs';

const style = checkCommentStyle({
  options: 3,
  avoidRecentMoves: 2,
  recentWindow: 8,
  closerCooldown: 3,
  targetMaxChars: 120,
  maxSentences: 2,
  moves: [
    { id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }, { id: 'd', text: 'D' },
    { id: 'today', text: 'T', needsContext: true },
  ],
  closers: ['thanks for sharing', 'looking forward to'],
  parrot: { maxSharedRun: 4, maxOverlap: 0.7 },
  banned: [{ pattern: '\\binteresting\\b', say: '"interesting"' }, { pattern: '—' }],
});

test('plan: distinct moves, skips context moves without notes, avoids recent moves', () => {
  const p = planComments(style, { recent: [{ move: 'a' }, { move: 'b' }], postId: '1' });
  assert.equal(p.length, 3);
  assert.equal(new Set(p.map((m) => m.id)).size, 3);
  assert.ok(!p.some((m) => m.id === 'today'));
  // a and b were the last two; c and d are fresh, so they come first
  assert.deepEqual(p.slice(0, 2).map((m) => m.id).sort(), ['c', 'd']);
  const withCtx = planComments({ ...style, options: 5 }, { hasContext: true, postId: '1' });
  assert.ok(withCtx.some((m) => m.id === 'today'));
});

test('plan: stable for the same post, may differ between posts', () => {
  const a = planComments(style, { postId: '111' }).map((m) => m.id);
  assert.deepEqual(planComments(style, { postId: '111' }).map((m) => m.id), a);
  const seen = new Set();
  for (let i = 0; i < 20; i++) seen.add(planComments(style, { postId: String(i) }).map((m) => m.id).join());
  assert.ok(seen.size > 1);
});

test('shared run and overlap', () => {
  assert.equal(longestSharedRun('exchange reserves are now at levels last seen', 'Reserves are now at levels last seen in 2024'), 7);
  assert.equal(longestSharedRun('So close to green!', 'Totally different text'), 0);
  assert.ok(contentOverlap('Exchange reserves rising again', 'exchange reserves are rising again this week') > 0.9);
});

const src = ['Exchange reserves are now at levels last seen when Bitcoin was trading around $97,000.'];

test('lint: clean options pass', () => {
  const opts = [{ move: 'a', text: 'So close to green! But not yet… 👀' }, { move: 'b', text: 'Hopefully buyers step in soon 🙏' }, { move: 'c', text: 'That $97K comparison stings a bit 😓' }];
  assert.deepEqual(lintComments(opts, style, { sources: src }), []);
});

test('lint: banned phrases, parroting, length, sentences, closers, sibling overlap', () => {
  const p = lintComments([
    { move: 'a', text: 'Interesting chart — reserves keep climbing.' },
    { move: 'b', text: 'Reserves are now at levels last seen when Bitcoin traded higher. Thanks for sharing!' },
    { move: 'c', text: 'One. Two. Three sentences here. Thanks for sharing!' },
  ], style, { sources: src });
  const all = p.join('\n');
  assert.match(all, /option 1: avoid "Interesting"/);
  assert.match(all, /option 1: avoid "—"/);
  assert.match(all, /option 2: copies a \d+-word run/);
  assert.match(all, /option 3: 4 sentences/);
  assert.match(all, /2 options end with a sign-off/);
  const long = lintComments([{ move: 'a', text: 'x'.repeat(130) }], style, {});
  assert.match(long.join(), /keep it under 120/);
  const twins = lintComments([{ move: 'a', text: 'whales are moving coins again today' }, { move: 'b', text: 'Wow, whales are moving coins again' }], style, {});
  assert.match(twins.join(), /options 1 and 2 share wording/);
});

test('lint: recent comments and sign-off cooldown', () => {
  const recent = [{ move: 'a', text: 'Good to see some relief in exchange flows! Thanks for sharing!' }];
  const p = lintComments([{ move: 'b', text: 'Good to see some relief in the funding rates 🫡' }, { move: 'c', text: 'Nice one. Thanks for sharing!' }], style, { recent });
  assert.match(p.join('\n'), /option 1: reuses \d+ words in a row from a recent comment/);
  assert.match(p.join('\n'), /option 2: the same sign-off was used in a recent comment/);
});

test('describePlan lists the moves and the recent comments', () => {
  const plan = planComments(style, { postId: '1' });
  const t = describePlan(plan, [{ text: 'Earlier comment 👀' }], style);
  assert.match(t, /Write 3 comment options/);
  assert.match(t, /Earlier comment/);
  assert.equal(describePlan(null, [], style), 'Write one comment.');
});

test('checkCommentStyle rejects bad config', () => {
  assert.throws(() => checkCommentStyle({ options: 2, moves: [] }), /moves/);
  assert.throws(() => checkCommentStyle({ options: 1, moves: [{ id: 'a', text: 'x' }], banned: [{ pattern: '(' }] }), /bad banned pattern/);
});

test('lint: wording from a recent post counts even if that option was not chosen', () => {
  const recent = [{ move: 'a', text: 'Too close for comfort 👀', options: ['The size made me do a double take. 😓'] }];
  const p = lintComments([{ move: 'b', text: 'Half a billion made me do a double take. 😬' }], style, { recent });
  assert.match(p.join(), /reuses \d+ words in a row from a recent comment/);
});
