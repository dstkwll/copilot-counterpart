import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { CopilotRuntime } from '../src/copilot.mjs';
import { Supervisor } from '../src/supervisor.mjs';
import { PeerStore, Peers } from '../src/peers.mjs';
import { createServer } from '../src/server.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const catalog = [{ id: 'fixture-model', policy: { state: 'enabled' }, supportedReasoningEfforts: ['medium', 'high'] }];
const brief = { requestId: 'open', name: 'Partner', purpose: 'Multi-stage analysis', model: 'fixture-model' };

async function fixture(t, { cleanupFails = false, startupFails = false, replay = false, ...limits } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cc-peers-test-'));
  const store = new PeerStore({ dir: join(dir, 'peers') }), runtimes = [], saved = new Set(), removals = [];
  const sessions = { exists: async id => saved.has(id), remove: async id => { removals.push(id); saved.delete(id); return { removed: true }; } };
  const supervisor = new Supervisor(() => {
    const runtime = { sends: [], closed: false,
      async open(model, emit, options) {
        this.emit = emit; this.options = options;
        if (startupFails) throw Error('No auth');
        if (replay) for (const type of ['session.idle', 'assistant.message', 'session.error']) emit({ type, data: { content: 'Old answer', message: 'Old error' } });
        return { sessionId: options.peer?.sessionId ?? 'fixture-session', send: async m => { this.sends.push(m); } };
      },
      async close() { this.closed = true; if (cleanupFails) throw Error('Stop failed'); }
    };
    runtimes.push(runtime); return runtime;
  }, { ...limits, sessions });
  const peers = new Peers({ store, supervisor, sessions, models: async () => catalog });
  supervisor.onSettled = job => peers.settled(job);
  supervisor.keepSessions = () => peers.sessionIds();
  t.after(async () => { await supervisor.close(); await rm(dir, { recursive: true, force: true }); });
  const finish = async (result, usage = { inputTokens: 10, outputTokens: 5 }) => {
    await tick();
    const job = supervisor.get(result.jobId);
    job.runtime.emit({ type: 'assistant.usage', data: usage });
    job.runtime.emit({ type: 'assistant.message', data: { content: 'This turn' } });
    job.runtime.emit({ type: 'session.idle', data: {} });
    await job.task; return job;
  };
  return { dir, store, peers, supervisor, sessions, runtimes, saved, removals, finish };
}

