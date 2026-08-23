import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

async function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('./index.js', import.meta.url)), ...args],
    {
      env: { ...process.env, SPAGHEDAG_SERVER: 'http://127.0.0.1:1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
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

test('--json and --json-legacy are mutually exclusive before any server request', async () => {
  const result = await runCli(['--resume', 'task-one', '--json', '--json-legacy']);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--json and --json-legacy are mutually exclusive/);
  assert.doesNotMatch(result.stderr, /server not reachable/i);
});

test('--help documents v1 JSONL and the explicit legacy compatibility flag', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /--json\s+stream unchanged v1 task-event envelopes as JSONL/);
  assert.match(result.stdout, /--json-legacy\s+legacy raw JSONL \(mutually exclusive with --json\)/);
  assert.match(result.stdout, /--command-id <uuid>\s+stable v1 command identity for explicit retry/);
  assert.match(result.stdout, /task steer <run> <turn> <node> <text>\s+inject text into one exact live turn target/);
  assert.match(result.stdout, /repeated steer command ID only reconciles GET/);
  assert.match(result.stdout, /--file <path>\s+attach one file inside the bound workspace/);
  assert.match(result.stdout, /--folder <path>\s+attach a bounded folder manifest/);
  assert.match(result.stdout, /--upload <path>\s+upload a workspace-relative or absolute file \(10 MiB max\)/);
  assert.match(result.stdout, /--image <path>\s+upload PNG\/JPEG\/GIF\/WebP\/AVIF for native delivery/);
  assert.match(result.stdout, /--git-diff <path\|\.>\s+attach a scoped or whole-workspace Git diff/);
  assert.match(result.stdout, /--task-ref <task-id>\s+attach a bounded whole-task snapshot/);
  assert.match(result.stdout, /--event-ref <task-id>:<seq>\s+attach one exact durable task event/);
  assert.match(result.stdout, /task instructions <run>\s+inspect its frozen instruction snapshot/);
  assert.match(result.stdout, /task skills <run>\s+inspect its frozen Skill\/command catalog/);
  assert.match(result.stdout, /skills list \[project\]\s+inspect a live workspace Skill catalog/);
  assert.match(result.stdout, /skills detail <id> \[project\]\s+inspect one live Skill source\/resource bundle/);
  assert.match(result.stdout, /--skill <stable-id-or-name>\s+stage one explicit Skill; repeatable/);
  assert.match(result.stdout, /--command <stable-id-or-name>\s+stage one saved command; repeatable/);
  assert.match(result.stdout, /--skill-arg <selector>=<raw>\s+bind inert raw arguments/);
  assert.match(result.stdout, /--implicit-skills <allow\|deny>\s+permit or suppress host-controlled implicit Skills/);
  assert.match(result.stdout, /mcp list \[--project <project>\]\s+inspect visible user\/project MCP registry entries/);
  assert.match(result.stdout, /--env-ref <TARGET=HOST_ENV>\s+required stdio environment reference/);
  assert.match(result.stdout, /--timeout-ms <1000\.\.120000>\s+advisory hint only; ACP V1 does not enforce it/);
  assert.match(result.stdout, /--mcp <enabled\|none>\s+task-frozen managed MCP selection/);
  assert.match(result.stdout, /--mcp-server <stable-uuid>\s+repeatable explicit managed MCP selection/);
  assert.match(result.stdout, /plugin list\s+inspect the live plugin registry/);
  assert.match(result.stdout, /task plugins <run>\s+inspect its frozen selected-plugin snapshot/);
  assert.match(result.stdout, /--plugins <enabled\|none>\s+task-frozen plugin selection/);
  assert.match(result.stdout, /--plugin <stable-uuid>\s+repeatable explicit plugin selection/);
  assert.match(result.stdout, /schemas are validated at install; admission reverifies their frozen digests/);
  assert.match(result.stdout, /Exact trusted hooks may execute only from a fresh task-frozen plan; trust\/planning is not activation/);
  assert.match(result.stdout, /Hook evidence exposes hashes\/counts, never raw prompt\/tool\/env\/process output; task snapshots never hot reload/);
  assert.match(result.stdout, /task hooks <run>\s+inspect its frozen hook plan and coverage/);
  assert.match(result.stdout, /task hooks list <run>\s+inspect bounded lifecycle activation evidence/);
  assert.match(result.stdout, /task hooks detail <run> <id>\s+inspect one exact activation and run cohort/);
  assert.match(result.stdout, /Enabled\/explicit selections bind the exact live catalog digest/);
  assert.match(result.stdout, /none carries no catalog precondition/);
  assert.match(result.stdout, /Templates are never expanded by the CLI/);
  assert.match(result.stdout, /!& <command>\s+open a detached server PTY \(not a local OS job\)/);
  assert.match(result.stdout, /\/compose · \/editor\s+multiline draft \/ explicit \$VISUAL or \$EDITOR handoff/);
  assert.match(result.stdout, /Ctrl-C\s+send PTY ETX, else interrupt the exact active turn, else exit/);
  assert.match(result.stdout, /launch directory is never guessed/);
  assert.match(result.stdout, /3\s+durable command revision conflict/);
  assert.match(result.stdout, /130\s+interrupted by SIGINT/);
  assert.match(result.stdout, /143\s+terminated by SIGTERM/);
});

