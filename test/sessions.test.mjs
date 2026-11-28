import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionLogs, retentionDays } from '../src/sessions.mjs';
import { Supervisor } from '../src/supervisor.mjs';

const OLD = Date.now() - 30 * 86400000;

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'cc-sessions-test-'));
  const root = join(base, 'session-state'), temp = join(base, 'T');
  await mkdir(root); await mkdir(temp);
  const add = async (id, cwd, { old = true, extra = {}, raw } = {}) => {
    const dir = join(root, id); await mkdir(dir);
    const line = raw ?? JSON.stringify({ type: 'session.start', data: { sessionId: id, context: { cwd } } });
    await writeFile(join(dir, 'events.jsonl'), line + '\n{"type":"user.message","data":{"content":"private"}}\n');
    for (const [name, text] of Object.entries(extra)) await writeFile(join(dir, name), text);
    if (old) for (const name of await readdir(dir)) await utimes(join(dir, name), OLD / 1000, OLD / 1000);
    if (old) await utimes(dir, OLD / 1000, OLD / 1000);
  };
  const logs = new SessionLogs({ root, temp, days: 14, stampPath: join(base, 'stamp') });
  return { base, root, temp, add, logs, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test('retention defaults to 14 days and can be turned off', () => {
  assert.equal(retentionDays(undefined), 14);
  assert.equal(retentionDays('7'), 7);
  assert.equal(retentionDays('off'), undefined);
  assert.equal(retentionDays('-3'), 14);
});

test('prune removes only old Counterpart logs and keeps everything else', async () => {
  const f = await fixture();
  try {
    await f.add('aaaaaaaa-old-counterpart', join(f.temp, 'copilot-counterpart-abc123'));
    await f.add('bbbbbbbb-old-supervisor', join(f.temp, 'copilot-supervisor-xyz789'));
    await f.add('cccccccc-new-counterpart', join(f.temp, 'copilot-counterpart-new'), { old: false });
    await f.add('dddddddd-own-session', '/Users/someone/project');
    await f.add('eeeeeeee-other-tool', join(f.temp, 'fantasy-text-abc'));
    await f.add('ffffffff-nested-temp', join(f.temp, 'sub', 'copilot-counterpart-abc'));
    await f.add('gggggggg-peer', join(f.temp, 'copilot-counterpart-peer'));
    await f.add('hhhhhhhh-garbage', '', { raw: 'not json' });
    await f.add('iiiiiiii-locked', join(f.temp, 'copilot-counterpart-lock'), { extra: { [`inuse.${process.pid}.lock`]: String(process.pid) } });
    await mkdir(join(f.root, 'jjjjjjjj-no-events'));

    const dry = await f.logs.prune({ keep: async () => ['gggggggg-peer'], dryRun: true });
    assert.equal(dry.removed, 2);
    assert.equal((await readdir(f.root)).length, 10, 'dry run deletes nothing');

    const result = await f.logs.prune({ keep: async () => ['gggggggg-peer'] });
    assert.equal(result.removed, 2);
    assert.deepEqual((await readdir(f.root)).sort(), ['cccccccc-new-counterpart', 'dddddddd-own-session', 'eeeeeeee-other-tool',
      'ffffffff-nested-temp', 'gggggggg-peer', 'hhhhhhhh-garbage', 'iiiiiiii-locked', 'jjjjjjjj-no-events']);
  } finally { await f.cleanup(); }
});

test('prune fails closed when the protected-ID source fails', async () => {
  const f = await fixture();
  try {
    await f.add('aaaaaaaa-old-counterpart', join(f.temp, 'copilot-counterpart-abc123'));
    await assert.rejects(f.logs.prune({ keep: async () => { throw new Error('peer store unreadable'); } }), /unreadable/);
    await assert.rejects(f.logs.prune({}), /keep/);
    assert.deepEqual(await readdir(f.root), ['aaaaaaaa-old-counterpart']);
  } finally { await f.cleanup(); }
});

test('pruneIfDue runs at most once a day', async () => {
  const f = await fixture();
  try {
    await f.add('aaaaaaaa-old-counterpart', join(f.temp, 'copilot-counterpart-abc123'));
    assert.equal((await f.logs.pruneIfDue({ keep: async () => [] })).removed, 1);
    await f.add('bbbbbbbb-old-counterpart', join(f.temp, 'copilot-counterpart-def456'));
    assert.equal((await f.logs.pruneIfDue({ keep: async () => [] })).skipped, 'pruned recently');
    assert.deepEqual(await readdir(f.root), ['bbbbbbbb-old-counterpart']);
  } finally { await f.cleanup(); }
});

test('remove refuses invalid IDs, traversal, other owners and protected peers', async () => {
  const f = await fixture();
  try {
    await f.add('aaaaaaaa-counterpart', join(f.temp, 'copilot-counterpart-abc'), { old: false });
    await f.add('dddddddd-own-session', '/Users/someone/project');
    for (const id of ['../session-state', 'a/b/c/d/e/f', '', 'short', '.hidden-folder-name'])
      assert.equal((await f.logs.remove(id)).removed, false, id);
    assert.equal((await f.logs.remove('dddddddd-own-session')).reason, 'not a Counterpart session');
    assert.equal((await f.logs.remove('aaaaaaaa-counterpart', { keep: new Set(['aaaaaaaa-counterpart']) })).reason, 'kept by an open peer');
    assert.equal((await f.logs.remove('aaaaaaaa-counterpart')).removed, true);
    assert.deepEqual(await readdir(f.root), ['dddddddd-own-session']);
    const off = new SessionLogs({ root: f.root, temp: f.temp, days: undefined });
    assert.equal((await off.remove('dddddddd-own-session')).removed, false);
  } finally { await f.cleanup(); }
});

test('forget deletes the job session log only when it is Counterpart-owned and not kept', async () => {
  const f = await fixture();
  try {
    await f.add('aaaaaaaa-job-session', join(f.temp, 'copilot-counterpart-abc'), { old: false });
    await f.add('bbbbbbbb-peer-session', join(f.temp, 'copilot-counterpart-def'), { old: false });
    let next = ['aaaaaaaa-job-session', 'bbbbbbbb-peer-session'];
    const s = new Supervisor(() => {
      const runtime = { async open(model, listener) { this.emit = listener; return { sessionId: next.shift(), send: async () => {} }; }, async close() {} };
      setImmediate(() => runtime.emit?.({ type: 'session.idle', data: {} }));
      return runtime;
    }, { sessions: f.logs, keepSessions: async () => ['bbbbbbbb-peer-session'] });
    const a = s.start({ requestId: 'a', model: 'm', prompt: 'p' });
    await s.get(a.jobId).task;
    const forgotA = await s.forget(a.jobId);
    assert.equal(forgotA.sessionLogDeleted, true);
    const b = s.start({ requestId: 'b', model: 'm', prompt: 'p' });
    await s.get(b.jobId).task;
    const forgotB = await s.forget(b.jobId);
    assert.equal(forgotB.sessionLogDeleted, false);
    assert.match(forgotB.note, /open peer/);
    assert.deepEqual(await readdir(f.root), ['bbbbbbbb-peer-session']);
  } finally { await f.cleanup(); }
});