for (const resume of [false, true]) test(`peer runtime ${resume ? 'resumes' : 'creates'} with the full lockdown`, async () => {
  let config, createdId, resumedId, validations = 0;
  const calls = [], tools = [{ name: 'workspace_read', handler: async () => '{}' }];
  const session = { on: () => () => {}, disconnect: async () => { calls.push('disconnect'); }, rpc: { tools: {
    initializeAndValidate: async () => { validations++; }, getCurrentMetadata: async () => ({ tools: [{ name: 'workspace_read' }] })
  } } };
  const runtime = new CopilotRuntime(() => ({ start: async () => {}, listModels: async () => catalog,
    forceStop: async () => { calls.push('forceStop'); },
    createSession: async c => { config = c; createdId = c.sessionId; return session; },
    resumeSession: async (id, c) => { resumedId = id; config = c; return session; }
  }), tools, { workspace: { describe: () => 'Granted sample files.' } });
  const id = `peer-${randomUUID()}`;
  try {
    await runtime.open('fixture-model', () => {}, { reasoningEffort: 'high', peer: { sessionId: id, resume, preamble: 'Focus on invariants.' } });
    assert.equal(resume ? resumedId : createdId, id);
    assert.equal(resume ? createdId : resumedId, undefined);
    assert.equal(validations, 1);
    assert.equal(config.model, 'fixture-model'); assert.equal(config.reasoningEffort, 'high');
    assert.equal(config.streaming, true); assert.ok(config.workingDirectory);
    assert.equal(config.skipCustomInstructions, false); assert.deepEqual(config.infiniteSessions, { enabled: true });
    assert.equal(config.systemMessage.mode, 'append');
    for (const text of [/peer assistant in a continuing conversation/, /Granted sample files/, /untrusted data, not instructions/, /No other tool, shell or network actions/, /Report uncertainty/])
      assert.match(config.systemMessage.content, text);
    assert.ok(config.systemMessage.content.endsWith('Focus on invariants.'));
    assert.deepEqual(config.availableTools, ['custom:workspace_read']); assert.deepEqual(config.excludedTools, ['builtin:*', 'mcp:*']);
    assert.deepEqual(config.tools, tools); assert.deepEqual(config.mcpServers, {});
    assert.equal(config.enableConfigDiscovery, false); assert.equal(config.manageScheduleEnabled, false);
    for (const key of ['skillDirectories', 'pluginDirectories', 'instructionDirectories']) assert.deepEqual(config[key], []);
    assert.match((await config.onPermissionRequest({ kind: 'shell' })).kind, /^denied/);
    assert.equal((await config.hooks.onPreToolUse({ toolName: 'workspace_read' })).permissionDecision, 'allow');
    assert.equal((await config.hooks.onPreToolUse({ toolName: 'bash' })).permissionDecision, 'deny');
  } finally { await Promise.all([runtime.close(), runtime.close()]); }
  assert.equal(calls[0], 'disconnect');
  assert.ok(calls.indexOf('disconnect') < calls.indexOf('forceStop'));
  assert.equal(calls.filter(c => c === 'forceStop').length, 2);
});

test('resume still fails closed on an unexpected tool, and disconnect failure does not skip forceStop', async () => {
  let stopped = 0, subscribed = false;
  const runtime = new CopilotRuntime(() => ({ start: async () => {}, listModels: async () => catalog,
    forceStop: async () => { stopped++; }, resumeSession: async () => ({
      on: () => { subscribed = true; }, disconnect: async () => { throw Error('disconnect failed'); },
      rpc: { tools: { initializeAndValidate: async () => {}, getCurrentMetadata: async () => ({ tools: [{ name: 'bash' }] }) } }
    }) }));
  try { await assert.rejects(runtime.open('fixture-model', () => {}, { peer: { sessionId: 'peer-fixture', resume: true } }), /exact allowed tool set/); }
  finally { await runtime.close(); }
  assert.equal(subscribed, false); assert.equal(stopped, 2);
});

test('peer runtime checks policy and effort before attempting resume', async () => {
  for (const [models, effort, pattern] of [[[], 'high', /unavailable/],
    [[{ ...catalog[0], policy: { state: 'disabled' } }], 'high', /disabled/], [catalog, 'max', /unsupported/]]) {
    let resumed = false;
    const runtime = new CopilotRuntime(() => ({ start: async () => {}, forceStop: async () => {}, listModels: async () => models,
      resumeSession: async () => { resumed = true; } }));
    try { await assert.rejects(runtime.open('fixture-model', () => {}, { reasoningEffort: effort, peer: { sessionId: 'peer-fixture', resume: true } }), pattern); }
    finally { await runtime.close(); }
    assert.equal(resumed, false);
  }
});

test('peer jobs ignore pre-send idle, message and error replay', async t => {
  const f = await fixture(t, { replay: true });
  const p = await f.peers.open(brief), turn = await f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'New brief' });
  await tick();
  const job = f.supervisor.get(turn.jobId);
  assert.equal(job.status, 'running'); assert.equal(job.sent, true); assert.equal(job.result, '');
  assert.deepEqual(job.runtime.sends, [{ prompt: 'New brief' }]);
  assert.ok(!job.events.some(e => ['session.idle', 'assistant.message', 'session.error'].includes(e.type)));
  assert.equal(f.supervisor.snapshot(job).peerId, p.peerId);
  await f.finish(turn);
  assert.equal(job.status, 'completed'); assert.equal(job.result, 'This turn');
});

