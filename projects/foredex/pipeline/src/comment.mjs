// Comment options: which reaction type ("move") each option uses, and code checks that catch the usual
// machine-written comment habits (stock phrases, restating the post, reusing recent comments).
//
// Configuration lives in rules/comment-style.json (optional). Without it, the pipeline asks for one plain comment.
//   moves            : [{ id, text, needsContext? }]  reaction types the writer can be assigned
//   options          : how many comment options to ask for (each with a different move)
//   avoidRecentMoves : do not assign a move used by any of the last N chosen comments
//   recentWindow     : how many recent comments to show the writer as "do not reuse"
//   targetMaxChars   : soft length target (x-weighted); the hard limit stays in limits.json
//   maxSentences     : sentence limit per comment
//   banned           : [{ pattern, say?, why? }]  case-insensitive regular expressions; `say` is what the model is shown
//   closers          : [pattern]  sign-off phrases ("thanks for sharing"); at most one option may use one,
//                      and not one used by any of the last `closerCooldown` chosen comments
//   parrot           : { maxSharedRun, maxOverlap }  limits on words copied from the post

import { createHash } from 'node:crypto';
import { countChars } from './count.mjs';

export function checkCommentStyle(style) {
  if (!style) return null;
  const problems = [];
  if (!Array.isArray(style.moves) || style.moves.length === 0) problems.push('moves must be a non-empty array');
  else {
    const ids = new Set();
    for (const m of style.moves) {
      if (!m?.id || !m?.text) problems.push(`each move needs id and text (${JSON.stringify(m)})`);
      if (ids.has(m.id)) problems.push(`duplicate move id ${m.id}`);
      ids.add(m.id);
    }
  }
  if (!Number.isInteger(style.options) || style.options < 1) problems.push('options must be a positive integer');
  for (const b of style.banned ?? []) {
    try { new RegExp(b.pattern, 'i'); } catch (e) { problems.push(`bad banned pattern ${b.pattern}: ${e.message}`); }
  }
  for (const c of style.closers ?? []) {
    try { new RegExp(c, 'i'); } catch (e) { problems.push(`bad closer pattern ${c}: ${e.message}`); }
  }
  if (problems.length) throw new Error(`rules/comment-style.json: ${problems.join('; ')}`);
  return style;
}

// Pick `style.options` distinct moves for this post.
// recent: earlier posts, newest first: [{ move, text, options? }] — move/text are the chosen comment,
// options the texts of every option that was offered (all of them count as "already used" wording)
// Least recently used moves first; ties broken by a hash of the post id so the order is stable per post.
export function planComments(style, { recent = [], hasContext = false, postId = '' } = {}) {
  const usable = style.moves.filter((m) => hasContext || !m.needsContext);
  const blocked = new Set(recent.slice(0, style.avoidRecentMoves ?? 0).map((r) => r.move).filter(Boolean));
  const lastUse = (id) => { const i = recent.findIndex((r) => r.move === id); return i < 0 ? Infinity : i; };
  const tie = (id) => createHash('sha256').update(`${postId}\0${id}`).digest().readUInt32BE(0);
  const order = (list) => [...list].sort((a, b) => lastUse(b.id) - lastUse(a.id) || tie(a.id) - tie(b.id));
  const fresh = order(usable.filter((m) => !blocked.has(m.id)));
  const rest = order(usable.filter((m) => blocked.has(m.id)));
  const n = Math.min(style.options, usable.length);
  return [...fresh, ...rest].slice(0, n);
}

