import { readdir, readFile, rm, stat, writeFile, mkdir, realpath, open } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';

// Copilot keeps every SDK session's full event log (prompts, granted file text, tool
// results, answers) under ~/.copilot/session-state/<sessionId>/. This module deletes the
// logs Counterpart created, and only those: a session counts as Counterpart's when its
// recorded working folder is a Counterpart temporary folder directly under the system
// temp directory. Dan's own Copilot sessions and other tools' sessions are never touched.
//
// COPILOT_COUNTERPART_SESSION_RETENTION_DAYS sets the age (default 14) after which the
// startup prune removes Counterpart logs; "off" disables both pruning and the deletion
// that copilot_forget performs.

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;
const OWNED_PREFIXES = ['copilot-counterpart-', 'copilot-supervisor-'];
const HEAD_BYTES = 8192;
export const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function retentionDays(value = process.env.COPILOT_COUNTERPART_SESSION_RETENTION_DAYS) {
  if (value === undefined || value === '') return 14;
  if (String(value).trim().toLowerCase() === 'off') return undefined;
  const days = Number(value);
  if (Number.isInteger(days) && days >= 1 && days <= 3650) return days;
  process.stderr.write(`copilot-counterpart: ignoring invalid COPILOT_COUNTERPART_SESSION_RETENTION_DAYS=${JSON.stringify(value)}; using 14.\n`);
  return 14;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export class SessionLogs {
  constructor({ root = join(homedir(), '.copilot', 'session-state'), temp = tmpdir(), days = retentionDays(),
    stampPath = join(homedir(), '.local', 'state', 'copilot-counterpart', 'last-session-prune') } = {}) {
    this.root = resolve(root); this.temp = resolve(temp); this.days = days; this.stampPath = stampPath;
  }

  get enabled() { return Boolean(this.days); }

  // Temp-directory spellings a session may have recorded (macOS reports /var/folders/...
  // while its real path is /private/var/folders/...).
  async temps() {
    if (!this.tempSet) this.tempSet = new Set([this.temp, await realpath(this.temp).catch(() => this.temp)]);
    return this.tempSet;
  }

  // The folder's owner test. Reads only the first event (session.start) of the log.
  async ownedBy(id) {
    let handle;
    try {
      handle = await open(join(this.root, id, 'events.jsonl'), 'r');
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
      const first = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0];
      const event = JSON.parse(first);
      if (event.type !== 'session.start') return false;
      const cwd = event.data?.context?.cwd;
      if (typeof cwd !== 'string') return false;
      return (await this.temps()).has(dirname(cwd)) && OWNED_PREFIXES.some(p => basename(cwd).startsWith(p));
    } catch { return false; }
    finally { await handle?.close().catch(() => {}); }
  }

  // Newest modification time of any file in the folder: resumed sessions append.
  async newest(dir) {
    let latest = (await stat(dir)).mtimeMs;
    for (const name of await readdir(dir)) {
      const info = await stat(join(dir, name)).catch(() => undefined);
      if (info && info.mtimeMs > latest) latest = info.mtimeMs;
    }
    return latest;
  }

  // True when a live process holds the session (Copilot writes inuse.<pid>.lock).
  async inUse(dir) {
    for (const name of await readdir(dir).catch(() => [])) {
      const match = /^inuse\.(\d+)\.lock$/.exec(name);
      if (match && alive(Number(match[1]))) return true;
    }
    return false;
  }

  // True when Copilot has stored a session with this ID (used to choose resume or create).
  async exists(id) {
    if (typeof id !== 'string' || !SESSION_ID.test(id)) return false;
    return Boolean(await stat(join(this.root, id, 'events.jsonl')).catch(() => undefined));
  }

  // Deletes one Counterpart session log. Refuses anything that is not a plain session
  // ID, not directly inside the session-state folder, or not created by Counterpart.
  async remove(id, { keep = new Set() } = {}) {
    if (!this.enabled) return { removed: false, reason: 'retention is off' };
    if (typeof id !== 'string' || !SESSION_ID.test(id)) return { removed: false, reason: 'invalid session ID' };
    const dir = resolve(this.root, id);
    if (dirname(dir) !== this.root) return { removed: false, reason: 'outside the session-state folder' };
    if (keep.has(id)) return { removed: false, reason: 'kept by an open peer' };
    if (!(await this.ownedBy(id))) return { removed: false, reason: 'not a Counterpart session' };
    if (await this.inUse(dir)) return { removed: false, reason: 'in use' };
    await rm(dir, { recursive: true, force: true });
    return { removed: true };
  }

  // Removes Counterpart logs older than the retention age. keep() must return the
  // session IDs of open peers; if it throws, nothing is pruned. dryRun only counts.
  async prune({ keep, dryRun = false, now = Date.now() } = {}) {
    if (!this.enabled) return { enabled: false };
    if (typeof keep !== 'function') throw new Error('prune requires a keep() source of protected session IDs.');
    const protectedIds = new Set(await keep());
    const cutoff = now - this.days * 86400000;
    const result = { enabled: true, days: this.days, dryRun, scanned: 0, owned: 0, removed: 0, kept: 0, bytes: 0 };
    let names;
    try { names = await readdir(this.root); } catch (error) { if (error.code === 'ENOENT') return result; throw error; }
    for (const id of names) {
      if (!SESSION_ID.test(id)) continue;
      result.scanned++;
      if (!(await this.ownedBy(id))) continue;
      result.owned++;
      const dir = join(this.root, id);
      if (protectedIds.has(id) || await this.inUse(dir)) { result.kept++; continue; }
      const latest = await this.newest(dir).catch(() => now);
      if (latest >= cutoff) { result.kept++; continue; }
      for (const name of await readdir(dir).catch(() => [])) result.bytes += (await stat(join(dir, name)).catch(() => ({ size: 0 }))).size;
      if (!dryRun) await rm(dir, { recursive: true, force: true });
      result.removed++;
    }
    return result;
  }

  // Prunes at most once per interval across all server processes on the machine.
  async pruneIfDue({ keep, now = Date.now() } = {}) {
    if (!this.enabled) return { enabled: false };
    const last = Number(await readFile(this.stampPath, 'utf8').catch(() => '0'));
    if (Number.isFinite(last) && now - last < PRUNE_INTERVAL_MS) return { skipped: 'pruned recently' };
    const result = await this.prune({ keep, now });
    await mkdir(dirname(this.stampPath), { recursive: true, mode: 0o700 });
    await writeFile(this.stampPath, String(now), { mode: 0o600 });
    return result;
  }
}
