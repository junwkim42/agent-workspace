// 규칙을 고친 뒤 실제로 모델에게 갈 지시문을 미리 본다.
// 사용: npm run preview                 작성·검토 지시문 모두
//       npm run preview -- writer       작성 지시문만
//       npm run preview -- reviewer --post <게시물.json>

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadRules, renderPrompt } from '../src/rules.mjs';

const args = process.argv.slice(2);
const postIdx = args.indexOf('--post');
const postFile = postIdx >= 0 ? args[postIdx + 1] : fileURLToPath(new URL('../fixtures/sample-post.json', import.meta.url));
const roles = ['writer', 'reviewer'].filter((r) => args.includes(r));

const rules = loadRules();
const post = JSON.parse(fs.readFileSync(postFile, 'utf8'));
const sampleDraft = { title: '(draft title)', summary: '(draft summary)', comment: '(draft comment)' };

console.log(`규칙 버전: ${rules.version}  (규칙: ${rules.source.rulesDir}, 지시문: ${rules.source.promptsDir})\n`);
for (const role of roles.length ? roles : ['writer', 'reviewer']) {
  console.log(`=============== ${role} ===============`);
  console.log(renderPrompt(role, rules, { post, draft: sampleDraft }));
  console.log();
}