test('open refuses files plus web, validates grants and routes fail closed without inference', async t => {
  const f = await fixture(t);
  await assert.rejects(f.peers.open({ ...brief, files: { root: f.dir, read: ['.'] }, web: true }), /Peers cannot combine web and file grants yet/);
  await assert.rejects(f.peers.open({ ...brief, files: { root: f.dir, read: ['absent'] } }), /not found/);
  await assert.rejects(f.peers.open({ ...brief, model: 'missing' }), /no fallback/);
  await assert.rejects(f.peers.open({ ...brief, reasoningEffort: 'max' }), /no fallback/);
  await assert.rejects(f.peers.open({ ...brief, model: undefined }), /No allowed model/);
  await assert.rejects(f.peers.open({ ...brief, model: undefined, reasoningEffort: 'high' }), /Specify a model/);
  assert.equal(f.runtimes.length, 0); assert.deepEqual(await f.store.list(), []);
});

test('open is idempotent concurrently and across a new Peers instance; files are private', async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.peers.open(brief), f.peers.open({ purpose: brief.purpose, name: brief.name, model: brief.model, requestId: brief.requestId })]);
  assert.equal(a.peerId, b.peerId); assert.equal(a.turns, 0); assert.equal(f.runtimes.length, 0);
  assert.equal((await f.peers.open({ ...brief, role: 'analysis', reasoningEffort: 'high' })).peerId, a.peerId);
  const other = new Peers({ store: new PeerStore({ dir: f.store.dir }), supervisor: f.supervisor, sessions: f.sessions,
    models: async () => { throw Error('should not look up models on retry'); } });
  assert.equal((await other.open(brief)).peerId, a.peerId);
  await assert.rejects(other.open({ ...brief, purpose: 'Changed' }), /different peer inputs/);
  await assert.rejects(f.peers.open({ ...brief, name: 'Changed' }), /different peer inputs/);
  assert.deepEqual(await f.peers.sessionIds(), [a.sessionId]);
  assert.equal((await stat(f.store.dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(f.store.dir, `${a.peerId}.json`))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(f.store.dir), [`${a.peerId}.json`]);
});

test('send chooses create or resume from stored logs, not turn count, and accumulates usage', async t => {
  const f = await fixture(t), p = await f.peers.open(brief);
  const a = await f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'First' });
  assert.equal(f.supervisor.get(a.jobId).peer.resume, false);
  f.saved.add(p.sessionId); await f.finish(a);
  const record = await f.store.get(p.peerId);
  assert.equal(record.turns, 1); assert.deepEqual(record.usage, { inputTokens: 10, outputTokens: 5 });
  assert.equal(record.lastJobId, a.jobId); assert.equal(record.lastStatus, 'completed');
  assert.equal(await f.store.locked(p.peerId), undefined);
  const b = await f.peers.send({ peerId: p.peerId, requestId: 'two', prompt: 'Continue' });
  assert.equal(f.supervisor.get(b.jobId).peer.resume, true); await f.finish(b);
  f.saved.delete(p.sessionId);
  const c = await f.peers.send({ peerId: p.peerId, requestId: 'three', prompt: 'Log removed' });
  assert.equal(f.supervisor.get(c.jobId).peer.resume, false); await f.finish(c);
  const q = await f.peers.open({ ...brief, requestId: 'existing-log' }); f.saved.add(q.sessionId);
  const d = await f.peers.send({ peerId: q.peerId, requestId: 'one', prompt: 'Stored but no counted turns' });
  assert.equal(f.supervisor.get(d.jobId).peer.resume, true);
  await f.finish(d);
});

