import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  configuredEditor,
  editPromptWithConfiguredEditor,
  parseEditorCommand,
} from './editor.js';

test('editor argv parsing supports conventional quoting without shell expansion', () => {
  assert.deepEqual(parseEditorCommand('code --wait'), ['code', '--wait']);
  assert.deepEqual(
    parseEditorCommand('editor --name "Spaghe DAG" \'literal value\''),
    ['editor', '--name', 'Spaghe DAG', 'literal value'],
  );
  assert.deepEqual(parseEditorCommand('editor "$(touch /tmp/nope)"'), [
    'editor',
    '$(touch /tmp/nope)',
  ]);
  assert.throws(() => parseEditorCommand('editor "unfinished'), /unterminated/);
  assert.throws(() => configuredEditor({}), /set \$VISUAL or \$EDITOR/);
  assert.deepEqual(configuredEditor({ EDITOR: 'nano' }), ['nano']);
  assert.deepEqual(configuredEditor({ EDITOR: 'nano', VISUAL: 'code --wait' }), ['code', '--wait']);
});

test('$EDITOR handoff is direct, restores raw mode, and returns the edited draft', () => {
  const root = mkdtempSync(join(tmpdir(), 'spaghedag-editor-test-'));
  const workspace = join(root, 'workspace');
  const privateTemp = join(root, 'temp');
  mkdirSync(workspace);
  mkdirSync(privateTemp);
  const editor = join(root, 'editor.cjs');
  writeFileSync(
    editor,
    "const fs = require('node:fs'); const file = process.argv[2]; fs.appendFileSync(file, `\\n${process.cwd()}`);\n",
  );
  const rawModes: boolean[] = [];
  try {
    const edited = editPromptWithConfiguredEditor('first line', {
      environment: { EDITOR: `${process.execPath} ${editor}` },
      setRawMode: (enabled) => rawModes.push(enabled),
      cwd: workspace,
      temporaryRoot: privateTemp,
    });
    assert.equal(edited, `first line\n${workspace}`);
    assert.deepEqual(rawModes, [false, true]);
    assert.deepEqual(readdirSync(privateTemp), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('$EDITOR cleanup preserves the primary failure even when raw-mode restoration also fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'spaghedag-editor-failure-test-'));
  const editor = join(root, 'editor.cjs');
  writeFileSync(editor, 'process.exit(7);\n');
  try {
    assert.throws(() => editPromptWithConfiguredEditor('draft', {
      environment: { EDITOR: `${process.execPath} ${editor}` },
      temporaryRoot: root,
      setRawMode: (enabled) => {
        if (enabled) throw new Error('raw restore failed');
      },
    }), /editor exited with status 7/);
    assert.deepEqual(readdirSync(root).sort(), ['editor.cjs']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
