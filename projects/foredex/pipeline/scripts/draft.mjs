// Draft one collected post with the A5 role/switching policy and save the result.
//   node scripts/draft.mjs <postId> [--mode auto|pin:<agent>|prefer:<agent>] [--simulate agent1,agent2]
//
// Input : data/posts/<postId>/post.json (from intake), its images
// Output: outputs/foredex/<postId>.json and .md (copy-ready), job record in data/agent.sqlite
// --simulate makes the listed agents behave as blocked without calling them (for failover drills).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, ROOT } from '../../../../platform/jobs/lib/store.mjs';
import { runPromptStep } from '../../../../platform/jobs/lib/run-agent.mjs';
import { classifyError } from '../../../../platform/jobs/lib/failover.mjs';
import { loadRules, renderPrompt } from '../src/rules.mjs';
import { parseModelJson, validateDraft } from '../src/validate.mjs';
import { decideAndRun, parseMode } from '../src/draft.mjs';

const POLICY = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../policy.json', import.meta.url)), 'utf8'));
const LIMIT_MS = 10 * 60 * 1000; // plan 5.1: drafting (write + review) over 10 minutes is treated as an error

const args = process.argv.slice(2);
const postId = args.find((a) => /^\d+$/.test(a));
const modeArg = args[args.indexOf('--mode') + 1] && args.includes('--mode') ? args[args.indexOf('--mode') + 1] : 'auto';
const simulate = new Set(args.includes('--simulate') ? args[args.indexOf('--simulate') + 1].split(',') : []);
if (!postId) { console.error('usage: node scripts/draft.mjs <postId> [--mode auto|pin:<agent>|prefer:<agent>] [--simulate a,b]'); process.exit(2); }

const postFile = path.join(ROOT, 'data', 'posts', postId, 'post.json');
if (!fs.existsSync(postFile)) { console.error(`no collected post: ${postFile}`); process.exit(2); }
const rec = JSON.parse(fs.readFileSync(postFile, 'utf8'));
const post = {
  author: `@${rec.author?.handle}`, url: rec.url, postedAt: rec.postedAt, text: rec.text,
  translation: rec.translation?.text ?? null, images: rec.images ?? [],
};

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
log(`job ${job.id} · post ${postId} · mode ${modeArg} · rules ${rules.version}${simulate.size ? ` · simulated blocked: ${[...simulate].join(',')}` : ''}`);

function extractDraft(reply, keys) {
  let j;
  try { j = parseModelJson(reply); } catch (e) { throw new Error(`not json: ${e.message}`); }
  const v = validateDraft(j, rules.limits);
  if (!v.ok) throw new Error(`validation failed: ${v.checks.filter((c) => !c.ok).map((c) => `${c.name} ${c.detail ?? ''}`).join('; ')}`);
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, j[k] ?? null])));
}

let latestDraft = null;
async function stepOnce(agent, role, { feedback }) {
  if (simulate.has(agent)) return { ok: false, cls: 'blocked', error: 'simulated block (--simulate)' };
  const isFree = agent === POLICY.freeReviewer;
  const withImages = POLICY.imagesFor.includes(agent);
  const base = role === 'write' ? renderPrompt('writer', rules, { post }) : renderPrompt('reviewer', rules, { post, draft: latestDraft });
  const keys = role === 'write' ? ['title', 'summary', 'comment', 'focus', 'quotes'] : ['title', 'summary', 'comment', 'changes'];
  try {
    const r = await runPromptStep(store, job.id, {
      agent, timeoutSec: isFree ? POLICY.timeouts.freeReviewerSec : POLICY.timeouts.primarySec, log,
      task: `${role === 'write' ? 'Draft' : 'Review'} title, summary and comment for post ${postId} (rules ${rules.version})`,
      stageImagesFor: withImages,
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
  result = await Promise.race([decideAndRun({ policy: POLICY, mode: parseMode(modeArg), step: stepOnce, log }), limit]);
} catch (e) {
  result = { status: 'error', path: null, error: e.message, attempts: [] };
} finally {
  clearTimeout(timer);
}

const label = result.status !== 'final' ? '대기' : result.reviewed ? (result.path === 2 ? '검토됨(무료 검수)' : result.selfReview ? '검토됨(같은 모델)' : '검토됨') : '미검토';
const summary = {
  postId, job: job.id, url: rec.url, status: result.status, path: result.path, label,
  writer: result.writer ?? null, reviewer: result.reviewer ?? null, reviewed: result.reviewed ?? false,
  mode: modeArg, rulesVersion: rules.version, ms: Date.now() - started,
  final: result.final ? { title: result.final.title, summary: result.final.summary, comment: result.final.comment } : null,
  changes: result.final?.changes ?? null, unavailable: result.unavailable ?? {}, attempts: result.attempts, reason: result.reason ?? result.error ?? null,
  simulated: [...simulate],
};
store.addNote(job.id, { author: 'system', type: 'decision', text: `A5 path ${summary.path ?? '-'} · ${label} · writer ${summary.writer ?? '-'} · reviewer ${summary.reviewer ?? '-'} · final v${store.job(job.id).latest_version}${summary.reason ? ` · ${summary.reason}` : ''}` });
if (result.status !== 'final') store.setStatus(job.id, 'waiting_user');

const outDir = path.join(ROOT, 'outputs', 'foredex');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${postId}.json`), JSON.stringify(summary, null, 2), 'utf8');
if (summary.final) {
  const md = [`# ${postId} — ${label}`, `원문: ${rec.url}`, `작성 ${summary.writer} · 검토 ${summary.reviewer ?? '없음'} · 경로 ${summary.path} · 규칙 ${rules.version}`, '',
    '## Quote-repost', summary.final.title, '', summary.final.summary, '', '## Comment', summary.final.comment, ''].join('\n');
  fs.writeFileSync(path.join(outDir, `${postId}.md`), md, 'utf8');
}
store.close();
console.log(JSON.stringify({ ...summary, attempts: summary.attempts.map((a) => `${a.agent}:${a.role}#${a.attempt}:${a.ok ? 'ok' : a.cls}`) }, null, 2));
process.exit(result.status === 'final' ? 0 : 1);
