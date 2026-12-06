/** The person's own words for the post go on it verbatim; quoted names keep their spelling but are not forced. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { keepUserCopy, userTextOf } from '../server/creative-intelligence/generation/user-copy.js';
import { copywriter, hookWriter } from '../server/creative-intelligence/skills/strategy.js';

test('text after a write word and a colon, or quoted right after one, is exact post text', () => {
  assert.deepEqual(userTextOf('اعمل بوست لكورس PMP واكتب عليه "ابدأ رحلتك نحو شهادة PMP الحين"').exact, ['ابدأ رحلتك نحو شهادة PMP الحين']);
  assert.deepEqual(userTextOf('اكتب لي الtext ده على الdesign: جهّز نفسك لاختبار PMP مع إنجوسوفت').exact, ['جهّز نفسك لاختبار PMP مع إنجوسوفت']);
  assert.deepEqual(userTextOf('Make a post, headline: Master BIM in 8 weeks').exact, ['Master BIM in 8 weeks']);
  assert.deepEqual(userTextOf('بوست PMP\n"ابدأ رحلتك نحو الاحتراف"').exact, ['ابدأ رحلتك نحو الاحتراف']);
});

test('«النص:» alone on a line takes the lines under it, up to a blank line', () => {
  const text = userTextOf('بوست لكورس CFM\nالنص:\n- قُد المرافق باحتراف\n- دورة CFM أونلاين\nسجّل الحين\n\nخليه أزرق');
  assert.deepEqual(text.exact, ['قُد المرافق باحتراف', 'دورة CFM أونلاين', 'سجّل الحين']);
});

test('a description, a request for a post, or a quoted course name is not exact post text', () => {
  assert.deepEqual(userTextOf('عاوز بوست عن كورس Revit MEP للمهندسين'), { exact: [], keep: [] });
  assert.deepEqual(userTextOf('اكتب بوست عن كورس PMP: ركز على الشهادة'), { exact: [], keep: [] });
  assert.deepEqual(userTextOf('اعمل ديزاين لكورس "Revit MEP" وخلي العنوان "صمّم أنظمة MEP بثقة"'), { exact: ['صمّم أنظمة MEP بثقة'], keep: ['Revit MEP'] });
});

test('copy that keeps the person\'s lines is left as the copywriter wrote it', () => {
  const lines = ['قُد المرافق باحتراف', 'دورة CFM أونلاين'];
  const copy = { headline: 'قُد المرافق باحتراف', subheadline: 'دورة CFM أونلاين', cta: 'سجّل الآن', emphasis: 'باحتراف' };
  assert.deepEqual(keepUserCopy(copy, lines), { copy, restored: [] });
  // Two of their lines joined in one field are still their words.
  const joined = { headline: 'قُد المرافق باحتراف دورة CFM أونلاين', subheadline: '', cta: 'سجّل الآن' };
  assert.equal(keepUserCopy(joined, lines).restored.length, 0);
});

test('a reworded, shortened or padded line is put back exactly as the person wrote it', () => {
  const line = 'ابدأ رحلتك نحو شهادة PMP الحين';
  const shortened = keepUserCopy({ headline: 'ابدأ رحلتك نحو PMP', subheadline: 'دورة إعداد مكثفة', cta: 'سجّل الآن', emphasis: 'رحلتك' }, [line]);
  assert.deepEqual(shortened.copy, { headline: line, subheadline: '', cta: 'سجّل الآن', emphasis: 'رحلتك' });
  const padded = keepUserCopy({ headline: `${line} مع إنجوسوفت`, subheadline: '', cta: 'سجّل الآن', emphasis: 'إنجوسوفت' }, [line]);
  assert.equal(padded.copy.headline, line);
  assert.equal(padded.copy.emphasis, '');
});

test('several lines are rebuilt in order, a final call to action becomes the button', () => {
  const { copy } = keepUserCopy({ headline: 'أدر المرافق باحتراف', subheadline: 'دورة CFM', cta: 'سجّل الآن' }, ['قُد المرافق باحتراف', 'دورة CFM أونلاين', 'سجّل الحين']);
  assert.deepEqual(copy, { headline: 'قُد المرافق باحتراف', subheadline: 'دورة CFM أونلاين', cta: 'سجّل الحين' });
});

test('the copywriter and hook writer are told to use the person\'s text verbatim', () => {
  assert.equal(copywriter.version, 'copywriter:v2');
  assert.equal(hookWriter.version, 'hook-writer:v2');
  assert.ok(copywriter.rules.some((r) => /verbatim/.test(r) && /اكتب/.test(r)));
});
