import { randomUUID, createHash } from 'node:crypto';
import { mkdir, chmod, readFile, readdir, writeFile, rename, rm, open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildGrants } from './grants.mjs';
import { chooseRoute } from './router.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const expired = p => Date.now() - Date.parse(p.lastUsedAt) > p.idleDays * 86400000;
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; if (error.code === 'EPERM') return true; throw error; }
}
function live(info) {
  if (!Number.isInteger(info.pid) || info.pid < 1 || !Number.isFinite(info.until)) throw Error('Invalid peer lock.');
  return Date.now() <= info.until && alive(info.pid);
}

export class PeerStore {
  constructor({ dir = process.env.COPILOT_COUNTERPART_PEERS_DIR || join(homedir(), '.local', 'state', 'copilot-counterpart', 'peers') } = {}) {
    this.dir = dir;
  }

  path(peerId, suffix = 'json') {
    if (!UUID.test(peerId)) throw Error('Unknown peer.');
    return join(this.dir, `${peerId}.${suffix}`);
  }

  async ready() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
  }

  parse(text, peerId) {
    const record = JSON.parse(text);
    if (!record || !UUID.test(record.peerId) || (peerId && record.peerId !== peerId)
      || !/^peer-[0-9a-f-]{36}$/i.test(record.sessionId) || !Number.isFinite(Date.parse(record.lastUsedAt))
      || !Number.isFinite(record.idleDays) || record.idleDays < 1 || !record.grants
      || !Number.isInteger(record.turns) || record.turns < 0
      || !['inputTokens', 'outputTokens'].every(k => Number.isFinite(record.usage?.[k]) && record.usage[k] >= 0))
      throw Error('Invalid peer record.');
    return record;
  }

  async create(record) {
    const path = this.path(record.peerId);
    await this.ready();
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temp, path);
    } finally { await rm(temp, { force: true }); }
    return record;
  }

  async get(peerId) {
    try { return this.parse(await readFile(this.path(peerId), 'utf8'), peerId); }
    catch (error) { if (error.code === 'ENOENT') throw Error('Unknown peer.'); throw error; }
  }

  async list() {
    let names;
    try { names = await readdir(this.dir); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    // Do not swallow a missing, unreadable or corrupt record: prune must fail closed.
    return Promise.all(names.filter(n => n.endsWith('.json')).sort().map(async name =>
      this.parse(await readFile(join(this.dir, name), 'utf8'), name.slice(0, -5))));
  }

  async update(peerId, fn) {
    const record = await this.get(peerId);
    return this.create((await fn(record)) ?? record);
  }

  async remove(peerId) { await rm(this.path(peerId)); }
  async sessionIds() { return (await this.list()).map(p => p.sessionId); }

  async lockInfo(peerId) {
    const path = this.path(peerId, 'lock');
    let text;
    try { text = await readFile(path, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    try { return JSON.parse(text); }
    catch {
      // Being written by another process, or left corrupt: busy while fresh, then stale.
      const info = await stat(path).catch(() => undefined);
      if (!info) return undefined;
      return { pid: process.pid, until: info.mtimeMs + 30000, partial: true };
    }
  }

  async locked(peerId) {
    const info = await this.lockInfo(peerId);
    return info && live(info) ? info : undefined;
  }

  async lock(peerId, { jobId = randomUUID(), ttl = 720000 } = {}) {
    await this.ready();
    const path = this.path(peerId, 'lock');
    const info = { pid: process.pid, jobId, at: Date.now(), until: Date.now() + ttl, token: randomUUID() };
    for (;;) {
      let handle;
      try { handle = await open(path, 'wx', 0o600); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const prior = await this.lockInfo(peerId);
        if (!prior) continue;
        if (live(prior)) throw Error('Peer is busy with another turn.');
        // Re-check the token before reclaiming; an old owner cannot release a new lock.
        if (JSON.stringify(await this.lockInfo(peerId)) === JSON.stringify(prior)) await rm(path, { force: true });
        continue;
      }
      try { await handle.writeFile(JSON.stringify(info) + '\n'); await handle.close(); }
      catch (error) { await handle.close().catch(() => {}); await rm(path, { force: true }); throw error; }
      return async () => {
        if ((await this.lockInfo(peerId))?.token === info.token) await rm(path, { force: true });
      };
    }
  }
}

export class Peers {
  constructor({ store = new PeerStore(), supervisor, sessions, models, leadFamily }) {
    this.store = store; this.supervisor = supervisor; this.sessions = sessions;
    this.models = models; this.leadFamily = leadFamily;
    this.opens = new Map(); this.sends = new Map(); this.releases = new Map();
  }

  open(args) {
    const input = { ...args, role: args.role ?? 'analysis', complexity: args.complexity ?? 'normal', risk: args.risk ?? 'low',
      leadFamily: args.leadFamily ?? this.leadFamily, reasoningEffort: args.model ? args.reasoningEffort ?? 'high' : args.reasoningEffort, idleDays: args.idleDays ?? 14 };
    const fingerprint = hash(input);
    const prior = this.opens.get(input.requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return Promise.reject(Error('requestId already used with different peer inputs.'));
      return prior.promise.then(p => this.store.get(p.peerId));
    }
    const entry = { fingerprint, promise: this.create(input, fingerprint) };
    this.opens.set(input.requestId, entry);
    entry.promise.catch(() => { if (this.opens.get(input.requestId) === entry) this.opens.delete(input.requestId); });
    return entry.promise;
  }

  async create(input, fingerprint) {
    if (input.files && input.web) throw Error('Peers cannot combine web and file grants yet: the leak guard is per turn.');
    if (!['analysis', 'code_proposal', 'sparring'].includes(input.role)) throw Error('Invalid peer role.');
    const prior = (await this.store.list()).find(p => p.requestId === input.requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw Error('requestId already used with different peer inputs.');
      return prior;
    }
    const catalog = await this.models();
    if (!input.model && input.reasoningEffort) throw Error('Specify a model when overriding reasoning effort.');
    const leadFamily = input.leadFamily ?? this.leadFamily;
    const route = input.model
      ? { model: input.model, reasoningEffort: input.reasoningEffort ?? 'high', role: input.role, leadFamily, reason: 'Explicit peer selection.' }
      : chooseRoute(input, catalog, { leadFamily });
    if (!catalog.some(m => m.id === route.model && (!m.policy || m.policy.state === 'enabled')
      && m.supportedReasoningEfforts?.includes(route.reasoningEffort))) throw Error('Peer model/effort unavailable; no fallback.');
    await buildGrants(input); // Validate once; every send gets fresh per-job grants and budgets.
    const now = new Date().toISOString();
    return this.store.create({ peerId: randomUUID(), requestId: input.requestId, fingerprint,
      name: input.name, purpose: input.purpose, sessionId: `peer-${randomUUID()}`,
      model: route.model, reasoningEffort: route.reasoningEffort, route, leadFamily,
      grants: { files: input.files, web: input.web, actions: input.actions }, preamble: input.preamble,
      tokenBudget: input.tokenBudget, idleDays: input.idleDays, createdAt: now, lastUsedAt: now,
      turns: 0, usage: { inputTokens: 0, outputTokens: 0 }, lastJobId: undefined, lastStatus: undefined });
  }

  send({ peerId, requestId, prompt, timeoutSeconds = 600 }) {
    const input = { peerId, requestId, prompt, timeoutSeconds }, key = `peer:${peerId}:${requestId}`;
    const fingerprint = hash(input), prior = this.sends.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return Promise.reject(Error('requestId already used with different inputs.'));
      return prior.promise;
    }
    const entry = { fingerprint, promise: this.dispatch(input, key) };
    this.sends.set(key, entry);
    entry.promise.finally(() => { if (this.sends.get(key) === entry) this.sends.delete(key); }).catch(() => {});
    return entry.promise;
  }

  start(record, input, key, grants, resume) {
    return this.supervisor.start({ requestId: key, prompt: input.prompt, model: record.model,
      reasoningEffort: record.reasoningEffort, route: { ...record.route, role: 'peer' },
      timeoutSeconds: input.timeoutSeconds, ...grants,
      peer: { peerId: record.peerId, sessionId: record.sessionId, resume, preamble: record.preamble }, meta: { role: 'peer' } });
  }

  async dispatch(input, key) {
    let record = await this.store.get(input.peerId);
    // Retry before lock, expiry and budget checks: even a post-paid final turn dedupes.
    const prior = [...this.supervisor.jobs.values()].find(j => j.requestId === key);
    if (prior) return this.start(record, input, key, { workspace: prior.workspace, web: prior.web, actions: prior.actions }, prior.peer.resume);
    this.check(record);
    if (!input.requestId || !input.prompt || input.prompt.length > 200000 || !Number.isInteger(input.timeoutSeconds)
      || input.timeoutSeconds < 1 || input.timeoutSeconds > 900) throw Error('Invalid peer turn.');
    const release = await this.store.lock(input.peerId, { jobId: key, ttl: input.timeoutSeconds * 1000 + 120000 });
    try {
      record = await this.store.get(input.peerId); // Another process may have settled since the first read.
      this.check(record);
      const grants = await buildGrants(record.grants);
      const resume = await this.sessions.exists(record.sessionId);
      const result = this.start(record, input, key, grants, resume);
      this.releases.set(result.jobId, release);
      // Only an admitted turn discards the previous turn's unapplied edits.
      const previous = this.supervisor.jobs.get(record.lastJobId);
      if (previous?.workspace) { previous.workspace.freeze(); previous.superseded = true; }
      return result;
    } catch (error) { await release(); throw error; }
  }

  check(record) {
    if (expired(record)) throw Error('Peer expired; open a new one.');
    if (record.tokenBudget !== undefined && record.usage.inputTokens + record.usage.outputTokens >= record.tokenBudget)
      throw Error('Peer token budget reached (soft, post-paid).');
  }

  async settled(job) {
    if (!job.peer) return;
    const release = this.releases.get(job.id);
    try {
      await this.store.update(job.peer.peerId, p => ({ ...p, turns: p.turns + 1,
        usage: { inputTokens: p.usage.inputTokens + job.usage.inputTokens, outputTokens: p.usage.outputTokens + job.usage.outputTokens },
        lastUsedAt: new Date().toISOString(), lastJobId: job.id, lastStatus: job.status }));
    } finally {
      if (job.cleanupComplete) { await release?.(); this.releases.delete(job.id); }
      // Unconfirmed shutdown keeps the lock until its ttl, just as it keeps the job slot.
    }
  }

  async list() {
    return Promise.all((await this.store.list()).map(async p => ({ peerId: p.peerId, name: p.name, purpose: p.purpose,
      model: p.model, reasoningEffort: p.reasoningEffort, turns: p.turns, usage: p.usage, tokenBudget: p.tokenBudget,
      createdAt: p.createdAt, lastUsedAt: p.lastUsedAt, idleDays: p.idleDays, expired: expired(p), busy: Boolean(await this.store.locked(p.peerId)),
      lastJobId: p.lastJobId, lastStatus: p.lastStatus,
      grants: { files: p.grants.files ? { read: p.grants.files.read?.length ?? 0, write: p.grants.files.write?.length ?? 0 } : undefined,
        web: Boolean(p.grants.web), actions: p.grants.actions ?? [] } })));
  }

  async close({ peerId, deleteLog = true }) {
    if (await this.store.locked(peerId)) throw Error('Peer is busy; cancel its turn first.');
    // Lock close too: a concurrent send must not slip between the check and removal.
    const release = await this.store.lock(peerId);
    try {
      const record = await this.store.get(peerId);
      await this.store.remove(peerId);
      this.opens.delete(record.requestId);
      const log = deleteLog ? await this.sessions.remove(record.sessionId) : { removed: false, reason: 'deleteLog is false' };
      return { closed: peerId, sessionLogDeleted: log.removed, sessionLog: log };
    } finally { await release(); }
  }

  sessionIds() { return this.store.sessionIds(); }

  async expireIdle() {
    let count = 0;
    for (const record of await this.store.list()) {
      if (!expired(record) || await this.store.locked(record.peerId)) continue;
      await this.close({ peerId: record.peerId, deleteLog: true }); count++;
    }
    return count;
  }
}
