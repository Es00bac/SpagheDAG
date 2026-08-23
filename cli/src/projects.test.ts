import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveProjectSpec } from './projects.js';
import type { ProjectRecord } from './types.js';

function project(id: string, name: string): ProjectRecord {
  return {
    id,
    name,
    root: `/work/${id}`,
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

test('project specs prefer exact ids and resolve names case-insensitively', () => {
  const projects = [project('alpha-id', 'Alpha'), project('beta-id', 'Beta')];
  assert.equal(resolveProjectSpec(projects, 'alpha-id').name, 'Alpha');
  assert.equal(resolveProjectSpec(projects, 'bEtA').id, 'beta-id');
  assert.throws(() => resolveProjectSpec(projects, 'missing'), /project not found/);
});

test('ambiguous project names require an id', () => {
  const projects = [project('first', 'Shared'), project('second', 'shared')];
  assert.throws(() => resolveProjectSpec(projects, 'SHARED'), /ambiguous.*first, second/);
});
