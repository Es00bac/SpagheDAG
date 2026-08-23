import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { Api, ServerError } from './api.js';

test('terminal API adapter uses only the server PTY lifecycle and cursor routes', async () => {
  const requests: Array<{ method: string; url: string; body?: unknown }> = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { raw += chunk; });
    request.on('end', () => {
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        ...(raw ? { body: JSON.parse(raw) } : {}),
      });
      response.setHeader('content-type', 'application/json');
      if (request.method === 'POST' && request.url === '/api/terminal/sessions') {
        response.end(JSON.stringify({
          id: 'terminal/one', cwd: '/workspace', shell: '/bin/zsh', data: '', cursor: 0,
          reset: false, exited: false,
        }));
      } else if (request.method === 'GET' && request.url === '/api/terminal/sessions/terminal%2Fone/output?cursor=12') {
        response.end(JSON.stringify({
          id: 'terminal/one', cwd: '/workspace', shell: '/bin/zsh', data: 'next', cursor: 16,
          reset: false, exited: false,
        }));
      } else if (request.url?.includes('missing')) {
        response.statusCode = 404;
        response.end('{"error":"terminal not found"}');
      } else {
        response.end('{"ok":true}');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP server');
  const api = new Api(`http://127.0.0.1:${address.port}`);
  try {
    assert.equal((await api.createTerminal('/workspace', 120, 40)).id, 'terminal/one');
    assert.equal((await api.terminalOutput('terminal/one', 12)).data, 'next');
    await api.terminalInput('terminal/one', 'pwd\r');
    await api.resizeTerminal('terminal/one', 90, 25);
    await api.closeTerminal('terminal/one');
    await assert.rejects(
      api.terminalOutput('missing', 0),
      (error: unknown) => error instanceof ServerError && error.status === 404,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.deepEqual(requests.slice(0, 5), [
    { method: 'POST', url: '/api/terminal/sessions', body: { cwd: '/workspace', cols: 120, rows: 40 } },
    { method: 'GET', url: '/api/terminal/sessions/terminal%2Fone/output?cursor=12' },
    { method: 'POST', url: '/api/terminal/sessions/terminal%2Fone/input', body: { data: 'pwd\r' } },
    { method: 'POST', url: '/api/terminal/sessions/terminal%2Fone/resize', body: { cols: 90, rows: 25 } },
    { method: 'DELETE', url: '/api/terminal/sessions/terminal%2Fone' },
  ]);
});
