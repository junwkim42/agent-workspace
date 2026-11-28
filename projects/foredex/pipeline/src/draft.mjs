// Drafting with the role and switching policy of plan A5.
//
// Default (no model named by the user):
//   path 1  normal         : primary writer drafts, the other primary model reviews
//   path 2  one is blocked : the model that still works drafts; the free reviewer reviews
//   path 3  no reviewer    : the working model's draft is final, marked "unreviewed"
//   path 4  nothing works  : wait
//
// A request from the user comes first (plan A5). Models are named by catalog aliases in policy.json
// (e.g. opus, sol, astra, gemini, or a family name such as claude/codex), each optionally with a thinking level:
//   only    : "{model} only"        — that model writes, then reviews its own draft in a separate session.
//                                     No other model is used. Blocked writer → wait; blocked self-review → unreviewed.
//   prefer  : "{model} if possible" — that model writes first; the default switching rules apply after that.
//   explicit: "write with X, review with Y" — used exactly as asked. Blocked writer → wait; blocked reviewer →
//             unreviewed. Nothing is swapped silently unless the request allows fallback.
// Extra paid usage is never enabled at any step.
//
// The decision logic (decideAndRun) takes a `step` function, so it can be tested without calling any model.

// ---------- model specs ----------

// "opus", "opus:high", "codex", "codex:medium", "gemini" → { name, agent, model, family, thinking }
export function resolveModel(spec, policy) {
  if (spec && typeof spec === 'object') return spec;
  const [rawName, rawThinking] = String(spec).trim().toLowerCase().split(':');
  const name = policy.models[rawName] ? rawName : policy.familyDefaults[rawName];
  if (!name || !policy.models[name]) throw new Error(`unknown model "${rawName}". Known: ${[...Object.keys(policy.models), ...Object.keys(policy.familyDefaults)].join(', ')}`);
  const thinking = rawThinking || policy.defaultThinking;
  if (!policy.thinkingLevels.includes(thinking)) throw new Error(`unknown thinking level "${thinking}". Known: ${policy.thinkingLevels.join(', ')}`);
  const m = policy.models[name];
  return { name, agent: m.agent, model: m.model, family: m.family, thinking };
}

export const describe = (p) => (p ? `${p.name}(${p.model}, ${p.thinking})` : 'none');

// Request object (from the CLI or an agent that turned a sentence into flags):
//   { only?: spec, prefer?: spec, writer?: spec, reviewer?: spec, allowFallback?: bool }
export function parseRequest(req = {}, policy) {
  const given = ['only', 'prefer', 'writer'].filter((k) => req[k]);
  if (given.length > 1) throw new Error(`use only one of only / prefer / writer (got ${given.join(', ')})`);
  if (req.reviewer && (req.only || req.prefer)) throw new Error('reviewer can be named together with writer, not with only/prefer');
  if (req.only) return { type: 'only', who: resolveModel(req.only, policy) };
  if (req.prefer) return { type: 'prefer', who: resolveModel(req.prefer, policy) };
  if (req.writer || req.reviewer) {
    return {
      type: 'explicit',
      writer: req.writer ? resolveModel(req.writer, policy) : null,
      reviewer: req.reviewer ? resolveModel(req.reviewer, policy) : null,
      allowFallback: Boolean(req.allowFallback),
    };
  }
  return { type: 'auto' };
}

// Retries inside one model: transient → once now; cooldown → wait, then once; invalid → once with feedback.
export async function stepWithRetries(stepOnce, who, role, { cooldownWaitSec = 180, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const tries = [];
  let feedback = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await stepOnce(who, role, { feedback });
    tries.push({ who: who.name, agent: who.agent, model: who.model, thinking: who.thinking, role, attempt, ok: r.ok, cls: r.cls ?? null, error: r.error ?? null });
    if (r.ok) return { ...r, tries };
    if (attempt === 2) break;
    if (r.cls === 'transient') { log(`${who.name} ${role}: transient error, retrying now`); continue; }
    if (r.cls === 'cooldown') { log(`${who.name} ${role}: credential on hold, waiting ${cooldownWaitSec}s`); await sleep(cooldownWaitSec * 1000); continue; }
    if (r.cls === 'invalid') { log(`${who.name} ${role}: answer rejected (${r.error}), asking once more`); feedback = r.error; continue; }
    break; // limit / blocked / timeout / other → switch (or stop, for a pinned request)
  }
  const last = tries.at(-1);
  return { ok: false, cls: last.cls, error: last.error, tries };
}

