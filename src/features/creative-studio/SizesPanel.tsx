import { useEffect, useMemo, useState } from 'react';
import { Check, Download, Loader2, Maximize2, Sparkles, X } from 'lucide-react';
import { ChannelIcon } from '../../components/data-display/ChannelIcon';
import { Button } from '../../components/ui/Button';
import { PUBLISHING_PRESETS, shapeOf, type PublishingPreset } from '../../domain/output-presets';
import { CHANNELS } from '../../domain/shared';
import { useI18n } from '../../i18n/I18nProvider';
import { channelName } from '../../i18n/labels';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../auth/AuthProvider';
import type { PipelineDetail } from '../content-pipeline/types';

/** How this post's design is drawn again at another size: by the code that drew it (course schedules), the AI pipeline that made it, or an AI recreation of the finished image. */
type Source = { kind: 'schedule' } | { kind: 'full'; requestId: string; directionId: string } | { kind: 'reference'; templateId: string; values: Record<string, string>; logoKit?: 'official' | 'engo-soft-old' } | { kind: 'fixed' };

const SCHEDULE_FORMAT: Record<string, 'feed' | 'square' | 'story'> = { '1080x1350': 'feed', '1080x1080': 'square', '1080x1920': 'story' };

function sourceOf(item: PipelineDetail): Source {
  const creative = item.creative!;
  if (creative.requestId === 'schedule' && creative.schedule) return { kind: 'schedule' };
  if (creative.requestId === 'reference-design' && creative.svgTemplate) return { kind: 'reference', templateId: creative.svgTemplate.id, values: creative.svgTemplate.values, logoKit: creative.svgTemplate.logoKit };
  const base = creative.directionId.match(/^d\d/)?.[0];
  if (/^[0-9a-f-]{36}$/.test(creative.requestId) && base) return { kind: 'full', requestId: creative.requestId, directionId: base };
  return { kind: 'fixed' };
}

