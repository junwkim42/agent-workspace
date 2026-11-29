// Draft one collected post with the A5 role/switching policy and save the result.
//
//   node scripts/draft.mjs <postId>                                   default policy (paths 1-4)
//   node scripts/draft.mjs <postId> --only opus:high                  "{model} only": writes + self-review, no switching
//   node scripts/draft.mjs <postId> --prefer sol                      "{model} if possible": writes first, may switch
//   node scripts/draft.mjs <postId> --writer astra:high --reviewer gemini [--allow-fallback]
//   ... [--simulate <agent-or-model>,...]                             behave as blocked without calling (drills)
//   ... [--context "BTC fell 4% this morning; ceasefire headlines"]   operator's own market notes for the comment
//   ... [--context-file notes.txt]                                     (same, from a file)
//   ... [--no-market]                                                  skip today's automatic market snapshot
//   ... [--out <name>] [--no-memory]                                   evaluation runs (B1): results go to outputs/foredex/<name>/
//                                                                      and a separate job; --no-memory ignores earlier comments
// Today's market snapshot (BTC price, recent headlines; scripts/market-context.mjs) is collected once per day and
// given to the writer for comments only. If it cannot be collected, drafting continues without it.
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
import { planComments, lintComments } from '../src/comment.mjs';
import { loadOrCollectContext } from '../src/market-store.mjs';
import { renderMarketContext } from '../src/market-context.mjs';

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
const notes = (flag('--context-file') ? fs.readFileSync(flag('--context-file'), 'utf8') : (flag('--context') ?? '')).trim();

const postFile = path.join(ROOT, 'data', 'posts', postId, 'post.json');
if (!fs.existsSync(postFile)) { console.error(`no collected post: ${postFile}`); process.exit(2); }
const rec = JSON.parse(fs.readFileSync(postFile, 'utf8'));
const post = { author: `@${rec.author?.handle}`, url: rec.url, postedAt: rec.postedAt, text: rec.text, translation: rec.translation?.text ?? null, images: rec.images ?? [] };

const rules = loadRules();
const outName = flag('--out');
if (outName && !/^[\w.-]+$/.test(outName)) { console.error('--out takes a plain folder name'); process.exit(2); }
const outDir = outName ? path.join(ROOT, 'outputs', 'foredex', outName) : path.join(ROOT, 'outputs', 'foredex');

// Comments offered on other posts, newest first: the writer is told not to echo any of them, and moves rotate.
function recentComments() {
  if (!fs.existsSync(outDir)) return [];
  return fs.readdirSync(outDir).filter((f) => f.endsWith('.json') && f !== `${postId}.json`)
    .map((f) => { const full = path.join(outDir, f); try { return { at: fs.statSync(full).mtimeMs, j: JSON.parse(fs.readFileSync(full, 'utf8')) }; } catch { return null; } })
    .filter((x) => x?.j?.final?.comment)
    .sort((a, b) => b.at - a.at)
    .map((x) => ({ move: x.j.final.commentMove ?? null, text: x.j.final.comment, options: (x.j.final.commentOptions ?? []).map((o) => o?.text).filter(Boolean) }));
}
let market = null;
if (!argv.includes('--no-market')) {
  try {
    const m = await loadOrCollectContext();
    market = m.ctx;
    console.error(`market snapshot ${m.cached ? 'from cache' : 'collected'}: ${m.file}${market.errors.length ? ` · problems: ${market.errors.join('; ')}` : ''}`);
  } catch (e) { console.error(`market snapshot unavailable (${e.message}); continuing without it`); }
}
const context = [notes && `Operator's notes: ${notes}`, market && renderMarketContext(market)].filter(Boolean).join('\n\n');
const style = rules.commentStyle;
const recent = style && !argv.includes('--no-memory') ? recentComments() : [];
const plan = style ? planComments(style, { recent, hasContext: Boolean(context.trim()), postId }) : null;
const store = openStore();
const title = outName ? `post:${postId}:${outName}` : `post:${postId}`;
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
if (plan) log(`comment moves: ${plan.map((m) => m.id).join(', ')}${notes ? ' · with operator notes' : ''}${market ? ' · with market snapshot' : ''}`);
if (mode.type !== 'auto') store.addNote(job.id, { author: 'user', type: 'decision', text: `model request: ${requestText}` });

