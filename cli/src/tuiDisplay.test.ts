import assert from 'node:assert/strict';
import test from 'node:test';
import { formatConsoleOutput } from './tui/display.js';

test('console history sanitizes remote controls and emits only local SGR wrappers', () => {
  const prior = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  try {
    const output = formatConsoleOutput('safe\x1b]52;c;secret\x07\nnext\u009b2J', {
      color: '#123456', bold: true,
    });
    assert.equal(output, '\x1b[1;38;2;18;52;86msafe\x1b[0m\n\x1b[1;38;2;18;52;86mnext\x1b[0m\n');
    assert.doesNotMatch(output, /secret|\x1b\]|\u009b/);
  } finally {
    if (prior === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prior;
  }
});

test('NO_COLOR disables even locally generated automation/stage color wrappers', () => {
  const prior = process.env.NO_COLOR;
  process.env.NO_COLOR = '1';
  try {
    assert.equal(formatConsoleOutput('automation succeeded\n', { color: '#d69df2', bold: true }), 'automation succeeded\n\n');
  } finally {
    if (prior === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prior;
  }
});
