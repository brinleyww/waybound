// Display helpers shared with the UI: money and dates. Pure functions.

import { MONTH_NAMES, MONTH_DAYS, DAYS_PER_YEAR } from '../core/index.js';

/** Whole crowns with thousands separators: 1234567.4 -> '1,234,567 cr', -50 -> '-50 cr'. */
export function formatMoney(n) {
  if (!Number.isFinite(n)) n = 0;
  const digits = String(Math.round(Math.abs(n)));
  if (digits.length > 21 || digits.indexOf('e') >= 0) return (n < 0 ? '-' : '') + digits + ' cr';
  let out = '';
  for (let i = digits.length; i > 0; i -= 3) {
    const part = digits.slice(Math.max(0, i - 3), i);
    out = out ? part + ',' + out : part;
  }
  return (n < 0 && digits !== '0' ? '-' : '') + out + ' cr';
}

function trimmed(v, decimals) {
  let s = v.toFixed(decimals);
  if (s.indexOf('.') >= 0) s = s.replace(/\.?0+$/, '');
  return s;
}

/** Compact amounts for the HUD and chart axes: 950 -> '950 cr', 12500 -> '12.5k cr', 3400000 -> '3.4M cr'. */
export function formatMoneyShort(n) {
  if (!Number.isFinite(n)) n = 0;
  const a = Math.abs(n), sign = n < 0 ? '-' : '';
  if (a >= 999.5e6) return sign + trimmed(a / 1e9, 2) + 'B cr';
  if (a >= 999.5e3) return sign + trimmed(a / 1e6, a >= 99.95e6 ? 0 : a >= 9.995e6 ? 1 : 2) + 'M cr';
  if (a >= 9999.5) return sign + trimmed(a / 1e3, a >= 99.95e3 ? 0 : 1) + 'k cr';
  return formatMoney(n);
}

/** @param {{year:number, month:number, dom:number}} cal -> '12 Mar 1854' */
export function formatDate(cal) { return cal.dom + ' ' + MONTH_NAMES[cal.month] + ' ' + cal.year; }

/** 'Mar 1854' for ledger and chart labels. */
export function formatMonth(year, month) { return MONTH_NAMES[month] + ' ' + year; }

/**
 * Calendar date of a day number as the kernel counts them (state.calendar.day: 0 = 1 Jan of the start
 * year, 365-day years). Vehicles and buildings store such day numbers; this turns them back into dates.
 * @param {number} startYear state.options.startYear
 * @param {number} day
 * @param {{year:number, month:number, dom:number}} [out] reused when given (no allocation)
 */
export function dateOfDay(startYear, day, out = { year: 0, month: 0, dom: 1 }) {
  const d = Math.max(0, Math.floor(Number.isFinite(day) ? day : 0));
  let rest = d % DAYS_PER_YEAR, month = 0;
  while (rest >= MONTH_DAYS[month]) rest -= MONTH_DAYS[month++];
  out.year = startYear + Math.floor(d / DAYS_PER_YEAR);
  out.month = month;
  out.dom = rest + 1;
  return out;
}

/** Inverse of dateOfDay: the day number of a date. */
export function dayOfDate(startYear, year, month, dom) {
  let day = (year - startYear) * DAYS_PER_YEAR + dom - 1;
  for (let m = 0; m < month; m++) day += MONTH_DAYS[m];
  return day;
}

const scratchDate = { year: 0, month: 0, dom: 1 };
/** '12 Mar 1854' for a day number. */
export function formatDay(startYear, day) { return formatDate(dateOfDay(startYear, day, scratchDate)); }

/** A span of calendar days in words, for vehicle ages and waiting times: '9 days', '4 months', '3 years 2 months'. */
export function formatDays(days) {
  const d = Math.max(0, Math.round(Number.isFinite(days) ? days : 0));
  if (d < 31) return d + (d === 1 ? ' day' : ' days');
  const months = Math.floor(d / (DAYS_PER_YEAR / 12)), years = Math.floor(months / 12), rest = months % 12;
  const y = years + (years === 1 ? ' year' : ' years'), m = rest + (rest === 1 ? ' month' : ' months');
  return years === 0 ? m : rest === 0 ? y : y + ' ' + m;
}
