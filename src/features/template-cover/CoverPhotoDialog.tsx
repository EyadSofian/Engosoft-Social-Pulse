import { useEffect, useRef, useState } from 'react';
import { ImagePlus, Loader2, Wand2 } from 'lucide-react';
import { Dialog } from '../../components/overlay/Overlay';
import { Button } from '../../components/ui/Button';
import type { CoverKind } from '../../domain/cover-photo';
import { useI18n } from '../../i18n/I18nProvider';
import { api, errorMessage } from '../../lib/api';
import { photoDataUrl } from '../creative-studio/FollowPhotos';

const ORIGINAL: Record<CoverKind, string> = { schedule: '/post-assets/schedule/reference/december-1.jpg', quiz: '/design-references/quiz-video-cover.jpg' };
const IDEAS: Record<CoverKind, [string, string][]> = {
  schedule: [['Make the background dark green', 'خلّي الخلفية أخضر غامق'], ['Replace the coffee with a safety helmet', 'بدّل القهوة بخوذة هندسية'], ['Make the light warmer', 'خلّي الإضاءة أدفى']],
  quiz: [['Change the background to a construction site', 'غيّر الخلفية لموقع إنشاءات'], ['Remove the plant', 'شيل الزرع'], ['Make the light warmer', 'خلّي الإضاءة أدفى']],
};

