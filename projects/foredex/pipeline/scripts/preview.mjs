// 규칙을 고친 뒤 실제로 모델에게 갈 지시문을 미리 본다.
// 사용: npm run preview                 작성·검토 지시문 모두
//       npm run preview -- writer       작성 지시문만
//       npm run preview -- reviewer --post <게시물.json>
//       npm run preview -- writer --context "오늘 시장 메모"   (댓글 반응 방식에 시장 메모가 필요한 것도 포함)

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadRules, renderPrompt } from '../src/rules.mjs';
import { planComments } from '../src/comment.mjs';

const args = process.argv.slice(2);
const postIdx = args.indexOf('--post');
const postFile = postIdx >= 0 ? args[postIdx + 1] : fileURLToPath(new URL('../fixtures/sample-post.json', import.meta.url));
const roles = ['writer', 'reviewer'].filter((r) => args.includes(r));

const rules = loadRules();
const post = JSON.parse(fs.readFileSync(postFile, 'utf8'));
const ctxIdx = args.indexOf('--context');
const context = ctxIdx >= 0 ? args[ctxIdx + 1] : '';
const plan = rules.commentStyle ? planComments(rules.commentStyle, { hasContext: Boolean(context), postId: 'preview' }) : null;
const sampleDraft = plan
  ? { title: '(draft title)', summary: '(draft summary)', comments: plan.map((m) => ({ move: m.id, text: '(draft comment)' })), pick: 1 }
  : { title: '(draft title)', summary: '(draft summary)', comment: '(draft comment)' };

console.log(`규칙 버전: ${rules.version}  (규칙: ${rules.source.rulesDir}, 지시문: ${rules.source.promptsDir})\n`);
for (const role of roles.length ? roles : ['writer', 'reviewer']) {
  console.log(`=============== ${role} ===============`);
  console.log(renderPrompt(role, rules, { post, draft: sampleDraft, plan, context }));
  console.log();
}
