import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

/** Parse a conventional $VISUAL/$EDITOR argv string without invoking a shell. */
export function parseEditorCommand(spec: string): string[] {
  if (spec.includes('\0')) throw new Error('$VISUAL/$EDITOR contains a NUL byte');
  const result: string[] = [];
  let current = '';
  let quote: 'single' | 'double' | undefined;
  let escaping = false;
  let started = false;
  for (const character of spec) {
    if (escaping) {
      current += character;
      escaping = false;
      started = true;
      continue;
    }
    if (quote === 'single') {
      if (character === "'") quote = undefined;
      else current += character;
      started = true;
      continue;
    }
    if (quote === 'double') {
      if (character === '"') quote = undefined;
      else if (character === '\\') escaping = true;
      else current += character;
      started = true;
      continue;
    }
    if (character === '\\') {
      escaping = true;
      started = true;
    } else if (character === "'") {
      quote = 'single';
      started = true;
    } else if (character === '"') {
      quote = 'double';
      started = true;
    } else if (/\s/.test(character)) {
      if (started) {
        result.push(current);
        current = '';
        started = false;
      }
    } else {
      current += character;
      started = true;
    }
  }
  if (escaping || quote) throw new Error('$VISUAL/$EDITOR has an unterminated quote or escape');
  if (started) result.push(current);
  if (!result[0]) throw new Error('set $VISUAL or $EDITOR to an editor executable');
  return result;
}

export function configuredEditor(environment: NodeJS.ProcessEnv = process.env): string[] {
  const spec = environment.VISUAL?.trim() || environment.EDITOR?.trim();
  if (!spec) throw new Error('set $VISUAL or $EDITOR before using editor handoff');
  return parseEditorCommand(spec);
}

export function editPromptWithConfiguredEditor(
  initial: string,
  options: {
    environment?: NodeJS.ProcessEnv;
    setRawMode?: (enabled: boolean) => void;
    /** Workspace used as the editor process cwd; the draft file remains private temp data. */
    cwd?: string;
    /** Test seam for proving cleanup; production defaults to the OS temp directory. */
    temporaryRoot?: string;
  } = {},
): string {
  const [program, ...args] = configuredEditor(options.environment);
  const directory = mkdtempSync(join(options.temporaryRoot ?? tmpdir(), 'spaghedag-editor-'));
  const file = join(directory, 'prompt.md');
  let primaryError: unknown;
  let rawModeTouched = false;
  try {
    writeFileSync(file, initial, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    rawModeTouched = true;
    options.setRawMode?.(false);
    const result = spawnSync(program!, [...args, file], {
      stdio: 'inherit',
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`editor exited with status ${String(result.status)}`);
    }
    return readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    let cleanupError: unknown;
    if (rawModeTouched) {
      try {
        options.setRawMode?.(true);
      } catch (error) {
        cleanupError = error;
      }
    }
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      cleanupError ??= error;
    }
    if (primaryError === undefined && cleanupError !== undefined) throw cleanupError;
  }
}