const words = (t) => (String(t).toLowerCase().match(/[a-z0-9$%.']+/g) ?? []).map((w) => w.replace(/^'+|'+$|\.+$/g, '')).filter(Boolean);
const STOP = new Set('a an the and or but if so to of in on at for with from by as is are was were be been it its this that these those there here than then into over under about up down out more most less very just also still now not no yes we you your our i my he she they them his her their can could may might will would should has have had do does did'.split(' '));

// Longest run of consecutive words shared by a and b.
export function longestSharedRun(a, b) {
  const A = words(a); const B = words(b);
  const at = new Map();
  B.forEach((w, j) => { if (!at.has(w)) at.set(w, []); at.get(w).push(j); });
  let best = 0;
  for (let i = 0; i < A.length; i++) {
    for (const j of at.get(A[i]) ?? []) {
      let k = 0;
      while (i + k < A.length && j + k < B.length && A[i + k] === B[j + k]) k++;
      if (k > best) best = k;
    }
  }
  return best;
}

// Share of the comment's content words that also appear in the source.
export function contentOverlap(comment, source) {
  const src = new Set(words(source));
  const cw = words(comment).filter((w) => !STOP.has(w) && !/^\d/.test(w));
  if (cw.length === 0) return 0;
  return cw.filter((w) => src.has(w)).length / cw.length;
}

const sentences = (t) => String(t).split(/(?<=[.!?…])\s+(?=\S)/).map((s) => s.trim()).filter((s) => /[a-z]{2}/i.test(s));
const closerOf = (text, closers) => (closers ?? []).find((c) => new RegExp(c, 'i').test(text)) ?? null;

// Check every option. Returns a list of problems (empty = all fine).
// options: [{ move, text }]; sources: post text + translation; recent: [{ move, text }] newest first
export function lintComments(options, style, { sources = [], recent = [] } = {}) {
  const problems = [];
  const parrot = style.parrot ?? {};
  const source = sources.filter(Boolean).join('\n');
  const recentTexts = recentWording(recent, style);
  const cooldown = recent.slice(0, style.closerCooldown ?? 3).map((r) => closerOf(r.text, style.closers)).filter(Boolean);
  let withCloser = 0;
  options.forEach((o, i) => {
    const tag = `comment option ${i + 1}`;
    const text = String(o?.text ?? '').trim();
    if (!text) { problems.push(`${tag}: empty`); return; }
    for (const b of style.banned ?? []) {
      const m = text.match(new RegExp(b.pattern, 'i'));
      if (m) problems.push(`${tag}: avoid "${m[0]}"${b.why ? ` (${b.why})` : ''}`);
    }
    if (style.targetMaxChars && countChars(text, 'x-weighted') > style.targetMaxChars) problems.push(`${tag}: ${countChars(text, 'x-weighted')} characters; keep it under ${style.targetMaxChars}`);
    if (style.maxSentences && sentences(text).length > style.maxSentences) problems.push(`${tag}: ${sentences(text).length} sentences; use at most ${style.maxSentences}`);
    if (parrot.maxSharedRun && source) {
      const run = longestSharedRun(text, source);
      if (run > parrot.maxSharedRun) problems.push(`${tag}: copies a ${run}-word run from the post; react to it instead of restating it`);
    }
    if (parrot.maxOverlap && source) {
      const ov = contentOverlap(text, source);
      if (ov > parrot.maxOverlap) problems.push(`${tag}: ${Math.round(ov * 100)}% of its content words come from the post; add your own reaction instead of restating it`);
    }
    for (const r of recentTexts) {
      const run = longestSharedRun(text, r);
      if (run >= 4) { problems.push(`${tag}: reuses ${run} words in a row from a recent comment ("${r.slice(0, 60)}…")`); break; }
    }
    const c = closerOf(text, style.closers);
    if (c) {
      withCloser++;
      if (cooldown.includes(c)) problems.push(`${tag}: the same sign-off was used in a recent comment; drop it or use none`);
    }
    options.forEach((p, j) => {
      if (j > i && longestSharedRun(text, p?.text ?? '') >= 4) problems.push(`comment options ${i + 1} and ${j + 1} share wording; make them different reactions`);
    });
  });
  if (withCloser > 1) problems.push(`${withCloser} options end with a sign-off ("thanks …"); at most one may`);
  return problems;
}

// Text for the writer prompt: the assigned moves and the recent comments not to echo.
// Every text offered on the last `recentWindow` posts (chosen first), without duplicates.
export function recentWording(recent, style) {
  const all = recent.slice(0, style.recentWindow ?? 8).flatMap((r) => [r.text, ...(r.options ?? [])]).filter(Boolean);
  return [...new Set(all)];
}

export function describePlan(plan, recent, style) {
  if (!plan) return 'Write one comment.';
  const lines = [`Write ${plan.length} comment option${plan.length > 1 ? 's' : ''}, one for each reaction type below, in this order. Each option is a complete comment on its own.`];
  plan.forEach((m, i) => lines.push(`${i + 1}. ${m.id}: ${m.text}`));
  const rt = recentWording(recent, style);
  if (rt.length) {
    lines.push('', 'Recent comments from this account on other posts. Do not reuse their openings, sentence frames, sign-offs or emoji:');
    for (const t of rt) lines.push(`- ${t}`);
  }
  return lines.join('\n');
}

// banned entries may carry `say`: the human-readable form shown to the model instead of the regular expression.
export const describeBanned = (style) => (style?.banned ?? []).map((b) => `- ${b.say ?? `"${b.pattern}"`}${b.why ? ` (${b.why})` : ''}`).join('\n');
