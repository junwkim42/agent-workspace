// Shared job memory for all agents (plan A4).
//
// One SQLite database (WAL) holds, per job: the original sources (immutable, stored by hash),
// every result version (immutable; a change is a new version), the user's instructions and decisions,
// and each run with its agent, model and tool versions. Any agent can pick up a job from its ID alone.
//
// Guarantees, enforced in the database:
// - Sources and versions cannot be updated or deleted (triggers).
// - Only one run holds a job at a time (lease). An expired lease can be taken over; the old run is marked aborted.
// - A run commits at most one version (versions.run_id is UNIQUE), and only on top of the version it started
//   from, so a crashed or duplicated run can never confirm the same result twice.

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const DEFAULT_DATA_DIR = path.join(ROOT, 'data');
const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources(
  id TEXT PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK(kind IN ('text','image','binary')),
  mime TEXT, bytes INTEGER NOT NULL, original_name TEXT, origin TEXT, stored_path TEXT NOT NULL, text TEXT,
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','running','waiting_user','done','failed','canceled')),
  latest_version INTEGER NOT NULL DEFAULT 0, lease_run_id INTEGER, lease_expires_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS job_sources(
  job_id TEXT NOT NULL REFERENCES jobs(id), source_id TEXT NOT NULL REFERENCES sources(id),
  role TEXT NOT NULL DEFAULT 'input', added_at TEXT NOT NULL, PRIMARY KEY(job_id, source_id));
CREATE TABLE IF NOT EXISTS notes(
  id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES jobs(id), created_at TEXT NOT NULL,
  author TEXT NOT NULL CHECK(author IN ('user','system','agent')),
  type TEXT NOT NULL CHECK(type IN ('instruction','decision','note')),
  scope TEXT NOT NULL DEFAULT 'job' CHECK(scope IN ('job','persistent')),
  text TEXT NOT NULL, run_id INTEGER);
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES jobs(id),
  started_at TEXT NOT NULL, ended_at TEXT, agent TEXT NOT NULL, model TEXT, runtime TEXT, tools TEXT,
  status TEXT NOT NULL CHECK(status IN ('running','ok','error','timeout','aborted')),
  base_version INTEGER NOT NULL, output_version INTEGER, instruction_note_id INTEGER, error TEXT, usage TEXT, session TEXT);