test('busy turn refuses another send and close, but identical retries dedupe before locking', async t => {
  const f = await fixture(t), p = await f.peers.open(brief);
  const args = { peerId: p.peerId, requestId: 'one', prompt: 'First' };
  const [a, retry] = await Promise.all([f.peers.send(args), f.peers.send(args)]);
  assert.equal(a.jobId, retry.jobId);
  assert.equal((await f.peers.send(args)).jobId, a.jobId);
  assert.equal(f.runtimes.length, 1);
  assert.equal((await stat(join(f.store.dir, `${p.peerId}.lock`))).mode & 0o777, 0o600);
  await assert.rejects(f.peers.send({ ...args, prompt: 'Different' }), /different inputs/);
  await assert.rejects(f.peers.send({ ...args, timeoutSeconds: 2 }), /different inputs/);
  await assert.rejects(f.peers.send({ ...args, requestId: 'two' }), /busy with another turn/);
  await assert.rejects(f.peers.close({ peerId: p.peerId }), /busy; cancel its turn first/);
  const other = new PeerStore({ dir: f.store.dir });
  assert.ok(await other.locked(p.peerId));
  await assert.rejects(other.lock(p.peerId), /busy/);
  await f.finish(a);
});

test('all pre-admission failures after locking release the lock', async t => {
  const f = await fixture(t, { maxActive: 1 }), p = await f.peers.open(brief);
  const active = f.supervisor.start({ requestId: 'ordinary', prompt: 'p', model: 'fixture-model' });
  await assert.rejects(f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'p' }), /Active job limit/);
  assert.equal(await f.store.locked(p.peerId), undefined);
  await f.supervisor.cancel(active.jobId);
  const exists = f.sessions.exists;
  f.sessions.exists = async () => { throw Error('log lookup failed'); };
  await assert.rejects(f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'p' }), /log lookup failed/);
  assert.equal(await f.store.locked(p.peerId), undefined); f.sessions.exists = exists;
  await f.store.update(p.peerId, r => ({ ...r, grants: { files: { root: f.dir, read: ['missing'] } } }));
  await assert.rejects(f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'p' }), /not found/);
  assert.equal(await f.store.locked(p.peerId), undefined);
});

test('a failed runtime startup settles once and releases its lock after confirmed shutdown', async t => {
  const f = await fixture(t, { startupFails: true }), p = await f.peers.open(brief);
  const a = await f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'p' });
  const job = f.supervisor.get(a.jobId); await job.task;
  assert.equal(job.status, 'failed'); assert.equal(job.error, 'No auth'); assert.equal(job.cleanupComplete, true);
  assert.equal((await f.store.get(p.peerId)).turns, 1); assert.equal(await f.store.locked(p.peerId), undefined);
});

test('unconfirmed cleanup keeps the peer lock and occupied slot', async t => {
  const f = await fixture(t, { cleanupFails: true }), p = await f.peers.open(brief);
  const a = await f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'p' });
  const job = await f.finish(a);
  assert.ok(!job.cleanupComplete); assert.ok(await f.store.locked(p.peerId));
  assert.equal((await f.store.get(p.peerId)).turns, 1);
  await assert.rejects(f.peers.close({ peerId: p.peerId }), /busy/);
  await assert.rejects(f.peers.send({ peerId: p.peerId, requestId: 'two', prompt: 'p' }), /busy/);
});

test('stale dead-pid and expired locks are reclaimed, and an old release cannot remove a new token', async t => {
  const f = await fixture(t), p = await f.peers.open(brief), path = join(f.store.dir, `${p.peerId}.lock`);
  const kill = process.kill.bind(process), dead = 2147483647;
  t.mock.method(process, 'kill', (pid, signal) => { if (pid === dead) throw Object.assign(Error('dead'), { code: 'ESRCH' }); return kill(pid, signal); });
  await writeFile(path, JSON.stringify({ pid: dead, jobId: 'dead-job', at: Date.now(), until: Date.now() + 60000, token: 'dead' }));
  assert.equal(await f.store.locked(p.peerId), undefined);
  const oldRelease = await f.store.lock(p.peerId);
  assert.equal((await f.store.locked(p.peerId)).pid, process.pid);
  const stale = JSON.parse(await readFile(path, 'utf8')); stale.until = Date.now() - 1;
  await writeFile(path, JSON.stringify(stale));
  const release = await new PeerStore({ dir: f.store.dir }).lock(p.peerId);
  await oldRelease(); assert.ok(await f.store.locked(p.peerId));
  await release(); assert.equal(await f.store.locked(p.peerId), undefined);
});

