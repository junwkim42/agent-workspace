// 초안 JSON 파일(또는 모델 응답 텍스트)의 필수 필드와 길이 상한을 검사한다.
// 사용: npm run check -- <파일>
// 종료 코드: 0 통과, 1 상한 초과·필드 누락, 2 파일·형식 오류

import fs from 'node:fs';
import { loadRules } from '../src/rules.mjs';
import { parseModelJson, validateDraft } from '../src/validate.mjs';

const file = process.argv[2];
if (!file) {
  console.error('사용: npm run check -- <초안 파일>');
  process.exit(2);
}

let draft;
try {
  draft = parseModelJson(fs.readFileSync(file, 'utf8'));
} catch (e) {
  console.error(`읽기 실패: ${e.message}`);
  process.exit(2);
}

const rules = loadRules();
const { ok, checks } = validateDraft(draft, rules.limits);
console.log(`규칙 버전: ${rules.version}`);
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? '  ' + c.detail : ''}`);
process.exit(ok ? 0 : 1);
