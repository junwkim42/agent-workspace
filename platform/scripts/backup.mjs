// Snapshots, verification and restore (plan A6).
//
//   node backup.mjs snapshot [--keep 7]               consistent snapshot into snapshots/<stamp>/
//   node backup.mjs verify <snapshot>                 re-hash every file, check the DB copy
//   node backup.mjs restore <snapshot> <emptyDir>     restore into an empty folder and compare with the manifest
//   node backup.mjs copy <snapshot> <destDir> [--keep N]  copy a snapshot to an independent backup location and verify there
//   node backup.mjs run --to <destDir> [--keep-local 7] [--keep-remote 30]   snapshot + copy + verify + retention (scheduled use)
//   node backup.mjs list
//
// Included: the job store (data/agent.sqlite, copied with VACUUM INTO so it is consistent while in use), everything
// else under data/ (originals, collected posts, run records), outputs/, each agent workspace's AGENTS.md, and the
// local-only private/ repository as a Git bundle.
// Excluded on purpose: state/ (sign-ins, tokens, API keys), runtime/ (installed tools, caches), logs/.
// After a restore, sign-ins are redone; nothing secret is ever written into a snapshot.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SNAP_DIR = path.join(ROOT, 'snapshots');
const LIVE_DB = path.join(ROOT, 'data', 'agent.sqlite');

const sha256File = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const sha256Text = (t) => createHash('sha256').update(Buffer.from(t, 'utf8')).digest('hex');
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

function* walk(dir, base = dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, base);
    else if (e.isFile()) yield path.relative(base, p);
  }
}

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

// Facts about a job-store database that a restore must reproduce exactly.
export function dbFacts(dbFile) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
    const count = (t) => db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n;
    const latest = db.prepare('SELECT j.id AS job, j.latest_version AS v, v.sha256 FROM jobs j LEFT JOIN versions v ON v.job_id = j.id AND v.version = j.latest_version ORDER BY j.id').all();
    const versionHashesOk = db.prepare('SELECT content, sha256 FROM versions').all().every((r) => sha256Text(r.content) === r.sha256);
    const sources = db.prepare('SELECT id, sha256, stored_path FROM sources ORDER BY id').all();
    const decisions = db.prepare("SELECT count(*) AS n FROM notes WHERE type = 'decision'").get().n;
    return {
      integrity, versionHashesOk,
      counts: { jobs: count('jobs'), versions: count('versions'), sources: count('sources'), notes: count('notes'), runs: count('runs') },
      decisions, latest: latest.map((r) => ({ ...r, sha256: r.sha256 ?? null })), sources,
    };
  } finally {
    db.close();
  }
}