test('steer rejects aliases, attachments, and queue-like prompt flags before dispatch', async () => {
  const alias = await runCli(['task', 'steer', 'task-one', 'current', 'agent', 'text']);
  assert.equal(alias.code, 2);
  assert.equal(alias.stdout, '');
  assert.match(alias.stderr, /turn ID must be an exact UUID/);

  const attachment = await runCli([
    'task', 'steer', 'task-one', '11111111-1111-4111-8111-111111111111',
    'agent', 'text', '--file', 'src/app.ts',
  ]);
  assert.equal(attachment.code, 2);
  assert.equal(attachment.stdout, '');
  assert.match(attachment.stderr, /reference flags require/);
});

test('MCP flags and registry-only options reject ambiguous command surfaces before dispatch', async () => {
  const mixedSelection = await runCli([
    '-p', 'work', '--cwd', '/tmp', '--mcp', 'enabled',
    '--mcp-server', '11111111-1111-4111-8111-111111111111',
  ]);
  assert.equal(mixedSelection.code, 2);
  assert.equal(mixedSelection.stdout, '');
  assert.match(mixedSelection.stderr, /--mcp and --mcp-server are mutually exclusive/);
  assert.doesNotMatch(mixedSelection.stderr, /server not reachable/i);

  const invalidStableId = await runCli(['-p', 'work', '--cwd', '/tmp', '--mcp-server', 'by-name']);
  assert.equal(invalidStableId.code, 2);
  assert.match(invalidStableId.stderr, /canonical stable UUIDs/);
  assert.doesNotMatch(invalidStableId.stderr, /server not reachable/i);

  const resumedSelection = await runCli(['--resume', 'task-one', '--mcp', 'none']);
  assert.equal(resumedSelection.code, 2);
  assert.match(resumedSelection.stderr, /apply only when starting a new prompted task/);
  assert.doesNotMatch(resumedSelection.stderr, /server not reachable/i);

  const leakedRegistryOption = await runCli(['task', 'list', '--env-ref', 'TOKEN=HOST_TOKEN']);
  assert.equal(leakedRegistryOption.code, 2);
  assert.match(leakedRegistryOption.stderr, /require "spaghedag mcp add"/);
  assert.doesNotMatch(leakedRegistryOption.stderr, /server not reachable/i);

  const reserved = await runCli([
    'mcp', 'add', 'spaghedag-browser', '--scope', 'user', '--transport', 'stdio',
    '--stdio-command', '/bin/echo',
  ]);
  assert.equal(reserved.code, 2);
  assert.match(reserved.stderr, /reserved for the built-in browser bridge/);
  assert.doesNotMatch(reserved.stderr, /server not reachable/i);
});