/** The schedule's cover with a photo on it (null: the template's own), drawn by the server; empty while it loads. */
export function useScheduleCover(photo: string | null, highlight: string, enabled = true) {
  const [image, setImage] = useState('');
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const timer = setTimeout(() => {
      void api<{ image: string }>('/api/schedule/cover', { body: { photo, highlight } }).then((out) => { if (alive) setImage(out.image); }).catch(() => {});
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [photo, highlight, enabled]);
  return image;
}

/**
 * The cover photo of a template: upload one, or say what to change in the one shown. Every photo made here stays in
 * the strip, the template's own first, so any step can be taken back. Nothing changes on the post until it is used.
 * Stays mounted while closed, so a change that is still being drawn is there when the window is opened again.
 */
export function CoverPhotoDialog({ kind, open, onClose, value, onUse, highlight = '' }: { kind: CoverKind; open: boolean; onClose: () => void; value: string | null; onUse: (photo: string | null) => void; highlight?: string }) {
  const { t } = useI18n();
  const file = useRef<HTMLInputElement>(null);
  const [photo, setPhoto] = useState<string | null>(value);
  const [photos, setPhotos] = useState<(string | null)[]>(value ? [null, value] : [null]);
  const [change, setChange] = useState('');
  const [jobId, setJobId] = useState('');
  const [busy, setBusy] = useState<'' | 'upload' | 'edit'>('');
  const [error, setError] = useState('');
  const drawn = useScheduleCover(photo, highlight, open && kind === 'schedule');
  const working = Boolean(busy || jobId);
  const add = (url: string) => { setPhotos((list) => [...list, url]); setPhoto(url); };

  useEffect(() => {
    if (!jobId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const job = await api<{ status: string; result?: { imageUrl: string }; error?: string }>(`/api/reference-design/jobs/${jobId}`);
        if (!alive) return;
        if (job.status === 'done' && job.result) { add(job.result.imageUrl); setChange(''); setJobId(''); }
        else if (job.status === 'failed') { setError(job.error ?? t('The photo could not be changed.', 'تعذّر تعديل الصورة.')); setJobId(''); }
        else timer = setTimeout(poll, 2500);
      } catch (e) { if (alive) { setError(errorMessage(e, t('The photo could not be changed.', 'تعذّر تعديل الصورة.'))); setJobId(''); } }
    };
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [jobId, t]);

  const upload = async (picked: File | undefined) => {
    if (file.current) file.current.value = '';
    if (!picked) return;
    if (!/^image\/(png|jpeg|webp)$/.test(picked.type)) { setError(t('Use a PNG, JPEG or WebP image.', 'استخدم صورة PNG أو JPEG أو WebP.')); return; }
    setBusy('upload'); setError('');
    try {
      const dataUrl = await photoDataUrl(picked, 2160);
      add((await api<{ url: string }>('/api/uploads', { body: { dataUrl }, timeoutMs: 90_000 })).url);
    } catch (e) { setError(errorMessage(e, t('The photo could not be uploaded.', 'تعذّر رفع الصورة.'))); }
    setBusy('');
  };
  const edit = async () => {
    if (working || change.trim().length < 3) return;
    setBusy('edit'); setError('');
    try { setJobId((await api<{ jobId: string }>('/api/template-cover/edit', { body: { kind, photo, instruction: change.trim() } })).jobId); }
    catch (e) { setError(errorMessage(e, t('The photo could not be changed.', 'تعذّر تعديل الصورة.'))); }
    setBusy('');
  };
  const shown = kind === 'schedule' ? drawn || photo || ORIGINAL.schedule : photo ?? ORIGINAL.quiz;

  return <Dialog open={open} onClose={onClose} size="lg" title={t('Cover photo', 'صورة الغلاف')}
    description={kind === 'schedule'
      ? t('Only the photo changes. The title, the month and the logo stay in place.', 'الصورة بس اللي بتتغير. العنوان والشهر واللوجو بيفضلوا في مكانهم.')
      : t('Only the photo changes. The headline and the logo are put on it when you design the post.', 'الصورة بس اللي بتتغير. العنوان واللوجو بيتحطوا عليها لما تصمّم المنشور.')}
    footer={<><Button variant="ghost" onClick={onClose}>{t('Cancel', 'إلغاء')}</Button><Button variant="primary" disabled={working} onClick={() => { onUse(photo); onClose(); }}>{kind === 'quiz' && !photo ? t('Let AI draw a new picture', 'خلّي الـAI يرسم صورة جديدة') : t('Use this photo', 'استخدم الصورة دي')}</Button></>}>
    <div className="cover-photo">
      <div className="cover-photo__stage" data-kind={kind} aria-busy={working}>
        <img src={shown} alt={t('The cover with this photo', 'الغلاف بالصورة دي')} />
        {working && <p role="status"><Loader2 size={16} className="creative-job__spin" /> {busy === 'upload' ? t('Uploading…', 'جارٍ الرفع…') : t('Changing the photo, about a minute…', 'بيعدّل الصورة، حوالي دقيقة…')}</p>}
      </div>
      <div className="cover-photo__panel">
        <input ref={file} hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => void upload(e.target.files?.[0])} />
        <Button variant="secondary" icon={<ImagePlus size={16} />} busy={busy === 'upload'} disabled={working} onClick={() => file.current?.click()}>{t('Upload another photo', 'ارفع صورة تانية')}</Button>
        <label className="ui-field"><span className="ui-field__label">{t('Or say what to change in this photo', 'أو اكتب عايز تغيّر إيه في الصورة دي')}</span>
          <textarea className="ui-input" dir={change ? 'auto' : undefined} rows={4} maxLength={600} value={change} disabled={working} onChange={(e) => { setChange(e.target.value); if (error) setError(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void edit(); } }}
            placeholder={t(...IDEAS[kind][0])} /></label>
        <div className="tpl-change__chips">{IDEAS[kind].map(([en, ar]) => <button key={en} type="button" disabled={working} onClick={() => setChange(t(en, ar))}>{t(en, ar)}</button>)}</div>
        <Button variant="primary" icon={<Wand2 size={16} />} busy={busy === 'edit' || Boolean(jobId)} disabled={working || change.trim().length < 3} onClick={() => void edit()}>{t('Change the photo (1 AI image)', 'عدّل الصورة (صورة AI واحدة)')}</Button>
        {photos.length > 1 && <div className="tpl-versions" role="radiogroup" aria-label={t('Photos', 'الصور')}>
          {photos.map((url, i) => <button key={url ?? 'original'} type="button" role="radio" aria-checked={photo === url} disabled={working} onClick={() => setPhoto(url)}><img src={url ?? ORIGINAL[kind]} alt="" /><small>{url ? t(`Photo ${i}`, `صورة ${i}`) : t('Original', 'الأصلية')}</small></button>)}
        </div>}
        {error && <p role="alert" className="creative-home__error">{error}</p>}
      </div>
    </div>
  </Dialog>;
}