function snapshot({ keep = 7 } = {}) {
  if (!fs.existsSync(path.join(ROOT, 'data'))) throw new Error('data folder not found: is the data drive connected? No snapshot taken.');
  const dir = path.join(SNAP_DIR, stamp());
  const files = path.join(dir, 'files');
  fs.mkdirSync(files, { recursive: true });
  const items = [];
  const add = (rel, src) => { const dest = path.join(files, rel); copyFile(src, dest); items.push({ path: rel.replace(/\\/g, '/'), bytes: fs.statSync(dest).size, sha256: sha256File(dest) }); };

  // 1) job store: consistent copy while it may be in use
  const dbCopy = path.join(dir, 'agent.sqlite');
  if (fs.existsSync(LIVE_DB)) {
    const live = new DatabaseSync(LIVE_DB);
    live.exec('PRAGMA busy_timeout = 10000');
    live.exec(`VACUUM INTO '${dbCopy.replace(/'/g, "''")}'`);
    live.close();
  }
  // 2) the rest of data/, outputs/, agent policies
  for (const rel of walk(path.join(ROOT, 'data'))) {
    if (/^agent\.sqlite(-wal|-shm)?$/.test(rel)) continue;
    add(path.join('data', rel), path.join(ROOT, 'data', rel));
  }
  for (const rel of walk(path.join(ROOT, 'outputs'))) add(path.join('outputs', rel), path.join(ROOT, 'outputs', rel));
  const wsRoot = path.join(ROOT, 'workspace');
  if (fs.existsSync(wsRoot)) for (const a of fs.readdirSync(wsRoot)) {
    const f = path.join(wsRoot, a, 'AGENTS.md');
    if (fs.existsSync(f)) add(path.join('workspace', a, 'AGENTS.md'), f);
  }
  // 3) private repository as a bundle
  let git = {};
  const priv = path.join(ROOT, 'private');
  if (fs.existsSync(path.join(priv, '.git'))) {
    const bundle = path.join(files, 'private.bundle');
    execFileSync('git', ['-C', priv, 'bundle', 'create', bundle, '--all'], { stdio: 'ignore' });
    items.push({ path: 'private.bundle', bytes: fs.statSync(bundle).size, sha256: sha256File(bundle) });
    git.private = execFileSync('git', ['-C', priv, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    git.privateUncommitted = execFileSync('git', ['-C', priv, 'status', '--porcelain'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length;
  }
  try { git.public = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a repo */ }

  const manifest = {
    kind: 'agentworkspace-snapshot', version: 1, createdAt: new Date().toISOString(),
    db: fs.existsSync(dbCopy) ? { file: 'agent.sqlite', sha256: sha256File(dbCopy), ...dbFacts(dbCopy) } : null,
    items, git,
    excluded: ['state/ (sign-ins, tokens, API keys)', 'runtime/ (installed tools, caches)', 'logs/', 'workspace/* except AGENTS.md'],
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  const totalBytes = items.reduce((n, i) => n + i.bytes, 0) + (manifest.db ? fs.statSync(dbCopy).size : 0);
  console.log(`snapshot ${path.relative(ROOT, dir)} · files ${items.length} · ${(totalBytes / 1048576).toFixed(1)} MiB · db ${manifest.db ? `${manifest.db.integrity}, ${JSON.stringify(manifest.db.counts)}` : 'none'}${git.privateUncommitted ? ` · warning: private has ${git.privateUncommitted} uncommitted change(s) not in the bundle` : ''}`);

  // retention: keep the newest N snapshots on this drive (independent copies are handled by `copy`)
  const all = listSnapshots();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) {
    fs.rmSync(path.join(SNAP_DIR, old), { recursive: true, force: true });
    console.log(`removed old snapshot ${old} (keep ${keep})`);
  }
  return dir;
}

function listSnapshots() {
  if (!fs.existsSync(SNAP_DIR)) return [];
  return fs.readdirSync(SNAP_DIR).filter((d) => /^\d{8}-\d{6}$/.test(d) && fs.existsSync(path.join(SNAP_DIR, d, 'manifest.json'))).sort();
}

const resolveSnap = (s) => (fs.existsSync(s) ? path.resolve(s) : path.join(SNAP_DIR, s));
const readManifest = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

export function verify(dir) {
  const m = readManifest(dir);
  const problems = [];
  for (const it of m.items) {
    const f = path.join(dir, 'files', it.path);
    if (!fs.existsSync(f)) problems.push(`missing ${it.path}`);
    else if (sha256File(f) !== it.sha256) problems.push(`hash mismatch ${it.path}`);
  }
  if (m.db) {
    const f = path.join(dir, m.db.file);
    if (!fs.existsSync(f)) problems.push('missing db');
    else {
      if (sha256File(f) !== m.db.sha256) problems.push('db hash mismatch');
      const facts = dbFacts(f);
      if (facts.integrity !== 'ok') problems.push(`db integrity: ${facts.integrity}`);
    }
  }
  return { ok: problems.length === 0, problems, items: m.items.length };
}

function restore(snapDir, target) {
  if (fs.existsSync(target) && fs.readdirSync(target).length) throw new Error(`target is not empty: ${target}`);
  const v = verify(snapDir);
  if (!v.ok) throw new Error(`snapshot failed verification: ${v.problems.slice(0, 5).join('; ')}`);
  const m = readManifest(snapDir);
  fs.mkdirSync(target, { recursive: true });
  for (const it of m.items) {
    if (it.path === 'private.bundle') continue;
    copyFile(path.join(snapDir, 'files', it.path), path.join(target, it.path));
  }
  if (m.db) copyFile(path.join(snapDir, m.db.file), path.join(target, 'data', 'agent.sqlite'));
  if (m.items.some((i) => i.path === 'private.bundle')) {
    execFileSync('git', ['clone', '--quiet', path.join(snapDir, 'files', 'private.bundle'), path.join(target, 'private')], { stdio: 'ignore' });
  }

  // compare the restored tree with the manifest
  const checks = [];
  const check = (name, ok, detail = '') => checks.push({ name, ok, detail });
  const mismatched = m.items.filter((it) => it.path !== 'private.bundle' && sha256File(path.join(target, it.path)) !== it.sha256);
  check('restored files match manifest hashes', mismatched.length === 0, `${m.items.length - 1 - mismatched.length}/${m.items.length - 1}`);
  if (m.db) {
    const facts = dbFacts(path.join(target, 'data', 'agent.sqlite'));
    check('db integrity_check', facts.integrity === 'ok', facts.integrity);
    check('db counts (jobs, versions, sources, notes, runs)', JSON.stringify(facts.counts) === JSON.stringify(m.db.counts), JSON.stringify(facts.counts));
    check('decision records', facts.decisions === m.db.decisions, `${facts.decisions}`);
    check('latest version of every job (hash)', JSON.stringify(facts.latest) === JSON.stringify(m.db.latest), `${facts.latest.length} job(s)`);
    check('every version matches its stored hash', facts.versionHashesOk);
    const badSources = facts.sources.filter((s) => { const f = path.join(target, 'data', s.stored_path); return !fs.existsSync(f) || sha256File(f) !== s.sha256; });
    check('original sources: file hash = recorded hash', badSources.length === 0, `${facts.sources.length - badSources.length}/${facts.sources.length}`);
  }
  if (m.git?.private) {
    const head = execFileSync('git', ['-C', path.join(target, 'private'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    check('private repository HEAD', head === m.git.private, head.slice(0, 7));
  }
  return checks;
}

function copyToIndependent(snapDir, dest, { keep = null } = {}) {
  const v = verify(snapDir);
  if (!v.ok) throw new Error(`snapshot failed verification: ${v.problems.slice(0, 5).join('; ')}`);
  if (!fs.existsSync(dest)) throw new Error(`backup destination not found: ${dest} (is the drive connected?) — not copied`);
  const target = path.join(dest, path.basename(snapDir));
  if (fs.existsSync(target)) throw new Error(`already exists: ${target}`);
  fs.cpSync(snapDir, target, { recursive: true });
  const again = verify(target);
  console.log(`copied to ${target} · verify at destination: ${again.ok ? 'ok' : again.problems.join('; ')}`);
  if (!again.ok) { fs.rmSync(target, { recursive: true, force: true }); return false; }
  if (keep) {
    // retention at the destination: only snapshot folders this script made (stamp name + manifest), oldest first
    const all = fs.readdirSync(dest).filter((d) => /^\d{8}-\d{6}$/.test(d) && fs.existsSync(path.join(dest, d, 'manifest.json'))).sort();
    for (const old of all.slice(0, Math.max(0, all.length - keep))) {
      fs.rmSync(path.join(dest, old), { recursive: true, force: true });
      console.log(`removed old backup ${old} (keep ${keep})`);
    }
  }
  return true;
}

// snapshot + copy to the independent location + verify there + retention on both sides; one line per run in a log
function runBackup(dest, { keepLocal = 7, keepRemote = 30 } = {}) {
  const started = Date.now();
  let line;
  try {
    const dir = snapshot({ keep: keepLocal });
    const ok = copyToIndependent(dir, dest, { keep: keepRemote });
    line = `${new Date().toISOString()} ${ok ? 'OK' : 'FAIL'} ${path.basename(dir)} -> ${dest} (${Math.round((Date.now() - started) / 1000)}s)`;
    if (!ok) process.exitCode = 1;
  } catch (e) {
    line = `${new Date().toISOString()} FAIL ${e.message}`;
    process.exitCode = 1;
  }
  const logDir = path.join(ROOT, 'logs', 'backup');
  fs.mkdirSync(logDir, { recursive: true });
  fs.appendFileSync(path.join(logDir, 'backup.log'), line + '\n', 'utf8');
  console.log(line);
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const [cmd, a, b] = process.argv.slice(2);
  const keepIdx = process.argv.indexOf('--keep');
  try {
    if (cmd === 'snapshot') snapshot({ keep: keepIdx > 0 ? Number(process.argv[keepIdx + 1]) : 7 });
    else if (cmd === 'list') for (const s of listSnapshots()) { const m = readManifest(path.join(SNAP_DIR, s)); console.log(`${s}  files ${m.items.length}  db ${m.db ? JSON.stringify(m.db.counts) : '-'}`); }
    else if (cmd === 'verify') { const r = verify(resolveSnap(a)); console.log(r.ok ? `ok (${r.items} files + db)` : r.problems.join('\n')); process.exitCode = r.ok ? 0 : 1; }
    else if (cmd === 'restore') {
      const checks = restore(resolveSnap(a), path.resolve(b));
      for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? '  ' + c.detail : ''}`);
      process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
    } else if (cmd === 'copy') { const k = process.argv.indexOf('--keep'); process.exitCode = copyToIndependent(resolveSnap(a), path.resolve(b), { keep: k > 0 ? Number(process.argv[k + 1]) : null }) ? 0 : 1; }
    else if (cmd === 'run') {
      const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
      if (!arg('--to')) throw new Error('run needs --to <destDir>');
      runBackup(path.resolve(arg('--to')), { keepLocal: Number(arg('--keep-local') ?? 7), keepRemote: Number(arg('--keep-remote') ?? 30) });
    }
    else { console.error('commands: snapshot [--keep N] | list | verify <snap> | restore <snap> <emptyDir> | copy <snap> <destDir> [--keep N] | run --to <destDir> [--keep-local N] [--keep-remote N]'); process.exitCode = 2; }
  } catch (e) {
    console.error(`${e.name}: ${e.message}`);
    process.exitCode = 1;
  }
}
