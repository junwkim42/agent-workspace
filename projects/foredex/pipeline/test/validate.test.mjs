import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRules, EXAMPLE_RULES_DIR, EXAMPLE_PROMPTS_DIR } from '../src/rules.mjs';
import { parseModelJson, validateDraft } from '../src/validate.mjs';

const { limits } = loadRules({ rulesDir: EXAMPLE_RULES_DIR, promptsDir: EXAMPLE_PROMPTS_DIR });
const check = (d, name) => validateDraft(d, limits).checks.find((c) => c.name === name);

test('title+summary는 joiner까지 합쳐 985 이하', () => {
  // "T" + "\n\n" + summary 982자 = 985
  const ok = { title: 'T', summary: 's'.repeat(982), comment: 'c' };
  assert.equal(check(ok, 'length:quoteRepost').count, 985);
  assert.equal(check(ok, 'length:quoteRepost').ok, true);
  const over = { ...ok, summary: 's'.repeat(983) };
  assert.equal(check(over, 'length:quoteRepost').ok, false);
  assert.equal(validateDraft(over, limits).ok, false);
});

test('comment는 X 기준 280 이하', () => {
  const base = { title: 'T', summary: 'S' };
  assert.equal(check({ ...base, comment: 'c'.repeat(280) }, 'length:comment').ok, true);
  assert.equal(check({ ...base, comment: 'c'.repeat(281) }, 'length:comment').ok, false);
  // 이모지 하나가 2로 세어져 279자 + 이모지 = 281
  assert.equal(check({ ...base, comment: 'c'.repeat(279) + '🚀' }, 'length:comment').ok, false);
});

test('필드가 비면 실패', () => {
  const r = validateDraft({ title: 'T', summary: '  ', comment: 'c' }, limits);
  assert.equal(r.ok, false);
  assert.equal(r.checks.find((c) => c.name === 'field:summary').ok, false);
});

test('모델 응답에서 JSON을 꺼낸다', () => {
  assert.deepEqual(parseModelJson('```json\n{"title":"a"}\n```'), { title: 'a' });
  assert.deepEqual(parseModelJson('Here you go: {"title":"a"}'), { title: 'a' });
  assert.throws(() => parseModelJson('no json'));
});
