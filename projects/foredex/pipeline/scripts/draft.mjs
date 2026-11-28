// Draft one collected post with the A5 role/switching policy and save the result.
//
//   node scripts/draft.mjs <postId>                                   default policy (paths 1-4)
//   node scripts/draft.mjs <postId> --only opus:high                  "{model} only": writes + self-review, no switching
//   node scripts/draft.mjs <postId> --prefer sol                      "{model} if possible": writes first, may switch
//   node scripts/draft.mjs <postId> --writer astra:high --reviewer gemini [--allow-fallback]
//   ... [--simulate <agent-or-model>,...]                             behave as blocked without calling (drills)
//
// Model names are aliases from policy.json "models" (opus, sonnet, sol, astra, gemini, ...) or family names
// (claude, codex, gemini), optionally followed by ":<thinking level>" (low, medium, high, xhigh, ...).
// See REQUESTS.md for how a sentence such as "write with opus high, review with sol medium" maps to these flags.
//
// Input : data/posts/<postId>/post.json (from intake), its images
// Output: outputs/foredex/<postId>.json and .md (copy-ready), job record in data/agent.sqlite

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, ROOT } from '../../../../platform/jobs/lib/store.mjs';
import { runPromptStep } from '../../../../platform/jobs/lib/run-agent.mjs';
import { classifyError } from '../../../../platform/jobs/lib/failover.mjs';
import { loadRules, renderPrompt } from '../src/rules.mjs';
import { parseModelJson, validateDraft } from '../src/validate.mjs';
import { decideAndRun, parseRequest, describe, labelFor } from '../src/draft.mjs';

const POLICY = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../policy.json', import.meta.url)), 'utf8'));
const LIMIT_MS = 10 * 60 * 1000; // plan 5.1: drafting (write + review) over 10 minutes is treated as an error

const argv = process.argv.slice(2);
const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const postId = argv.find((a) => /^\d+$/.test(a));
if (!postId) { console.error('usage: node scripts/draft.mjs <postId> [--only m | --prefer m | --writer m [--reviewer m] [--allow-fallback]] [--simulate a,b]'); process.exit(2); }
let mode;
try {
  mode = parseRequest({ only: flag('--only'), prefer: flag('--prefer'), writer: flag('--writer'), reviewer: flag('--reviewer'), allowFallback: argv.includes('--allow-fallback') }, POLICY);
} catch (e) { console.error(e.message); process.exit(2); }
const simulate = new Set((flag('--simulate') ?? '').split(',').filter(Boolean));

const postFile = path.join(ROOT, 'data', 'posts', postId, 'post.json');
if (!fs.existsSync(postFile)) { console.error(`no collected post: ${postFile}`); process.exit(2); }
const rec = JSON.parse(fs.readFileSync(postFile, 'utf8'));
const post = { author: `@${rec.author?.handle}`, url: rec.url, postedAt: rec.postedAt, text: rec.text, translation: rec.translation?.text ?? null, images: rec.images ?? [] };

const rules = loadRules();
const store = openStore();
const title = `post:${postId}`;
let job = store.findJob('foredex', title);
if (!job) {
  const srcIds = [store.addSourceFile(postFile, { origin: rec.url }).id];
  for (const img of (rec.images ?? []).filter((i) => !i.duplicateOf)) srcIds.push(store.addSourceFile(img.file, { origin: img.url }).id);
  job = store.createJob({ project: 'foredex', title, sourceIds: srcIds });
}
const log = (s) => console.error(s);
const requestText = mode.type === 'only' ? `only ${describe(mode.who)}` : mode.type === 'prefer' ? `prefer ${describe(mode.who)}`
  : mode.type === 'explicit' ? `writer ${describe(mode.writer)} · reviewer ${describe(mode.reviewer)}${mode.allowFallback ? ' · fallback allowed' : ''}` : 'default policy';
log(`job ${job.id} · post ${postId} · ${requestText} · rules ${rules.version}${simulate.size ? ` · simulated blocked: ${[...simulate].join(',')}` : ''}`);
if (mode.type !== 'auto') store.addNote(job.id, { author: 'user', type: 'decision', text: `model request: ${requestText}` });

function extractDraft(reply, keys) {
  let j;
  try { j = parseModelJson(reply); } catch (e) { throw new Error(`not json: ${e.message}`); }
  const v = validateDraft(j, rules.limits);
  if (!v.ok) throw new Error(`validation failed: ${v.checks.filter((c) => !c.ok).map((c) => `${c.name} ${c.detail ?? ''}`).join('; ')}`);
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, j[k] ?? null])));
}