CREATE TABLE IF NOT EXISTS versions(
  job_id TEXT NOT NULL REFERENCES jobs(id), version INTEGER NOT NULL, created_at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('result','user_edit')), content TEXT NOT NULL, sha256 TEXT NOT NULL,
  parent_version INTEGER NOT NULL, run_id INTEGER UNIQUE, author TEXT NOT NULL,
  PRIMARY KEY(job_id, version));
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(job_id UNINDEXED, ref UNINDEXED, kind UNINDEXED, body, tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS versions_no_update BEFORE UPDATE ON versions BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS versions_no_delete BEFORE DELETE ON versions BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS sources_no_update BEFORE UPDATE ON sources BEGIN SELECT RAISE(ABORT, 'sources are immutable'); END;
CREATE TRIGGER IF NOT EXISTS sources_no_delete BEFORE DELETE ON sources BEGIN SELECT RAISE(ABORT, 'sources are immutable'); END;
`;

export class LeaseError extends Error { constructor(m) { super(m); this.name = 'LeaseError'; } }
export class ConflictError extends Error { constructor(m) { super(m); this.name = 'ConflictError'; } }

const now = () => new Date().toISOString();
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const IMAGE_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.html', '.htm', '.xml', '.yaml', '.yml', '.log']);

function newJobId() {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  const rnd = [...randomBytes(4)].map((b) => alphabet[b % alphabet.length]).join('');
  return `J-${d}-${rnd}`;
}

export function openStore({ dataDir = DEFAULT_DATA_DIR, dbFile = 'agent.sqlite' } = {}) {
  if (!fs.existsSync(dataDir)) {
    // Never silently create a fresh store somewhere else (e.g. when the data drive is missing).
    throw new Error(`data directory not found: ${dataDir}`);
  }
  const db = new DatabaseSync(path.join(dataDir, dbFile));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
  db.exec(SCHEMA);
  const cur = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  if (!cur) db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  else if (Number(cur.value) !== SCHEMA_VERSION) throw new Error(`unsupported schema version ${cur.value}`);
  return new Store(db, dataDir);
}

export class Store {
  constructor(db, dataDir) {
    this.db = db;
    this.dataDir = dataDir;
  }

  close() { this.db.close(); }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---- sources (immutable originals) ----
  addSourceFile(filePath, { origin = null } = {}) {
    const buf = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const kind = IMAGE_EXT[ext] ? 'image' : TEXT_EXT.has(ext) ? 'text' : 'binary';
    return this.addSourceBuffer(buf, { kind, mime: IMAGE_EXT[ext] ?? (kind === 'text' ? 'text/plain' : 'application/octet-stream'), originalName: path.basename(filePath), origin: origin ?? path.resolve(filePath), ext });
  }

  addSourceBuffer(buf, { kind, mime, originalName, origin, ext = '' }) {
    const hash = sha256(buf);
    const existing = this.db.prepare('SELECT * FROM sources WHERE sha256 = ?').get(hash);
    if (existing) return existing;
    const rel = path.join('sources', hash.slice(0, 2), `${hash}${ext}`);
    const abs = path.join(this.dataDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (!fs.existsSync(abs)) fs.writeFileSync(abs, buf);
    const id = `S-${hash.slice(0, 12)}`;
    const text = kind === 'text' ? buf.toString('utf8').replace(/^﻿/, '') : null;
    this.tx(() => {
      this.db.prepare(`INSERT INTO sources(id, sha256, kind, mime, bytes, original_name, origin, stored_path, text, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, hash, kind, mime, buf.length, originalName ?? null, origin ?? null, rel, text, now());
      if (text) this.db.prepare('INSERT INTO search(job_id, ref, kind, body) VALUES (?,?,?,?)').run('', id, 'source', text);
    });
    return this.db.prepare('SELECT * FROM sources WHERE id = ?').get(id);
  }

  sourcePath(source) { return path.join(this.dataDir, source.stored_path); }

  // ---- jobs ----
  createJob({ project, title, sourceIds = [] }) {
    const id = newJobId();
    const t = now();
    this.tx(() => {
      this.db.prepare("INSERT INTO jobs(id, project, title, status, created_at, updated_at) VALUES (?,?,?,'open',?,?)").run(id, project, title, t, t);
      for (const s of sourceIds) this.db.prepare("INSERT INTO job_sources(job_id, source_id, role, added_at) VALUES (?,?,'input',?)").run(id, s, t);
    });
    return this.job(id);
  }

  findJob(project, title) {
    return this.db.prepare('SELECT * FROM jobs WHERE project = ? AND title = ? ORDER BY created_at DESC LIMIT 1').get(project, title) ?? null;
  }

  attachSource(jobId, sourceId, role = 'input') {
    this.db.prepare('INSERT OR IGNORE INTO job_sources(job_id, source_id, role, added_at) VALUES (?,?,?,?)').run(jobId, sourceId, role, now());
  }

  job(id) {
    const j = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
    if (!j) throw new Error(`job not found: ${id}`);
    return j;
  }

  jobSources(jobId) {
    return this.db.prepare('SELECT s.*, js.role FROM job_sources js JOIN sources s ON s.id = js.source_id WHERE js.job_id = ? ORDER BY js.added_at, s.id').all(jobId);
  }

  setStatus(jobId, status) {
    this.db.prepare('UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), jobId);
  }

  // ---- notes: instructions and decisions ----
  addNote(jobId, { author = 'user', type = 'instruction', scope = 'job', text, runId = null }) {
    this.job(jobId);
    const r = this.db.prepare('INSERT INTO notes(job_id, created_at, author, type, scope, text, run_id) VALUES (?,?,?,?,?,?,?)').run(jobId, now(), author, type, scope, text, runId);
    this.db.prepare('INSERT INTO search(job_id, ref, kind, body) VALUES (?,?,?,?)').run(jobId, `note:${r.lastInsertRowid}`, type, text);
    return Number(r.lastInsertRowid);
  }

  notes(jobId) { return this.db.prepare('SELECT * FROM notes WHERE job_id = ? ORDER BY id').all(jobId); }

  // ---- versions ----
  version(jobId, n) {
    const j = this.job(jobId);
    const v = n ?? j.latest_version;
    if (!v) return null;
    return this.db.prepare('SELECT * FROM versions WHERE job_id = ? AND version = ?').get(jobId, v) ?? null;
  }

  versions(jobId) { return this.db.prepare('SELECT job_id, version, created_at, kind, sha256, parent_version, run_id, author, length(content) AS chars FROM versions WHERE job_id = ? ORDER BY version').all(jobId); }

  // A person's direct edit: a new version on top of the latest, outside any run.
  addUserEdit(jobId, content, { baseVersion } = {}) {
    return this.tx(() => {
      const j = this.job(jobId);
      if (j.lease_run_id && j.lease_expires_at > now()) throw new LeaseError(`job ${jobId} is being worked on by run ${j.lease_run_id}`);
      if (baseVersion !== undefined && baseVersion !== j.latest_version) throw new ConflictError(`latest is v${j.latest_version}, edit was based on v${baseVersion}`);
      return this.#insertVersion(j, content, { kind: 'user_edit', runId: null, author: 'user' });
    });
  }

  #insertVersion(j, content, { kind, runId, author }) {
    const v = j.latest_version + 1;
    const t = now();
    this.db.prepare('INSERT INTO versions(job_id, version, created_at, kind, content, sha256, parent_version, run_id, author) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(j.id, v, t, kind, content, sha256(Buffer.from(content, 'utf8')), j.latest_version, runId, author);
    this.db.prepare('UPDATE jobs SET latest_version = ?, updated_at = ? WHERE id = ?').run(v, t, j.id);
    this.db.prepare('INSERT INTO search(job_id, ref, kind, body) VALUES (?,?,?,?)').run(j.id, `v${v}`, 'version', content);
    return v;
  }

  // ---- runs (lease + exactly-once commit) ----
  // instructionText: recorded as the user's instruction in the same transaction, so a refused run leaves no note.
  startRun(jobId, { agent, model = null, runtime = null, tools = null, instructionNoteId = null, instructionText = null, session = null, leaseSec = 900 }) {
    return this.tx(() => {
      const j = this.job(jobId);
      const t = now();
      if (j.lease_run_id) {
        if (j.lease_expires_at > t) throw new LeaseError(`job ${jobId} is held by run ${j.lease_run_id} until ${j.lease_expires_at}`);
        this.db.prepare("UPDATE runs SET status = 'aborted', ended_at = ?, error = 'lease expired' WHERE id = ? AND status = 'running'").run(t, j.lease_run_id);
      }
      if (instructionText && !instructionNoteId) {
        const n = this.db.prepare("INSERT INTO notes(job_id, created_at, author, type, scope, text) VALUES (?,?,'user','instruction','job',?)").run(jobId, t, instructionText);
        instructionNoteId = Number(n.lastInsertRowid);
        this.db.prepare('INSERT INTO search(job_id, ref, kind, body) VALUES (?,?,?,?)').run(jobId, `note:${instructionNoteId}`, 'instruction', instructionText);
      }
      const r = this.db.prepare(`INSERT INTO runs(job_id, started_at, agent, model, runtime, tools, status, base_version, instruction_note_id, session)
        VALUES (?,?,?,?,?,?,'running',?,?,?)`).run(jobId, t, agent, model, runtime, tools ? JSON.stringify(tools) : null, j.latest_version, instructionNoteId, session);
      const runId = Number(r.lastInsertRowid);
      const expires = new Date(Date.now() + leaseSec * 1000).toISOString();
      this.db.prepare("UPDATE jobs SET lease_run_id = ?, lease_expires_at = ?, status = 'running', updated_at = ? WHERE id = ?").run(runId, expires, t, jobId);
      return { runId, baseVersion: j.latest_version, instructionNoteId };
    });
  }

  commitRun(runId, content, { model = null, usage = null, author = null } = {}) {
    return this.tx(() => {
      const run = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
      if (!run) throw new Error(`run not found: ${runId}`);
      if (run.status !== 'running') throw new ConflictError(`run ${runId} is ${run.status}; it cannot commit`);
      const j = this.job(run.job_id);
      if (j.lease_run_id !== runId) throw new LeaseError(`run ${runId} no longer holds job ${j.id}`);
      if (j.latest_version !== run.base_version) throw new ConflictError(`job ${j.id} moved from v${run.base_version} to v${j.latest_version}`);
      const v = this.#insertVersion(j, content, { kind: 'result', runId, author: author ?? run.agent });
      const t = now();
      this.db.prepare("UPDATE runs SET status = 'ok', ended_at = ?, output_version = ?, model = COALESCE(?, model), usage = ? WHERE id = ?")
        .run(t, v, model, usage ? JSON.stringify(usage) : null, runId);
      this.db.prepare("UPDATE jobs SET lease_run_id = NULL, lease_expires_at = NULL, status = 'open', updated_at = ? WHERE id = ?").run(t, j.id);
      return v;
    });
  }

  failRun(runId, { status = 'error', error = null, model = null, usage = null } = {}) {
    return this.tx(() => {
      const run = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
      if (!run || run.status !== 'running') return false;
      const t = now();
      this.db.prepare('UPDATE runs SET status = ?, ended_at = ?, error = ?, model = COALESCE(?, model), usage = ? WHERE id = ?').run(status, t, error, model, usage ? JSON.stringify(usage) : null, runId);
      this.db.prepare("UPDATE jobs SET lease_run_id = NULL, lease_expires_at = NULL, status = 'open', updated_at = ? WHERE id = ? AND lease_run_id = ?").run(t, run.job_id, runId);
      return true;
    });
  }

  runs(jobId) { return this.db.prepare('SELECT * FROM runs WHERE job_id = ? ORDER BY id').all(jobId); }

  // Usage report per agent/model (plan A6: record tokens and cost where the provider reports them).
  usageReport({ since = null } = {}) {
    const rows = this.db.prepare('SELECT agent, model, status, usage, started_at, ended_at FROM runs WHERE (? IS NULL OR started_at >= ?)').all(since, since);
    const groups = new Map();
    for (const r of rows) {
      const key = `${r.agent} · ${r.model ?? '(model unknown)'}`;
      const g = groups.get(key) ?? { key, runs: 0, ok: 0, failed: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, costReported: 0, seconds: 0 };
      g.runs++;
      if (r.status === 'ok') g.ok++; else if (r.status !== 'running') g.failed++;
      const u = r.usage ? JSON.parse(r.usage) : null;
      if (u) {
        g.input += u.input ?? 0; g.output += u.output ?? 0; g.cacheRead += u.cacheRead ?? 0; g.cacheWrite += u.cacheWrite ?? 0;
        const cost = u.cost?.total ?? u.costUsd;
        if (typeof cost === 'number') { g.costUsd += cost; g.costReported++; }
      }
      if (r.ended_at) g.seconds += (Date.parse(r.ended_at) - Date.parse(r.started_at)) / 1000;
      groups.set(key, g);
    }
    return [...groups.values()].map((g) => ({ ...g, costUsd: Math.round(g.costUsd * 10000) / 10000, avgSeconds: g.runs ? Math.round(g.seconds / g.runs) : 0, seconds: Math.round(g.seconds) }));
  }

  // ---- search (FTS5 trigram: works for Korean/Chinese/Japanese substrings; queries need >= 3 characters) ----
  search(query, { limit = 20 } = {}) {
    const q = `"${String(query).replace(/"/g, '""')}"`;
    return this.db.prepare(`SELECT job_id, ref, kind, snippet(search, 3, '[', ']', '…', 12) AS snippet FROM search WHERE search MATCH ? LIMIT ?`).all(q, limit);
  }
}
