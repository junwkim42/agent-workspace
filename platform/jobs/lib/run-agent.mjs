// Runs one job step through the OpenClaw gateway: lease → packet → agent → commit (exactly once).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from './store.mjs';
import { buildPacket, stageImages, extractResult } from './handoff.mjs';

const OPENCLAW_CMD = path.join(ROOT, 'platform', 'bin', 'openclaw.cmd');

// Output is read as raw bytes and decoded as UTF-8 (never through a console code page).
export function openclaw(args, { timeoutMs = 120_000 } = {}) {
  for (const a of args) if (!/^[\w@:/.?=,+~#\\-]+$/.test(a)) throw new Error(`unsafe argument: ${a}`);
  return new Promise((resolve) => {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `""${OPENCLAW_CMD}" ${args.join(' ')}"`], { windowsVerbatimArguments: true, windowsHide: true, cwd: os.homedir() });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }); });
  });
}

export function parseAgentJson(stdout) {
  const lines = stdout.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith('{'));
  if (start < 0) throw new Error('no JSON in agent output');
  const out = JSON.parse(lines.slice(start).join('\n'));
  const body = out.result ?? out;
  return {
    ok: !(out.ok === false || (out.status && out.status !== 'ok')),
    status: out.status ?? (out.ok === false ? 'error' : 'ok'),
    error: out.error?.message ?? (out.status && out.status !== 'ok' ? out.summary : null),
    reply: body.meta?.finalAssistantVisibleText ?? body.payloads?.[0]?.text ?? '',
    model: body.meta?.agentMeta ? `${body.meta.agentMeta.provider}/${body.meta.agentMeta.model}` : null,
    runtime: body.meta?.agentMeta?.agentHarnessId ?? body.meta?.agentMeta?.provider ?? null,
    usage: body.meta?.agentMeta?.usage ?? null,
  };
}

let openclawVersion;
async function toolVersions() {
  if (!openclawVersion) {
    const v = await openclaw(['--version'], { timeoutMs: 60_000 });
    openclawVersion = (v.stdout.match(/OpenClaw\s+([\w.()\s-]+)/)?.[1] ?? 'unknown').trim();
  }
  return { openclaw: openclawVersion, node: process.version };
}

// Errors that OpenClaw itself says to retry (e.g. Claude Code's first call after a gateway restart).
const RETRYABLE = /retry the request|process was retired|started without the OpenClaw MCP server/i;

// General hand-off step: the packet is built from the job store; the reply must contain a RESULT block.
export async function runJobStep(store, jobId, { agent, task, timeoutSec = 600, log = () => {} }) {
  const state = { instructionNoteId: null };
  const opts = { agent, task, timeoutSec, log, state };
  try {
    return await attemptRun(store, jobId, opts);
  } catch (e) {
    if (!RETRYABLE.test(e.message)) throw e;
    log(`retrying once after a transient error: ${e.message.slice(0, 120)}`);
    return attemptRun(store, jobId, opts);
  }
}

// Step with a caller-built prompt and a caller-supplied extractor (e.g. the ForeDex writer/reviewer).
// extract(reply) must return the content to commit (a string) or throw with a message containing
// "validation failed" / "not json" so the caller can classify it as an invalid answer.
// No retry here: the caller decides retries and switching (plan A5).
// model / thinking: optional per-run overrides (e.g. a user asking for a specific model and thinking level).
export async function runPromptStep(store, jobId, { agent, task, prompt, extract, model = null, thinking = 'low', timeoutSec = 300, log = () => {}, stageImagesFor = true }) {
  return attemptRun(store, jobId, { agent, task, timeoutSec, log, state: { instructionNoteId: null }, prompt, extract, stageImagesFor, modelOverride: model, thinking });
}

async function attemptRun(store, jobId, { agent, task, timeoutSec, log, state, prompt = null, extract = null, stageImagesFor = true, modelOverride = null, thinking = 'low' }) {
  const tools = await toolVersions();
  const session = `job-${jobId}-${Date.now()}`;
  // The instruction is recorded only when the lease is granted (same transaction); a retry reuses it.
  const { runId, baseVersion, instructionNoteId } = store.startRun(jobId, {
    agent, tools, session, leaseSec: timeoutSec + 120, model: modelOverride,
    instructionNoteId: state.instructionNoteId, instructionText: state.instructionNoteId ? null : task,
  });
  state.instructionNoteId = instructionNoteId;
  log(`run ${runId}: ${agent}${modelOverride ? ` (${modelOverride}, ${thinking})` : ''} on ${jobId} from v${baseVersion}`);
  try {
    const stagedImages = stageImagesFor ? stageImages(store, jobId, agent) : [];
    const packet = typeof prompt === 'function' ? prompt({ stagedImages, baseVersion }) : prompt ?? buildPacket(store, jobId, { agent, task, stagedImages });
    const dir = path.join(store.dataDir, 'runs', jobId);
    fs.mkdirSync(dir, { recursive: true });
    const packetFile = path.join(dir, `run-${runId}-packet.md`);
    fs.writeFileSync(packetFile, packet, 'utf8');

    const args = ['agent', '--agent', agent, '--session-id', session, '--timeout', String(timeoutSec), '--thinking', thinking, '--json', '--message-file', packetFile];
    if (modelOverride) args.push('--model', modelOverride);
    const res = await openclaw(args, { timeoutMs: (timeoutSec + 90) * 1000 });
    fs.writeFileSync(path.join(dir, `run-${runId}-output.json`), res.stdout, 'utf8');
    const parsed = parseAgentJson(res.stdout);
    if (!parsed.ok) {
      store.failRun(runId, { status: /timeout/i.test(parsed.status + parsed.error) ? 'timeout' : 'error', error: parsed.error, model: parsed.model, usage: parsed.usage });
      throw new Error(`agent failed: ${parsed.error ?? parsed.status}`);
    }
    let result;
    try {
      result = extract ? extract(parsed.reply) : extractResult(parsed.reply);
      if (result === null || !String(result).trim()) throw new Error('reply had no result block');
    } catch (e) {
      store.failRun(runId, { error: e.message, model: parsed.model, usage: parsed.usage });
      throw new Error(`agent answer rejected: ${e.message}`);
    }
    const v = store.commitRun(runId, result, { model: parsed.model, usage: parsed.usage });
    log(`run ${runId}: committed v${v} (${parsed.model})`);
    return { runId, version: v, model: parsed.model, usage: parsed.usage };
  } catch (e) {
    store.failRun(runId, { error: e.message });
    throw e;
  }
}
