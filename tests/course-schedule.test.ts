import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { closingPlace, monthHighlight, paginate, parseDay, parseScheduleFile, parseTime, renderSchedulePage, renderScheduleCover, scheduleFromOdoo, scheduleFromSheet, splitCourseName, stretchHighlight, type ScheduleRow } from '../server/course-schedule';
import { measureText } from '../server/creative-intelligence/typography/text-outline';

test('times are read the way operations type them', () => {
  assert.equal(parseTime('7:00 PM KSA'), '19:00');
  assert.equal(parseTime('6.30 PM'), '18:30');
  assert.equal(parseTime('10:30 am'), '10:30');
  assert.equal(parseTime('12:00 PM'), '12:00');
  assert.equal(parseTime('7 م'), '19:00');
  assert.equal(parseTime(new Date(Date.UTC(1899, 11, 30, 20, 0))), '20:00', 'an Excel time cell');
  assert.equal(parseTime(0.8125), '19:30', 'an Excel time fraction');
  assert.equal(parseTime('soon'), null);
});

test('days are read from Excel dates and common spellings', () => {
  assert.equal(parseDay(new Date(Date.UTC(2026, 10, 2))), '2026-11-02');
  assert.equal(parseDay('2026-11-08'), '2026-11-08');
  assert.equal(parseDay('8/11/2026'), '2026-11-08', 'day first');
  assert.equal(parseDay('2-Nov', 2026), '2026-11-02');
  assert.equal(parseDay('Nov 24, 2026'), '2026-11-24');
  assert.equal(parseDay(46328), '2026-11-02', 'an Excel serial day');
  assert.equal(parseDay('next week'), null);
});

test('a sheet with Arabic headers, stray spaces and a bad row gives sorted rows and a clear error', () => {
  const { rows, errors } = scheduleFromSheet([
    ['جدول نوفمبر'],
    ['الدورة', 'النوع', 'التاريخ', 'الوقت', 'المدينة'],
    ['PMP', 'Online', '2026-11-15', '7:00 PM KSA', ''],
    ['AI Tools', ' Offline', '2026-11-10', '9:00 AM', 'Jeddah'],
    ['', '', '', '', ''],
    ['CFM', 'Online', 'soon', '7:30 PM', ''],
  ]);
  assert.deepEqual(rows.map((r) => [r.course, r.date, r.time, r.mode, r.city]), [['AI Tools', '2026-11-10', '09:00', 'offline', 'Jeddah'], ['PMP', '2026-11-15', '19:00', 'online', '']]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /صف 6 \(CFM\)/);
  assert.equal(monthHighlight(rows), 'شهر نوفمبر');
});

test('the downloadable templates read back without errors', async () => {
  for (const file of ['public/templates/course-schedule-template.xlsx', 'public/templates/course-schedule-template.csv']) {
    const { rows, errors } = await parseScheduleFile(readFileSync(file), file);
    assert.equal(rows.length, 4, file);
    assert.deepEqual(errors, []);
    assert.equal(rows.find((r) => r.mode === 'offline')?.city, 'Riyadh');
  }
});

test('long course names break like the approved design', () => {
  assert.deepEqual(splitCourseName('AutoCad'), ['AutoCad']);
  assert.deepEqual(splitCourseName('Revit Family Creation MEP'), ['Revit Family Creation MEP'], 'the widest one-line name in the design');
  assert.deepEqual(splitCourseName('BIM Fundamentals Structure'), ['BIM Fundamentals', 'Structure']);
  assert.deepEqual(splitCourseName('Automotive Mechanicals & Electrical'), ['Automotive', 'Mechanicals & Electrical']);
  assert.deepEqual(splitCourseName('Interior Design Using SketchUp & Canva'), ['Interior Design', 'Using SketchUp & Canva']);
});

test('the month on the green bar is stretched with tatweels like the design', () => {
  const style = { family: 'Almarai' as const, weight: 800, size: 34.64, color: '#000' };
  const set = stretchHighlight('شهر ديسمبر', 388, style);
  assert.match(set, /^شهـ+ر ديسمـ+بر$/);
  assert.ok(measureText(set, style, 'rtl') <= 388);
  assert.ok(measureText(set, style, 'rtl') > 330, 'fills the bar');
});

const R = (course: string, day: number, time: string, offline = false): ScheduleRow => ({ course, date: `2026-12-${String(day).padStart(2, '0')}`, time, mode: offline ? 'offline' : 'online', city: '' });
/** The 23 runs of the designers' December 2026 files, which they laid out as 9 + 10 + 4 with the photo on page 3. */
const DECEMBER = [
  R('BIM Fundamentals Structure', 1, '20:00'), R('Revit Structure', 6, '20:00'), R('3D MAX & Vray', 6, '09:00', true), R('BIM Fundamentals', 6, '19:30'),
  R('Automotive Mechanicals & Electrical', 6, '19:00', true), R('3D MAX & Vray', 7, '18:30', true), R('PMP', 8, '19:00'), R('AI Tools', 8, '20:00'),
  R('Interior Design Using SketchUp & Canva', 10, '10:30'), R('Revit Architecture', 10, '19:30'), R('Interior Design Using SketchUp & Canva', 15, '20:00'),
  R('AI Tools', 15, '18:30', true), R('AutoCad', 17, '20:00'), R('Plumbing', 17, '19:00'), R('AutoCad', 20, '18:30', true), R('Revit Family Creation MEP', 21, '19:00'),
  R('Lighting', 23, '19:00'), R('CMRP', 27, '19:00'), R('PRIMAVERA', 29, '20:00'), R('Photoshop', 30, '20:00'), R('HVAC', 30, '19:00'), R('Revit Worksharing MEP', 30, '19:00'), R('Revit Family Creation', 31, '20:00'),
];

