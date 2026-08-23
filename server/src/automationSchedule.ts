import type {
  AutomationSchedule,
  AutomationSchedulePreviewItem,
} from "./types.js";

export type {
  AutomationSchedule,
  AutomationScheduleInput,
  AutomationSchedulePreviewItem,
} from "./types.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Numeric, five-field Vixie cron is intentionally the only cron dialect in V1.
 * Keeping this value in the persisted resource makes later dialect additions
 * explicit instead of silently changing an existing schedule's meaning.
 */
export const AUTOMATION_CRON_DIALECT = "numeric-vixie-5" as const;

export const AUTOMATION_DST_POLICY = Object.freeze({
  gap: "skip" as const,
  overlap: "first" as const,
});

export const MAX_AUTOMATION_SCHEDULE_PREVIEW = 20;
export const MAX_AUTOMATION_CRON_SCAN_DAYS = 366 * 128;

const MAX_AUTOMATION_CRON_CANDIDATES = 100_000;
const MIN_CRON_EPOCH_MS = -62_135_596_800_000; // 0001-01-01T00:00:00.000Z
const MAX_CRON_EPOCH_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z

export type AutomationScheduleErrorCode =
  | "schedule_invalid"
  | "schedule_at_invalid"
  | "schedule_cron_invalid"
  | "schedule_timezone_invalid"
  | "schedule_preview_invalid"
  | "schedule_horizon_exceeded";

export class AutomationScheduleError extends Error {
  readonly code: AutomationScheduleErrorCode;

  constructor(code: AutomationScheduleErrorCode, message: string) {
    super(message);
    this.name = "AutomationScheduleError";
    this.code = code;
  }
}

export interface AutomationSchedulePreviewOptions {
  /** Occurrences are always strictly later than this epoch-millisecond instant. */
  afterMs: number;
  /** Must be an integer from 1 through 20. */
  count: number;
}

export type AutomationScheduleOccurrence = AutomationSchedulePreviewItem;

interface CronFieldSpec {
  label: string;
  min: number;
  parseMax: number;
  canonicalMax: number;
  normalize?: (value: number) => number;
}

interface ParsedCronField {
  values: readonly number[];
  valueSet: ReadonlySet<number>;
  restricted: boolean;
  canonical: string;
}

interface ParsedCron {
  canonical: string;
  minute: ParsedCronField;
  hour: ParsedCronField;
  dayOfMonth: ParsedCronField;
  month: ParsedCronField;
  dayOfWeek: ParsedCronField;
}

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

interface ZoneContext {
  timezone: string;
  formatter: Intl.DateTimeFormat;
}

const CRON_FIELD_SPECS: readonly CronFieldSpec[] = [
  { label: "minute", min: 0, parseMax: 59, canonicalMax: 59 },
  { label: "hour", min: 0, parseMax: 23, canonicalMax: 23 },
  { label: "day-of-month", min: 1, parseMax: 31, canonicalMax: 31 },
  { label: "month", min: 1, parseMax: 12, canonicalMax: 12 },
  {
    label: "day-of-week",
    min: 0,
    parseMax: 7,
    canonicalMax: 6,
    normalize: (value) => value === 7 ? 0 : value,
  },
];

const RFC3339_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
const IANA_TIMEZONE_SHAPE = /^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)+$/;

/**
 * Strictly validates and canonicalizes an API schedule into its persisted form.
 * No ambient locale or system timezone participates in the result.
 */
