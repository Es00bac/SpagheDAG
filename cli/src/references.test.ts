import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Api } from './api.js';
import {
  MAX_REFERENCES_PER_TURN,
  parseEventReference,
  resolveTaskReferences,
  type ReferenceDraft,
} from './references.js';
import type { ProjectRecord, UploadMetadata } from './types.js';

const COMMAND_ID = '9415ed9a-0ccb-4cac-9080-7630ef4cb279';

function project(root: string): ProjectRecord {
  return {
    id: 'project-one',
    name: 'Reference Lab',
    root,
    trust: 'trusted',
    trustedAt: 1,
    isolation: 'shared',
    color: '#58a6ff',
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
  };
}

function quietApi(overrides: Partial<Api> = {}): Api {
  return {
    async run(id: string) { return { id, revision: 0, events: [] }; },
    ...overrides,
  } as unknown as Api;
}

test('project file/folder and Git descriptors are relative, stable, scoped, and cwd-compatible', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spaghedag-references-'));
  const root = join(directory, 'project');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'app.ts'), 'export const ok = true;\n');
  const git = spawnSync('git', ['init', '-q', root]);
  assert.equal(git.status, 0, git.stderr.toString());
  const drafts: ReferenceDraft[] = [
    { kind: 'file', path: join(root, 'src', 'app.ts') },
    { kind: 'folder', path: 'src' },
    { kind: 'git_diff', mode: 'both', path: 'src/app.ts' },
  ];
  try {
    const first = await resolveTaskReferences(quietApi(), drafts, {
      commandId: COMMAND_ID,
      project: project(root),
    });
    assert.deepEqual(
      first.references.map((item) => ({
        id: item.id,
        type: item.type,
        projectId: 'projectId' in item ? item.projectId : undefined,
        path: 'path' in item ? item.path : 'paths' in item ? item.paths?.[0] : undefined,
      })),
      [
        { id: first.references[0]!.id, type: 'project_file', projectId: 'project-one', path: 'src/app.ts' },
        { id: first.references[1]!.id, type: 'project_folder', projectId: 'project-one', path: 'src' },
        { id: first.references[2]!.id, type: 'git_diff', projectId: 'project-one', path: 'src/app.ts' },
      ],
    );
    const replay = await resolveTaskReferences(quietApi(), drafts, {
      commandId: COMMAND_ID,
      project: project(root),
    });
    assert.deepEqual(replay.references, first.references, 'same command and inputs keep reference UUIDs');

    const cwdReference = await resolveTaskReferences(
      quietApi(),
      [{ kind: 'file', path: 'src/app.ts' }],
      { commandId: COMMAND_ID, workspace: { root, label: 'explicit cwd' } },
    );
    assert.deepEqual(cwdReference.references[0], {
      id: cwdReference.references[0]!.id,
      type: 'project_file',
      path: 'src/app.ts',
      label: 'src/app.ts',
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('workspace references reject missing paths, wrong kinds, and symlink escapes before dispatch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spaghedag-reference-boundary-'));
  const root = join(directory, 'project');
  const outside = join(directory, 'outside.txt');
  mkdirSync(root);
  writeFileSync(outside, 'private');
  symlinkSync(outside, join(root, 'escape.txt'));
  const context = { commandId: COMMAND_ID, project: project(root) };
  try {
    await assert.rejects(
      resolveTaskReferences(quietApi(), [{ kind: 'file', path: 'escape.txt' }], context),
      /escapes trusted project|escapes workspace/,
    );
    await assert.rejects(
      resolveTaskReferences(quietApi(), [{ kind: 'folder', path: outside }], context),
      /escapes trusted project|escapes workspace/,
    );
    await assert.rejects(
      resolveTaskReferences(quietApi(), [{ kind: 'file', path: 'missing.ts' }], context),
      /does not exist/,
    );
    await assert.rejects(
      resolveTaskReferences(quietApi(), [{ kind: 'file', path: '.' }], context),
      /not a regular file/,
    );
    await assert.rejects(
      resolveTaskReferences(quietApi(), [{ kind: 'file', path: outside }], {
        commandId: COMMAND_ID,
      }),
      /require a selected project, explicit --cwd/,
    );
    await assert.rejects(
      resolveTaskReferences(quietApi(), [{ kind: 'upload', path: 'escape.txt', imageOnly: false }], {
        commandId: COMMAND_ID,
        localBase: root,
      }),
      /escapes its bound workspace through a symlink/,
    );
    await assert.rejects(
      resolveTaskReferences(quietApi(), [{ kind: 'upload', path: 'relative.txt', imageOnly: false }], {
        commandId: COMMAND_ID,
      }),
      /relative uploads require a selected project or explicit --cwd/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('ambiguous upload PUT is reconciled by exact immutable metadata without a second byte transfer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spaghedag-reference-upload-'));
  const source = join(directory, 'diagram.png');
  const bytes = Buffer.from('fake-png-payload');
  writeFileSync(source, bytes);
  let metadata: UploadMetadata | undefined;
  let putCount = 0;
  let receivedFilename = '';
  const server = createServer((request, response) => {
    const match = request.url?.match(/^\/api\/uploads\/([0-9a-f-]+)$/);
    if (!match) {
      response.statusCode = 404;
      response.end();
      return;
    }
    const uploadId = match[1]!;
    if (request.method === 'PUT') {
      putCount += 1;
      receivedFilename = decodeURIComponent(String(request.headers['x-spaghedag-filename'] ?? ''));
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const payload = Buffer.concat(chunks);
        metadata = {
          uploadId,
          name: receivedFilename,
          mimeType: String(request.headers['content-type']),
          size: payload.length,
          sha256: createHash('sha256').update(payload).digest('hex'),
          createdAt: 1,
        };
        request.socket.destroy();
      });
      return;
    }
    if (request.method === 'GET' && metadata) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(metadata));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP test server');
  try {
    const result = await resolveTaskReferences(
      new Api(`http://127.0.0.1:${address.port}`),
      [{ kind: 'upload', path: 'diagram.png', imageOnly: true }],
      { commandId: COMMAND_ID, localBase: directory },
    );
    assert.equal(putCount, 1);
    assert.equal(receivedFilename, 'diagram.png');
    assert.equal(result.uploads[0]?.uploadId, metadata?.uploadId);
    assert.equal(result.references[0]?.type, 'upload');
    assert.equal(
      result.references[0]?.type === 'upload' ? result.references[0].uploadId : undefined,
      metadata?.uploadId,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('task snapshots and exact events are validated before descriptor creation', async () => {
  const reads: string[] = [];
  const api = quietApi({
    async run(id: string) {
      reads.push(id);
      return { id, revision: 2, events: [{}, {}, {}] };
    },
  });
  const result = await resolveTaskReferences(api, [
    { kind: 'task', taskId: 'prior-task' },
    { kind: 'event', taskId: 'prior-task', eventSeq: 3 },
  ], { commandId: COMMAND_ID });
  assert.equal(reads.length, 1, 'same prior task is fetched once');
  assert.deepEqual(
    result.references.map((item) => item.type === 'task_event' ? item.eventSeq : undefined),
    [undefined, 3],
  );
  await assert.rejects(
    resolveTaskReferences(api, [{ kind: 'event', taskId: 'prior-task', eventSeq: 4 }], {
      commandId: COMMAND_ID,
    }),
    /event 4 does not exist/,
  );
  assert.deepEqual(parseEventReference('prior-task:2'), { taskId: 'prior-task', eventSeq: 2 });
  assert.throws(() => parseEventReference('prior-task'), /expected <task-id>:<positive-seq>/);
});

test('reference count and native image constraints fail before upload dispatch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spaghedag-reference-limits-'));
  const text = join(directory, 'notes.txt');
  const svg = join(directory, 'vector.svg');
  writeFileSync(text, 'notes');
  writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  let puts = 0;
  const api = quietApi({
    async putUpload() {
      puts += 1;
      throw new Error('should not dispatch');
    },
  });
  try {
    await assert.rejects(
      resolveTaskReferences(api, [{ kind: 'upload', path: text, imageOnly: true }], {
        commandId: COMMAND_ID,
      }),
      /supports PNG, JPEG, GIF, WebP, or AVIF/,
    );
    await assert.rejects(
      resolveTaskReferences(api, [{ kind: 'upload', path: svg, imageOnly: true }], {
        commandId: COMMAND_ID,
      }),
      /supports PNG, JPEG, GIF, WebP, or AVIF/,
    );
    const tooMany = Array.from({ length: MAX_REFERENCES_PER_TURN + 1 }, (_, index): ReferenceDraft => ({
      kind: 'task',
      taskId: `task-${index}`,
    }));
    await assert.rejects(
      resolveTaskReferences(api, tooMany, { commandId: COMMAND_ID }),
      /at most 20 references/,
    );
    assert.equal(puts, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