async function poll<T>(url: string, done: (job: T) => string | null, failed: (job: T) => string | null): Promise<string> {
  for (;;) {
    const job = await api<T>(url);
    const result = done(job);
    if (result) return result;
    const error = failed(job);
    if (error) throw new Error(error);
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
}

const SHAPE_LABEL = { vertical: ['Vertical', 'عمودي'], portrait: ['Portrait', 'طولي'], square: ['Square', 'مربع'], landscape: ['Landscape', 'عرضي'], banner: ['Banner', 'بانر'] } as const;

/** One size, listed once, with every platform placement that uses it. */
interface SizeGroup { key: string; width: number; height: number; presets: PublishingPreset[] }

/**
 * Every publishing size of the post's platforms, from one design. Each size is listed once with the platforms
 * that use it; pick the ones you want and each is drawn again at its own dimensions: course schedules by their
 * own code (instant), everything else by AI as a new layout for that shape. Nothing is stretched, padded or blurred.
 */
export function SizesPanel({ item, onChanged }: { item: PipelineDetail; onChanged: () => void }) {
  const { t, tx } = useI18n();
  const { can } = useAuth();
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [working, setWorking] = useState<Record<string, true>>({});
  const [queue, setQueue] = useState<SizeGroup[]>([]);
  const [error, setError] = useState('');
  const [main, setMain] = useState<{ width: number; height: number } | null>(null);
  const creative = item.creative;
  useEffect(() => {
    if (!creative?.imageUrl) return;
    const image = new Image();
    image.onload = () => setMain({ width: image.naturalWidth, height: image.naturalHeight });
    image.src = creative.imageUrl;
  }, [creative?.imageUrl]);
  const source = useMemo(() => (creative ? sourceOf(item) : { kind: 'fixed' as const }), [item, creative]);
  const allowed = source.kind === 'schedule' ? can('design.templates') : source.kind === 'full' ? can('design.free') : can('content.create');
  /** Course schedules redraw square, portrait and story by code; other shapes of a schedule and every other post use AI. */
  const byCode = (g: SizeGroup) => source.kind === 'schedule' && Boolean(SCHEDULE_FORMAT[g.key]);

  /** A size this post already has: saved, the main design itself, or one of the existing publishing slots. */
  const ready = (preset: PublishingPreset): { url: string; main?: boolean } | null => {
    if (!creative) return null;
    if (creative.sizes?.[preset.id]) return { url: creative.sizes[preset.id] };
    if (main && main.width === preset.width && main.height === preset.height) return { url: creative.imageUrl, main: true };
    if (preset.format === 'story' && creative.storyUrl) return { url: creative.storyUrl };
    if ((preset.id === 'website-banner' || preset.id === 'facebook-link') && creative.landscapeUrl) return { url: creative.landscapeUrl };
    if (preset.id === 'youtube-thumbnail-hd' && creative.youtubeUrl) return { url: creative.youtubeUrl };
    return null;
  };
  const readyOf = (g: SizeGroup) => g.presets.map(ready).find(Boolean) ?? null;

  /** Draws one size again and saves it for every placement of that size. */
  const make = async (group: SizeGroup) => {
    if (!creative) return;
    const preset = group.presets[0];
    setWorking((state) => ({ ...state, [group.key]: true }));
    setError('');
    type ReferenceJob = { status: string; error?: string; result?: { imageUrl: string } };
    const referenceDone = (job: ReferenceJob) => (job.status === 'done' ? job.result?.imageUrl ?? null : null);
    const referenceFailed = (job: ReferenceJob) => (job.status === 'failed' ? job.error ?? t('Could not make this size.', 'تعذّر تجهيز المقاس.') : null);
    try {
      let url: string;
      if (byCode(group)) {
        const format = SCHEDULE_FORMAT[group.key];
        url = creative.pages?.[format]?.[0] ?? (await api<{ pages: Record<string, string[]> }>('/api/schedule/render', { body: { ...creative.schedule, formats: [format] } })).pages[format][0];
      } else if (source.kind === 'full') {
        const { jobId } = await api<{ jobId: string }>(`/api/ai/full-creative/${source.requestId}/adapt`, { body: { directionId: source.directionId, format: preset.id, contentId: item.id } });
        const key = `${source.directionId}-${preset.id}`;
        url = await poll<{ status: string; error?: string; run?: { results: { directionId: string; imageUrl?: string }[] } }>(`/api/ai/jobs/${jobId}`,
          (job) => job.status === 'done' ? [...(job.run?.results ?? [])].reverse().find((r) => r.directionId === key)?.imageUrl ?? null : null,
          (job) => job.status === 'failed' ? job.error ?? t('Could not make this size.', 'تعذّر تجهيز المقاس.') : job.status === 'done' ? t('The design came back without an image; try again.', 'رجع التصميم من غير صورة؛ حاول تاني.') : null);
      } else if (source.kind === 'reference') {
        const { jobId } = await api<{ jobId: string }>(`/api/svg-templates/${source.templateId}/adapt`, { body: { imageUrl: creative.imageUrl, values: source.values, outputPreset: preset.id, ...(source.logoKit ? { logoKit: source.logoKit } : {}) } });
        url = await poll<ReferenceJob>(`/api/reference-design/jobs/${jobId}`, referenceDone, referenceFailed);
      } else {
        // Uploads, templates and studio edits: the finished design is rebuilt at this size from scratch.
        const { jobId } = await api<{ jobId: string }>(`/api/content/${item.id}/sizes/recreate`, { body: { presetId: preset.id } });
        url = await poll<ReferenceJob>(`/api/reference-design/jobs/${jobId}`, referenceDone, referenceFailed);
      }
      for (const p of group.presets) await api(`/api/content/${item.id}/sizes`, { body: { presetId: p.id, imageUrl: url } });
      onChanged();
    } catch (e) { setError(errorMessage(e, t('Could not make this size.', 'تعذّر تجهيز المقاس.'))); }
    setWorking((state) => { const { [group.key]: _done, ...rest } = state; return rest; });
  };
  // One size at a time: AI jobs are limited to one per person, and it keeps the cost visible.
  useEffect(() => {
    if (!queue.length || Object.keys(working).length) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    void make(next);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue, working]);
  const remove = async (group: SizeGroup) => {
    try { for (const p of group.presets) if (creative?.sizes?.[p.id]) await api(`/api/content/${item.id}/sizes`, { body: { presetId: p.id, imageUrl: null } }); onChanged(); }
    catch (e) { setError(errorMessage(e, '')); }
  };

  if (!creative?.imageUrl) return null;
  const channels = all ? CHANNELS : CHANNELS.filter((channel) => item.channels.includes(channel));
  const groups: SizeGroup[] = [];
  for (const preset of PUBLISHING_PRESETS.filter((p) => channels.includes(p.channel))) {
    const key = `${preset.width}x${preset.height}`;
    const group = groups.find((g) => g.key === key);
    if (group) group.presets.push(preset); else groups.push({ key, width: preset.width, height: preset.height, presets: [preset] });
  }
  // Sizes of this post first, then by how many placements use them.
  groups.sort((a, b) => Number(Boolean(readyOf(b))) - Number(Boolean(readyOf(a))) || b.presets.length - a.presets.length);
  const missing = groups.filter((g) => !readyOf(g));
  const chosen = missing.filter((g) => picked.has(g.key));
  const aiCount = chosen.filter((g) => !byCode(g)).length;
  const busy = Object.keys(working).length > 0 || queue.length > 0;
  const fileName = (g: SizeGroup) => `${item.title.slice(0, 40).replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'engosoft'}-${g.key}.png`;
  const toggle = (key: string) => setPicked((set) => { const next = new Set(set); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const start = () => { setQueue(chosen); setPicked(new Set()); };

  return (
    <section className="content-drawer__section content-drawer__section--late sizes">
      <h3><Maximize2 size={15} /> {t('Sizes for every platform', 'مقاسات كل منصة')} <small className="u-tnum">{groups.length - missing.length}/{groups.length}</small></h3>
      {item.editable && <p className="u-xs u-muted">{source.kind === 'schedule'
        ? t('Pick the sizes you want. Each is drawn again at its own dimensions: square, portrait and story from the schedule itself (instant); other shapes by AI.', 'اختار المقاسات اللي عايزها. كل مقاس بيترسم من جديد بأبعاده: المربع والطولي والستوري من الجدول نفسه (فوري)، والأشكال التانية بالذكاء الاصطناعي.')
        : t('Pick the sizes you want. Each is designed again at its own dimensions by AI: a new layout for that shape with the same idea, colours and words. Nothing is stretched, padded or blurred.', 'اختار المقاسات اللي عايزها. كل مقاس بيتصمم من جديد بأبعاده بالذكاء الاصطناعي: توزيع جديد للشكل ده بنفس الفكرة والألوان والكلام. مفيش تمطيط ولا حواف ولا بلور.')}</p>}
      {!item.editable && missing.length > 0 && <p className="u-xs u-muted">{t(`${missing.length} more sizes can be made while the post is open for editing.`, `فيه ${missing.length} مقاس تاني يتعملوا لما المنشور يتفتح للتعديل.`)}</p>}
      {error && <p role="alert" className="creative-home__error">{error}</p>}
      <ul className="sizes__grid">
        {groups.map((g) => {
          const have = readyOf(g);
          const designing = working[g.key] || queue.some((q) => q.key === g.key);
          const selectable = !have && item.editable && allowed && !designing;
          const shape = SHAPE_LABEL[shapeOf(g.width, g.height)];
          const placements = g.presets.map((p) => `${channelName[p.channel]} · ${tx(p.name)}`);
          const inner = <>
            <span className="sizes__frame"><span className="sizes__thumb" style={{ aspectRatio: `${g.width} / ${g.height}`, ...(g.height >= g.width ? { height: 84 } : { width: '92%' }) }}>
              {have ? <img src={have.url} alt="" loading="lazy" /> : designing ? <Loader2 size={16} className="creative-job__spin" /> : <span className="u-tnum">{g.width}×{g.height}</span>}
            </span></span>
            <span className="sizes__meta">
              <b className="u-tnum" dir="ltr">{g.width}×{g.height}</b>
              <small>{t(shape[0], shape[1])}{have?.main ? ` · ${t('main design', 'التصميم الأساسي')}` : ''}{!have && byCode(g) ? ` · ${t('instant', 'فوري')}` : ''}</small>
              <span className="sizes__channels" title={placements.join('\n')}>{[...new Set(g.presets.map((p) => p.channel))].map((c) => <ChannelIcon key={c} channel={c} size={13} />)}<small>{g.presets.length > 1 ? t(`${g.presets.length} placements`, `${g.presets.length} أماكن نشر`) : tx(g.presets[0].name)}</small></span>
            </span>
          </>;
          return <li key={g.key} className="sizes__card" data-ready={have ? '' : undefined} data-picked={picked.has(g.key) || undefined} data-busy={designing || undefined}>
            {selectable ? <button type="button" className="sizes__pick" aria-pressed={picked.has(g.key)} onClick={() => toggle(g.key)}>{inner}<span className="sizes__check" aria-hidden><Check size={12} /></span></button>
              : <div className="sizes__pick">{inner}</div>}
            {have && <span className="sizes__actions">
              <a className="sizes__icon" href={have.url} download={fileName(g)} aria-label={t('Download', 'نزّل')} title={t('Download', 'نزّل')}><Download size={14} /></a>
              {item.editable && g.presets.some((p) => creative.sizes?.[p.id]) && <button type="button" className="sizes__icon" aria-label={t('Remove this size', 'احذف المقاس ده')} title={t('Remove', 'احذف')} onClick={() => void remove(g)}><X size={14} /></button>}
            </span>}
          </li>;
        })}
      </ul>
      {item.editable && allowed && missing.length > 0 && <div className="sizes__bar">
        <span className="u-xs u-muted">{chosen.length ? t(`${chosen.length} sizes picked${aiCount ? ` · ${aiCount} AI images` : ''}`, `${chosen.length} مقاس متختار${aiCount ? ` · ${aiCount} صورة ذكاء اصطناعي` : ''}`) : t('Tap the sizes you want.', 'دوس على المقاسات اللي عايزها.')}</span>
        <button type="button" className="ui-link" onClick={() => setPicked(chosen.length === missing.length ? new Set() : new Set(missing.map((g) => g.key)))}>{chosen.length === missing.length ? t('Clear', 'شيل الاختيار') : t('Pick all', 'اختار الكل')}</button>
        <Button size="sm" variant="primary" icon={<Sparkles size={14} />} disabled={busy || !chosen.length} onClick={start}>{t(`Make ${chosen.length || ''} sizes`, `اعمل ${chosen.length || ''} مقاس`)}</Button>
        {queue.length > 0 && <Button size="sm" variant="ghost" onClick={() => setQueue([])}>{t('Stop after this one', 'وقّف بعد اللي شغال')}</Button>}
      </div>}
      <button type="button" className="ui-link sizes__more" onClick={() => setAll(!all)}>{all ? t('Only this post’s platforms', 'منصات المنشور بس') : t('Show every platform', 'اعرض كل المنصات')}</button>
    </section>
  );
}
