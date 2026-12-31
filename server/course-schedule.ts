/**
 * Course schedule posts ("جدول مواعيد دوراتنا خلال شهر …"): the monthly table marketing publishes on Facebook
 * and Instagram. Rows come from an uploaded CSV/XLSX (the same sheet operations already keep: Course Name, Type,
 * Start Date, Start Time KSA) or from the Odoo schedule. The rows are split over as many posts as they need and
 * each page is drawn here at the exact size of each platform format (4:5, 1:1, 9:16) — recomposed for the shape,
 * never stretched. The look is the designers' December 2026 Illustrator template (the 2 Dec revision): a photo cover,
 * a pale wave background, blue header with
 * lighter Date and Time cells, translucent grey rows with a green edge and a deep shadow, Arial Black type (Archivo
 * Black here), and on the last page a call to action («خطّط لتعلّمك وابدأ الحين!») under the table.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import { parse as parseCsv } from 'csv-parse/sync';
import { readSheet } from 'read-excel-file/node';
import { DateTime } from 'luxon';
import sharp from 'sharp';
import { z } from 'zod';
import { requirePermission, requireUser } from './auth.js';
import { measureText, outlineLine, type TextStyle } from './creative-intelligence/typography/text-outline.js';
import { readOdooSchedule, type ScheduleEntry } from './odoo.js';
import { mediaDir } from './paths.js';
import { COVER_PHOTO_URL } from '../src/domain/cover-photo.js';
import { readCoverPhoto } from './template-cover.js';

export type ScheduleMode = 'online' | 'offline';
export interface ScheduleRow { course: string; date: string; time: string; mode: ScheduleMode; city: string }
export type ScheduleFormat = 'feed' | 'square' | 'story';
export const SCHEDULE_FORMATS: Record<ScheduleFormat, { width: number; height: number; presets: string[] }> = {
  feed: { width: 1080, height: 1350, presets: ['facebook-feed', 'instagram-feed'] },
  square: { width: 1080, height: 1080, presets: ['facebook-square', 'instagram-square'] },
  story: { width: 1080, height: 1920, presets: ['facebook-story', 'instagram-story'] },
};

/* ───────────────────────────── Reading the sheet ───────────────────────────── */

const HEADERS: Record<keyof ScheduleRow, string[]> = {
  course: ['course name', 'course', 'name', 'الدورة', 'اسم الدورة', 'الكورس', 'اسم الكورس'],
  mode: ['type', 'course type', 'mode', 'النوع', 'نوع الدورة', 'الحضور'],
  date: ['start date', 'date', 'التاريخ', 'تاريخ البدء', 'تاريخ البداية', 'يبدأ'],
  time: ['start time ksa', 'start time', 'time', 'time ksa', 'الوقت', 'وقت البدء', 'الساعة'],
  city: ['city', 'location', 'المدينة', 'المكان'],
};
const clean = (value: unknown) => (value instanceof Date ? '' : String(value ?? '')).replace(/\s+/g, ' ').trim();
const headerKey = (cell: unknown) => (Object.keys(HEADERS) as (keyof ScheduleRow)[]).find((key) => HEADERS[key].includes(clean(cell).toLowerCase().replace(/[_\-:]+/g, ' ').replace(/\s+/g, ' ')));

/** A day from a sheet cell: an Excel date, an ISO date, 2/11/2026 (day first), 2-Nov, 2 Nov 2026, Nov 2 2026. */
export function parseDay(value: unknown, year = DateTime.now().year): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  if (typeof value === 'number' && value > 30000 && value < 80000) return DateTime.fromMillis(Math.round((value - 25569) * 86400000), { zone: 'utc' }).toISODate();
  const text = clean(value).replace(/(\d)(st|nd|rd|th)\b/gi, '$1');
  if (!text) return null;
  for (const format of ['yyyy-MM-dd', 'yyyy/M/d', 'd/M/yyyy', 'd-M-yyyy', 'd.M.yyyy', 'd-MMM-yyyy', 'd MMM yyyy', 'd MMMM yyyy', 'MMM d yyyy', 'MMMM d yyyy', 'MMM d, yyyy', 'MMMM d, yyyy']) {
    const day = DateTime.fromFormat(text, format, { locale: 'en' });
    if (day.isValid) return day.toISODate();
  }
  for (const format of ['d-MMM', 'd MMM', 'd MMMM', 'MMM d', 'MMMM d', 'd/M']) {
    const day = DateTime.fromFormat(text, format, { locale: 'en' });
    if (day.isValid) return day.set({ year }).toISODate();
  }
  return null;
}

