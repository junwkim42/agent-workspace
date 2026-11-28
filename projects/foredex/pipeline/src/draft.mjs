// Drafting with the role and switching policy of plan A5.
//
//   path 1  normal         : primary writer drafts, the other primary model reviews
//   path 2  one is blocked : the model that still works drafts; the free reviewer (Gemini) reviews
//   path 3  no reviewer    : the working model's draft is final, marked "unreviewed"
//   path 4  nothing works  : wait
//
// A model the user names comes first:  pin:<agent>  = only that model (no switching; it also reviews its own draft)
//                                       prefer:<agent> = that model writes if it can; switching is allowed
// Extra paid usage is never enabled at any step.
//
// The decision logic (decideAndRun) takes a `step` function, so it can be tested without calling any model.

export function parseMode(s = 'auto') {
  if (s === 'auto') return { type: 'auto' };
  const m = /^(pin|prefer):([\w-]+)$/.exec(s);
  if (!m) throw new Error(`mode must be auto, pin:<agent> or prefer:<agent> (got ${s})`);
  return { type: m[1], agent: m[2] };
}

// Retries inside one model: transient → once now; cooldown → wait, then once; invalid → once with feedback.
export async function stepWithRetries(stepOnce, agent, role, { cooldownWaitSec = 180, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const tries = [];
  let feedback = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await stepOnce(agent, role, { feedback });
    tries.push({ agent, role, attempt, ok: r.ok, cls: r.cls ?? null, error: r.error ?? null });
    if (r.ok) return { ...r, tries };
    if (attempt === 2) break;
    if (r.cls === 'transient') { log(`${agent} ${role}: transient error, retrying now`); continue; }
    if (r.cls === 'cooldown') { log(`${agent} ${role}: credential on hold, waiting ${cooldownWaitSec}s`); await sleep(cooldownWaitSec * 1000); continue; }
    if (r.cls === 'invalid') { log(`${agent} ${role}: answer rejected (${r.error}), asking once more`); feedback = r.error; continue; }
    break; // limit / blocked / timeout / other → switch
  }
  const last = tries.at(-1);
  return { ok: false, cls: last.cls, error: last.error, tries };
}

export async function decideAndRun({ policy, mode = { type: 'auto' }, step, log = () => {}, sleep }) {
  const [p1, p2] = [policy.primary.writer, policy.primary.reviewer];
  const free = policy.freeReviewer;
  const attempts = [];
  const unavailable = new Map(); // agent → reason
  const run = async (agent, role) => {
    const r = await stepWithRetries(step, agent, role, { cooldownWaitSec: policy.cooldownWaitSec, sleep, log });
    attempts.push(...r.tries);
    if (!r.ok) unavailable.set(agent, `${r.cls}: ${r.error}`);
    return r;
  };

  // 1) writer
  let writerOrder;
  if (mode.type === 'pin') writerOrder = [mode.agent];
  else if (mode.type === 'prefer') writerOrder = [mode.agent, ...[p1, p2].filter((a) => a !== mode.agent)];
  else writerOrder = [p1, p2];
  let writer = null;
  let draft = null;
  for (const a of writerOrder) {
    const r = await run(a, 'write');
    if (r.ok) { writer = a; draft = r.content; break; }
    log(`${a} cannot write now (${r.cls})`);
  }
  if (!draft) {
    return { status: 'waiting', path: 4, writer: null, reviewer: null, reviewed: false, draft: null, final: null, attempts, unavailable: Object.fromEntries(unavailable), reason: mode.type === 'pin' ? `pinned model ${mode.agent} is unavailable; not switching` : 'no primary model can write' };
  }

  // 2) reviewer
  let reviewers;
  if (mode.type === 'pin') reviewers = [mode.agent];
  else {
    const other = [p1, p2].find((a) => a !== writer && !unavailable.has(a));
    reviewers = other ? [other, free] : [free];
  }
  for (const a of reviewers) {
    const r = await run(a, 'review');
    if (r.ok) {
      const path = mode.type === 'pin' ? 1 : a === free ? 2 : 1;
      return { status: 'final', path, writer, reviewer: a, reviewed: true, selfReview: a === writer, draft, final: r.content, attempts, unavailable: Object.fromEntries(unavailable) };
    }
    log(`${a} cannot review now (${r.cls})`);
  }
  // 3) no reviewer available → the draft is final, unreviewed
  return { status: 'final', path: 3, writer, reviewer: null, reviewed: false, draft, final: draft, attempts, unavailable: Object.fromEntries(unavailable) };
}