// ---------- decision ----------

export async function decideAndRun({ policy, mode = { type: 'auto' }, step, log = () => {}, sleep }) {
  const p1 = resolveModel(policy.primary.writer, policy);
  const p2 = resolveModel(policy.primary.reviewer, policy);
  const free = resolveModel(policy.freeReviewer, policy);
  const attempts = [];
  const unavailable = new Map(); // agent → reason (blocks are per account/provider)
  const run = async (who, role) => {
    const r = await stepWithRetries(step, who, role, { cooldownWaitSec: policy.cooldownWaitSec, sleep, log });
    attempts.push(...r.tries);
    if (!r.ok) unavailable.set(who.agent, `${r.cls}: ${r.error}`);
    return r;
  };
  const otherPrimary = (writer) => [p1, p2].find((p) => p.agent !== writer.agent && !unavailable.has(p.agent));
  const out = (o) => ({ ...o, attempts, unavailable: Object.fromEntries(unavailable), request: mode.type });
  const wait = (reason) => out({ status: 'waiting', path: 4, writer: null, reviewer: null, reviewed: false, draft: null, final: null, reason });

  // writer candidates
  let writerOrder;
  if (mode.type === 'only') writerOrder = [mode.who];
  else if (mode.type === 'prefer') writerOrder = [mode.who, ...[p1, p2].filter((p) => p.agent !== mode.who.agent)];
  else if (mode.type === 'explicit' && mode.writer) writerOrder = mode.allowFallback ? [mode.writer, ...[p1, p2].filter((p) => p.agent !== mode.writer.agent)] : [mode.writer];
  else writerOrder = [p1, p2];

  let writer = null;
  let draft = null;
  for (const w of writerOrder) {
    const r = await run(w, 'write');
    if (r.ok) { writer = w; draft = r.content; break; }
    log(`${describe(w)} cannot write now (${r.cls})`);
  }
  if (!draft) {
    if (mode.type === 'only') return wait(`requested model ${describe(mode.who)} is unavailable; not switching ("only")`);
    if (mode.type === 'explicit' && mode.writer && !mode.allowFallback) return wait(`requested writer ${describe(mode.writer)} is unavailable; not switching`);
    return wait('no primary model can write');
  }

  // reviewer candidates
  let reviewers;
  let strictReview = false;
  if (mode.type === 'only') { reviewers = [mode.who]; strictReview = true; }
  else if (mode.type === 'explicit' && mode.reviewer) {
    strictReview = !mode.allowFallback;
    const fallback = [otherPrimary(writer), free].filter((p) => p && p.name !== mode.reviewer.name);
    // With fallback, a switched-in writer must not end up reviewing its own draft.
    reviewers = mode.allowFallback ? [mode.reviewer, ...fallback].filter((p) => p.agent !== writer.agent) : [mode.reviewer];
  } else {
    const other = otherPrimary(writer);
    reviewers = other ? [other, free] : [free];
  }

  for (const rv of reviewers) {
    const r = await run(rv, 'review');
    if (r.ok) {
      const selfReview = rv.agent === writer.agent && rv.model === writer.model;
      // A request used exactly as asked is reported as "requested"; otherwise path 2 means the free reviewer stepped in.
      const asRequested = mode.type === 'only' || (mode.type === 'explicit' && !mode.allowFallback);
      const path = asRequested ? 'requested' : rv.name === free.name ? 2 : 1;
      return out({ status: 'final', path, writer, reviewer: rv, reviewed: true, selfReview, draft, final: r.content });
    }
    log(`${describe(rv)} cannot review now (${r.cls})`);
  }
  return out({
    status: 'final', path: strictReview ? 'requested' : 3, writer, reviewer: null, reviewed: false, draft, final: draft,
    reason: strictReview ? `requested reviewer ${describe(reviewers[0])} is unavailable; delivered unreviewed instead of switching` : undefined,
  });
}

// Human-readable label for the result.
export function labelFor(result) {
  if (result.status !== 'final') return '대기';
  if (!result.reviewed) return '미검토';
  if (result.selfReview) return '검토됨(같은 모델, 별도 세션)';
  if (result.reviewer?.family === 'gemini') return '검토됨(무료 검수)';
  return '검토됨';
}
