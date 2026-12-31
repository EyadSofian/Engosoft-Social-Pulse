/** Templates whose cover photo the person can change: the course schedule's first page and the quiz video cover. */
export type CoverKind = 'schedule' | 'quiz';

/** An uploaded or AI-made photo kept with the other uploads. */
export const COVER_PHOTO_URL = /^\/api\/uploads\/[0-9a-f-]{36}\.png$/;

export const QUIZ_COVER = '/design-references/quiz-video-cover.jpg';
/** Whether a reference design has a cover photo of its own to swap. */
export const hasCoverPhoto = (sourceImage: string | null | undefined) => sourceImage === QUIZ_COVER;
