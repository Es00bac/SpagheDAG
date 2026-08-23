import { plainTerminalText } from '../terminal.js';

export interface ConsoleLineStyle {
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
}

const NAMED_COLORS: Record<string, number> = {
  black: 30,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  white: 37,
  gray: 90,
  grey: 90,
};

function colorCode(color: string | undefined): string | undefined {
  if (!color) return undefined;
  const named = NAMED_COLORS[color.toLocaleLowerCase()];
  if (named !== undefined) return String(named);
  const hex = /^#([0-9a-f]{6})$/i.exec(color);
  if (!hex) return undefined;
  const value = Number.parseInt(hex[1]!, 16);
  return `38;2;${(value >> 16) & 0xff};${(value >> 8) & 0xff};${value & 0xff}`;
}

/** Sanitize untrusted text, then add only locally generated SGR styling. */
export function formatConsoleOutput(text: string, style: ConsoleLineStyle = {}): string {
  const codes = Object.hasOwn(process.env, 'NO_COLOR') ? [] : [
    style.bold ? '1' : undefined,
    style.dimColor ? '2' : undefined,
    colorCode(style.color),
  ].filter((value): value is string => value !== undefined);
  const prefix = codes.length ? `\x1b[${codes.join(';')}m` : '';
  const suffix = codes.length ? '\x1b[0m' : '';
  return plainTerminalText(text)
    .split('\n')
    .map((line) => `${prefix}${line}${suffix}\n`)
    .join('');
}