export function normalizeAutomationSchedule(input: unknown): AutomationSchedule {
  if (!isRecord(input) || (input.kind !== "at" && input.kind !== "cron")) {
    throw new AutomationScheduleError("schedule_invalid", "schedule.kind must be 'at' or 'cron'");
  }

  if (input.kind === "at") {
    assertOnlyKeys(input, new Set(["kind", "at"]));
    let at: number;
    if (typeof input.at === "string") {
      at = parseRfc3339Instant(input.at);
    } else if (typeof input.at === "number") {
      at = input.at;
    } else {
      throw new AutomationScheduleError(
        "schedule_at_invalid",
        "schedule.at must be an RFC 3339 instant or epoch-millisecond integer",
      );
    }
    validateEpochMs(at, "schedule_at_invalid", "schedule.at");
    return { kind: "at", at };
  }

  assertOnlyKeys(input, new Set(["kind", "expression", "timezone", "dialect", "dstPolicy"]));
  if (input.dialect !== undefined && input.dialect !== AUTOMATION_CRON_DIALECT) {
    throw new AutomationScheduleError(
      "schedule_cron_invalid",
      `schedule.dialect must be '${AUTOMATION_CRON_DIALECT}'`,
    );
  }
  if (input.dstPolicy !== undefined && !isFixedDstPolicy(input.dstPolicy)) {
    throw new AutomationScheduleError(
      "schedule_cron_invalid",
      "schedule.dstPolicy must be { gap: 'skip', overlap: 'first' }",
    );
  }
  if (typeof input.expression !== "string") {
    throw new AutomationScheduleError("schedule_cron_invalid", "schedule.expression must be a string");
  }
  if (typeof input.timezone !== "string") {
    throw new AutomationScheduleError("schedule_timezone_invalid", "schedule.timezone must be an IANA timezone");
  }

  const cron = parseCron(input.expression);
  return {
    kind: "cron",
    expression: cron.canonical,
    timezone: canonicalizeIanaTimezone(input.timezone),
    dialect: AUTOMATION_CRON_DIALECT,
    dstPolicy: AUTOMATION_DST_POLICY,
  };
}

/** Returns the first occurrence strictly after `afterMs`, or null for an expired one-shot. */
export function nextAutomationOccurrence(
  schedule: AutomationSchedule,
  afterMs: number,
): AutomationScheduleOccurrence | null {
  const occurrences = previewAutomationSchedule(schedule, { afterMs, count: 1 });
  return occurrences[0] ?? null;
}

/**
 * Computes the authoritative next 1-20 occurrences. Cron searches are bounded;
 * a malformed or effectively unreachable schedule cannot monopolize the server.
 */
export function previewAutomationSchedule(
  schedule: AutomationSchedule,
  options: AutomationSchedulePreviewOptions,
): AutomationScheduleOccurrence[] {
  validateEpochMs(options.afterMs, "schedule_preview_invalid", "afterMs");
  if (!Number.isInteger(options.count)
    || options.count < 1
    || options.count > MAX_AUTOMATION_SCHEDULE_PREVIEW) {
    throw new AutomationScheduleError(
      "schedule_preview_invalid",
      `count must be an integer from 1 through ${MAX_AUTOMATION_SCHEDULE_PREVIEW}`,
    );
  }

  if (schedule.kind === "at") {
    validateEpochMs(schedule.at, "schedule_at_invalid", "schedule.at");
    if (schedule.at <= options.afterMs) return [];
    return [utcOccurrence(schedule.at)];
  }

  if (schedule.dialect !== AUTOMATION_CRON_DIALECT || !isFixedDstPolicy(schedule.dstPolicy)) {
    throw new AutomationScheduleError("schedule_cron_invalid", "cron schedule metadata is not supported");
  }
  if (options.afterMs < MIN_CRON_EPOCH_MS || options.afterMs > MAX_CRON_EPOCH_MS) {
    throw new AutomationScheduleError(
      "schedule_preview_invalid",
      "cron preview afterMs must render to a Gregorian year from 0001 through 9999",
    );
  }

  const cron = parseCron(schedule.expression);
  const timezone = canonicalizeIanaTimezone(schedule.timezone);
  const zone = createZoneContext(timezone);
  return previewCron(cron, zone, options.afterMs, options.count);
}

function previewCron(
  cron: ParsedCron,
  zone: ZoneContext,
  afterMs: number,
  count: number,
): AutomationScheduleOccurrence[] {
  const start = wallParts(zone, afterMs);
  let nominalDayMs = utcEpochFromParts(start.year, start.month, start.day, 0, 0, 0, 0);
  let candidatesInspected = 0;
  const result: AutomationScheduleOccurrence[] = [];

  for (let scannedDays = 0; scannedDays < MAX_AUTOMATION_CRON_SCAN_DAYS; scannedDays += 1) {
    const nominalDay = new Date(nominalDayMs);
    const year = nominalDay.getUTCFullYear();
    const month = nominalDay.getUTCMonth() + 1;
    const day = nominalDay.getUTCDate();
    if (year < 1 || year > 9999) break;

    if (cron.month.valueSet.has(month)
      && cronDayMatches(cron, day, nominalDay.getUTCDay())) {
      for (const hour of cron.hour.values) {
        for (const minute of cron.minute.values) {
          candidatesInspected += 1;
          if (candidatesInspected > MAX_AUTOMATION_CRON_CANDIDATES) {
            throw horizonExceeded();
          }

          const scheduledForMs = resolveLocalMinuteFirst(zone, {
            year,
            month,
            day,
            hour,
            minute,
            second: 0,
          });
          if (scheduledForMs === null || scheduledForMs <= afterMs) continue;
          if (result.at(-1)?.scheduledFor === scheduledForMs) continue;

          result.push(zoneOccurrence(zone, scheduledForMs));
          if (result.length === count) return result;
        }
      }
    }

    nominalDayMs += DAY_MS;
  }

  throw horizonExceeded();
}

