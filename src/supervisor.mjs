import { randomUUID, createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';

const terminal = new Set(['completed', 'failed', 'cancelled', 'timed_out']);
const keptEvents = /^(assistant\.(message|usage)|tool\.|session\.(idle|error)|supervisor\.)/;
const PARTIAL_CHARS = 1000;

// Do not forward opaque provider metadata, encrypted reasoning or authentication fields.
function publicEventData(event) {
  const data = event.data ?? {};
  const fields = ['messageId', 'content', 'deltaContent', 'phase', 'toolCallId', 'toolName',
    'arguments', 'partialOutput', 'progressMessage', 'success', 'aborted', 'message', 'errorType',
    'nodeId', 'parentNodeId', 'op', 'tool', 'path', 'url', 'finalUrl', 'action', 'args', 'exitCode', 'timedOut', 'durationMs', 'bytes', 'staged', 'created', 'entries', 'matches', 'depth', 'effectiveModel', 'status', 'route', 'usage', 'model', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cost'];
  const result = Object.fromEntries(fields.filter(k => data[k] !== undefined).map(k => [k, data[k]]));
  if (data.result) result.result = { content: data.result.content, detailedContent: data.result.detailedContent };
  if (data.error) result.error = { message: data.error.message };
  return result;
}

// SDK-independent job state machine. Each job owns a separate runtime.
export class Supervisor {
  constructor(factory, { maxActive = 2, maxJobs = 32, maxEvents = 512, history, sessions, keepSessions = async () => [], onSettled, auditLog = process.env.COPILOT_COUNTERPART_AUDIT_LOG } = {}) {
    this.auditLog = auditLog || undefined; // optional JSONL file of every file, web and action access, for evaluation and debugging
    this.factory = factory;
    this.history = history; // optional durable, metadata-only record of finished jobs
    this.sessions = sessions; // optional SessionLogs: deletes a forgotten job's Copilot session log
    this.onSettled = onSettled;
    this.keepSessions = keepSessions; // session IDs that must survive forget and prune (open peers)
    this.maxActive = maxActive;
    this.maxJobs = maxJobs;
    this.maxEvents = maxEvents;
    this.jobs = new Map();
    this.closed = false;
  }

  get(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('Unknown job ID (jobs belong to this server process).');
    return job;
  }

  // Appends one access entry to the audit log, if configured. Synchronous so entries are
  // on disk before the job reports completion; failures never affect the job.
  audit(job, type, entry) {
    if (!this.auditLog) return;
    try { appendFileSync(this.auditLog, JSON.stringify({ at: new Date().toISOString(), jobId: job.id, type, ...entry }) + '\n', { mode: 0o600 }); }
    catch (error) { process.stderr.write(`copilot-counterpart: audit log write failed: ${error.message}\n`); }
  }

  record(job, type, data = {}) {
    const encoded = JSON.stringify(data);
    const payload = encoded.length > 12000
      ? { truncated: true, preview: encoded.slice(0, 12000) } : data;
    job.events.push({ cursor: ++job.cursor, type, data: payload, at: new Date().toISOString() });
    if (job.events.length > this.maxEvents) job.events.shift();
    for (const wake of job.waiters) wake();
  }

  snapshot(job) {
    return { jobId: job.id, status: job.status, model: job.model,
      reasoningEffort: job.reasoningEffort, partial: job.partial?.text, route: job.route, delegation: job.delegation, workspace: job.workspace?.summary(), web: job.web?.summary(), actions: job.actions?.summary(), usage: job.usage, feedback: job.feedback,
      sessionId: job.session?.sessionId, ...(job.peer ? { peerId: job.peer.peerId } : {}), cursor: job.cursor,
      createdAt: job.createdAt, error: job.error, result: job.result,
      resultTruncated: job.resultTruncated ?? false };
  }

  list() { return [...this.jobs.values()].map(j => this.snapshot(j)); }

  start({ requestId, prompt, model, reasoningEffort, route, timeoutSeconds = 300, delegation, runtimeCatalog, workspace, web, actions, meta, peer }) {
    if (this.closed) throw new Error('Supervisor is shutting down.');
    if (!requestId || !prompt || prompt.length > 200000 || !model || timeoutSeconds < 1 || timeoutSeconds > 900)
      throw new Error('Invalid request: require requestId, model, bounded prompt and timeout (1–900 seconds).');
    const fingerprint = createHash('sha256').update(JSON.stringify({ prompt, model, reasoningEffort, route, timeoutSeconds, delegation, files: workspace?.spec, web: Boolean(web), actions: actions?.names, ...(peer ? { peer: { peerId: peer.peerId, sessionId: peer.sessionId } } : {}) })).digest('hex');
    const prior = [...this.jobs.values()].find(j => j.requestId === requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error('requestId already used with different inputs.');
      return this.snapshot(prior);
    }
    if ([...this.jobs.values()].filter(j => !j.cleanupComplete).length >= this.maxActive)
      throw new Error('Active job limit reached. Wait or cancel an existing job.');
    if (this.jobs.size >= this.maxJobs)
      throw new Error('Job history is full. Forget a finished job before starting another.');
    const job = { id: randomUUID(), requestId, fingerprint, model, reasoningEffort, route, delegation, runtimeCatalog, workspace, web, actions, meta, peer, usage: { inputTokens: 0, outputTokens: 0, events: 0 }, status: 'starting',
      createdAt: new Date().toISOString(), events: [], cursor: 0, waiters: new Set(), result: '' };
    this.jobs.set(job.id, job);
    const access = type => entry => { this.record(job, type, entry); this.audit(job, type, entry); };
    if (workspace) workspace.onAccess = access('supervisor.file_access');
    if (web) web.onAccess = access('supervisor.web_access');
    if (actions) actions.onAccess = access('supervisor.action');
    const granted = [workspace && `files (read ${workspace.spec.read.length} path(s), stage ${workspace.spec.write.length} file(s))`,
      web && 'web reads', actions && `actions (${actions.names.join(', ')})`].filter(Boolean);
    const policy = [delegation ? 'bounded router delegation' : '', ...granted].filter(Boolean).join('; ')
      + (granted.length || delegation ? '; all other tools denied' : 'context-only; all tools denied');
    this.record(job, 'supervisor.started', { model, timeoutSeconds, policy });
    job.timer = setTimeout(() => void this.cancel(job.id, 'timed_out'), timeoutSeconds * 1000);
    job.task = this.run(job, prompt);
    return this.snapshot(job);
  }

  async run(job, prompt) {
    try {
      job.runtime = this.factory(job);
      job.session = await job.runtime.open(job.model, event => {
        if (terminal.has(job.status)) return;
        if (job.peer && !job.sent && ['session.idle', 'assistant.message', 'session.error'].includes(event.type)) return;
        // Token deltas are coalesced: one assistant.streaming event per message (which
        // wakes long polls) plus a short tail in the snapshot. Recording every delta
        // flooded pollers' context and evicted audit events from the bounded history;
        // the complete text still arrives as assistant.message.
        if (event.type === 'assistant.message_delta') {
          const messageId = event.data?.messageId;
          if (!job.partial || job.partial.messageId !== messageId) {
            job.partial = { messageId, text: '' };
            this.record(job, 'assistant.streaming', { messageId, phase: event.data?.phase });
          }
          job.partial.text = (job.partial.text + (event.data?.deltaContent ?? '')).slice(-PARTIAL_CHARS);
          return;
        }
        if (event.type === 'assistant.message') job.partial = undefined;
        if (keptEvents.test(event.type)) this.record(job, event.type, this.redactWorkspaceTool(job, event.type, publicEventData(event)));
        if (event.type === 'assistant.usage') {
          job.usage.events++;
          for (const key of ['inputTokens', 'outputTokens']) {
            const value = event.data?.[key];
            if (Number.isFinite(value) && value >= 0) job.usage[key] += value;
          }
        }
        if (event.type === 'assistant.message') {
          const content = event.data?.content ?? '';
          job.result = content.slice(0, 100000);
          job.resultTruncated = content.length > 100000;
        }
        if (event.type === 'session.error') {
          this.finish(job, 'failed', event.data?.message ?? 'Session error');
          void this.cancel(job.id);
        }
        if (event.type === 'session.idle') this.finish(job, event.data?.aborted ? 'cancelled' : 'completed');
      }, { reasoningEffort: job.reasoningEffort, ...(job.peer ? { peer: job.peer } : {}) });
      if (terminal.has(job.status)) return;
      job.status = 'running';
      this.record(job, 'supervisor.ready', { sessionId: job.session.sessionId });
      if (job.peer) job.sent = true;
      await job.session.send({ prompt });
      if (!terminal.has(job.status)) await new Promise(resolve => { job.done = resolve; });
    } catch (error) {
      this.finish(job, 'failed', error.message);
    } finally {
      clearTimeout(job.timer);
      try {
        await job.runtime?.close();
        job.cleanupComplete = true;
      } catch (error) {
        // Fail closed: an unconfirmed runtime shutdown must not free capacity.
        this.record(job, 'supervisor.cleanup_error', { message: error.message });
      }
      try { await this.onSettled?.(job); }
      catch (error) { this.record(job, 'supervisor.settle_error', { message: error.message }); }
    }
  }

  // Workspace tool calls carry file contents in their arguments and results. The
  // supervisor.file_access events already record what happened, so keep only metadata
  // here; otherwise every events poll would ship file contents back to the lead.
  redactWorkspaceTool(job, type, data) {
    if (!(job.workspace || job.web || job.actions) || !type.startsWith('tool.')) return data;
    job.workspaceCalls ??= new Set();
    if (typeof data.toolName === 'string' && (data.toolName.startsWith('workspace_') || ['web_get', 'run_action'].includes(data.toolName))) job.workspaceCalls.add(data.toolCallId);
    if (!job.workspaceCalls.has(data.toolCallId)) return data;
    const kept = { toolCallId: data.toolCallId, toolName: data.toolName, success: data.success, model: data.model, redacted: 'content omitted; see supervisor.file_access, web_access or action' };
    return Object.fromEntries(Object.entries(kept).filter(([, v]) => v !== undefined));
  }

  finish(job, status, error) {
    if (terminal.has(job.status)) return;
    job.status = status;
    job.error = error;
    job.workspace?.freeze(); job.web?.freeze(); job.actions?.freeze();
    void job.actions?.cleanup?.().catch(() => {});
    void this.history?.recordJob(job);
    clearTimeout(job.timer);
    this.record(job, 'supervisor.finished', { status, error });
    job.done?.();
  }

  async events(id, { after = 0, waitMs = 0, limit = 50 } = {}) {
    const job = this.get(id);
    if (!Number.isInteger(after) || after < 0 || after > job.cursor || waitMs < 0 || waitMs > 30000 || limit < 1 || limit > 100)
      throw new Error('Invalid event cursor, limit or wait duration.');
    if (job.cursor <= after && !terminal.has(job.status) && waitMs) {
      await new Promise(resolve => {
        const wake = () => { clearTimeout(timer); job.waiters.delete(wake); resolve(); };
        const timer = setTimeout(wake, waitMs);
        job.waiters.add(wake);
      });
    }
    const events = job.events.filter(e => e.cursor > after).slice(0, limit);
    return { ...this.snapshot(job), events, nextCursor: events.at(-1)?.cursor ?? after,
      gap: after < (job.events[0]?.cursor ?? 1) - 1,
      hasMore: (events.at(-1)?.cursor ?? after) < job.cursor };
  }

  // Blocks until the job is terminal or the timeout passes, then returns only what a
  // lead needs to act: no events, no route detail, no workspace grant echo.
  async wait(id, timeoutMs) {
    const job = this.get(id);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 240000) throw new Error('Wait must be 1–240 seconds.');
    const deadline = Date.now() + timeoutMs;
    while (!terminal.has(job.status) && Date.now() < deadline) {
      await new Promise(resolve => {
        const wake = () => { clearTimeout(timer); job.waiters.delete(wake); resolve(); };
        const timer = setTimeout(wake, deadline - Date.now());
        job.waiters.add(wake);
      });
    }
    const done = terminal.has(job.status);
    const brief = { jobId: job.id, status: job.status, model: job.model, reasoningEffort: job.reasoningEffort,
      crossFamily: job.route?.crossFamily, usage: job.usage };
    if (done) Object.assign(brief, { result: job.result, resultTruncated: job.resultTruncated ?? false, error: job.error });
    if (job.workspace) brief.staged = job.workspace.summary().staged.map(s => s.path);
    return brief;
  }

  async steer(id, prompt) {
    const job = this.get(id);
    if (job.status !== 'running') throw new Error('Only a running job can be steered.');
    if (!prompt || prompt.length > 20000) throw new Error('Steering prompt must be 1–20000 characters.');
    await job.session.send({ prompt, mode: 'immediate' });
    this.record(job, 'supervisor.steering_sent', { note: 'Best effort before next model request; may queue if turn just ended.' });
    return this.snapshot(job);
  }

  async cancel(id, status = 'cancelled') {
    const job = this.get(id);
    if (!job.cancelPromise) {
      this.finish(job, status);
      // Terminal state does not imply its send/startup/cleanup has settled.
      job.cancelPromise = (async () => {
        await job.runtime?.close().catch(error => this.record(job, 'supervisor.cleanup_error', { message: error.message }));
        await job.task;
        return this.snapshot(job);
      })();
    }
    return job.cancelPromise;
  }

  workspaceJob(id) {
    const job = this.get(id);
    if (!job.workspace) throw new Error('This job was not granted files.');
    return job;
  }

  async changes(id) {
    const job = this.workspaceJob(id);
    return { jobId: id, status: job.status, ...(await job.workspace.changes()) };
  }

  // Writes staged changes to disk. Only after the job is terminal and its runtime
  // has shut down, so the delegate can no longer stage anything.
  async apply(id, changeSetHash) {
    const job = this.workspaceJob(id);
    if (job.superseded) throw new Error('A later peer turn started; this turn\'s staged edits were discarded.');
    if (!terminal.has(job.status)) throw new Error('Apply only after the job has finished.');
    await job.task;
    if (!job.cleanupComplete) throw new Error('Runtime shutdown is unconfirmed; refusing to apply.');
    if (job.superseded) throw new Error("A later peer turn started; this turn's staged edits were discarded.");
    const result = await job.workspace.apply(changeSetHash);
    this.record(job, 'supervisor.applied', { files: result.applied });
    return { jobId: id, ...result };
  }

  async forget(id) {
    const job = this.get(id);
    if (!terminal.has(job.status)) throw new Error('Cancel or finish the job before forgetting it.');
    await job.task;
    if (!job.cleanupComplete) throw new Error('Runtime cleanup is unconfirmed; cannot forget its occupied slot.');
    this.jobs.delete(id);
    const sessionId = job.session?.sessionId;
    let log = { removed: false, reason: 'session log deletion is not configured' };
    if (job.peer) log = { removed: false, reason: 'the peer keeps its session log until closed' };
    if (!job.peer && this.sessions && sessionId) {
      try { log = await this.sessions.remove(sessionId, { keep: new Set(await this.keepSessions()) }); }
      catch (error) { log = { removed: false, reason: `could not delete: ${String(error.message).slice(0, 200)}` }; }
    }
    const note = log.removed
      ? 'Removed from bridge memory and deleted its Copilot session log.' + (job.delegation ? ' Child sessions of an orchestration tree are left to the age-based prune.' : '')
      : `Removed from bridge memory; its Copilot session log was kept (${log.reason}).`;
    return { forgotten: id, sessionLogDeleted: log.removed, note };
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.jobs.keys()].map(id => this.cancel(id)));
    await Promise.all([...this.jobs.values()].map(j => j.task));
  }
}
