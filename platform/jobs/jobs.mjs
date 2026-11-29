// Job CLI for the shared job store (plan A4).
//
//   node jobs.mjs new --project <p> --title <t> [--source <file>]...
//   node jobs.mjs add-source <jobId> <file>
//   node jobs.mjs note <jobId> [--decision|--note] [--persistent] <text>
//   node jobs.mjs run <jobId> --agent <claude|codex|...> (--task <text> | --task-file <file>) [--timeout 600]
//   node jobs.mjs edit <jobId> --file <file> [--base <n>]      (a person's own edit, saved as a new version)
//   node jobs.mjs show <jobId>
//   node jobs.mjs version <jobId> [n]
//   node jobs.mjs packet <jobId> --agent <name> [--task <text>]
//   node jobs.mjs search <text>
//   node jobs.mjs usage [--since 2026-11-01]                    (runs, tokens, reported cost per agent/model)

import fs from 'node:fs';
import { openStore } from './lib/store.mjs';
import { buildPacket } from './lib/handoff.mjs';
import { runJobStep } from './lib/run-agent.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const opts = { _: [], source: [] };
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a === '--source') opts.source.push(rest[++i]);
  else if (['--project', '--title', '--agent', '--task', '--task-file', '--timeout', '--file', '--base', '--since'].includes(a)) opts[a.slice(2)] = rest[++i];
  else if (['--decision', '--note', '--persistent'].includes(a)) opts[a.slice(2)] = true;
  else opts._.push(a);
}

// AGENTWS_DATA_DIR: point the CLI at another data folder (e.g. a restored copy during a restore drill).
let store;
try {
  store = openStore(process.env.AGENTWS_DATA_DIR ? { dataDir: process.env.AGENTWS_DATA_DIR } : {});
} catch (e) {
  console.error(`${e.message} — is the data drive connected? Nothing was created.`);
  process.exit(2);
}
const print = (o) => console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2));

try {
  switch (cmd) {
    case 'new': {
      if (!opts.project || !opts.title) throw new Error('--project and --title are required');
      const ids = opts.source.map((f) => store.addSourceFile(f).id);
      const j = store.createJob({ project: opts.project, title: opts.title, sourceIds: ids });
      print({ job: j.id, sources: ids });
      break;
    }
    case 'add-source': {
      const [jobId, file] = opts._;
      const s = store.addSourceFile(file);
      store.attachSource(jobId, s.id);
      print({ job: jobId, source: s.id, kind: s.kind });
      break;
    }
    case 'note': {
      const [jobId, ...text] = opts._;
      const id = store.addNote(jobId, { author: 'user', type: opts.decision ? 'decision' : opts.note ? 'note' : 'instruction', scope: opts.persistent ? 'persistent' : 'job', text: text.join(' ') });
      print({ job: jobId, note: id });
      break;
    }
    case 'run': {
      const [jobId] = opts._;
      const task = opts['task-file'] ? fs.readFileSync(opts['task-file'], 'utf8') : opts.task;
      if (!opts.agent || !task) throw new Error('--agent and --task (or --task-file) are required');
      const r = await runJobStep(store, jobId, { agent: opts.agent, task, timeoutSec: Number(opts.timeout ?? 600), log: (s) => console.error(s) });
      print(r);
      break;
    }
    case 'edit': {
      const [jobId] = opts._;
      const v = store.addUserEdit(jobId, fs.readFileSync(opts.file, 'utf8'), { baseVersion: opts.base !== undefined ? Number(opts.base) : undefined });
      print({ job: jobId, version: v });
      break;
    }
    case 'show': {
      const [jobId] = opts._;
      const j = store.job(jobId);
      print({ job: j, sources: store.jobSources(jobId).map(({ text, ...s }) => s), versions: store.versions(jobId), notes: store.notes(jobId), runs: store.runs(jobId).map((r) => ({ ...r, tools: r.tools ? JSON.parse(r.tools) : null, usage: r.usage ? JSON.parse(r.usage) : null })) });
      break;
    }
    case 'version': {
      const [jobId, n] = opts._;
      const v = store.version(jobId, n ? Number(n) : undefined);
      print(v ? v.content : '(no version)');
      break;
    }
    case 'packet': {
      const [jobId] = opts._;
      print(buildPacket(store, jobId, { agent: opts.agent ?? 'agent', task: opts.task ?? '(task)' }));
      break;
    }
    case 'usage': {
      const rows = store.usageReport({ since: opts.since ?? null });
      console.table(rows.map(({ key, runs, ok, failed, input, output, cacheRead, cacheWrite, costUsd, costReported, avgSeconds }) => ({ 'agent · model': key, runs, ok, failed, input, output, cacheRead, cacheWrite, 'cost USD (reported)': costReported ? costUsd : '-', 'avg s': avgSeconds })));
      console.log('Costs are the provider-reported estimates where available. Subscription runs are not billed per token; the free Gemini tier is not billed.');
      break;
    }
    case 'search': {
      print(store.search(opts._.join(' ')));
      break;
    }
    default:
      console.error('commands: new, add-source, note, run, edit, show, version, packet, search, usage');
      process.exitCode = 2;
  }
} catch (e) {
  console.error(`${e.name}: ${e.message}`);
  process.exitCode = 1;
} finally {
  store.close();
}
