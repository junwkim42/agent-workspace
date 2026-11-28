// 모델 응답을 JSON으로 읽고, 필수 필드와 길이 상한을 코드로 다시 검사한다.
// 모델이 길이를 지켰다고 말해도 이 검사를 통과하지 못하면 최종본으로 내보내지 않는다.

import { countChars } from './count.mjs';
import { OUTPUT_FIELDS } from './rules.mjs';

export function parseModelJson(text) {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/);
  const body = fenced ? fenced[1] : trimmed;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('응답에서 JSON 객체를 찾지 못했다.');
  return JSON.parse(body.slice(start, end + 1));
}

export function validateDraft(draft, limits) {
  const checks = [];
  for (const f of OUTPUT_FIELDS) {
    const ok = typeof draft?.[f] === 'string' && draft[f].trim().length > 0;
    checks.push({ name: `field:${f}`, ok, detail: ok ? '' : '비어 있거나 없음' });
  }
  for (const [name, lim] of Object.entries(limits)) {
    const text = lim.fields.map((f) => (typeof draft?.[f] === 'string' ? draft[f] : '')).join(lim.joiner);
    const count = countChars(text, lim.counting);
    checks.push({
      name: `length:${name}`,
      ok: count <= lim.maxChars,
      count,
      max: lim.maxChars,
      detail: `${count}/${lim.maxChars} (${lim.counting})`,
    });
  }
  return { ok: checks.every((c) => c.ok), checks };
}
