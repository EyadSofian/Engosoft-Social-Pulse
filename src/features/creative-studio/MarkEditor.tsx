import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Brush, Download, Eraser, Eye, Loader2, RotateCcw, Sparkles, Square, Trash2, Undo2, Wand2, X } from 'lucide-react';
import { Button } from '../../components/ui/Button';
import { useOverlay } from '../../hooks/ui';
import { useI18n } from '../../i18n/I18nProvider';
import { api, errorMessage } from '../../lib/api';
import type { CreativeJob, PublicResult, PublicRun } from '../../../server/creative-intelligence/generation/jobs';

type Tool = 'brush' | 'box' | 'erase';
/** Common fixes, in the words people use for them. */
const QUICK: [string, string][] = [
  ['Fix the hands and fingers so they look natural', 'صلّح الإيدين والصوابع وخلّيها طبيعية'],
  ['Fix the face so it looks natural and sharp', 'صلّح الوش وخلّيه طبيعي وواضح'],
  ['Remove this and continue the background', 'شيل ده وكمّل الخلفية مكانه'],
  ['Make the details sharper and higher quality', 'خلّي التفاصيل أوضح وبجودة أعلى'],
];
const MARK_COLOR = '#ff2d55';

/**
 * Mark-and-edit on the Create page: the design opens over the page, the person paints (or boxes) the part to
 * change and says what to do; only that part is repainted and the design comes back at full size. Edits stack,
 * each can be undone, and the page underneath shows the new design as soon as it is ready.
 */