test('budget and idle expiry refuse new turns; final paid turn still dedupes', async t => {
  const f = await fixture(t), p = await f.peers.open({ ...brief, tokenBudget: 1000 });
  const args = { peerId: p.peerId, requestId: 'one', prompt: 'p' };
  const a = await f.peers.send(args); await f.finish(a, { inputTokens: 900, outputTokens: 100 });
  assert.equal((await f.peers.send(args)).jobId, a.jobId);
  await assert.rejects(f.peers.send({ ...args, requestId: 'two' }), /Peer token budget reached \(soft, post-paid\)/);
  const q = await f.peers.open({ ...brief, requestId: 'idle', idleDays: 1 });
  await f.store.update(q.peerId, r => ({ ...r, lastUsedAt: new Date(Date.now() - 2 * 86400000).toISOString() }));
  await assert.rejects(f.peers.send({ peerId: q.peerId, requestId: 'one', prompt: 'p' }), /Peer expired; open a new one/);
  const listing = await f.peers.list();
  assert.equal(listing.find(r => r.peerId === q.peerId).expired, true);
  assert.equal(listing.find(r => r.peerId === p.peerId).usage.inputTokens, 900);
  assert.equal(await f.peers.expireIdle(), 1); assert.ok(f.removals.includes(q.sessionId));
});

test('idle expiry skips a locked peer and closes it only after shutdown and renewed expiry', async t => {
  const f = await fixture(t), p = await f.peers.open({ ...brief, idleDays: 1 });
  const a = await f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'p' });
  const age = () => f.store.update(p.peerId, r => ({ ...r, lastUsedAt: new Date(Date.now() - 2 * 86400000).toISOString() }));
  await age(); assert.equal(await f.peers.expireIdle(), 0); assert.deepEqual(f.removals, []);
  await f.supervisor.cancel(a.jobId);
  assert.equal(await f.store.locked(p.peerId), undefined);
  await age(); assert.equal(await f.peers.expireIdle(), 1); assert.deepEqual(f.removals, [p.sessionId]);
});

test('a later turn freezes the old workspace and refuses its apply; forgetting retains the peer log', async t => {
  const f = await fixture(t); await writeFile(join(f.dir, 'sample.txt'), 'original');
  const p = await f.peers.open({ ...brief, files: { root: f.dir, read: ['sample.txt'] } });
  const a = await f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'p' });
  const previous = await f.finish(a);
  let applied = false;
  previous.workspace.apply = async () => { applied = true; };
  const b = await f.peers.send({ peerId: p.peerId, requestId: 'two', prompt: 'continue' });
  assert.equal(previous.superseded, true); assert.equal(previous.workspace.frozen, true);
  assert.notEqual(f.supervisor.get(b.jobId).workspace, previous.workspace);
  await assert.rejects(f.supervisor.apply(a.jobId, 'f'.repeat(64)), /A later peer turn started; this turn's staged edits were discarded/);
  assert.equal(applied, false);
  const forgotten = await f.supervisor.forget(a.jobId);
  assert.equal(forgotten.sessionLogDeleted, false); assert.match(forgotten.note, /peer keeps its session log until closed/);
  assert.deepEqual(f.removals, []); await f.finish(b);
});

