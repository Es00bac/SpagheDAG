import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { completeTuiInput } from './tui/App.js';
import type { ExtensionCatalogEntry } from './types.js';

function extension(
  id: string,
  kind: 'skill' | 'command',
  name: string,
  overrides: Partial<ExtensionCatalogEntry> = {},
): ExtensionCatalogEntry {
  return {
    id,
    kind,
    name,
    aliases: [],
    scope: 'project',
    sourceFormat: kind === 'skill' ? 'spaghedag-skill-v1' : 'spaghedag-command-v1',
    sourceId: `source:${id}`,
    displayPath: `.spaghedag/${kind}s/${name}.md`,
    appliesTo: '.',
    description: name,
    enabled: true,
    valid: true,
    trust: 'trusted',
    support: 'fully-supported',
    userInvocable: true,
    modelInvocable: false,
    argumentDialect: 'spaghedag-v1',
    metadata: {},
    extensions: {},
    entrySha256: 'a'.repeat(64),
    bodySha256: 'b'.repeat(64),
    bundleSha256: 'c'.repeat(64),
    entryBytes: 1,
    bodyBytes: 1,
    resources: [],
    warnings: [],
    ...overrides,
  };
}

test('TUI attachment completion is root-contained, type-aware, and directory navigable', () => {
  const directory = mkdtempSync(join(tmpdir(), 'spaghedag-tui-completion-'));
  const root = join(directory, 'project');
  const outside = join(directory, 'outside');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'src', 'app.ts'), 'export {}');
  writeFileSync(join(root, 'src', 'diagram.png'), 'fake image');
  writeFileSync(join(root, 'src', 'vector.svg'), '<svg/>');
  writeFileSync(join(root, 'notes.txt'), 'notes');
  writeFileSync(join(root, '.private'), 'hidden');
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'leak.txt'));
  try {
    const context = { workspaceRoot: root };
    assert.equal(completeTuiInput('/attach fi'), '/attach file ');
    assert.equal(completeTuiInput('/she'), '/shell ');
    assert.equal(completeTuiInput('/shell at'), '/shell attach ');
    assert.equal(completeTuiInput('/pick mod'), '/pick model ');
    assert.equal(completeTuiInput('/pick aut'), '/pick automation ');
    assert.equal(completeTuiInput('/pick in'), '/pick inbox ');
    assert.equal(completeTuiInput('/permission al'), '/permission allow ');
    assert.equal(completeTuiInput('/instruction'), '/instruction ');
    assert.equal(completeTuiInput('/instructions'), '/instructions ');
    assert.equal(completeTuiInput('/attach file s', context), '/attach file src/');
    assert.equal(completeTuiInput('/attach file src/a', context), '/attach file src/app.ts ');
    assert.equal(completeTuiInput('/attach folder s', context), '/attach folder src/');
    assert.equal(completeTuiInput('/attach folder n', context), undefined, 'files are not folder targets');
    assert.equal(completeTuiInput('/attach image src/d', context), '/attach image src/diagram.png ');
    assert.equal(completeTuiInput('/attach image n', context), undefined, 'non-images are not image targets');
    assert.equal(completeTuiInput('/attach image src/v', context), undefined, 'non-native images are not offered');
    assert.equal(completeTuiInput('/attach file .p', context), '/attach file .private ');
    assert.equal(completeTuiInput('/attach file l', context), undefined, 'outside symlink is never offered');
    assert.equal(completeTuiInput('/attach file ../', context), undefined);
    assert.equal(completeTuiInput('/attach file s'), undefined, 'no implicit workspace is guessed');
    assert.equal(completeTuiInput('/attach upload s'), undefined, 'launch cwd is not an upload root');

    const absolutePrefix = `${join(root, 'src', 'a')}`;
    assert.equal(
      completeTuiInput(`/attach upload ${absolutePrefix}`, context),
      `/attach upload ${join(root, 'src', 'app.ts')} `,
    );
    assert.equal(
      completeTuiInput(`/attach upload ${join(outside, 's')}`, context),
      undefined,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('TUI completion searches server catalog entries without offering ambiguous short names', () => {
  const extensions = [
    extension('skill_project_review_aaaa', 'skill', 'review'),
    extension('skill_user_review_bbbb', 'skill', 'review'),
    extension('skill_project_refactor_cccc', 'skill', 'refactor'),
    extension('command_project_deploy_dddd', 'command', 'deploy'),
    extension('command_project_disabled_eeee', 'command', 'disabled', { enabled: false }),
  ];
  assert.equal(
    completeTuiInput('/skill refa', { extensions }),
    '/skill refactor ',
  );
  assert.equal(
    completeTuiInput('/skill skill_user_', { extensions }),
    '/skill skill_user_review_bbbb ',
  );
  assert.equal(
    completeTuiInput('/skill revi', { extensions }),
    undefined,
    'ambiguous display names are not completion targets',
  );
  assert.equal(completeTuiInput('/command dep', { extensions }), '/command deploy ');
  assert.equal(completeTuiInput('/command disa', { extensions }), undefined);
  assert.equal(completeTuiInput('/implicit-skills de'), '/implicit-skills deny ');
  assert.equal(completeTuiInput('/pick sk'), '/pick skill ');
});
