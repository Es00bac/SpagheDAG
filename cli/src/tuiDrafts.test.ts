import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ComposerDraftStore,
  composerScopeKey,
  type ComposerDraft,
} from './tui/drafts.js';

function draft(input: string, path: string): ComposerDraft {
  return {
    input,
    composeLines: [input, 'second line'],
    references: [{ kind: 'file', path }],
    extensions: [],
    implicitSkills: 'deny',
    implicitSkillsTouched: true,
  };
}

test('composer scopes distinguish tasks, projects, cwd workspaces, and unbound input', () => {
  assert.equal(composerScopeKey({ taskId: 'task-one', projectId: 'ignored' }), 'task:task-one');
  assert.equal(composerScopeKey({ projectId: 'project-one' }), 'next:project:project-one');
  assert.equal(composerScopeKey({ cwd: '/work/one' }), 'next:cwd:/work/one');
  assert.equal(composerScopeKey({}), 'next:unbound');
});

test('task-scoped drafts survive switching and never leak into another project', () => {
  const store = new ComposerDraftStore();
  const task = composerScopeKey({ taskId: 'task-one' });
  const projectA = composerScopeKey({ projectId: 'project-a' });
  const projectB = composerScopeKey({ projectId: 'project-b' });

  assert.deepEqual(store.switch(projectA, draft('A', 'a.ts'), projectB), store.load(projectB));
  assert.equal(store.load(projectB).input, '');
  store.save(projectB, draft('B', 'b.ts'));
  store.save(task, draft('task', 'task.ts'));

  assert.equal(store.load(projectA).input, 'A');
  assert.deepEqual(store.load(projectA).references, [{ kind: 'file', path: 'a.ts' }]);
  assert.equal(store.load(projectB).input, 'B');
  assert.equal(store.load(task).input, 'task');

  const loaded = store.load(projectA);
  loaded.references.push({ kind: 'file', path: 'mutated.ts' });
  assert.equal(store.load(projectA).references.length, 1, 'loads are isolated copies');
});

test('next-task MCP selections are deeply copied and never cross project or task draft scopes', () => {
  const store = new ComposerDraftStore();
  const projectA = composerScopeKey({ projectId: 'project-a' });
  const projectB = composerScopeKey({ projectId: 'project-b' });
  const task = composerScopeKey({ taskId: 'task-one' });
  const serverId = '11111111-1111-4111-8111-111111111111';
  const selected: ComposerDraft = {
    ...draft('project A', 'a.ts'),
    mcpSelection: {
      mode: 'explicit',
      serverIds: [serverId],
      expectedCatalogDigest: 'd'.repeat(64),
    },
  };
  store.save(projectA, selected);

  assert.equal(store.load(projectB).mcpSelection, undefined);
  assert.equal(store.load(task).mcpSelection, undefined);
  const loaded = store.load(projectA);
  assert.deepEqual(loaded.mcpSelection, selected.mcpSelection);
  loaded.mcpSelection!.serverIds!.push('22222222-2222-4222-8222-222222222222');
  assert.deepEqual(store.load(projectA).mcpSelection?.serverIds, [serverId]);

  const switched = store.switch(projectA, selected, projectB);
  assert.equal(switched.mcpSelection, undefined);
  assert.deepEqual(store.load(projectA).mcpSelection, selected.mcpSelection);
});

test('plugin selection and ambiguous start identity stay deeply copied inside one draft scope', () => {
  const store = new ComposerDraftStore();
  const projectA = composerScopeKey({ projectId: 'project-a' });
  const projectB = composerScopeKey({ projectId: 'project-b' });
  const task = composerScopeKey({ taskId: 'task-one' });
  const pluginId = '11111111-1111-4111-8111-111111111111';
  const commandId = '22222222-2222-4222-8222-222222222222';
  const selected: ComposerDraft = {
    ...draft('plugin-bound start', 'a.ts'),
    pluginSelection: {
      mode: 'explicit',
      pluginIds: [pluginId],
      expectedCatalogDigest: 'a'.repeat(64),
    },
    lockedPluginStartCommandId: commandId,
  };
  store.save(projectA, selected);

  assert.equal(store.load(projectB).pluginSelection, undefined);
  assert.equal(store.load(task).pluginSelection, undefined);
  assert.equal(store.load(projectB).lockedPluginStartCommandId, undefined);
  const loaded = store.load(projectA);
  assert.deepEqual(loaded.pluginSelection, selected.pluginSelection);
  assert.equal(loaded.lockedPluginStartCommandId, commandId);
  if (loaded.pluginSelection?.mode !== 'explicit') throw new Error('expected explicit plugin selection');
  loaded.pluginSelection.pluginIds.push('33333333-3333-4333-8333-333333333333');
  assert.deepEqual(
    store.load(projectA).pluginSelection,
    selected.pluginSelection,
    'a caller cannot mutate the exact plugin-bound retry draft through a loaded copy',
  );

  const switched = store.switch(projectA, selected, projectB);
  assert.equal(switched.pluginSelection, undefined);
  assert.equal(switched.lockedPluginStartCommandId, undefined);
  assert.deepEqual(store.load(projectA).pluginSelection, selected.pluginSelection);
  assert.equal(store.load(projectA).lockedPluginStartCommandId, commandId);
});

test('an uncertain steer remains exact and task-scoped without leaking into another draft', () => {
  const store = new ComposerDraftStore();
  const taskA = composerScopeKey({ taskId: 'task-a' });
  const taskB = composerScopeKey({ taskId: 'task-b' });
  const selected: ComposerDraft = {
    ...draft('/steer 11111111-1111-4111-8111-111111111111 agent exact  text', 'a.ts'),
    lockedSteer: {
      commandId: '22222222-2222-4222-8222-222222222222',
      taskId: 'task-a',
      turnId: '11111111-1111-4111-8111-111111111111',
      nodeId: 'agent',
      prompt: 'exact  text',
    },
  };
  store.save(taskA, selected);
  assert.equal(store.load(taskB).lockedSteer, undefined);
  const loaded = store.load(taskA);
  assert.deepEqual(loaded.lockedSteer, selected.lockedSteer);
  loaded.lockedSteer!.prompt = 'mutated';
  assert.equal(store.load(taskA).lockedSteer?.prompt, 'exact  text');
  const switched = store.switch(taskA, selected, taskB);
  assert.equal(switched.lockedSteer, undefined);
  assert.deepEqual(store.load(taskA).lockedSteer, selected.lockedSteer);
});