function cronDayMatches(cron: ParsedCron, dayOfMonth: number, dayOfWeek: number): boolean {
  const domMatches = cron.dayOfMonth.valueSet.has(dayOfMonth);
  const dowMatches = cron.dayOfWeek.valueSet.has(dayOfWeek);

  // Vixie cron treats DOM and DOW as OR only when both fields are restricted.
  if (cron.dayOfMonth.restricted && cron.dayOfWeek.restricted) {
    return domMatches || dowMatches;
  }
  if (cron.dayOfMonth.restricted) return domMatches;
  if (cron.dayOfWeek.restricted) return dowMatches;
  return true;
}

function parseCron(expression: string): ParsedCron {
  if (expression.length < 1 || expression.length > 256 || expression !== expression.trim()) {
    throw new AutomationScheduleError(
      "schedule_cron_invalid",
      "cron expression must contain 1-256 characters without surrounding whitespace",
    );
  }
  const fields = expression.split(/\s+/u);
  if (fields.length !== 5) {
    throw new AutomationScheduleError(
      "schedule_cron_invalid",
      "cron expression must contain exactly five fields",
    );
  }

  const parsed = CRON_FIELD_SPECS.map((spec, index) => {
    const field = fields[index];
    if (field === undefined) {
      throw new AutomationScheduleError("schedule_cron_invalid", `cron ${spec.label} field is missing`);
    }
    return parseCronField(field, spec);
  });

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parsed;
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) {
    throw new AutomationScheduleError("schedule_cron_invalid", "cron expression is incomplete");
  }
  return {
    canonical: parsed.map((field) => field.canonical).join(" "),
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
  };
}

function parseCronField(raw: string, spec: CronFieldSpec): ParsedCronField {
  if (raw.length === 0 || raw.length > 192) {
    throw cronFieldError(spec, "is empty or too long");
  }
  const segments = raw.split(",");
  if (segments.length > 64 || segments.some((segment) => segment.length === 0)) {
    throw cronFieldError(spec, "contains an invalid list");
  }
  if (segments.length > 1 && segments.some((segment) => segment.includes("*"))) {
    throw cronFieldError(spec, "cannot combine '*' with a list");
  }

  // Vixie/Cronie uses the lexical presence of `*` to decide whether DOM/DOW
  // are restricted. Preserve that fact in the canonical wire form; expanding
  // `*/2` into a list would both change restart semantics and exceed the
  // public cron-length bound for otherwise tiny inputs.
  const restricted = !raw.includes("*");
  const values = new Set<number>();
  const canonicalSegments: string[] = [];
  for (const segment of segments) {
    const slash = segment.split("/");
    if (slash.length > 2 || slash[0] === undefined || slash[0].length === 0) {
      throw cronFieldError(spec, "contains an invalid step");
    }
    const base = slash[0];
    const stepText = slash[1];
    let step = 1;
    if (stepText !== undefined) {
      step = parseCronInteger(stepText, spec, "step");
      const maximumStep = spec.parseMax - spec.min + 1;
      if (step < 1 || step > maximumStep) {
        throw cronFieldError(spec, `step must be from 1 through ${maximumStep}`);
      }
    }

    let rangeStart: number;
    let rangeEnd: number;
    let canonicalBase: string;
    if (base === "*") {
      rangeStart = spec.min;
      rangeEnd = spec.parseMax;
      canonicalBase = "*";
    } else if (base.includes("-")) {
      const range = base.split("-");
      if (range.length !== 2 || range[0] === undefined || range[1] === undefined) {
        throw cronFieldError(spec, "contains an invalid range");
      }
      rangeStart = parseCronInteger(range[0], spec, "range start");
      rangeEnd = parseCronInteger(range[1], spec, "range end");
      if (rangeStart > rangeEnd) {
        throw cronFieldError(spec, "range start must not exceed range end");
      }
      // Keep the validated range compact. In particular, DOM/DOW range syntax
      // must remain lexically restricted across persistence/reparse.
      canonicalBase = `${rangeStart}-${rangeEnd}`;
    } else {
      if (stepText !== undefined) {
        throw cronFieldError(spec, "steps require '*' or a range");
      }
      rangeStart = parseCronInteger(base, spec, "value");
      rangeEnd = rangeStart;
      canonicalBase = String(spec.normalize?.(rangeStart) ?? rangeStart);
    }

    canonicalSegments.push(`${canonicalBase}${step === 1 ? "" : `/${step}`}`);

    for (let value = rangeStart; value <= rangeEnd; value += step) {
      values.add(spec.normalize?.(value) ?? value);
    }
  }

  if (values.size === 0) throw cronFieldError(spec, "does not select a value");
  const ordered = [...values].sort((left, right) => left - right);
  if (ordered.some((value) => value < spec.min || value > spec.canonicalMax)) {
    throw cronFieldError(spec, `must select values from ${spec.min} through ${spec.parseMax}`);
  }
  return {
    values: ordered,
    valueSet: new Set(ordered),
    restricted,
    canonical: [...new Set(canonicalSegments)].join(","),
  };
}

