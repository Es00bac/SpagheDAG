import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Api } from './api.js';
import { formatTaskLine, parseTaskListArgs, writeTaskExport } from './tasks.js';
import type { ProjectRecord, RunInfo } from './types.js';

function project(): ProjectRecord {
  return {
    id: 'project-one',
    name: 'Spaghetti Lab',
    root: '/work/spaghetti',
    trust: 'trusted',
    trustedAt: 1,
    isolation: 'shared',
    color: '#68a4ff',
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
  };
}

test('task lines expose title, project, status, id, pin, and archive state', () => {
  const run: RunInfo = {
    id: 'run-one',
    title: 'Repair the event journal',
    projectId: 'project-one',
    status: 'interrupted',
    pinned: true,
    archived: true,
  };
  assert.equal(
    formatTaskLine(run, [project()]),
    '★A interrupted Repair the event journal · Spaghetti Lab · run-one',
  );
});

test('TUI task filters preserve search text and reject conflicting archive scopes', () => {
  assert.deepEqual(parseTaskListArgs(['event', 'journal', '--archived']), {
    query: 'event journal',
    archived: true,
  });
  assert.deepEqual(parseTaskListArgs(['--all', 'routing', 'policy']), {
    query: 'routing policy',
    archived: 'all',
  });
  assert.deepEqual(parseTaskListArgs(['--', '--all', 'as', 'text']), {
    query: '--all as text',
    archived: false,
  });
  assert.throws(
    () => parseTaskListArgs(['needle', '--all', '--archived']),
    /mutually exclusive/,
  );
});

test('task export refuses overwrite unless force is explicit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spaghedag-task-export-'));
  const file = join(dir, 'task.json');
  try {
    const target = writeTaskExport(file, { version: 1, value: 'first' });
    assert.equal(target, file);
    assert.equal(existsSync(file), true);
    assert.throws(
      () => writeTaskExport(file, { version: 1, value: 'second' }),
      /refusing to overwrite.*--force/,
    );
    writeTaskExport(file, { version: 1, value: 'second' }, { force: true });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, value: 'second' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('task API sends filters, lifecycle patches, and export requests to the contract routes', async () => {
  const requests: Array<{ method: string; url: string; body: string }> = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push({ method: request.method ?? '', url: request.url ?? '', body });
      response.setHeader('content-type', 'application/json');
      if (request.method === 'GET' && request.url?.endsWith('/export')) {
        response.end(JSON.stringify({ schema: 'spaghedag.task-export', version: 1 }));
      } else if (request.method === 'PATCH') {
        response.end(
          JSON.stringify({
            id: 'run/one',
            title: 'New title',
            pinned: true,
            archived: false,
            status: 'ok',
          }),
        );
      } else {
        response.end('[]');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');
  const api = new Api(`http://127.0.0.1:${address.port}`);

  try {
    await api.runs({ q: 'bug fix', projectId: 'project/one', archived: 'all' });
    const updated = await api.updateRun('run/one', {
      title: 'New title',
      pinned: true,
      archived: false,
    });
    const bundle = await api.exportRun('run/one');
    assert.equal(updated.title, 'New title');
    assert.deepEqual(bundle, { schema: 'spaghedag.task-export', version: 1 });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.deepEqual(requests, [
    {
      method: 'GET',
      url: '/api/runs?q=bug+fix&projectId=project%2Fone&archived=all',
      body: '',
    },
    {
      method: 'PATCH',
      url: '/api/runs/run%2Fone',
      body: JSON.stringify({ title: 'New title', pinned: true, archived: false }),
    },
    { method: 'GET', url: '/api/runs/run%2Fone/export', body: '' },
  ]);
});
