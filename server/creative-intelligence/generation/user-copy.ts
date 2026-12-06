/**
 * The person's own words for the post. When the request gives the exact text to put on the design — after
 * «اكتب: …» / «النص: …» / «الكلام ده: …» / "headline: …", or quoted right after such a word («اكتب عليه "…"»,
 * «بعنوان «…»») — that text is the post's copy, word for word.
 *
 * The copywriter is told so (copywriter:v2), but a model still "improves" lines now and then. This module finds
 * those lines in code, and `keepUserCopy` puts them back on the canonical copy when the copywriter changed,
 * shortened or padded them — before the design plan and the image prompt are built from it, so the layout, the
 * image model and the copy check all work from the person's words.
 *
 * Other quoted words (a course name: «بوست عن "Revit MEP"») are names to keep spelled as written; they may sit
 * inside a longer line, so they are passed to the copywriter but not forced onto a field of their own.
 */
import type { CanonicalCopy } from '../typography-validation/copy-check.js';

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
/** Compared as written (spaces and the quote marks around a line aside): the person asked for these exact words. */
const same = (text: string) => squash(text.replace(/[«»“”"„]/g, ' '));
const words = (text: string) => squash(text).split(' ').filter(Boolean).length;
const HAS_WORD = /[\p{L}\p{N}]/u;
const BULLET = /^\s*([-–—•*·]|\d+[.)])\s+/;
/** Quoted spans: Arabic guillemets, curly and straight double quotes. */
const QUOTED = /«([^«»]+)»|“([^“”]+)”|"([^"\n]+)"|„([^„“]+)“/g;

/**
 * Words that say "this is the text to write": the verb «اكتب» and the nouns for the post's words. Matched on each
 * word after a leading «و» / «ب» / «ال» is dropped, so «واكتب», «بعنوان», «الtext» and «النص» all count.
 */
const WRITE_WORD = /^(?:اكتب|أكتب|إكتب|اكتبلي|اكتبي|اكتبه|اكتبها|نص|نصه|كلام|جمله|جملة|عنوان|عنوانه|مكتوب|شعار|سلوجان|text|headline|title|copy|wording|write|slogan|caption)$/i;
const isWriteWord = (word: string) => {
  const w = word.replace(/[^\p{L}\p{N}]/gu, '');
  return [w, w.replace(/^و/, ''), w.replace(/^و?ب/, ''), w.replace(/^و?(?:ب)?ال/, ''), w.replace(/^(?:the)/i, '')].some((v) => WRITE_WORD.test(v));
};
/** «اكتب بوست عن…» asks for a post, not for words on it. */
const ASKS_FOR_A_POST = /^(?:بوست|منشور|بوستات|post|posts|caption|كابشن)$/i;
/** Whether the few words before a colon or a quote ask for exact text. */
function asksToWrite(before: string): boolean {
  const tail = squash(before).split(' ').filter(Boolean).slice(-5);
  return tail.some((word, i) => isWriteWord(word) && !ASKS_FOR_A_POST.test((tail[i + 1] ?? '').replace(/[^\p{L}]/gu, '')));
}

export interface UserText {
  /** Lines the person asked to have written on the design, in their order: they go on the post verbatim. */
  exact: string[];
  /** Other quoted words (names, terms): kept spelled exactly as written wherever the copy uses them. */
  keep: string[];
}

/** The person's own words in a request: empty lists when the request only describes the post. */
export function userTextOf(prompt: string): UserText {
  const exact: string[] = [], keep: string[] = [];
  const add = (into: string[], text: string) => {
    const line = same(text.replace(BULLET, ''));
    if (line.length >= 2 && HAS_WORD.test(line) && !exact.includes(line) && !keep.includes(line)) into.push(line);
  };
  const lines = prompt.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.search(/[:：]/);
    if (colon >= 0 && asksToWrite(line.slice(0, colon))) {
      const rest = line.slice(colon + 1).trim();
      if (rest) { add(exact, rest); continue; }
      // «النص:» alone on its line: the text is the lines under it, up to the first blank line.
      let j = i + 1;
      for (; j < lines.length && lines[j].trim(); j++) add(exact, lines[j]);
      i = j - 1;
      continue;
    }
    for (const m of line.matchAll(QUOTED)) {
      const text = m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
      const before = line.slice(0, m.index);
      // A quote right after «اكتب» / «بعنوان» / "headline", or a line that is nothing but the quote, is post text.
      const alone = !squash(line.replace(m[0], '')).replace(/[^\p{L}\p{N}]/gu, '');
      add(asksToWrite(before) || alone ? exact : keep, text);
    }
  }
  return { exact, keep };
}

const CTA = /^(?:و?(?:سج[ّ]?ل|احجز|إحجز|انضم|إنضم|اشترك|إشترك|تواصل|كلمنا|راسلنا|ابدأ|إبدأ|اطلب|قدّم|قدم|اعرف|إعرف|احصل)|register|join|book|apply|enroll|sign up|contact|learn more|start)/i;
/** A short line that reads as a button. */
const looksLikeCta = (line: string) => words(line) <= 4 && CTA.test(line.trim());

type Copy = Pick<CanonicalCopy, 'headline' | 'subheadline' | 'cta'> & { emphasis?: string };

/**
 * The person's lines the copywriter did not keep: a line that is on no field, or one that shares its field with
 * words the person did not write. A field made only of their lines (one, or several joined in order) is theirs.
 */
export function changedUserLines(copy: Copy, lines: string[]): string[] {
  const fields = [copy.headline, copy.subheadline ?? '', copy.cta ?? ''].map(same).filter(Boolean);
  const madeOfLines = (field: string) => {
    let rest = field;
    for (const line of lines) {
      if (rest.startsWith(line)) rest = rest.slice(line.length).trim();
      if (!rest) return true;
    }
    return false;
  };
  return lines.filter((line) => {
    const holder = fields.find((f) => f.includes(line));
    return !holder || (holder !== line && !madeOfLines(holder));
  });
}

/**
 * The canonical copy with the person's exact lines on it. Copy that already keeps them is returned unchanged.
 * Otherwise it is rebuilt from their lines alone: the first is the headline, a final short call to action is the
 * button, the rest is the supporting line; the copywriter's button stays only when they gave none.
 */
export function keepUserCopy<T extends Copy>(copy: T, lines: string[]): { copy: T; restored: string[] } {
  if (!lines.length) return { copy, restored: [] };
  const restored = changedUserLines(copy, lines);
  if (!restored.length) return { copy, restored };
  const own = [...lines];
  const cta = own.length > 1 && looksLikeCta(own[own.length - 1]) ? own.pop()! : undefined;
  const [headline, ...rest] = own;
  const next = { ...copy, headline, subheadline: rest.join(' '), cta: cta ?? copy.cta ?? '' } as T;
  if (next.emphasis && !same(headline).includes(same(next.emphasis))) next.emphasis = '';
  return { copy: next, restored };
}
