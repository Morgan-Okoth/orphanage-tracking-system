/**
 * Africa/Nairobi is UTC+3 all year (no daylight saving), so a fixed offset is exact.
 */
const NAIROBI_OFFSET_MS = 3 * 60 * 60 * 1000;

export interface NairobiDate {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

export function toNairobiDate(now: Date): NairobiDate {
  const local = new Date(now.getTime() + NAIROBI_OFFSET_MS);
  return { year: local.getUTCFullYear(), month: local.getUTCMonth() + 1, day: local.getUTCDate() };
}

/** Allowance period key, e.g. "2026-12". */
export function nairobiPeriod(now: Date): string {
  const d = toNairobiDate(now);
  return formatPeriod(d.year, d.month);
}

export function formatPeriod(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`;
}

export function isValidPeriod(period: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(period);
}

/** The period after `period`. */
export function nextPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number);
  return m === 12 ? formatPeriod(y + 1, 1) : formatPeriod(y, m + 1);
}

/** The period before `period`. */
export function previousPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number);
  return m === 1 ? formatPeriod(y - 1, 12) : formatPeriod(y, m - 1);
}

/** Inclusive list of periods from `from` to `to`. Empty when from > to. */
export function periodsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let p = from; p <= to; p = nextPeriod(p)) out.push(p);
  return out;
}

/** True when the Nairobi calendar day is within [startDay, endDay], both inclusive. */
export function isInWindow(now: Date, startDay: number, endDay: number): boolean {
  const { day } = toNairobiDate(now);
  return day >= startDay && day <= endDay;
}