function extractDraft(reply, keys) {
  let j;
  try { j = parseModelJson(reply); } catch (e) { throw new Error(`not json: ${e.message}`); }
  const problems = [];
  if (plan) {
    // Several options, each with its assigned move; the picked one becomes `comment`.
    const opts = Array.isArray(j.comments) ? j.comments : [];
    if (opts.length !== plan.length) problems.push(`comments must hold ${plan.length} options (got ${opts.length})`);
    j.pick = Number.isInteger(j.pick) && j.pick >= 1 && j.pick <= opts.length ? j.pick : 1;
    j.comment = String(opts[j.pick - 1]?.text ?? '');
    j.commentMove = opts[j.pick - 1]?.move ?? plan[j.pick - 1]?.id ?? null;
    problems.push(...lintComments(opts, style, { sources: [post.text, post.translation], recent }));
    if (rules.limits.comment) {
      for (const [i, o] of opts.entries()) {
        const bad = validateDraft({ title: 'x', summary: 'x', comment: String(o?.text ?? '') }, { comment: rules.limits.comment }).checks.filter((c) => !c.ok);
        if (bad.length) problems.push(`comment option ${i + 1}: ${bad.map((c) => c.detail).join('; ')}`);
      }
    }
  }
  const v = validateDraft(j, rules.limits);
  problems.unshift(...v.checks.filter((c) => !c.ok).map((c) => `${c.name} ${c.detail ?? ''}`));
  if (problems.length) throw new Error(`validation failed: ${problems.join('; ')}`);
  return JSON.stringify(Object.fromEntries([...keys, ...(plan ? ['comments', 'pick', 'commentMove'] : [])].map((k) => [k, j[k] ?? null])));
}

let latestDraft = null;
async function stepOnce(who, role, { feedback }) {
  if (simulate.has(who.agent) || simulate.has(who.name)) return { ok: false, cls: 'blocked', error: 'simulated block (--simulate)' };
  const isFree = who.family === 'gemini';
  const base = renderPrompt(role === 'write' ? 'writer' : 'reviewer', rules, { post, draft: role === 'write' ? undefined : latestDraft, plan, recent, context });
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
const pickFields = (c) => (c ? { title: c.title, summary: c.summary, comment: c.comment, commentMove: c.commentMove ?? null, commentOptions: c.comments ?? null, pick: c.pick ?? null } : null);
const summary = {
  postId, job: job.id, url: rec.url, status: result.status, path: result.path, label, request: requestText,
  writer: who(result.writer), reviewer: who(result.reviewer), reviewed: result.reviewed ?? false, selfReview: result.selfReview ?? false,
  rulesVersion: rules.version, ms: Date.now() - started,
  final: pickFields(result.final),
  draft: pickFields(result.draft), // the writer's version before review (same as final when unreviewed)
  context: { notes: notes || null, market: market ? market.date : null },
  changes: result.final?.changes ?? null, unavailable: result.unavailable ?? {}, attempts: result.attempts, reason: result.reason ?? result.error ?? null,
  simulated: [...simulate],
};
store.addNote(job.id, { author: 'system', type: 'decision', text: `A5 ${summary.path ?? '-'} · ${label} · writer ${describe(result.writer)} · reviewer ${describe(result.reviewer)} · final v${store.job(job.id).latest_version}${summary.reason ? ` · ${summary.reason}` : ''}` });
if (result.status !== 'final') store.setStatus(job.id, 'waiting_user');

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${postId}.json`), JSON.stringify(summary, null, 2), 'utf8');
if (summary.final) {
  const md = [`# ${postId} — ${label}`, `원문: ${rec.url}`,
    `요청: ${requestText}`, `작성: ${describe(result.writer)} · 검토: ${describe(result.reviewer)}${summary.selfReview ? ' (같은 모델, 별도 세션)' : ''} · 경로 ${summary.path} · 규칙 ${rules.version}`,
    ...(summary.reason ? [`참고: ${summary.reason}`] : []), '',
    '## Quote-repost', summary.final.title, '', summary.final.summary, '', '## Comment', summary.final.comment, '',
    ...(summary.final.commentOptions ? ['## Comment options', ...summary.final.commentOptions.map((o, i) => `${i + 1}. ${i + 1 === summary.final.pick ? '(chosen) ' : ''}[${o.move}] ${o.text}`), ''] : [])].join('\n');
  fs.writeFileSync(path.join(outDir, `${postId}.md`), md, 'utf8');
}
store.close();
console.log(JSON.stringify({ ...summary, attempts: summary.attempts.map((a) => `${a.who}:${a.role}#${a.attempt}:${a.ok ? 'ok' : a.cls}`) }, null, 2));
process.exit(result.status === 'final' ? 0 : 1);