test('pages fill up like the designers\' December posts, the rest on the last page', () => {
  assert.deepEqual(paginate(DECEMBER, 'feed').map((p) => p.length), [9, 10, 4]);
  for (const format of ['feed', 'square', 'story'] as const) {
    const pages = paginate(DECEMBER, format);
    assert.deepEqual(pages.flat(), DECEMBER, `${format}: every row once, in order`);
  }
  assert.equal(paginate(DECEMBER.slice(0, 6), 'feed').length, 1, 'a short month is one post');
});

test('the last page always closes with the call to action, at every size and row count', async () => {
  assert.deepEqual(paginate(DECEMBER, 'square').map((p) => p.length), [6, 6, 7, 4], 'the call to action fits under the four rows, no extra page');
  const square = closingPlace(DECEMBER.slice(-4), 'square');
  assert.ok(square && square.stroke && square.scale >= 0.9, 'the square keeps the whole call to action at a readable size');
  assert.equal(closingPlace(DECEMBER.slice(-4), 'feed')?.scale, 1, 'the 4:5 page stays as designed');
  for (const format of ['feed', 'square', 'story'] as const) for (let count = 1; count <= DECEMBER.length; count++) {
    const pages = paginate(DECEMBER.slice(0, count), format);
    assert.deepEqual(pages.flat(), DECEMBER.slice(0, count), `${format} ${count}: every row once, in order`);
    const last = pages[pages.length - 1], place = closingPlace(last, format);
    assert.ok(place, `${format} ${count}: call to action`);
  }
  // It is really drawn: the same page without it differs.
  const rows = DECEMBER.slice(-4);
  const [closing, plain] = await Promise.all([true, false].map((c) => renderSchedulePage({ rows, format: 'square', closing: c })));
  assert.notDeepEqual(closing, plain);
});

test('every page is drawn at the exact platform size', async () => {
  const rows = DECEMBER.slice(0, 8);
  for (const [format, size] of [['feed', [1080, 1350]], ['square', [1080, 1080]], ['story', [1080, 1920]]] as const) {
    const png = await renderSchedulePage({ rows, format, defaultCity: 'Riyadh' });
    const meta = await sharp(png).metadata();
    assert.deepEqual([meta.width, meta.height], size, format);
  }
});

test('the December reference sheet gives the designers\' three pages in their order', async () => {
  const file = 'public/templates/course-schedule-december-2026.csv';
  const { rows, errors } = await parseScheduleFile(readFileSync(file), file);
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 23);
  const pages = paginate(rows, 'feed');
  assert.deepEqual(pages.map((p) => p.length), [9, 10, 4]);
  // Within 6 Dec the sheet order stays (8 PM, 9 AM, 7:30 PM, 7 PM), as on the designers' page 1.
  assert.deepEqual(pages[0].slice(0, 5).map((r) => r.course), ['BIM Fundamentals Structure', 'Revit Structure', '3D MAX & Vray', 'BIM Fundamentals', 'Automotive Mechanicals & Electrical']);
  assert.deepEqual(pages[2].map((r) => r.course), ['Photoshop', 'HVAC', 'Revit Worksharing MEP', 'Revit Family Creation']);
  assert.equal(monthHighlight(rows), 'شهر ديسمبر');
});

test('the cover is drawn at every platform size with the month on it', async () => {
  for (const [format, size] of [['feed', [1080, 1350]], ['square', [1080, 1080]], ['story', [1080, 1920]]] as const) {
    const meta = await sharp(await renderScheduleCover({ format, highlight: 'شهر فبراير' })).metadata();
    assert.deepEqual([meta.width, meta.height], size, format);
  }
});

test('Odoo runs of the month become rows: a run with an address is in person in that city', () => {
  const rows = scheduleFromOdoo([
    { id: 'event.event:1', title: 'AutoCad  Basics', startsAt: '2026-11-02T17:00:00Z', endsAt: '2026-11-02T19:00:00Z', source: 'event.event' },
    { id: 'event.event:2', title: 'AI Tools', startsAt: '2026-11-10T06:00:00Z', endsAt: '2026-11-10T09:00:00Z', source: 'event.event', location: 'Riyadh, Olaya St.' },
    { id: 'event.event:3', title: 'PMP', startsAt: '2026-12-01T16:00:00Z', endsAt: '2026-12-01T18:00:00Z', source: 'event.event' },
  ], '2026-11');
  assert.deepEqual(rows.map((r) => [r.course, r.date, r.time, r.mode, r.city]), [['AutoCad Basics', '2026-11-02', '20:00', 'online', ''], ['AI Tools', '2026-11-10', '09:00', 'offline', 'Riyadh']]);
});