function parseCronInteger(value: string, spec: CronFieldSpec, part: string): number {
  if (!/^\d{1,3}$/u.test(value)) {
    throw cronFieldError(spec, `${part} must be numeric`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < spec.min || parsed > spec.parseMax) {
    throw cronFieldError(spec, `${part} must be from ${spec.min} through ${spec.parseMax}`);
  }
  return parsed;
}

function cronFieldError(spec: CronFieldSpec, detail: string): AutomationScheduleError {
  return new AutomationScheduleError("schedule_cron_invalid", `cron ${spec.label} field ${detail}`);
}

function canonicalizeIanaTimezone(value: string): string {
  if (value.length < 1 || value.length > 128 || value !== value.trim()) {
    throw new AutomationScheduleError(
      "schedule_timezone_invalid",
      "timezone must contain 1-128 characters without surrounding whitespace",
    );
  }
  // Reject ambiguous abbreviations even if a particular ICU build accepts one.
  if (value !== "UTC" && !IANA_TIMEZONE_SHAPE.test(value)) {
    throw new AutomationScheduleError(
      "schedule_timezone_invalid",
      "timezone must be 'UTC' or an IANA Area/Location identifier",
    );
  }
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw new AutomationScheduleError(
      "schedule_timezone_invalid",
      "timezone is not recognized by this runtime",
    );
  }
}

function createZoneContext(timezone: string): ZoneContext {
  return {
    timezone,
    formatter: new Intl.DateTimeFormat("en-CA-u-ca-gregory-nu-latn", {
      timeZone: timezone,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }),
  };
}

function wallParts(zone: ZoneContext, epochMs: number): WallParts {
  const found: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of zone.formatter.formatToParts(new Date(epochMs))) {
    if (part.type !== "literal") found[part.type] = part.value;
  }
  const parts: WallParts = {
    year: Number(found.year),
    month: Number(found.month),
    day: Number(found.day),
    hour: Number(found.hour),
    minute: Number(found.minute),
    second: Number(found.second),
  };
  if (Object.values(parts).some((value) => !Number.isInteger(value))) {
    throw new AutomationScheduleError(
      "schedule_timezone_invalid",
      "timezone could not be rendered using the Gregorian calendar",
    );
  }
  return parts;
}

function resolveLocalMinuteFirst(zone: ZoneContext, target: WallParts): number | null {
  const nominalMs = utcEpochFromParts(
    target.year,
    target.month,
    target.day,
    target.hour,
    target.minute,
    target.second,
    0,
  );
  const offsets = new Set<number>();
  for (const sampleHours of [-36, -12, 0, 12, 36]) {
    offsets.add(offsetAt(zone, nominalMs + sampleHours * HOUR_MS));
  }

  const matches: number[] = [];
  for (const offset of offsets) {
    const candidate = nominalMs - offset;
    if (candidate < MIN_CRON_EPOCH_MS || candidate > MAX_CRON_EPOCH_MS) continue;
    if (sameWallParts(wallParts(zone, candidate), target)) matches.push(candidate);
  }
  if (matches.length === 0) return null; // DST gap (or a skipped civil date).
  return Math.min(...matches); // First occurrence during a DST overlap.
}