export function MarkEditor({ requestId, result, title, onRun, onClose }: { requestId: string; result: PublicResult; title: string; onRun: (run: PublicRun) => void; onClose: () => void }) {
  const { t } = useI18n();
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [tool, setTool] = useState<Tool>('brush');
  /** Brush width as a share of the design's width, so it feels the same on every size. */
  const [brush, setBrush] = useState(0.045);
  const [instruction, setInstruction] = useState('');
  const [marked, setMarked] = useState(false);
  const [busy, setBusy] = useState<'' | 'edit' | 'undo'>('');
  // Escape does not close the window while an edit is drawn: the page would miss the new design.
  const overlay = useOverlay(true, () => { if (busy !== 'edit') onClose(); });
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const [before, setBefore] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  const strokes = useRef<ImageData[]>([]);
  const drawing = useRef<{ x: number; y: number; snapshot?: ImageData } | null>(null);
  const alive = useRef(true);
  // Set on every mount: React mounts twice in development, and a flag only ever cleared would stop the polling.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const ctx = () => canvas.current?.getContext('2d', { willReadFrequently: true }) ?? null;
  /** Whether anything is painted: checked after each stroke, so erasing everything disables the edit again. */
  const recheck = useCallback(() => {
    const c = ctx(); if (!c || !canvas.current) return;
    const { data } = c.getImageData(0, 0, canvas.current.width, canvas.current.height);
    for (let i = 3; i < data.length; i += 16) if (data[i]) { setMarked(true); return; }
    setMarked(false);
  }, []);
  const clearMarks = () => { const c = ctx(); if (c && canvas.current) c.clearRect(0, 0, canvas.current.width, canvas.current.height); strokes.current = []; setMarked(false); };
  const undoStroke = useCallback(() => { const c = ctx(); const last = strokes.current.pop(); if (c && last) { c.putImageData(last, 0, 0); recheck(); } }, [recheck]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !(e.target instanceof HTMLTextAreaElement)) { e.preventDefault(); undoStroke(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undoStroke]);
  useEffect(() => {
    if (busy !== 'edit') return;
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  const point = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const el = canvas.current!; const r = el.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * el.width, y: ((e.clientY - r.top) / r.height) * el.height };
  };
  const stroke = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const c = ctx(); if (!c || !canvas.current) return;
    c.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over';
    c.strokeStyle = MARK_COLOR; c.lineCap = 'round'; c.lineJoin = 'round';
    c.lineWidth = Math.max(4, brush * canvas.current.width);
    c.beginPath(); c.moveTo(from.x, from.y); c.lineTo(to.x, to.y); c.stroke();
  };
  const down = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (busy || !canvas.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const c = ctx(); if (!c) return;
    const snapshot = c.getImageData(0, 0, canvas.current.width, canvas.current.height);
    strokes.current = [...strokes.current.slice(-24), snapshot];
    const p = point(e);
    drawing.current = { ...p, snapshot };
    if (tool !== 'box') stroke(p, p);
  };
  const move = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const start = drawing.current; if (!start || !canvas.current) return;
    const p = point(e);
    if (tool === 'box') {
      const c = ctx(); if (!c || !start.snapshot) return;
      c.putImageData(start.snapshot, 0, 0);
      c.globalCompositeOperation = 'source-over'; c.fillStyle = MARK_COLOR;
      c.fillRect(Math.min(start.x, p.x), Math.min(start.y, p.y), Math.abs(p.x - start.x), Math.abs(p.y - start.y));
      return;
    }
    stroke(start, p);
    drawing.current = { ...p, snapshot: start.snapshot };
  };
  const up = () => { if (!drawing.current) return; drawing.current = null; recheck(); };

  const edit = async () => {
    if (!canvas.current || !marked || instruction.trim().length < 3) return;
    setBusy('edit'); setError(''); setElapsed(0);
    const previous = result.imageUrl ?? null;
    try {
      const { jobId } = await api<{ jobId: string }>(`/api/ai/runs/${requestId}/edit`, { body: { directionId: result.directionId, instruction: instruction.trim(), mask: canvas.current.toDataURL('image/png') } });
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        if (!alive.current) return;
        const job = await api<CreativeJob>(`/api/ai/jobs/${jobId}`);
        if (job.status === 'failed') throw new Error(job.error || t('The edit failed.', 'التعديل ما اكتملش.'));
        if (job.status === 'done' && job.run) { onRun(job.run); break; }
      }
      setBefore(previous);
      clearMarks();
    } catch (e) { setError(errorMessage(e, t('The edit failed.', 'التعديل ما اكتملش.'))); }
    if (alive.current) setBusy('');
  };
  const undoEdit = async () => {
    setBusy('undo'); setError('');
    try { onRun(await api<PublicRun>(`/api/ai/runs/${requestId}/undo`, { body: { directionId: result.directionId } })); setBefore(null); }
    catch (e) { setError(errorMessage(e, '')); }
    setBusy('');
  };

  const edits = result.edits ?? [];
  const shown = comparing && before ? before : result.imageUrl;
  const tools: [Tool, typeof Brush, [string, string]][] = [['brush', Brush, ['Brush', 'فرشاة']], ['box', Square, ['Box', 'مستطيل']], ['erase', Eraser, ['Eraser', 'ممحاة']]];
  return createPortal(
    <div className="mark-editor" role="dialog" aria-modal="true" aria-label={t('Edit part of the design', 'عدّل جزء من التصميم')}>
      <div className="mark-editor__scrim" onClick={busy ? undefined : onClose} />
      <div className="mark-editor__panel glass" ref={overlay} tabIndex={-1} data-overlay>
        <header className="mark-editor__head">
          <div><b>{t('Edit part of the design', 'عدّل جزء من التصميم')}</b><small dir="auto" className="u-muted">{title}</small></div>
          <button type="button" className="content-drawer__close" onClick={onClose} disabled={busy === 'edit'} aria-label={t('Close', 'إغلاق')}><X size={18} /></button>
        </header>
        <div className="mark-editor__body">
          <div className="mark-editor__stage">
            <div className="mark-editor__canvas" data-tool={tool} data-busy={busy === 'edit' || undefined} style={size ? { aspectRatio: `${size.width} / ${size.height}`, ['--mark-ratio' as string]: size.width / size.height } : undefined}>
              {shown && <img src={shown} alt={title} draggable={false} onLoad={(e) => {
                const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
                if (size?.width === width && size?.height === height) return;
                setSize({ width, height });
                if (canvas.current) { canvas.current.width = width; canvas.current.height = height; strokes.current = []; setMarked(false); }
              }} />}
              <canvas ref={canvas} hidden={comparing} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} aria-label={t('Paint over the part to change', 'ارسم على الجزء اللي عايز تغيّره')} />
              {busy === 'edit' && <div className="mark-editor__working" role="status"><Loader2 className="creative-job__spin" size={22} /><span>{t('Repainting only the part you marked', 'بنعدّل الجزء اللي حددته بس')}… {elapsed}{t('s', 'ث')}</span></div>}
            </div>
            <p className="u-xs u-muted">{t('Paint over the part to change. Everything you do not paint stays exactly as it is; the Engosoft logo is never repainted.', 'ارسم على الجزء اللي عايز تغيّره. أي حاجة مش مرسوم عليها بتفضل زي ما هي بالظبط، واللوجو عمره ما بيتعدّل.')}</p>
          </div>
          <aside className="mark-editor__side">
            <div className="mark-editor__tools" role="toolbar" aria-label={t('Marking tools', 'أدوات التحديد')}>
              {tools.map(([id, Icon, label]) => <button key={id} type="button" aria-pressed={tool === id} onClick={() => setTool(id)} disabled={Boolean(busy)}><Icon size={15} /> {t(...label)}</button>)}
            </div>
            {tool !== 'box' && <label className="mark-editor__size"><span>{t('Brush size', 'حجم الفرشاة')}</span><input type="range" min={0.01} max={0.14} step={0.005} value={brush} onChange={(e) => setBrush(Number(e.target.value))} /></label>}
            <div className="mark-editor__row">
              <Button size="sm" variant="ghost" icon={<Undo2 size={14} />} disabled={!strokes.current.length || Boolean(busy)} onClick={undoStroke}>{t('Undo stroke', 'رجّع آخر رسمة')}</Button>
              <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={!marked || Boolean(busy)} onClick={clearMarks}>{t('Clear', 'امسح التحديد')}</Button>
            </div>
            <label className="mark-editor__ask">
              <span>{t('What should change there?', 'عايز إيه يتغيّر في الجزء ده؟')}</span>
              <textarea dir="auto" rows={3} maxLength={600} value={instruction} data-autofocus disabled={Boolean(busy)} placeholder={t('e.g. fix the fingers of the left hand', 'مثلًا: صلّح صوابع الإيد الشمال')} onChange={(e) => setInstruction(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void edit(); }} />
            </label>
            <div className="mark-editor__quick">{QUICK.map((q) => <button key={q[0]} type="button" disabled={Boolean(busy)} onClick={() => setInstruction(t(...q))}><Wand2 size={13} /> {t(...q)}</button>)}</div>
            <Button variant="primary" icon={busy === 'edit' ? <Loader2 className="creative-job__spin" size={15} /> : <Sparkles size={15} />} disabled={!marked || instruction.trim().length < 3 || Boolean(busy)} onClick={() => void edit()}>
              {busy === 'edit' ? t('Editing…', 'جاري التعديل…') : t('Edit the marked part', 'عدّل الجزء المحدد')}
            </Button>
            {!marked && !busy && <small className="u-xs u-muted">{t('Mark a part of the design first.', 'حدّد جزء في التصميم الأول.')}</small>}
            {error && <p role="alert" className="creative-home__error">{error}</p>}
            {(result.editNotes ?? []).length > 0 && !busy && <ul className="mark-editor__notes">{result.editNotes!.map((n) => <li key={n} dir="auto">{n}</li>)}</ul>}
            {edits.length > 0 && <div className="mark-editor__history">
              <b>{t('Edits on this design', 'التعديلات على التصميم ده')} ({edits.length})</b>
              <ol>{edits.slice(-4).map((e) => <li key={e.at} dir="auto">{e.instruction}</li>)}</ol>
              <div className="mark-editor__row">
                {before && <Button size="sm" variant="secondary" icon={<Eye size={14} />} onPointerDown={() => setComparing(true)} onPointerUp={() => setComparing(false)} onPointerLeave={() => setComparing(false)} onKeyDown={(e) => { if (e.key === ' ') setComparing(true); }} onKeyUp={() => setComparing(false)}>{t('Hold: before', 'دوس: قبل')}</Button>}
                <Button size="sm" variant="secondary" icon={busy === 'undo' ? <Loader2 className="creative-job__spin" size={14} /> : <RotateCcw size={14} />} disabled={Boolean(busy)} onClick={() => void undoEdit()}>{t('Undo last edit', 'ارجع للنسخة اللي قبلها')}</Button>
              </div>
            </div>}
            <div className="mark-editor__foot">
              {result.imageUrl && <a className="ui-btn ui-btn--secondary ui-btn--md" href={result.imageUrl} download={`engosoft-${result.directionId}.png`}><Download size={15} /> {t('PNG, full size', 'PNG بالمقاس الكامل')}{size ? <span dir="ltr" className="u-tnum"> {size.width}×{size.height}</span> : null}</a>}
              <Button variant="ghost" onClick={onClose} disabled={busy === 'edit'}>{t('Done', 'تمام')}</Button>
            </div>
          </aside>
        </div>
      </div>
    </div>,
    document.body,
  );
}
