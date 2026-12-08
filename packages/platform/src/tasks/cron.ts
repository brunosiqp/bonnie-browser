/**
 * Five-field cron expressions: minute, hour, day of month, month, day of week.
 * Supports `*`, lists (`1,15`), ranges (`1-5`), steps (a `/10` suffix, as in `10-40/5`),
 * month and weekday names, and `7` as Sunday. Times are evaluated in UTC.
 * As in classic cron, when both day fields are restricted a date matches if
 * either of them does.
 */

export interface CronSchedule {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  daysOfWeek: ReadonlySet<number>;
  /** False when the field was `*` (or a step over the full range). */
  dayOfMonthRestricted: boolean;
  dayOfWeekRestricted: boolean;
}

export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronError';
  }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

interface FieldSpec {
  label: string;
  min: number;
  max: number;
  names?: string[];
  nameOffset?: number;
}

const FIELDS: readonly FieldSpec[] = [
  { label: 'minute', min: 0, max: 59 },
  { label: 'hour', min: 0, max: 23 },
  { label: 'day of month', min: 1, max: 31 },
  { label: 'month', min: 1, max: 12, names: MONTHS, nameOffset: 1 },
  { label: 'day of week', min: 0, max: 7, names: DAYS, nameOffset: 0 },
];

function parseValue(raw: string, spec: FieldSpec): number {
  const named = spec.names?.indexOf(raw.toLowerCase()) ?? -1;
  if (named >= 0) return named + (spec.nameOffset ?? 0);
  if (!/^\d+$/.test(raw)) throw new CronError(`Invalid ${spec.label} value "${raw}".`);
  const value = Number(raw);
  if (value < spec.min || value > spec.max) {
    throw new CronError(`${spec.label} value ${value} is out of range (${spec.min}-${spec.max}).`);
  }
  return value;
}

function parseField(field: string, spec: FieldSpec): { values: Set<number>; restricted: boolean } {
  const values = new Set<number>();
  let restricted = false;
  for (const part of field.split(',')) {
    if (part === '') throw new CronError(`Empty entry in the ${spec.label} field.`);
    const [range, stepRaw, ...rest] = part.split('/');
    if (rest.length > 0 || range === undefined || range === '') throw new CronError(`Invalid ${spec.label} entry "${part}".`);
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw) || Number(stepRaw) === 0) throw new CronError(`Invalid step in the ${spec.label} field: "${part}".`);
      step = Number(stepRaw);
    }
    let from: number;
    let to: number;
    if (range === '*') {
      from = spec.min;
      to = spec.label === 'day of week' ? 6 : spec.max;
    } else {
      restricted = true;
      const bounds = range.split('-');
      if (bounds.length > 2) throw new CronError(`Invalid ${spec.label} range "${range}".`);
      from = parseValue(bounds[0] as string, spec);
      to = bounds.length === 2 ? parseValue(bounds[1] as string, spec) : stepRaw !== undefined ? spec.max : from;
      if (to < from) throw new CronError(`Invalid ${spec.label} range "${range}".`);
    }
    for (let value = from; value <= to; value += step) values.add(spec.label === 'day of week' && value === 7 ? 0 : value);
  }
  return { values, restricted };
}

export function parseCron(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new CronError('A cron expression has exactly five fields: minute hour day-of-month month day-of-week.');
  const parsed = fields.map((field, index) => parseField(field, FIELDS[index] as FieldSpec));
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = parsed as [
    { values: Set<number>; restricted: boolean },
    { values: Set<number>; restricted: boolean },
    { values: Set<number>; restricted: boolean },
    { values: Set<number>; restricted: boolean },
    { values: Set<number>; restricted: boolean },
  ];
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    dayOfMonthRestricted: daysOfMonth.restricted,
    dayOfWeekRestricted: daysOfWeek.restricted,
  };
}

function dayMatches(schedule: CronSchedule, date: Date): boolean {
  const byMonthDay = schedule.daysOfMonth.has(date.getUTCDate());
  const byWeekDay = schedule.daysOfWeek.has(date.getUTCDay());
  if (schedule.dayOfMonthRestricted && schedule.dayOfWeekRestricted) return byMonthDay || byWeekDay;
  return byMonthDay && byWeekDay;
}

export function cronMatches(schedule: CronSchedule, date: Date): boolean {
  return (
    schedule.minutes.has(date.getUTCMinutes()) &&
    schedule.hours.has(date.getUTCHours()) &&
    schedule.months.has(date.getUTCMonth() + 1) &&
    dayMatches(schedule, date)
  );
}

/** The first minute strictly after `after` (UTC) that matches, or `null` if none within five years. */
export function nextCronTime(expression: string | CronSchedule, after: Date): Date | null {
  const schedule = typeof expression === 'string' ? parseCron(expression) : expression;
  const date = new Date(after.getTime());
  date.setUTCSeconds(0, 0);
  date.setUTCMinutes(date.getUTCMinutes() + 1);
  const limit = after.getTime() + 5 * 366 * 24 * 3600 * 1000;
  while (date.getTime() <= limit) {
    if (!schedule.months.has(date.getUTCMonth() + 1)) {
      date.setUTCMonth(date.getUTCMonth() + 1, 1);
      date.setUTCHours(0, 0, 0, 0);
    } else if (!dayMatches(schedule, date)) {
      date.setUTCDate(date.getUTCDate() + 1);
      date.setUTCHours(0, 0, 0, 0);
    } else if (!schedule.hours.has(date.getUTCHours())) {
      date.setUTCHours(date.getUTCHours() + 1, 0, 0, 0);
    } else if (!schedule.minutes.has(date.getUTCMinutes())) {
      date.setUTCMinutes(date.getUTCMinutes() + 1, 0, 0);
    } else {
      return date;
    }
  }
  return null;
}
