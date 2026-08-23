import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], server: string, stateRoot: string): Promise<CliResult> {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url)), ...args], {
    env: { ...process.env, SPAGHEDAG_SERVER: server, XDG_CONFIG_HOME: stateRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr };
}

test('task subcommands parse search/lifecycle arguments and enforce export overwrite safety', async () => {
  const requests: Array<{ method: string; url: string; body: string }> = [];
  const project = {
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
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push({ method: request.method ?? '', url: request.url ?? '', body });
      response.setHeader('content-type', 'application/json');
      if (request.url?.startsWith('/api/projects')) {
        response.end(JSON.stringify([project]));
      } else if (request.method === 'GET' && request.url === '/api/runs/run-one') {
        response.end(JSON.stringify({ id: 'run-one', status: 'ok', revision: 4, events: [] }));
      } else if (request.method === 'GET' && request.url === '/api/runs/run-conflict') {
        response.end(JSON.stringify({ id: 'run-conflict', status: 'ok', revision: 6, events: [] }));
      } else if (request.method === 'GET' && request.url?.startsWith('/api/commands/')) {
        const id = request.url.slice('/api/commands/'.length);
        response.end(JSON.stringify({
          protocol: 'spaghedag.task-command-results',
          version: 1,
          commandId: id,
          taskId: 'run-one',
          intentType: 'task.rename',
          status: 'applied',
          replayed: false,
          revisionBefore: 4,
          revisionAfter: 5,
        }));
      } else if (request.method === 'PATCH') {
        const command = JSON.parse(body) as {
          protocol: string;
          version: number;
          commandId: string;
          taskId: string;
          expectedRevision: number;
          intent: { type: string; title: string };
        };
        if (command.taskId === 'run-conflict') {
          response.statusCode = 409;
          response.end(JSON.stringify({
            protocol: 'spaghedag.task-command-results',
            version: 1,
            commandId: command.commandId,
            taskId: command.taskId,
            intentType: command.intent.type,
            status: 'rejected',
            replayed: false,
            revisionBefore: 7,
            revisionAfter: 7,
            error: {
              code: 'revision_conflict',
              message: 'expected task revision 6, but current revision is 7',
            },
          }));
          return;
        }
        response.end(
          JSON.stringify({
            protocol: 'spaghedag.task-command-results',
            version: 1,
            commandId: command.commandId,
            taskId: command.taskId,
            intentType: command.intent.type,
            status: 'applied',
            replayed: false,
            revisionBefore: command.expectedRevision,
            revisionAfter: command.expectedRevision + 1,
            result: {
              id: 'run-one',
              title: 'A better title',
              projectId: project.id,
              status: 'ok',
              pinned: false,
              archived: false,
              revision: command.expectedRevision + 1,
            },
          }),
        );
      } else if (request.url === '/api/runs/run-one/export') {
        response.end(JSON.stringify({ schema: 'spaghedag.task-export', version: 1 }));
      } else if (request.url?.startsWith('/api/runs?')) {
        response.end(
          JSON.stringify([
            {
              id: 'run-one',
              title: 'Find this task',
              projectId: project.id,
              status: 'ok',
              pinned: true,
              archived: true,
            },
          ]),
        );
      } else {
        response.statusCode = 404;
        response.end(JSON.stringify({ error: 'not found' }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const dir = mkdtempSync(join(tmpdir(), 'spaghedag-task-command-'));
  const exportFile = join(dir, 'run.json');
  const commandId = '8f753298-767f-4cc4-a651-30aa83f8240d';

  try {
    const listed = await runCli(
      ['task', 'list', 'find', 'this', '--archived', '--project', 'Spaghetti Lab'],
      serverUrl,
      dir,
    );
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /Find this task · Spaghetti Lab · run-one/);
    assert.ok(
      requests.some(
        (item) =>
          item.url ===
          '/api/runs?q=find+this&projectId=project-one&archived=true',
      ),
    );

    const commandStatus = await runCli(['command', 'status', commandId], serverUrl, dir);
    assert.equal(commandStatus.code, 0, commandStatus.stderr);
    assert.match(commandStatus.stdout, /status: applied/);
    assert.match(commandStatus.stdout, /revision: 4 -> 5/);

    const conflictId = '07caad9a-c6e5-40d9-a2f6-d61b899c1579';
    const conflict = await runCli(
      ['task', 'pin', 'run-conflict', '--command-id', conflictId],
      serverUrl,
      dir,
    );
    assert.equal(conflict.code, 3, conflict.stderr);
    assert.equal(conflict.stdout, '');
    assert.match(conflict.stderr, /revision_conflict/);

    const renamed = await runCli(
      ['task', 'rename', 'run-one', 'A', 'better', 'title', '--command-id', commandId],
      serverUrl,
      dir,
    );
    assert.equal(renamed.code, 0, renamed.stderr);
    assert.match(renamed.stdout, /renamed:.*A better title/);
    assert.ok(
      requests.some(
        (item) =>
          item.method === 'PATCH' &&
          item.url === '/api/runs/run-one' &&
          JSON.stringify(JSON.parse(item.body).intent) ===
            JSON.stringify({ type: 'task.rename', title: 'A better title' }) &&
          JSON.parse(item.body).commandId === commandId &&
          JSON.parse(item.body).expectedRevision === 4,
      ),
    );

    const firstExport = await runCli(['task', 'export', 'run-one', exportFile], serverUrl, dir);
    assert.equal(firstExport.code, 0, firstExport.stderr);
    assert.equal(existsSync(exportFile), true);

    const refusedExport = await runCli(['task', 'export', 'run-one', exportFile], serverUrl, dir);
    assert.equal(refusedExport.code, 2);
    assert.match(refusedExport.stderr, /refusing to overwrite.*--force/);

    const forcedExport = await runCli(
      ['task', 'export', 'run-one', exportFile, '--force'],
      serverUrl,
      dir,
    );
    assert.equal(forcedExport.code, 0, forcedExport.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