let latestDraft = null;
async function stepOnce(who, role, { feedback }) {
  if (simulate.has(who.agent) || simulate.has(who.name)) return { ok: false, cls: 'blocked', error: 'simulated block (--simulate)' };
  const isFree = who.family === 'gemini';
  const base = role === 'write' ? renderPrompt('writer', rules, { post }) : renderPrompt('reviewer', rules, { post, draft: latestDraft });
  const keys = role === 'write' ? ['title', 'summary', 'comment', 'focus', 'quotes'] : ['title', 'summary', 'comment', 'changes'];
  try {
    const r = await runPromptStep(store, job.id, {
      agent: who.agent, model: who.model, thinking: who.thinking, log,
      timeoutSec: isFree ? POLICY.timeouts.freeReviewerSec : POLICY.timeouts.primarySec,
      task: `${role === 'write' ? 'Draft' : 'Review'} title, summary and comment for post ${postId} with ${describe(who)} (rules ${rules.version})`,
      stageImagesFor: POLICY.imagesFor.includes(who.family),
      prompt: ({ stagedImages }) => base
        + (stagedImages.length ? `\n\nThe attached image files are in your workspace; you may open them with your read tool for context only: ${stagedImages.filter((s) => /\.(png|jpe?g|webp)$/i.test(s.rel)).map((s) => s.rel).join(', ')}` : '')
        + (feedback ? `\n\nYour previous answer was rejected: ${feedback}\nReturn the corrected JSON object only.` : ''),
      extract: (reply) => extractDraft(reply, keys),
    });
    const content = JSON.parse(store.version(job.id, r.version).content);
    if (role === 'write') latestDraft = content;
    return { ok: true, content, version: r.version, model: r.model };
  } catch (e) {
    return { ok: false, cls: classifyError(e.message), error: e.message.slice(0, 300) };
  }
}

const started = Date.now();
let timer;
const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('drafting exceeded the 10-minute limit (plan 5.1)')), LIMIT_MS); });
let result;
try {
  result = await Promise.race([decideAndRun({ policy: POLICY, mode, step: stepOnce, log }), limit]);
} catch (e) {
  result = { status: 'error', path: null, error: e.message, attempts: [] };
} finally {
  clearTimeout(timer);
}

const label = labelFor(result);
const who = (p) => (p ? { name: p.name, model: p.model, thinking: p.thinking } : null);
const summary = {
  postId, job: job.id, url: rec.url, status: result.status, path: result.path, label, request: requestText,
  writer: who(result.writer), reviewer: who(result.reviewer), reviewed: result.reviewed ?? false, selfReview: result.selfReview ?? false,
  rulesVersion: rules.version, ms: Date.now() - started,
  final: result.final ? { title: result.final.title, summary: result.final.summary, comment: result.final.comment } : null,
  changes: result.final?.changes ?? null, unavailable: result.unavailable ?? {}, attempts: result.attempts, reason: result.reason ?? result.error ?? null,
  simulated: [...simulate],
};
store.addNote(job.id, { author: 'system', type: 'decision', text: `A5 ${summary.path ?? '-'} · ${label} · writer ${describe(result.writer)} · reviewer ${describe(result.reviewer)} · final v${store.job(job.id).latest_version}${summary.reason ? ` · ${summary.reason}` : ''}` });
if (result.status !== 'final') store.setStatus(job.id, 'waiting_user');

const outDir = path.join(ROOT, 'outputs', 'foredex');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${postId}.json`), JSON.stringify(summary, null, 2), 'utf8');
if (summary.final) {
  const md = [`# ${postId} — ${label}`, `원문: ${rec.url}`,
    `요청: ${requestText}`, `작성: ${describe(result.writer)} · 검토: ${describe(result.reviewer)}${summary.selfReview ? ' (같은 모델, 별도 세션)' : ''} · 경로 ${summary.path} · 규칙 ${rules.version}`,
    ...(summary.reason ? [`참고: ${summary.reason}`] : []), '',
    '## Quote-repost', summary.final.title, '', summary.final.summary, '', '## Comment', summary.final.comment, ''].join('\n');
  fs.writeFileSync(path.join(outDir, `${postId}.md`), md, 'utf8');
}
store.close();
console.log(JSON.stringify({ ...summary, attempts: summary.attempts.map((a) => `${a.who}:${a.role}#${a.attempt}:${a.ok ? 'ok' : a.cls}`) }, null, 2));
process.exit(result.status === 'final' ? 0 : 1);
