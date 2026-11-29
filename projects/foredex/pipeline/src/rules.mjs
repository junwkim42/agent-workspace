// 규칙 파일(rules/)과 지시문 틀(prompts/)을 읽어 모델에게 보낼 지시문을 조립한다.
// 규칙을 바꾸려면 이 코드가 아니라 rules/·prompts/ 파일을 고친다.
//
// 어느 폴더를 읽나 (앞의 것이 있으면 그것):
//   1. 환경변수 FOREDEX_RULES_DIR / FOREDEX_PROMPTS_DIR
//   2. <작업 폴더>/private/foredex/rules, prompts  — 실제 운영 규칙(공개 저장소에 올리지 않음)
//   3. projects/foredex/rules.example, prompts.example — 공개 예시

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { COUNTERS } from './count.mjs';
import { checkCommentStyle, describePlan, describeBanned } from './comment.mjs';

const WORKSPACE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
export const EXAMPLE_RULES_DIR = fileURLToPath(new URL('../../rules.example/', import.meta.url));
export const EXAMPLE_PROMPTS_DIR = fileURLToPath(new URL('../../prompts.example/', import.meta.url));
const PRIVATE_RULES_DIR = path.join(WORKSPACE_ROOT, 'private', 'foredex', 'rules');
const PRIVATE_PROMPTS_DIR = path.join(WORKSPACE_ROOT, 'private', 'foredex', 'prompts');

const pick = (envName, privateDir, exampleDir) =>
  process.env[envName] || (fs.existsSync(privateDir) ? privateDir : exampleDir);
export const DEFAULT_RULES_DIR = pick('FOREDEX_RULES_DIR', PRIVATE_RULES_DIR, EXAMPLE_RULES_DIR);
export const DEFAULT_PROMPTS_DIR = pick('FOREDEX_PROMPTS_DIR', PRIVATE_PROMPTS_DIR, EXAMPLE_PROMPTS_DIR);

const RULE_FILES = ['shared.md', 'title.md', 'summary.md', 'comment.md', 'review.md', 'limits.json'];
const OPTIONAL_RULE_FILES = ['comment-style.json']; // comment options and checks (src/comment.mjs); absent = one plain comment
const PROMPT_FILES = ['writer.md', 'reviewer.md'];
export const OUTPUT_FIELDS = ['title', 'summary', 'comment'];
const EMPTY_RULE = '(No specific rules yet. Follow the rules for all fields and the length limits.)';

const readText = (file) => fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');

// 편집 메모(<!-- -->)와 맨 앞 제목 줄을 지우고 남은 규칙 본문만 돌려준다.
export function cleanRule(md) {
  return md
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\s*# [^\n]*\n/, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function checkLimits(limits) {
  const problems = [];
  for (const [name, lim] of Object.entries(limits)) {
    const where = `rules/limits.json의 "${name}"`;
    if (!Array.isArray(lim.fields) || lim.fields.length === 0) problems.push(`${where}: fields는 비어 있지 않은 배열이어야 한다.`);
    else for (const f of lim.fields) if (!OUTPUT_FIELDS.includes(f)) problems.push(`${where}: 알 수 없는 필드 ${f} (가능: ${OUTPUT_FIELDS.join(', ')})`);
    if (typeof lim.joiner !== 'string') problems.push(`${where}: joiner는 문자열이어야 한다.`);
    if (!Number.isInteger(lim.maxChars) || lim.maxChars <= 0) problems.push(`${where}: maxChars는 양의 정수여야 한다.`);
    if (!(lim.counting in COUNTERS)) problems.push(`${where}: counting은 ${Object.keys(COUNTERS).join(', ')} 중 하나여야 한다.`);
  }
  if (problems.length) throw new Error(problems.join('\n'));
  return limits;
}

