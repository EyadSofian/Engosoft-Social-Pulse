/**
 * A library template is a starting point, not a mould. Before the image model draws, an art director reads the
 * template, the post's words and the person's photos, and plans a stronger post for this content in the same brand
 * world: what leads, how the blocks are arranged, the one visual idea, the background and the finishing details.
 * The image model then draws from that plan with the template as its reference, and every word stays exactly as
 * written (checked afterwards like any followed design).
 *
 * One text call (with the template image), no extra image calls.
 */
import { openAIJson } from './provider.js';
import { readFileSync } from 'node:fs';
import { BRAND } from '../brand/registry.js';
import { followDataUrl, givenPhotosGuide, type FollowDesign, type PhotoKind } from './follow-design.js';
import type { CopyBlock } from '../typography-validation/copy-check.js';

export interface ArtDirection {
  /** The idea of this post in one or two sentences. */
  concept: string;
  /** Where each block goes and how big, in reading order; what changed from the template and why. */
  composition: string;
  /** The words or number that lead (the first thing seen) and how they are made to lead. */
  emphasis: string;
  /** The one visual idea tied to the topic (an object, a scene, a 3D element), or how the person's photos and documents are used. */
  visual: string;
  /** The background: colour, light, texture, depth. */
  background: string;
  /** Finishing details that make it premium: accents, shapes, shadows, small touches; and what to keep out. */
  details: string;
}

const schema = {
  type: 'object', additionalProperties: false, required: ['concept', 'composition', 'emphasis', 'visual', 'background', 'details'],
  properties: { concept: { type: 'string' }, composition: { type: 'string' }, emphasis: { type: 'string' }, visual: { type: 'string' }, background: { type: 'string' }, details: { type: 'string' } },
};

const C = BRAND.colors.core;
/**
 * An uploaded reference shows the kind of post, not the company's look: the post is always in the Engosoft palette
 * (the house colour world), whatever colours the reference has.
 */
export const HOUSE_PALETTE = `the Engosoft palette: brand blue ${C.brandBlue.hex} as the main colour, dark blue ${C.brandDarkBlue.hex} for depth and headline panels, orange ${C.brandOrange.hex} as the one accent (a highlight, an underline, a small mark), white and soft blue-grey ${C.softBlueGray.hex} for light surfaces, near-black ${C.neutralDark.hex} only for small text`;

export const artDirectionInstructions = (uploaded = false) => [
  'You are the senior art director at Engosoft, an engineering and professional training company in Saudi Arabia and Egypt. Your posts look like the work of a top regional agency: bold, clean, modern, premium, never cluttered or cheap.',
  uploaded
    ? 'The person uploaded a reference design (the first attached image, called the template below) and wrote what the post says. It shows the kind of post they want, but it is not good enough to copy: keep what works in it (its idea and the kind of elements it has) and plan a clearly better post for this exact content. Colours are always ${HOUSE_PALETTE}; never the reference\'s own colours when they differ. Fix what makes it look amateur: crowded or competing blocks, weak hierarchy, cheap stickers or burst marks, mismatched type, flat or busy backgrounds, a photo pasted in a box, a document floating without depth.'
    : 'The person picked one of the company\'s design templates (the attached image) and wrote what the post says. The template is the starting point, not a mould: plan a stronger post for this exact content that still clearly belongs to the same series.',
  `Keep: ${uploaded ? HOUSE_PALETTE : 'the brand world of the template (its colours, the feel of its type, its finish)'}, the Engosoft logo in the top-left corner, and every block's words exactly as given. Arabic reads right to left.`,
  'The top band of the canvas (the top 13% of the height) belongs to the logo: it is placed at its left afterwards, so nothing else goes in that band (no text, no photo, no shapes) and the first line of text starts below it. That band is not a separate strip: the post\'s background runs to the top edge and the logo sits on it, even when the template has a white header strip. Never draw a logo, wordmark or tagline yourself.',
  'Every letter of every block stays fully readable: a person, object or shape may overlap a block\'s panel or the space between lines, never a letter. When the person stands in front of a big headline, the headline goes above or beside their head.',
  'Type: only the headline is heavy; supporting lines Medium, body text Regular, each clearly smaller, with generous white space. Never plan every line in bold.',
  'Improve freely: the hierarchy (what is seen first), the arrangement and sizes of the blocks, grouping, white space, a visual idea tied to the topic (for an engineering software course, a refined 3D model, a building section, a clean interface glimpse; never generic stock clichés), depth and light, and small premium details.',
  'When the person gave a photo of a person, it is the hero: plan the layout around it (cut out, framed, overlapping a shape, well lit) and never change who is in it. When they gave none, decide whether the post is stronger as a graphic or with an unnamed professional or a place (never a real identifiable person).',
  'When the person gave a document (a certificate, a score report, a letter), it is the proof: show the real document as a physical sheet with depth (tilted, framed or held in a soft shadow), big enough to recognise its logo and result, placed so it supports the person and the headline instead of competing with them. Its printed text stays exactly as it is and is never retyped as post copy.',
  'Less is more: at most three visual groups (the person, the words, the proof), each with clear space around it; merge or shrink the minor lines instead of scattering them. Other organisations\' logos (a certifying body such as IFMA or PMI) are never drawn as artwork outside a given document: name them in the post\'s type.',
  'When an approach is given for this design, build the post that way: it is what makes this design different from the others made with it.',
  'An achievement or congratulations post (a certificate passed, an award) is about the person: their photo, the achievement name and the certifying body lead; a short warm line follows; the mood is proud and celebratory but still premium (light, depth, a subtle accent), never confetti clip-art or cheap stickers.',
  'Never add words, numbers, prices, dates, names or claims; never drop or reword a block; no fake UI text or extra logos.',
  'Write each field as short, concrete instructions an image model can follow (positions in plain words such as "top right, about a third of the width"), in English.',
].join('\n');

