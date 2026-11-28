// A0 저장소 점검: 운영 자료를 데이터 드라이브에 둘 수 있는지 시험한다.
// 사용: node scripts/check-storage.mjs [--root <작업 폴더>]   (기본: 이 저장소 루트)
// 데이터 드라이브는 AGENTWS_DATA_DRIVE(기본 E:)로 정한다.
// 시험용 파일은 <root>\restore-test\a0-check-<시각> 아래에 만들고 끝나면 지운다.
// 데이터 드라이브가 연결되지 않았으면 다른 드라이브에 대신 만들지 않고 종료 코드 2로 끝낸다.

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const rootIdx = args.indexOf('--root');
const ROOT = rootIdx >= 0 ? args[rootIdx + 1] : fileURLToPath(new URL('../../', import.meta.url));
const EXPECTED_VOLUME = `${(process.env.AGENTWS_DATA_DRIVE ?? 'E:').replace(/[\\/]+$/, '').toUpperCase()}\\`;

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// 0. 위치 확인: 루트가 E에 있고 실제로 존재해야 한다. 없으면 만들지 않는다.
if (path.parse(path.resolve(ROOT)).root.toUpperCase() !== EXPECTED_VOLUME) {
  console.error(`중단: 루트 ${ROOT} 가 ${EXPECTED_VOLUME} 에 있지 않다.`);
  process.exit(2);
}
if (!fs.existsSync(ROOT)) {
  console.error(`중단: ${ROOT} 에 접근할 수 없다. ${EXPECTED_VOLUME} 연결을 확인한다. 다른 위치에 만들지 않는다.`);
  process.exit(2);
}

const work = path.join(ROOT, 'restore-test', `a0-check-${Date.now()}`);
fs.mkdirSync(work, { recursive: true });
console.log(`node ${process.version} · user ${os.userInfo().username} · work ${work}`);

try {
  // 1. 쓰기·fsync·다시 읽기·해시 대조
  {
    const buf = randomBytes(4 * 1024 * 1024);
    const file = path.join(work, 'rw.bin');
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    const a = createHash('sha256').update(buf).digest('hex');
    const b = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    record('파일 쓰기·fsync·읽기 해시 일치 (4 MiB)', a === b, a.slice(0, 16));
  }

  // 2. 배타적 생성 잠금: 같은 잠금 파일을 두 번 만들 수 없어야 한다.
  {
    const lock = path.join(work, 'job.lock');
    const fd = fs.openSync(lock, 'wx');
    let second = 'created';
    try { fs.openSync(lock, 'wx'); } catch (e) { second = e.code; }
    fs.closeSync(fd);
    record('잠금 파일 배타적 생성', second === 'EEXIST', `두 번째 시도: ${second}`);
  }

  // 3. 원자적 교체: 임시 파일에 쓰고 rename으로 덮어쓴다.
  {
    const target = path.join(work, 'result.json');
    fs.writeFileSync(target, '{"v":1}');
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, '{"v":2}');
    fs.renameSync(tmp, target);
    record('임시 파일 rename 교체', fs.readFileSync(target, 'utf8') === '{"v":2}' && !fs.existsSync(tmp));
  }

  // 4. SQLite: WAL, 보조 파일 위치, 커밋·롤백, 쓰기 잠금 경합, FTS5, 무결성, VACUUM INTO
  {
    const dbPath = path.join(work, 'agent.sqlite');
    const a = new DatabaseSync(dbPath);
    a.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0;');
    const mode = a.prepare('PRAGMA journal_mode').get().journal_mode;
    record('SQLite WAL 모드', mode === 'wal', mode);

    a.exec('CREATE TABLE job(id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
    a.exec("BEGIN; INSERT INTO job(state) VALUES ('queued'); COMMIT;");
    a.exec("BEGIN; INSERT INTO job(state) VALUES ('rolled-back'); ROLLBACK;");
    const n = a.prepare('SELECT count(*) AS n FROM job').get().n;
    record('트랜잭션 커밋 1건 유지·롤백 1건 제외', n === 1, `행 수 ${n}`);

    const sidecars = ['-wal', '-shm'].map((s) => dbPath + s);
    const sideOk = sidecars.every((f) => fs.existsSync(f));
    record('WAL·SHM 보조 파일이 E의 DB 옆에 생성', sideOk, sidecars.map((f) => path.basename(f)).join(', '));

    // 연결 A가 쓰기 잠금을 잡은 동안 연결 B의 쓰기는 즉시 BUSY여야 한다.
    const b = new DatabaseSync(dbPath);
    b.exec('PRAGMA busy_timeout=0;');
    a.exec("BEGIN IMMEDIATE; UPDATE job SET state='running' WHERE id=1;");
    let busy = 'no error';
    try { b.exec("UPDATE job SET state='taken-twice' WHERE id=1"); } catch (e) { busy = e.message; }
    const readDuringLock = b.prepare('SELECT state FROM job WHERE id=1').get().state;
    a.exec('COMMIT');
    record('쓰기 잠금 중 두 번째 쓰기 차단', /locked|busy/i.test(busy), busy);
    record('쓰기 잠금 중 읽기는 커밋 전 값', readDuringLock === 'queued', readDuringLock);
    b.close();

    a.exec("CREATE VIRTUAL TABLE doc_fts USING fts5(body); INSERT INTO doc_fts(body) VALUES ('ForeDex chart funding rate analysis');");
    const hit = a.prepare("SELECT count(*) AS n FROM doc_fts WHERE doc_fts MATCH 'funding'").get().n;
    record('FTS5 생성·검색', hit === 1);

    const ic = a.prepare('PRAGMA integrity_check').get().integrity_check;
    record('integrity_check', ic === 'ok', ic);

    const snap = path.join(work, 'snapshot.sqlite');
    a.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
    const s = new DatabaseSync(snap, { readOnly: true });
    const sn = s.prepare('SELECT state FROM job WHERE id=1').get().state;
    s.close();
    record('VACUUM INTO 스냅샷 복원 읽기', sn === 'running', sn);
    a.close();
  }
} catch (e) {
  record('예외 없이 완료', false, e.stack);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
  record('시험 폴더 정리', !fs.existsSync(work));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 통과`);
process.exit(failed ? 1 : 0);