test('plugin selection and registry-only flags fail closed before dispatch on ambiguous surfaces', async () => {
  const pluginId = '11111111-1111-4111-8111-111111111111';
  const mixedSelection = await runCli([
    '-p', 'work', '--cwd', '/tmp', '--plugins', 'enabled', '--plugin', pluginId,
  ]);
  assert.equal(mixedSelection.code, 2);
  assert.equal(mixedSelection.stdout, '');
  assert.match(mixedSelection.stderr, /--plugins and --plugin are mutually exclusive/);
  assert.doesNotMatch(mixedSelection.stderr, /server not reachable/i);

  const invalidStableId = await runCli(['-p', 'work', '--cwd', '/tmp', '--plugin', 'by-name']);
  assert.equal(invalidStableId.code, 2);
  assert.match(invalidStableId.stderr, /canonical stable UUIDs/);
  assert.doesNotMatch(invalidStableId.stderr, /server not reachable/i);

  const resumedSelection = await runCli(['--resume', 'task-one', '--plugins', 'none']);
  assert.equal(resumedSelection.code, 2);
  assert.match(resumedSelection.stderr, /resumed tasks retain their frozen plugin snapshot/);
  assert.doesNotMatch(resumedSelection.stderr, /server not reachable/i);

  const leakedTrust = await runCli([
    'task', 'list', '--hook', `hook_${'a'.repeat(64)}:${'b'.repeat(64)}`,
  ]);
  assert.equal(leakedTrust.code, 2);
  assert.match(leakedTrust.stderr, /--hook requires "spaghedag plugin trust\|untrust"/);
  assert.doesNotMatch(leakedTrust.stderr, /server not reachable/i);
});

test('extension flags have exhaustive pre-server argument validation', async () => {
  const attachOnly = await runCli(['--resume', 'task-one', '--skill', 'review']);
  assert.equal(attachOnly.code, 2);
  assert.equal(attachOnly.stdout, '');
  assert.match(attachOnly.stderr, /Skill\/command flags require -p\/--prompt/);
  assert.doesNotMatch(attachOnly.stderr, /server not reachable/i);

  const commandMode = await runCli(['task', 'list', '--command', 'deploy', '-p', 'ignored']);
  assert.equal(commandMode.code, 2);
  assert.match(commandMode.stderr, /Skill\/command flags require/);
  assert.doesNotMatch(commandMode.stderr, /server not reachable/i);

  const orphanArgs = await runCli(['-p', 'test', '--skill-arg', 'review=focus']);
  assert.equal(orphanArgs.code, 2);
  assert.match(orphanArgs.stderr, /--skill-arg requires at least one --skill/);

  const invalidImplicit = await runCli(['-p', 'test', '--implicit-skills', 'maybe']);
  assert.equal(invalidImplicit.code, 2);
  assert.match(invalidImplicit.stderr, /--implicit-skills must be allow or deny/);
});

test('reference flags are rejected instead of ignored outside a prompted task mutation', async () => {
  const attachOnly = await runCli(['--resume', 'task-one', '--file', 'src/app.ts']);
  assert.equal(attachOnly.code, 2);
  assert.match(attachOnly.stderr, /reference flags require -p\/--prompt/);
  assert.doesNotMatch(attachOnly.stderr, /server not reachable/i);

  const unrelatedCommand = await runCli(['task', 'list', '--task-ref', 'task-one']);
  assert.equal(unrelatedCommand.code, 2);
  assert.match(unrelatedCommand.stderr, /reference flags require -p\/--prompt/);

  const orphanMode = await runCli(['-p', 'test', '--git-diff-mode', 'staged']);
  assert.equal(orphanMode.code, 2);
  assert.match(orphanMode.stderr, /--git-diff-mode requires at least one --git-diff/);
});