/**
 * Different ways to build the same post, so the designs of one run are real alternatives instead of the same plan
 * drawn twice. Each run starts at a different one (`approachFor`), so "make it again" explores further.
 */
export const ART_APPROACHES = [
  'Portrait hero: the person is the dominant element, cut out cleanly and large (about half the canvas, on one side, from the chest up), with the headline set big beside them; the document is a smaller card overlapping the lower corner as proof.',
  'Editorial and airy: a light, calm canvas with generous white space; the type leads (the achievement name set very large), the person in a clean circular or arched frame, the document as a neat card below; very few graphic elements.',
  'Premium stage: a deep brand-blue background with a soft spotlight and subtle depth; the person and the document side by side like an award moment, with a gentle glow behind them and crisp light type; one orange accent.',
  'Bold split: the canvas divided by one clean diagonal or vertical edge into a solid brand-blue panel holding the words and a light panel holding the person; the document bridges the two panels with a real shadow.',
] as const;
/** The approach for design `index` of a run: consecutive designs take consecutive approaches, from a start the run picks. */
export const approachFor = (index: number, start = 0) => ART_APPROACHES[(start + index) % ART_APPROACHES.length];

const KIND_NAMES: Record<PhotoKind, string> = { person: 'photo of the person', document: 'document', photo: 'photo' };

/** The person's photos for the art director to see (small, after the template), skipping any it cannot read. */
const photoInputs = (design: FollowDesign) => (design.photos ?? []).flatMap((p) => {
  try { return [{ type: 'input_image' as const, image_url: `data:image/jpeg;base64,${readFileSync(p.path).toString('base64')}`, detail: 'low' as const }]; } catch { return []; }
});

export async function planArtDirection(input: { design: FollowDesign; request: string; blocks: CopyBlock[]; photos: string; env: NodeJS.ProcessEnv; /** One of ART_APPROACHES, when the run makes several designs. */ approach?: string }): Promise<ArtDirection> {
  const { design, env } = input;
  const given = (design.photos ?? []).map((p) => `${p.label} (${KIND_NAMES[p.kind ?? 'person']})`);
  return openAIJson<ArtDirection>({
    apiKey: env.OPENAI_API_KEY ?? '', model: env.OPENAI_CREATIVE_TEXT_MODEL?.trim() || 'gpt-5.5', reasoning: 'medium',
    schemaName: 'engosoft_art_direction', schema, instructions: artDirectionInstructions(Boolean(design.uploaded)),
    content: [
      { type: 'input_text', text: [
        `Template: ${design.name}.${design.structure ? ` ${design.structure}` : ''}`,
        `What the person asked for: ${input.request}`,
        `The post's blocks, each to appear exactly once with exactly these words: ${input.blocks.filter((b) => b.text).map((b) => `${b.role} (${b.kind}): «${b.text}»`).join('; ')}`,
        ...(input.approach ? [`Approach for this design: ${input.approach}`] : []),
        given.length ? `Photos the person gave (they are attached after the template): ${given.join(', ')}.` : `No photo was given.${input.photos ? ` The copywriter suggested: ${input.photos}.` : ''}`,
      ].join('\n\n') },
      { type: 'input_image', image_url: followDataUrl(design), detail: 'high' },
      ...photoInputs(design),
    ],
  });
}