function offsetAt(zone: ZoneContext, epochMs: number): number {
  const wholeSecondMs = Math.floor(epochMs / 1_000) * 1_000;
  const rendered = wallParts(zone, wholeSecondMs);
  return utcEpochFromParts(
    rendered.year,
    rendered.month,
    rendered.day,
    rendered.hour,
    rendered.minute,
    rendered.second,
    0,
  ) - wholeSecondMs;
}

function zoneOccurrence(zone: ZoneContext, scheduledForMs: number): AutomationScheduleOccurrence {
  const local = wallParts(zone, scheduledForMs);
  const offsetMinutes = offsetAt(zone, scheduledForMs) / MINUTE_MS;
  return {
    scheduledFor: scheduledForMs,
    timezone: zone.timezone,
    localDateTime: formatLocalDateTime(local, 0),
    utcOffsetMinutes: Object.is(offsetMinutes, -0) ? 0 : offsetMinutes,
  };
}

function utcOccurrence(scheduledForMs: number): AutomationScheduleOccurrence {
  return {
    scheduledFor: scheduledForMs,
    timezone: "UTC",
    localDateTime: new Date(scheduledForMs).toISOString().slice(0, -1),
    utcOffsetMinutes: 0,
  };
}

function formatLocalDateTime(parts: WallParts, millisecond: number): string {
  return `${pad(parts.year, 4)}-${pad(parts.month, 2)}-${pad(parts.day, 2)}`
    + `T${pad(parts.hour, 2)}:${pad(parts.minute, 2)}:${pad(parts.second, 2)}.${pad(millisecond, 3)}`;
}

function parseRfc3339Instant(value: string): number {
  const match = RFC3339_INSTANT.exec(value);
  if (!match) {
    throw new AutomationScheduleError(
      "schedule_at_invalid",
      "schedule.at must be a strict RFC 3339 instant with an explicit offset",
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const zone = match[8];
  if (!zone) {
    throw new AutomationScheduleError("schedule_at_invalid", "schedule.at offset is missing");
  }

  if (month < 1 || month > 12
    || day < 1 || day > daysInMonth(year, month)
    || hour > 23
    || minute > 59
    || second > 59) {
    throw new AutomationScheduleError("schedule_at_invalid", "schedule.at contains an invalid calendar value");
  }

  const millisecond = Number((fraction + "000").slice(0, 3));
  let offsetMinutes = 0;
  if (zone !== "Z") {
    if (zone === "-00:00") {
      throw new AutomationScheduleError(
        "schedule_at_invalid",
        "schedule.at must specify a known UTC offset; '-00:00' is not an instant",
      );
    }
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) {
      throw new AutomationScheduleError("schedule_at_invalid", "schedule.at contains an invalid UTC offset");
    }
    const sign = zone[0] === "+" ? 1 : -1;
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }

  const localMs = utcEpochFromParts(year, month, day, hour, minute, second, millisecond);
  const epochMs = localMs - offsetMinutes * MINUTE_MS;
  validateEpochMs(epochMs, "schedule_at_invalid", "schedule.at");
  return epochMs;
}

function utcEpochFromParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
): number {
  // Date.UTC treats years 0-99 as 1900-1999, so setUTCFullYear is required.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date.getTime();
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function sameWallParts(left: WallParts, right: WallParts): boolean {
  return left.year === right.year
    && left.month === right.month
    && left.day === right.day
    && left.hour === right.hour
    && left.minute === right.minute
    && left.second === right.second;
}

function validateEpochMs(
  value: number,
  code: AutomationScheduleErrorCode,
  label: string,
): void {
  if (!Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) {
    throw new AutomationScheduleError(code, `${label} must be a valid epoch-millisecond integer`);
  }
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  const unexpected = Object.keys(value).find((key) => !allowed.has(key));
  if (unexpected !== undefined) {
    throw new AutomationScheduleError("schedule_invalid", `schedule contains unsupported field '${unexpected}'`);
  }
}

function isFixedDstPolicy(value: unknown): value is typeof AUTOMATION_DST_POLICY {
  return isRecord(value)
    && Object.keys(value).length === 2
    && value.gap === "skip"
    && value.overlap === "first";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pad(value: number, length: number): string {
  return String(value).padStart(length, "0");
}

function horizonExceeded(): AutomationScheduleError {
  return new AutomationScheduleError(
    "schedule_horizon_exceeded",
    "no requested occurrence was found within the bounded cron search horizon",
  );
}