/** A start time as HH:mm: an Excel time, 0.8333, 20:00, 7:00 PM KSA, 6.30 PM, 7 م. */
export function parseTime(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return `${String(value.getUTCHours()).padStart(2, '0')}:${String(value.getUTCMinutes()).padStart(2, '0')}`;
  if (typeof value === 'number' && value >= 0 && value < 1) { const minutes = Math.round(value * 1440); return `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`; }
  const text = clean(value).toLowerCase().replace(/ksa|saudi|riyadh|بتوقيت السعودية|بتوقيت مكة|السعودية/g, '');
  const match = text.match(/(\d{1,2})(?:\s*[:.]\s*(\d{2}))?\s*(a\.?m\.?|p\.?m\.?|ص|م|صباحا|صباحًا|مساء|مساءً)?/);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  const meridiem = match[3] ?? '';
  if (/^(p|م|مساء)/.test(meridiem) && hour < 12) hour += 12;
  if (/^(a|ص|صباح)/.test(meridiem) && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export const parseMode = (value: unknown): ScheduleMode => (/off|حضور|onsite|on-site|in.?person|classroom/i.test(clean(value)) ? 'offline' : 'online');

/** Day order only: within a day the rows keep the sheet's order, as the designers' December posts do (6 Dec: 8 PM, 9 AM, 7:30 PM, 7 PM). */
const byDate = (a: ScheduleRow, b: ScheduleRow) => a.date.localeCompare(b.date);
/** Odoo has no sheet order, so its runs go by day and then by start time. */
const byDateTime = (a: ScheduleRow, b: ScheduleRow) => byDate(a, b) || a.time.localeCompare(b.time);

/** Rows from a sheet. Finds the header row by its names (English or Arabic); without one, reads Course, Type, Date, Time in that order. */
export function scheduleFromSheet(table: unknown[][], year?: number): { rows: ScheduleRow[]; errors: string[] } {
  const headerAt = table.findIndex((row) => row.some((cell) => headerKey(cell) === 'course'));
  const columns: Partial<Record<keyof ScheduleRow, number>> = headerAt >= 0
    ? Object.fromEntries(table[headerAt].flatMap((cell, index) => { const key = headerKey(cell); return key ? [[key, index]] : []; }))
    : { course: 0, mode: 1, date: 2, time: 3, city: 4 };
  const rows: ScheduleRow[] = [], errors: string[] = [];
  table.slice(headerAt + 1).forEach((line, i) => {
    const at = (key: keyof ScheduleRow) => (columns[key] === undefined ? undefined : line[columns[key]!]);
    const course = clean(at('course'));
    if (!course && !clean(at('date')) && !(at('date') instanceof Date)) return;
    const n = headerAt + i + 2;
    const date = parseDay(at('date'), year);
    const time = parseTime(at('time'));
    if (!course) { errors.push(`صف ${n}: اسم الدورة فاضي.`); return; }
    if (!date) { errors.push(`صف ${n} (${course}): التاريخ «${clean(at('date'))}» مش مفهوم — اكتبه 2026-11-03.`); return; }
    if (!time) { errors.push(`صف ${n} (${course}): الوقت «${clean(at('time'))}» مش مفهوم — اكتبه 7:00 PM.`); return; }
    rows.push({ course, date, time, mode: parseMode(at('mode')), city: clean(at('city')) });
  });
  return { rows: rows.sort(byDate), errors };
}

export async function parseScheduleFile(buffer: Buffer, filename: string): Promise<{ rows: ScheduleRow[]; errors: string[] }> {
  const name = filename.toLowerCase();
  if (name.endsWith('.csv')) return scheduleFromSheet(parseCsv(buffer.toString('utf8').replace(/^﻿/, ''), { skip_empty_lines: true, relax_quotes: true, relax_column_count: true }) as unknown[][]);
  if (name.endsWith('.xlsx')) return scheduleFromSheet(await readSheet(buffer, 1) as unknown[][]);
  return { rows: [], errors: ['ارفع ملف CSV أو XLSX.'] };
}

/** The month's runs from the Odoo schedule: a run with a location is in person in that city, otherwise online. */
export function scheduleFromOdoo(events: ScheduleEntry[], month: string, zone = 'Asia/Riyadh'): ScheduleRow[] {
  return events.flatMap((event) => {
    const start = DateTime.fromISO(event.startsAt, { zone: 'utc' }).setZone(zone);
    if (!start.isValid || start.toFormat('yyyy-MM') !== month) return [];
    const city = (event.location ?? '').split(/[,،\n]/)[0].trim();
    return [{ course: event.title.replace(/\s+/g, ' ').trim(), date: start.toISODate()!, time: start.toFormat('HH:mm'), mode: city ? 'offline' as const : 'online' as const, city }];
  }).sort(byDateTime);
}

const AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
/** «شهر نوفمبر» for the month most rows fall in. */
export function monthHighlight(rows: ScheduleRow[]): string {
  const counts = new Map<number, number>();
  for (const row of rows) { const m = Number(row.date.slice(5, 7)); counts.set(m, (counts.get(m) ?? 0) + 1); }
  const month = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  return month ? `شهر ${AR_MONTHS[month - 1]}` : '';
}

/* ───────────────────────────── Layout ───────────────────────────── */
/*
 * Every number below is read from the designers' Illustrator files (December 2026, 1080×1350): page 1 and 2 are
 * full tables, page 3 is the same layout 59.28 px lower with the call to action under a short table. The fixed parts
 * (wave background, header gloss, logo, footer, cover pieces) are cut from those files into public/post-assets/schedule.
 */

const INK = '#191919';
const BLUE = '#0053d6';
const BLUE_LIGHT = '#0068ff';
const GREEN = '#4dff77';
/** Arial Black 28.38 px at 93% width in the design; Archivo Black has the same widths. */
const TABLE_TEXT = 28.38;
const SQUEEZE = 0.93;
const TABLE_LEFT = 35.06, TABLE_WIDTH = 1009.88;
/** Column rules: centre and width. */
const RULES = [{ x: 444.59, w: 1.46 }, { x: 603.82, w: 2.94 }, { x: 806.28, w: 1.46 }];
const HEADER = { top: 178.41, height: 61.43, baseline: 44.89 };
const ROW = { short: 80.23, tall: 137.09, gap: 6, accent: 5.1 };
/** Where the design starts each header label. */
const LABELS: [string, number][] = [['Course Name', 145.79], ['Date', 489.92], ['Course type', 615.1], ['Time', 882.07]];
const NAME_X = 62.13, TIME_X = 820.5;
/** The widest one-line course name in the design («Revit Family Creation MEP») ends at the first rule. */
const NAME_WIDTH = 384;
/** Page 3: the whole block sits this much lower when the call to action fills the space under the table. */
const PHOTO_SHIFT = 59.28;
/** Lowest a table may end above the footer (page 1 ends at 1181.19, the footer starts at 1214). */
const TABLE_FLOOR_GAP = 29;

/** The fixed pieces, at their place on the 1080×1350 design (the PNGs are drawn at 2×). */
const PIECES = {
  logo: { file: 'logo.png', left: 20.5, top: 41.5, width: 228.5, height: 80.5 },
  footer: { file: 'footer.png', left: 37, top: 1214, width: 1015.5, height: 103.5 },
};
/** The wave plate (already laid at 30% over white, as the December 2 design shows it): placed 34.15 px left and 224.88 px above the page. */
const BACKGROUND = { file: 'background.jpg', left: 34, top: 225 };
/** The blue wave laid over the header in overlay mode at 70%: 980×80 from the header's top-left, so its last 18.6 px tint the first row. */
const GLOSS = { file: 'header-gloss.png', dx: -0.2, dy: -0.05, width: 980.14, height: 80.02 };
/**
 * The call to action under a short last table («خطّط لتعلّمك / وابدأ الحين! / اختر دورتك من جدول الشهر…»), in the
 * design's own coordinates; the block runs from y 812 to 1165 there, 172.5 px under the table and 49 px over the footer.
 * Shorter spaces (the square, a longer last page) take the next arrangement: the two parts closer together (`fold`),
 * then without the blue stroke. `margin` is the clear space it keeps above and below in all, `before` the share above.
 */
const CTA = { top: 812, centerX: 530, minScale: 0.75 };
const CTA_SIZES = [
  { fold: 0, height: 353, stroke: true, margin: 80, before: 0.78, fullSize: true },
  { fold: 50, height: 303, stroke: true, margin: 60, before: 0.6, fullSize: false },
  { fold: 62, height: 191, stroke: false, margin: 44, before: 0.5, fullSize: false },
];
/** The last page keeps at least this many rows when rows move to it to make room for the call to action. */
const CLOSING_ROWS = 2;

/**
 * Per shape: how far the top block (logo, title, table) and the footer move from where they sit on the 4:5 design.
 * The square keeps the top and lifts the footer; the story keeps both clear of the platform bars (top 230, bottom 300).
 */
const SHIFTS: Record<ScheduleFormat, { top: number; footer: number }> = {
  feed: { top: 0, footer: 0 },
  square: { top: 0, footer: -270 },
  story: { top: 190, footer: 300 },
};

const TITLE = 'جدول مواعيد دوراتنا خلال';
/** The design stretches two words of the standard title with a tatweel. */
const TITLE_SET = 'جدول مواعيـد دوراتـنا خلال';

const tableStyle = (text: string): TextStyle => (/[؀-ۿ]/.test(text)
  ? { family: 'Almarai', weight: 800, size: TABLE_TEXT, color: INK }
  : { family: 'Archivo Black', weight: 400, size: TABLE_TEXT, color: INK });
/** Archivo Black's «&» is a stylised Ɛ; the design's Arial Black has a plain one, so that one character comes from Plus Jakarta Sans. */
const AMPERSAND: TextStyle = { family: 'Plus Jakarta Sans', weight: 800, size: TABLE_TEXT, color: INK };
const tableRuns = (text: string, style = tableStyle(text)) => (style.family === 'Archivo Black'
  ? text.split(/(&)/).filter(Boolean).map((part) => ({ text: part, style: part === '&' ? AMPERSAND : style }))
  : [{ text, style }]);
/** Width of a table text as drawn (93% wide). */
const tableWidth = (text: string) => tableRuns(text).reduce((sum, run) => sum + measureText(run.text, run.style, 'ltr'), 0) * SQUEEZE;

const DATE_CENTER = 478.44 + tableWidth('1 Dec') / 2;
const TYPE_CENTER = 658.17 + tableWidth('Online') / 2;

/**
 * Where a course name breaks: whole on one line when it fits. Otherwise before a connecting word (Using, for,
 * with…) when both parts fit, else after the longest start that fits — never inside «X & Y». The designers'
 * «BIM Fundamentals / Structure», «Automotive / Mechanicals & Electrical», «Interior Design / Using SketchUp & Canva».
 */
export function splitCourseName(name: string, width = NAME_WIDTH): [string, string?] {
  const fits = (text: string) => tableWidth(text) <= width;
  if (fits(name)) return [name];
  const words = name.split(' ');
  if (words.length < 2) return [name];
  const options = words.slice(1).map((_, i) => [words.slice(0, i + 1), words.slice(i + 1)])
    .filter(([a, b]) => a[a.length - 1] !== '&' && b[0] !== '&')
    .map(([a, b]) => [a.join(' '), b.join(' ')] as [string, string])
    .filter(([a, b]) => fits(a) && fits(b));
  const connector = options.find(([, b]) => /^(using|for|with|in|and|of|on|via|by|to)\b/i.test(b));
  return connector ?? options[options.length - 1] ?? [words[0], words.slice(1).join(' ')];
}

const rowHeight = (row: ScheduleRow) => (splitCourseName(row.course).length > 1 ? ROW.tall : ROW.short);
const tableHeight = (rows: ScheduleRow[]) => rows.reduce((sum, row) => sum + rowHeight(row), 0) + ROW.gap * Math.max(0, rows.length - 1);

function frame(format: ScheduleFormat) {
  const { width: W, height: H } = SCHEDULE_FORMATS[format];
  const shift = SHIFTS[format];
  const footerTop = PIECES.footer.top + shift.footer;
  const rowsTop = HEADER.top + HEADER.height + shift.top;
  return { W, H, shift, footerTop, rowsTop, rowsMax: footerTop - TABLE_FLOOR_GAP - rowsTop };
}

/** Where the call to action goes under a table that ends at `tableBottom`, and at which size; null when nothing readable fits. */
function ctaPlace(format: ScheduleFormat, tableBottom: number) {
  const space = frame(format).footerTop - tableBottom;
  let best: { top: number; scale: number; fold: number; stroke: boolean } | null = null;
  for (const size of CTA_SIZES) {
    const scale = Math.min(1, (space - size.margin) / size.height);
    if (scale < (size.fullSize ? 1 : CTA.minScale) || (best && scale <= best.scale)) continue;
    best = { top: tableBottom + (space - size.height * scale) * size.before, scale, fold: size.fold, stroke: size.stroke };
    // The fuller arrangement wins unless it has to shrink noticeably.
    if (scale >= 0.9) break;
  }
  return best;
}

/** The page layout: where the block starts and, on the closing page, where the call to action comes under the table. */
function pageLayout(rows: ScheduleRow[], format: ScheduleFormat, closing: boolean) {
  const f = frame(format);
  const height = tableHeight(rows);
  // With the call to action the block moves down like page 3, unless the call to action needs that space. A nearly full
  // page stays at the top like page 2; one with real empty space under it is nudged toward the middle.
  const free = f.rowsMax - height;
  const low = closing ? ctaPlace(format, f.rowsTop + PHOTO_SHIFT + height) : null;
  const high = closing ? ctaPlace(format, f.rowsTop + height) : null;
  const useLow = low?.stroke && low.scale >= 0.9;
  const cta = useLow ? low : high;
  const drop = useLow ? PHOTO_SHIFT : cta ? 0 : free > 150 ? Math.min(PHOTO_SHIFT, free / 2) : 0;
  return { ...f, dy: f.shift.top + drop, tableBottom: f.rowsTop + drop + height, cta };
}

/** Where and how big the call to action is on a last page with these rows (null: it does not fit). */
export const closingPlace = (rows: ScheduleRow[], format: ScheduleFormat) => pageLayout(rows, format, true).cta;

/**
 * Fills each page as the designers do (page 1 and 2 full); the rest goes on the last page, which always closes with
 * the call to action. A last page too full for it passes its final rows on to one more page.
 */
export function paginate(rows: ScheduleRow[], format: ScheduleFormat): ScheduleRow[][] {
  const max = frame(format).rowsMax;
  const pages: ScheduleRow[][] = [];
  let page: ScheduleRow[] = [];
  for (const row of rows) {
    if (page.length && tableHeight([...page, row]) > max) { pages.push(page); page = []; }
    page.push(row);
  }
  if (page.length) pages.push(page);
  const last = pages[pages.length - 1];
  if (last && last.length > CLOSING_ROWS && !closingPlace(last, format)) pages.push(last.splice(-CLOSING_ROWS));
  return pages;
}

/* ───────────────────────────── Drawing ───────────────────────────── */

const r = (n: number) => Math.round(n * 100) / 100;
const ASSET = (file: string) => resolve(process.cwd(), 'public/post-assets/schedule', file);
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** One table line at a baseline, 93% wide, in coloured parts. `x` is the left edge, or the centre with `center`. */
function tableLine(parts: { text: string; fill: string }[], x: number, baseline: number, center = false, style?: TextStyle, opacity = 1): string {
  const base = style ?? tableStyle(parts.map((p) => p.text).join(''));
  const paths: string[] = [];
  let pen = 0;
  for (const part of parts) for (const run of tableRuns(part.text, base)) {
    const line = outlineLine(run.text, run.style, { direction: 'ltr', x: pen, baseline: 0, anchor: 'start' });
    paths.push(`<path fill="${part.fill}" d="${line.d}"/>`);
    pen += line.width;
  }
  const left = center ? x - (pen * SQUEEZE) / 2 : x;
  return `<g transform="translate(${r(left)} ${r(baseline)}) scale(${SQUEEZE} 1)"${opacity < 1 ? ` opacity="${opacity}"` : ''}>${paths.join('')}</g>`;
}

/** Letters that join to the next one, so a tatweel can follow them. */
const JOINS_NEXT = /[بتثجحخسشصضطظعغفقكلمنهيئـ]/;
/**
 * The month on the green bar, stretched with tatweels like the design («شهـــر ديسمـــــبر»): a few in the first
 * word, the rest in the last word before its final two letters, until the line fills the bar.
 */
export function stretchHighlight(text: string, width: number, style: TextStyle): string {
  const words = text.split(' ');
  const spot = (word: string) => {
    const letters = [...word];
    const ok = (i: number) => JOINS_NEXT.test(letters[i]) && /[؀-ۿ]/.test(letters[i + 1] ?? '');
    const candidates = letters.map((_, i) => i).filter(ok);
    const early = candidates.filter((i) => i < letters.length - 2);
    return letters.length >= 5 && early.length ? early[early.length - 1] : candidates[candidates.length - 1];
  };
  const build = (count: number) => words.map((word, w) => {
    const at = spot(word);
    // The first word takes up to three, the last word the rest (a single word takes all).
    const n = words.length === 1 ? count : w === 0 ? Math.min(3, count) : w === words.length - 1 ? Math.max(0, count - 3) : 0;
    if (at === undefined || !n) return word;
    const letters = [...word];
    return [...letters.slice(0, at + 1), 'ـ'.repeat(n), ...letters.slice(at + 1)].join('');
  }).join(' ');
  let best = text;
  for (let count = 1; count <= 40; count++) {
    const candidate = build(count);
    if (measureText(candidate, style, 'rtl') > width) break;
    best = candidate;
  }
  return best;
}

/** `closing`: the last page of the post, which ends with the call to action (a page drawn on its own is one). */
export interface SchedulePageInput { rows: ScheduleRow[]; format: ScheduleFormat; title?: string; highlight?: string; defaultCity?: string; closing?: boolean }

const SHADOWS = `<filter id="row" filterUnits="userSpaceOnUse"><feOffset dx="6.7" dy="6.7"/><feGaussianBlur result="b" stdDeviation="4.79"/><feFlood flood-color="#000" flood-opacity=".75"/><feComposite in2="b" operator="in"/><feComposite in="SourceGraphic"/></filter>`
  + `<filter id="cell" filterUnits="userSpaceOnUse"><feOffset dx="0" dy="7"/><feGaussianBlur result="b" stdDeviation="4.79"/><feFlood flood-color="#000" flood-opacity=".75"/><feComposite in2="b" operator="in"/><feComposite in="SourceGraphic"/></filter>`
  + `<filter id="date" filterUnits="userSpaceOnUse"><feOffset dx="0" dy="2"/><feGaussianBlur result="b" stdDeviation="5"/><feFlood flood-color="#000" flood-opacity=".71"/><feComposite in2="b" operator="in"/><feComposite in="SourceGraphic"/></filter>`
  + `<filter id="month" filterUnits="userSpaceOnUse"><feOffset dx=".67" dy=".67"/><feGaussianBlur result="b" stdDeviation="2.69"/><feFlood flood-color="#000" flood-opacity=".74"/><feComposite in2="b" operator="in"/><feComposite in="SourceGraphic"/></filter>`;

const dataUri = async (image: Buffer | string, type: 'png' | 'jpeg' = 'png') => `data:image/${type};base64,${(typeof image === 'string' ? await sharp(ASSET(image)).toBuffer() : image).toString('base64')}`;

/** Arabic with tatweels added at one spot until the line is `width` wide (or as close as it gets under it). */
function stretchTo(build: (n: number) => string, width: number, style: TextStyle): string {
  let best = build(0);
  for (let n = 1; n <= 30; n++) { const next = build(n); if (measureText(next, style, 'rtl') > width) break; best = next; }
  return best;
}

/** The call to action, drawn at the design's coordinates (the caller moves it), its lower part `fold` px higher. Text in Almarai 800 in place of FF Shamel. */
function callToAction(fold: number, stroke: boolean): string {
  const style: TextStyle = { family: 'Almarai', weight: 800, size: 34.62, color: '#010304' };
  const parts: string[] = [];
  // «خطّط لتعلّمك» over the blue box, stretched before its last letter to the box's width.
  const plan = stretchTo((n) => `خطّط لتعلّم${'ـ'.repeat(n)}ك`, 360, style);
  parts.push(`<path fill="#010304" d="${outlineLine(plan, style, { direction: 'rtl', x: 684, baseline: 844.09, anchor: 'start' }).d}"/>`);
  parts.push(`<rect x="320.72" y="858.07" width="367.06" height="61.88" fill="${BLUE}"/><rect x="323.72" y="919.95" width="367.06" height="5.34" fill="${GREEN}"/>`);
  const start = stretchTo((n) => `وابـ${'ـ'.repeat(n)}دأ الحيـ${'ـ'.repeat(n)}ن!`, 300, style);
  parts.push(`<path fill="#fff" d="${outlineLine(start, style, { direction: 'rtl', x: 504.25, baseline: 900.72, anchor: 'middle' }).d}"/>`);
  parts.push(`<g transform="translate(0 ${-fold})">`);
  const pick = 'اختر دورتك من جدول الشهر واحجز مقعدك الان';
  const pickSize = Math.min(34.62, 34.62 * 740 / measureText(pick, style, 'rtl'));
  parts.push(`<path fill="#010304" d="${outlineLine(pick, { ...style, size: pickSize }, { direction: 'rtl', x: 868, baseline: 1046.96, anchor: 'start' }).d}"/>`);
  const chevron = (x: number) => `<path transform="translate(${x} 0)" fill="${GREEN}" stroke="#000" stroke-width="5" stroke-miterlimit="10" d="M897.56,1041.61l17.78,19.76c.38.42.91.66,1.47.66h11.86c.78,0,1.49-.46,1.81-1.17.32-.72.19-1.55-.34-2.13l-16.59-18.44,16.59-18.43c.52-.58.66-1.41.34-2.13-.32-.72-1.03-1.17-1.81-1.17h-11.86c-.56,0-1.09.24-1.47.65l-17.78,19.76c-.68.75-.68,1.9,0,2.64Z"/>`;
  parts.push(chevron(0), chevron(25.69));
  if (stroke) parts.push(`<path fill="${BLUE}" d="M404.32,1153.24c61.75-49.08,153.51-91.21,231.43-58.34,12.43,5.2,24.03,12.31,34.59,20.53-14.65-10.18-30.83-17.97-48.09-22.32-72.21-17.99-146.63,21.23-200.88,66.39-1.48,1.32-4.93,4.25-6.36,5.65,0,0-10.69-11.91-10.69-11.91h0Z"/>`);
  parts.push('</g>');
  return parts.join('');
}

export async function renderSchedulePage(input: SchedulePageInput): Promise<Buffer> {
  const layout = pageLayout(input.rows, input.format, input.closing !== false);
  const { W, H, dy } = layout;
  const parts: string[] = [];

  // Title: blue, right-aligned to the green bar; the month on the bar, stretched to fill it.
  const typed = (input.title ?? TITLE).trim() || TITLE;
  const title = typed === TITLE ? TITLE_SET : typed;
  const titleStyle: TextStyle = { family: 'Almarai', weight: 800, size: 34.62, color: BLUE };
  const titleSize = Math.min(34.62, 34.62 * 437 / Math.max(1, measureText(title, titleStyle, 'rtl')));
  parts.push(`<path fill="${BLUE}" d="${outlineLine(title, { ...titleStyle, size: titleSize }, { direction: 'rtl', x: 1005.18, baseline: 100.13 + dy, anchor: 'start' }).d}"/>`);
  const highlight = (input.highlight ?? monthHighlight(input.rows)).trim();
  if (highlight) {
    parts.push(`<rect x="572.78" y="${r(120.94 + dy)}" width="428" height="51.18" fill="${GREEN}"/>`);
    const monthStyle: TextStyle = { family: 'Almarai', weight: 800, size: 34.64, color: INK };
    const set = stretchHighlight(highlight, 388, monthStyle);
    const size = Math.min(34.64, 34.64 * 388 / Math.max(1, measureText(set, monthStyle, 'rtl')));
    parts.push(`<path filter="url(#month)" fill="${INK}" d="${outlineLine(set, { ...monthStyle, size }, { direction: 'rtl', x: 980.78, baseline: 157.83 + dy, anchor: 'start' }).d}"/>`);
  }

  // Header: the dark blue bar under Course Name, Date and Course type, the lighter Date and Time cells over it.
  const top = HEADER.top + dy;
  parts.push(`<g filter="url(#row)"><rect x="34.93" y="${r(top)}" width="771.35" height="${HEADER.height}" fill="${BLUE}"/></g>`);
  parts.push(`<g filter="url(#cell)"><rect x="806.18" y="${r(top)}" width="238.97" height="${HEADER.height}" fill="${BLUE_LIGHT}"/></g>`);
  parts.push(`<g filter="url(#date)"><rect x="444.59" y="${r(top)}" width="157.74" height="${HEADER.height}" fill="${BLUE_LIGHT}"/></g>`);
  for (const [label, x] of LABELS) parts.push(tableLine([{ text: label, fill: '#fff' }], x, top + HEADER.baseline));

  // Rows: light bars with a deep shadow and a green edge, text centred on the row. The design's 50% grey reads as
  // #f0f0f0 in the designers' export; drawn translucent here the shadow showed through and turned the rows dull grey.
  let y = top + HEADER.height;
  for (const row of input.rows) {
    const h = rowHeight(row), mid = y + h / 2;
    parts.push(`<g filter="url(#row)"><rect x="${TABLE_LEFT}" y="${r(y)}" width="${TABLE_WIDTH}" height="${h}" fill="#f0f0f0" stroke="#231f20" stroke-width=".25"/></g>`);
    const [first, second] = splitCourseName(row.course);
    if (second) {
      parts.push(tableLine([{ text: first, fill: INK }], NAME_X, mid - 18));
      parts.push(tableLine([{ text: second, fill: INK }], NAME_X, mid + 28));
    } else parts.push(tableLine([{ text: first, fill: INK }], NAME_X, mid + 10.4));
    const day = DateTime.fromISO(row.date);
    parts.push(tableLine([{ text: `${day.day} `, fill: BLUE }, { text: MONTH_ABBR[day.month - 1], fill: INK }], DATE_CENTER, mid + 10.4, true));
    const city = row.city || input.defaultCity || '';
    if (row.mode === 'offline' && city) {
      parts.push(tableLine([{ text: 'Offline', fill: INK }], TYPE_CENTER, mid - 1.1, true));
      parts.push(tableLine([{ text: city, fill: INK }], TYPE_CENTER, mid + 22, true, { family: /[؀-ۿ]/.test(city) ? 'Almarai' : 'Plus Jakarta Sans', weight: 500, size: 26.23, color: INK, italic: true }, 0.8));
    } else parts.push(tableLine([{ text: row.mode === 'offline' ? 'Offline' : 'Online', fill: INK }], TYPE_CENTER, mid + 10.4, true));
    const [hh, mm] = row.time.split(':').map(Number);
    // A long time (10:30 AM) moves left to keep clear of the edge, as the designers did.
    const clock = `${hh % 12 || 12}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`;
    parts.push(tableLine([{ text: clock, fill: BLUE }, { text: ' . KSA', fill: INK }], Math.min(TIME_X, 1034 - tableWidth(`${clock} . KSA`)), mid + 10.4));
    parts.push(`<rect x="34.93" y="${r(y)}" width="${ROW.accent}" height="${h}" fill="${GREEN}"/>`);
    y += h + ROW.gap;
  }
  const bottom = y - ROW.gap;
  for (const rule of RULES) parts.push(`<rect x="${r(rule.x - rule.w / 2)}" y="${r(top + HEADER.height)}" width="${rule.w}" height="${r(bottom - top - HEADER.height)}" fill="${INK}"/>`);
  // The blue wave over the header and labels in overlay mode, as the design draws it last; it needs the rows under it, so it goes after them.
  // Clipped to the header bar: the plate is taller than the bar, and unclipped it laid a pale band over the first row.
  parts.push(`<clipPath id="gloss-clip"><rect x="${TABLE_LEFT}" y="${r(top)}" width="${TABLE_WIDTH}" height="${HEADER.height}"/></clipPath>`);
  parts.push(`<image href="${await dataUri(GLOSS.file)}" clip-path="url(#gloss-clip)" x="${r(TABLE_LEFT + GLOSS.dx)}" y="${r(top + GLOSS.dy)}" width="${GLOSS.width}" height="${GLOSS.height}" preserveAspectRatio="none" style="mix-blend-mode:overlay" opacity=".7"/>`);
  if (layout.cta) {
    const { top: ctaTop, scale, fold, stroke } = layout.cta;
    parts.push(`<g transform="translate(${r(CTA.centerX * (1 - scale))} ${r(ctaTop - CTA.top * scale)}) scale(${Math.round(scale * 1e4) / 1e4})">${callToAction(fold, stroke)}</g>`);
  }

  // The plate is inside the SVG so the overlay blends with it.
  const bg = await sharp(ASSET(BACKGROUND.file)).extract({ left: BACKGROUND.left, top: Math.max(0, Math.round(BACKGROUND.top - SHIFTS[input.format].top)), width: W, height: H }).jpeg({ quality: 92 }).toBuffer();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><defs>${SHADOWS}</defs>`
    + `<image href="${await dataUri(bg, 'jpeg')}" x="0" y="0" width="${W}" height="${H}"/><g style="isolation:isolate">${parts.join('')}</g></svg>`;
  const layers = [
    // The logo stays at the top; only the title and table move down on a call-to-action page (as on page 3).
    await piece({ ...PIECES.logo, top: PIECES.logo.top + SHIFTS[input.format].top }),
    await piece({ ...PIECES.footer, top: layout.footerTop }),
  ];
  return sharp(Buffer.from(svg)).composite(layers).flatten({ background: '#fff' }).png().toBuffer();
}

const piece = async (p: { file: string; left: number; top: number; width: number; height: number }) => ({
  input: await sharp(ASSET(p.file)).resize({ width: Math.round(p.width), height: Math.round(p.height), fit: 'fill' }).png().toBuffer(),
  left: Math.round(p.left), top: Math.round(p.top),
});

/* ───────────────────────────── Cover ───────────────────────────── */
/*
 * The December 2 cover: the desk photo with the paper calendar, a dark fade at the top and bottom, the white logo,
 * the torn blue / green / white strips with «جدول مواعيد / دوراتنا خلال شهر / <month>» and the site at the bottom.
 * Only the month changes. The photo, the strips and the logo are cut from the designers' file; the words are drawn.
 */
const COVER = {
  photo: 'cover-photo.jpg',
  title: { file: 'cover-title.png', left: 240, top: 680, width: 670, height: 388 },
  logo: { file: 'cover-logo.png', left: 54, top: 47, width: 277, height: 95 },
  globe: { file: 'cover-globe.png', left: 50, top: 1237, width: 59, height: 51 },
  /** The strips' centres and tilt on the design (measured from the cut). */
  lines: { blue: { x: 569.5, y: 767.8, angle: -5.45, size: 70.22 }, green: { x: 569.9, y: 879.7, angle: -5.45, size: 58.46 }, white: { x: 591.8, y: 990.9, angle: -3.05, size: 58.46 } },
};
/** Per shape: where the photo sits (the story fills above and below with a blurred copy), and how far the title, logo and footer move. */
const COVER_SHIFTS: Record<ScheduleFormat, { photo: number; title: number; logo: number; footer: number }> = {
  feed: { photo: 0, title: 0, logo: 0, footer: 0 },
  square: { photo: -160, title: -160, logo: 0, footer: -270 },
  // The story keeps the whole 4:5 cover together in the middle (inside the platform bars), with a blurred copy above and below.
  story: { photo: 285, title: 285, logo: 285, footer: 285 },
};

/** The month for the white strip: «شهر ديسمبر» → «ديسمبر». */
const coverMonth = (highlight: string) => highlight.replace(/^\s*شهر\s+/, '').trim();

/** `photo` is the person's own cover photo (an upload URL) in place of the designers' desk photo. */
export async function renderScheduleCover(input: { format: ScheduleFormat; highlight: string; photo?: string }): Promise<Buffer> {
  const { width: W, height: H } = SCHEDULE_FORMATS[input.format];
  const shift = COVER_SHIFTS[input.format];
  const photo = input.photo
    ? await sharp(readCoverPhoto(input.photo)).resize(1080, 1350, { fit: 'cover' }).flatten({ background: '#fff' }).png().toBuffer()
    : await sharp(ASSET(COVER.photo)).toBuffer();
  let plate: Buffer;
  if (input.format === 'story') {
    const fill = await sharp(photo).resize(W, H, { fit: 'cover' }).blur(40).modulate({ brightness: 0.7 }).toBuffer();
    plate = await sharp(fill).composite([{ input: photo, left: 0, top: shift.photo }]).jpeg({ quality: 90 }).toBuffer();
  } else plate = await sharp(photo).extract({ left: 0, top: -shift.photo, width: W, height: H }).jpeg({ quality: 90 }).toBuffer();

  const parts: string[] = [];
  // The dark fades: #001d35 at half strength in hard-light, 440 px from the photo's top and 411 px up from its bottom.
  const photoTop = Math.max(0, shift.photo), photoBottom = Math.min(H, shift.photo + 1350);
  parts.push(`<linearGradient id="fadeTop" x1="0" y1="1" x2="0" y2="0"><stop offset=".23" stop-color="#001d35" stop-opacity="0"/><stop offset=".93" stop-color="#001d35"/></linearGradient>`
    + `<linearGradient id="fadeBottom" x1="0" y1="0" x2="0" y2="1"><stop offset=".07" stop-color="#001d35" stop-opacity="0"/><stop offset=".77" stop-color="#001d35"/></linearGradient>`);
  const defs = parts.splice(0).join('');
  const blend = 'style="mix-blend-mode:hard-light"';
  parts.push(`<g opacity=".5"><rect ${blend} x="0" y="${photoTop}" width="${W}" height="440" fill="url(#fadeTop)"/></g>`);
  parts.push(`<g opacity=".5"><rect ${blend} x="0" y="${photoBottom - 411}" width="${W}" height="431" fill="url(#fadeBottom)"/></g>`);
  const t = COVER.title;
  parts.push(`<image href="${await dataUri(t.file)}" x="${t.left}" y="${t.top + shift.title}" width="${t.width}" height="${t.height}"/>`);
  // Words on the strips, centred on each strip and tilted with it.
  const word = (text: string, at: { x: number; y: number; angle: number; size: number }, fill: string, maxWidth: number) => {
    const style: TextStyle = { family: 'Almarai', weight: 800, size: at.size, color: fill };
    const size = Math.min(at.size, at.size * maxWidth / Math.max(1, measureText(text, style, 'rtl')));
    const d = outlineLine(text, { ...style, size }, { direction: 'rtl', x: 0, baseline: size * 0.36, anchor: 'middle' }).d;
    return `<path transform="translate(${at.x} ${r(at.y + shift.title)}) rotate(${at.angle})" fill="${fill}" d="${d}"/>`;
  };
  parts.push(word('جــدول مــواعيـــد', COVER.lines.blue, '#fff', 560));
  parts.push(word('دوراتنـا خلال شهـر', COVER.lines.green, '#040404', 480));
  const month = coverMonth(input.highlight);
  if (month) {
    const monthStyle: TextStyle = { family: 'Almarai', weight: 800, size: COVER.lines.white.size, color: '#040404' };
    parts.push(word(stretchHighlight(month, 210, monthStyle), COVER.lines.white, '#040404', 270));
  }
  parts.push(`<image href="${await dataUri(COVER.logo.file)}" x="${COVER.logo.left}" y="${COVER.logo.top + shift.logo}" width="${COVER.logo.width}" height="${COVER.logo.height}"/>`);
  // The site: white, 89% wide, after the globe and a green bar (Clash Display in the design; Plus Jakarta Sans here).
  const footerY = 1278.56 + shift.footer;
  parts.push(`<image href="${await dataUri(COVER.globe.file)}" x="${COVER.globe.left}" y="${COVER.globe.top + shift.footer}" width="${COVER.globe.width}" height="${COVER.globe.height}"/>`);
  parts.push(`<rect x="103.21" y="${r(1239.71 + shift.footer)}" width="3.62" height="46.29" fill="${GREEN}"/>`);
  const site: TextStyle = { family: 'Plus Jakarta Sans', weight: 500, size: 44.34, color: '#fff' };
  const siteSize = Math.min(44.34, 44.34 * 330 / (measureText('www.engosoft.com', site, 'ltr') * 0.8883));
  parts.push(`<g transform="translate(117.41 ${r(footerY)}) scale(.8883 1)"><path fill="#fff" d="${outlineLine('www.engosoft.com', { ...site, size: siteSize }, { direction: 'ltr', x: 0, baseline: 0, anchor: 'start' }).d}"/></g>`);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><defs>${defs}</defs>`
    + `<image href="${await dataUri(plate, 'jpeg')}" x="0" y="0" width="${W}" height="${H}"/><g style="isolation:isolate">${parts.join('')}</g></svg>`;
  return sharp(Buffer.from(svg)).flatten({ background: '#fff' }).png().toBuffer();
}

/** Renders every page of a schedule in each requested format: the cover first (unless turned off), then the tables. */
export async function renderSchedule(input: Omit<SchedulePageInput, 'format'> & { formats: ScheduleFormat[]; cover?: boolean; coverPhoto?: string }): Promise<Record<ScheduleFormat, Buffer[]>> {
  const out = {} as Record<ScheduleFormat, Buffer[]>;
  const highlight = (input.highlight ?? monthHighlight(input.rows)).trim();
  for (const format of input.formats) {
    const pages = paginate([...input.rows].sort(byDate), format);
    const tables = await Promise.all(pages.map((rows, i) => renderSchedulePage({ ...input, rows, format, closing: i === pages.length - 1 })));
    out[format] = input.cover === false ? tables : [await renderScheduleCover({ format, highlight, photo: input.coverPhoto }), ...tables];
  }
  return out;
}

/* ───────────────────────────── Routes ───────────────────────────── */

const rowSchema = z.object({ course: z.string().trim().min(1).max(120), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), mode: z.enum(['online', 'offline']), city: z.string().trim().max(40).default('') });
const renderRequest = z.object({
  rows: z.array(rowSchema).min(1).max(80), formats: z.array(z.enum(['feed', 'square', 'story'])).min(1).max(3),
  title: z.string().trim().max(60).optional(), highlight: z.string().trim().max(40).optional(), defaultCity: z.string().trim().max(40).optional(), cover: z.boolean().optional(), coverPhoto: z.string().regex(COVER_PHOTO_URL).optional(),
});

export function registerScheduleRoutes(app: express.Express) {
  // The sheet operations already keep (CSV or XLSX), read into rows; nothing is saved.
  app.post('/api/schedule/parse', requireUser, requirePermission('design.templates'), express.raw({ type: 'application/octet-stream', limit: '8mb' }), async (req, res) => {
    let filename = 'schedule.csv';
    try { filename = decodeURIComponent(String(req.header('X-Filename') || filename)).slice(0, 160); } catch { /* keep the default */ }
    try {
      const parsed = await parseScheduleFile(req.body as Buffer, filename);
      if (!parsed.rows.length) return res.status(400).json({ error: 'مالقيناش صفوف صالحة في الملف.', errors: parsed.errors });
      res.json({ ...parsed, highlight: monthHighlight(parsed.rows) });
    } catch { res.status(400).json({ error: 'تعذّر قراءة الملف. استخدم القالب CSV أو XLSX.' }); }
  });
  // The month's runs from Odoo, as rows to review.
  app.get('/api/schedule/odoo', requireUser, requirePermission('design.templates'), async (req, res) => {
    const month = String(req.query.month ?? '');
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'اختر الشهر.' });
    const odoo = await readOdooSchedule();
    if (odoo.status !== 'connected') return res.status(503).json({ error: odoo.message || 'Odoo غير متصل.' });
    const rows = scheduleFromOdoo(odoo.events, month, process.env.BUSINESS_TIME_ZONE?.trim() || 'Asia/Riyadh');
    res.json({ rows, highlight: monthHighlight(rows), errors: [] });
  });
  // The 4:5 cover alone, to see a photo on it before the pages are drawn; nothing is saved.
  app.post('/api/schedule/cover', requireUser, requirePermission('design.templates'), async (req, res) => {
    const parsed = z.object({ highlight: z.string().trim().max(40).default(''), photo: z.string().regex(COVER_PHOTO_URL).nullable().default(null) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'اختر صورة صالحة للغلاف.' });
    try {
      const png = await renderScheduleCover({ format: 'feed', highlight: parsed.data.highlight, photo: parsed.data.photo ?? undefined });
      const jpeg = await sharp(png).resize(720).jpeg({ quality: 88 }).toBuffer();
      res.json({ image: `data:image/jpeg;base64,${jpeg.toString('base64')}` });
    } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'تعذّر رسم الغلاف.' }); }
  });
  // Draws the pages and stores them as uploads, so they can become a post, a carousel or a download.
  app.post('/api/schedule/render', requireUser, requirePermission('design.templates'), async (req, res) => {
    const parsed = renderRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'راجع الصفوف: لكل دورة اسم وتاريخ ووقت.' });
    try {
      const pages = await renderSchedule(parsed.data);
      const dir = mediaDir('uploads');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const urls = Object.fromEntries(Object.entries(pages).map(([format, list]) => [format, list.map((png) => {
        const id = randomUUID();
        writeFileSync(resolve(dir, `${id}.png`), png);
        return `/api/uploads/${id}.png`;
      })]));
      res.json({ pages: urls });
    } catch (error) { res.status(500).json({ error: `تعذّر رسم الجدول: ${error instanceof Error ? error.message : ''}` }); }
  });
}