export function loadRules({ rulesDir = DEFAULT_RULES_DIR, promptsDir = DEFAULT_PROMPTS_DIR } = {}) {
  const raw = {};
  for (const f of RULE_FILES) raw[`rules/${f}`] = readText(path.join(rulesDir, f));
  for (const f of OPTIONAL_RULE_FILES) if (fs.existsSync(path.join(rulesDir, f))) raw[`rules/${f}`] = readText(path.join(rulesDir, f));
  for (const f of PROMPT_FILES) raw[`prompts/${f}`] = readText(path.join(promptsDir, f));

  let limits;
  try {
    limits = JSON.parse(raw['rules/limits.json']);
  } catch (e) {
    throw new Error(`rules/limits.json을 읽을 수 없다(JSON 형식 오류): ${e.message}`);
  }
  checkLimits(limits);
  let commentStyle = null;
  if (raw['rules/comment-style.json']) {
    try { commentStyle = JSON.parse(raw['rules/comment-style.json']); } catch (e) { throw new Error(`rules/comment-style.json을 읽을 수 없다(JSON 형식 오류): ${e.message}`); }
    checkCommentStyle(commentStyle);
  }

  const hash = createHash('sha256');
  for (const key of Object.keys(raw).sort()) hash.update(`${key}\0${raw[key]}\0`);

  return {
    version: hash.digest('hex').slice(0, 12),
    source: { rulesDir, promptsDir },
    limits,
    commentStyle,
    sections: {
      shared: cleanRule(raw['rules/shared.md']),
      title: cleanRule(raw['rules/title.md']),
      summary: cleanRule(raw['rules/summary.md']),
      comment: cleanRule(raw['rules/comment.md']),
      review: cleanRule(raw['rules/review.md']),
    },
    templates: {
      writer: cleanTemplate(raw['prompts/writer.md']),
      reviewer: cleanTemplate(raw['prompts/reviewer.md']),
    },
  };
}

const cleanTemplate = (md) => md.replace(/<!--[\s\S]*?-->/g, '').trim();

const COUNTING_TEXT = {
  utf16: 'characters',
  codepoints: 'characters',
  'x-weighted': 'characters as X counts them (Latin letters, digits and most punctuation count 1; emoji, the ellipsis character and non-Latin characters count 2; each URL counts 23)',
};

export function describeLimits(limits) {
  return Object.values(limits)
    .map((lim) => {
      const parts = lim.fields.join(' + ');
      const join = lim.fields.length > 1 ? `, including the ${JSON.stringify(lim.joiner)} that joins them` : '';
      return `- ${parts}${join}: at most ${lim.maxChars} ${COUNTING_TEXT[lim.counting]}.`;
    })
    .join('\n');
}

// <post>·<translation> 구분 태그를 본문이 닫아 버리지 못하게 한다.
const fenceTag = (tag, text) => text.replace(new RegExp(`</?${tag}\\b`, 'gi'), (m) => m.replace('<', '&lt;'));
const fencePost = (text) => fenceTag('post', text);

// plan/recent/context are for the comment options (src/comment.mjs); context is the operator's market notes.
export function renderPrompt(role, rules, { post, draft, plan = null, recent = [], context = '' } = {}) {
  const template = rules.templates[role];
  if (!template) throw new Error(`알 수 없는 역할: ${role} (writer 또는 reviewer)`);
  if (!post) throw new Error('post가 필요하다.');
  if (role === 'reviewer' && !draft) throw new Error('검토 지시문에는 draft가 필요하다.');

  const values = {
    ...Object.fromEntries(Object.entries(rules.sections).map(([k, v]) => [k, v || EMPTY_RULE])),
    limits: describeLimits(rules.limits),
    post_author: post.author ?? 'unknown',
    post_url: post.url ?? 'unknown',
    post_time: post.postedAt ?? 'unknown',
    post_images: post.images?.length ? `${post.images.length} image(s), provided separately` : 'none',
    post_text: fencePost(post.text ?? ''),
    post_translation: post.translation ? fenceTag('translation', post.translation) : '(none)',
    draft: draft ? JSON.stringify(pickDraft(draft), null, 2) : '',
    comment_plan: describePlan(plan, recent, rules.commentStyle ?? {}),
    comment_banned: describeBanned(rules.commentStyle) || '(none)',
    context: context?.trim() ? context.trim() : '(none)',
  };

  // 한 번에 치환해 게시물 본문 속의 {{...}}가 다시 치환되지 않게 한다.
  return template.replace(/\{\{(\w+)\}\}/g, (m, name) => {
    if (!(name in values)) throw new Error(`prompts/${role}.md: 알 수 없는 자리 {{${name}}}`);
    return values[name];
  });
}

const pickDraft = (d) => ({ ...Object.fromEntries(OUTPUT_FIELDS.map((f) => [f, d[f] ?? ''])), ...(Array.isArray(d.comments) ? { comments: d.comments } : {}) });