const KIND_WORDS: Record<CopyBlock['kind'], string> = { headline: 'headline', line: 'line', price: 'price', label: 'tag', button: 'button', mark: 'series mark' };

/**
 * The image prompt for a template that evolves: Image 1 is the template (the brand world to stay in, not a layout
 * to copy), the next images are the person's photos, and the art direction says what to build.
 */
export function evolveDesignPrompt(input: { blocks: CopyBlock[]; direction: ArtDirection; canvasLabel: string; photoLabels: string[]; photos: string; /** Each photo's kind, in the order of `photoLabels` (a person when unset). */ photoKinds?: PhotoKind[]; /** Image 1 is the person's own reference, not a company template. */ uploaded?: boolean }): string {
  const shown = input.blocks.filter((b) => b.text);
  const lines = shown.map((b, i) => `${i + 1}. ${b.role} (${KIND_WORDS[b.kind]}): «${b.text}»${b.highlight ? ` — colour «${b.highlight}» as the accent` : ''}`);
  const d = input.direction;
  const photos = input.photoLabels.length
    ? givenPhotosGuide(input.photoLabels.map((label, i) => ({ label, kind: input.photoKinds?.[i] })))
    : input.photos ? `PHOTOS\n${input.photos}. Real, believable people with natural faces and hands; no identifiable public figures.` : '';
  return [
    'A finished, publish-ready social media post for Engosoft, an engineering and professional training company, made by a top creative agency. Crisp, sharp, print-quality finish: clean edges on every letter and shape, no blur, no noise or compression artefacts.',
    `CANVAS\n${input.canvasLabel}`,
    'BRAND WORLD — Image 1',
    input.uploaded
      ? `Image 1 is a reference the person gave for the kind of post they want. Keep the spirit of its idea, but do not copy its layout, its colours or its weaknesses: build the better post described below, at a clearly higher level of design, in ${HOUSE_PALETTE}. Nothing of Image 1's words, numbers, people, photos, documents or logos is reused.`
      : 'Image 1 is an Engosoft template this post starts from. Stay in its brand world (its colours, the feel of its type, its finish) so the post clearly belongs to the same series, but do not copy its layout: build the stronger post described below. Nothing of Image 1\'s words, numbers or photos is reused.',
    `ART DIRECTION\nIdea: ${d.concept}\nComposition: ${d.composition}\nWhat leads: ${d.emphasis}\nVisual: ${d.visual}\nBackground: ${d.background}\nDetails: ${d.details}`,
    `TEXT — each block once, exactly as written, and no other words${input.photoKinds?.includes('document') ? ' (the printed text inside a given document is part of that document, not new words)' : ''}\n${lines.join('\n')}`,
    'Arabic reads right to left with every letter correctly joined and spelled exactly as given; Latin words and digits exactly as written. A long line may wrap or take slightly smaller type; never drop, cut or abbreviate a word.',
    photos,
    'Nothing covers any letter: no person, object or shape in front of any word; every block is fully readable.',
    'LOGO\nThe top band of the canvas (the top 13% of the height, full width) is calm background with nothing in it: no text, no photo, no shapes. It is the same background as the rest of the post, running to the top edge: no separate white or coloured header strip, even though Image 1 has one. The Engosoft logo is placed at its left afterwards. Do not draw any logo, wordmark, tagline or watermark anywhere, even though Image 1 shows one.',
    'AVOID\nAny other words or letters; fake UI text; QR codes; clutter; cheap stickers or clip-art; blur or low detail.',
  ].filter(Boolean).join('\n\n');
}
