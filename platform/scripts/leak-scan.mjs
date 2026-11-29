// Scan files for secret values (plan A6: secrets stay out of logs, data, outputs and backups).
//
//   node leak-scan.mjs [path ...]            default: logs, data, outputs, snapshots under the workspace
//   node leak-scan.mjs --staged              files staged in the workspace Git repository (pre-commit check)
//
// Looks for (1) the actual secret values found in the OpenClaw config (gateway token and other keys) and
// (2) common key/token patterns. Prints file:line and the kind of hit, never the secret itself.
// Exit code 1 if anything is found.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CONFIG = path.join(ROOT, 'state', 'openclaw', 'openclaw.json');
const MAX_BYTES = 50 * 1024 * 1024;
const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.zip', '.bundle', '.exe', '.dll']);

const PATTERNS = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['OpenAI-style key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ['Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{30,}/],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['AWS key id', /\bAKIA[0-9A-Z]{16}\b/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/],
  ['bearer value', /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/],
];

function configSecrets() {
  if (!fs.existsSync(CONFIG)) return [];
  const t = fs.readFileSync(CONFIG, 'utf8');
  const out = new Set();
  for (const m of t.matchAll(/["']?([\w.-]*(?:token|secret|password|key)[\w.-]*)["']?\s*:\s*["']([^"']{12,})["']/gi)) out.add(m[2]);
  return [...out];
}

function* walk(p) {
  if (!fs.existsSync(p)) return;
  const st = fs.statSync(p);
  if (st.isFile()) { yield p; return; }
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    yield* walk(path.join(p, e.name));
  }
}

export function scanText(text, secrets) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const s of secrets) if (line.includes(s)) hits.push({ line: i + 1, kind: 'config secret value' });
    for (const [kind, re] of PATTERNS) if (re.test(line)) hits.push({ line: i + 1, kind });
  });
  return hits;
}

export function scanFiles(files, secrets = configSecrets()) {
  const results = [];
  let scanned = 0;
  for (const f of files) {
    if (SKIP_EXT.has(path.extname(f).toLowerCase())) continue;
    const st = fs.statSync(f);
    if (st.size > MAX_BYTES || st.size === 0) continue;
    const buf = fs.readFileSync(f);
    if (buf.includes(0) && !/\.(sqlite|db)$/i.test(f)) continue; // binary
    scanned++;
    for (const h of scanText(buf.toString('utf8'), secrets)) results.push({ file: path.relative(ROOT, f), ...h });
  }
  return { scanned, results, secretValues: secrets.length };
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const args = process.argv.slice(2);
  let files;
  if (args.includes('--staged')) {
    const out = execFileSync('git', ['-C', ROOT, 'diff', '--cached', '--name-only', '-z'], { encoding: 'utf8' });
    files = out.split('\0').filter(Boolean).map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f));
  } else {
    const targets = args.length ? args : ['logs', 'data', 'outputs', 'snapshots'].map((d) => path.join(ROOT, d));
    files = targets.flatMap((t) => [...walk(path.resolve(t))]);
  }
  const { scanned, results, secretValues } = scanFiles(files);
  const byKind = {};
  for (const r of results) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
  console.log(`secret values from config: ${secretValues} · files scanned: ${scanned} · hits: ${results.length}${results.length ? ' ' + JSON.stringify(byKind) : ''}`);
  for (const r of results.slice(0, 50)) console.log(`  ${r.file}:${r.line}  ${r.kind}`);
  process.exit(results.length ? 1 : 0);
}
