import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('real stdio process starts and exposes tools without inference', async t => {
  // The real process must not prune session logs or touch the user's peer and history state.
  const state = await mkdtemp(join(tmpdir(), 'cc-stdio-test-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], stderr: 'pipe',
    env: { ...getDefaultEnvironment(), COPILOT_COUNTERPART_SESSION_RETENTION_DAYS: 'off', COPILOT_COUNTERPART_HISTORY: 'off',
      COPILOT_COUNTERPART_PEERS_DIR: join(state, 'peers') } });
  const client = new Client({ name: 'stdio-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    assert.equal((await client.listTools()).tools.length, 19);
    const jobs = await client.callTool({ name: 'copilot_jobs', arguments: {} });
    assert.deepEqual(JSON.parse(jobs.content[0].text), []);
  } finally { await client.close(); }
});