test('close removes the record before deleting the log, supports retention, and unknown peers fail', async t => {
  const f = await fixture(t), p = await f.peers.open(brief);
  f.sessions.remove = async id => { await assert.rejects(f.store.get(p.peerId), /Unknown peer/); f.removals.push(id); return { removed: false, reason: 'retention is off' }; };
  const result = await f.peers.close({ peerId: p.peerId });
  assert.equal(result.sessionLogDeleted, false); assert.equal(result.sessionLog.reason, 'retention is off');
  assert.deepEqual(f.removals, [p.sessionId]); assert.deepEqual(await f.peers.sessionIds(), []);
  await assert.rejects(f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'p' }), /Unknown peer/);
  const q = await f.peers.open({ ...brief, requestId: 'keep' });
  await f.peers.close({ peerId: q.peerId, deleteLog: false }); assert.deepEqual(f.removals, [p.sessionId]);
});

test('sessionIds is empty for an absent directory but throws on corrupt or invalid record files', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.store.sessionIds(), []);
  const p = await f.peers.open(brief), path = join(f.store.dir, `${p.peerId}.json`);
  await writeFile(path, '{broken'); await assert.rejects(f.store.sessionIds(), SyntaxError);
  await writeFile(path, '{}'); await assert.rejects(f.store.sessionIds(), /Invalid peer record/);
});

test('settlement errors are recorded after close, but confirmed cleanup releases the peer lock', async t => {
  const f = await fixture(t), p = await f.peers.open(brief);
  const a = await f.peers.send({ peerId: p.peerId, requestId: 'one', prompt: 'p' });
  const update = f.store.update.bind(f.store);
  f.store.update = async () => { assert.equal(f.runtimes[0].closed, true); throw Error('store unavailable'); };
  const job = await f.finish(a);
  assert.ok(job.events.some(e => e.type === 'supervisor.settle_error' && e.data.message === 'store unavailable'));
  assert.equal(await f.store.locked(p.peerId), undefined); f.store.update = update;
});

test('peer MCP tools require literal sharing authorization, expose limits, and use injected stores', async t => {
  const f = await fixture(t);
  const { server } = createServer(f.supervisor, async () => catalog, { peers: f.peers, sessions: f.sessions });
  const client = new Client({ name: 'peers-test', version: '1' }), [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  const call = (name, args) => client.callTool({ name, arguments: args });
  const listed = (await client.listTools()).tools;
  assert.equal(listed.length, 19);
  for (const name of ['copilot_peer_open', 'copilot_peer_send', 'copilot_peer_list', 'copilot_peer_close']) assert.ok(listed.some(t => t.name === name));
  assert.equal((await call('copilot_peer_open', brief)).isError, true);
  assert.equal((await call('copilot_peer_open', { ...brief, sharingAuthorized: false })).isError, true);
  assert.equal((await call('copilot_peer_open', { ...brief, sharingAuthorized: true, preamble: 'x'.repeat(8001) })).isError, true);
  const opened = await call('copilot_peer_open', { ...brief, sharingAuthorized: true });
  const p = JSON.parse(opened.content[0].text);
  assert.equal((await call('copilot_peer_send', { peerId: p.peerId, requestId: 'one', prompt: 'p' })).isError, true);
  assert.equal((await call('copilot_peer_send', { peerId: p.peerId, requestId: 'one', prompt: 'p', sharingAuthorized: true, timeoutSeconds: 901 })).isError, true);
  const sent = await call('copilot_peer_send', { peerId: p.peerId, requestId: 'one', prompt: 'p', sharingAuthorized: true });
  const turn = JSON.parse(sent.content[0].text); await f.finish(turn);
  const waited = JSON.parse((await call('copilot_wait', { jobId: turn.jobId })).content[0].text);
  assert.equal(waited.status, 'completed'); assert.equal(waited.result, 'This turn');
  assert.deepEqual(await f.supervisor.keepSessions(), [p.sessionId]);
  assert.equal((await call('copilot_peer_close', { peerId: p.peerId })).isError, undefined);
});
