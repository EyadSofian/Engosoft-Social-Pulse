import { useEffect, useState } from 'react';
import { Copy, MessageCircle } from 'lucide-react';
import { Button } from '../../components/ui/Button';
import { useToast } from '../../components/feedback/Toast';
import { useI18n } from '../../i18n/I18nProvider';
import { api } from '../../lib/api';

type Platform = 'facebook' | 'instagram' | 'tiktok' | 'youtube' | 'linkedin' | 'google';
type Reply = { destination: string; text: string; day?: string };

type Templates = Record<Platform, { status: string; replies: Reply[] }[]>;

const platforms: Record<Platform, string> = {
  facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', youtube: 'YouTube', linkedin: 'LinkedIn', google: 'Google',
};
const destinations: Record<string, [string, string]> = {
  comment: ['Public comment', 'رد علني على التعليق'],
  message: ['Private message', 'رسالة خاصة'],
  review: ['Public review reply', 'رد علني على التقييم'],
};
const statuses: Record<string, string> = {
  comment: 'تعليق', 'Customer replied': 'العميل رد', 'Customer Not interested': 'العميل غير مهتم',
  'Customer interested': 'العميل مهتم', Price: 'السعر', Location: 'العنوان', 'Post Certificate': 'منشور شهادة', Reviews: 'التقييمات',
};

export function ReplyTemplateLibrary() {
  const { t } = useI18n();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [templates, setTemplates] = useState<Templates | null>(null);
  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    if (!open || templates) return;
    let active = true;
    setLoadError(false);
    void api<Templates>('/api/social/comments/reply-templates').then(data => {
      if (active) setTemplates(data);
    }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [open, templates]);
  const [platform, setPlatform] = useState<Platform>('facebook');
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('Reply copied', 'تم نسخ الرد'));
    } catch {
      toast.error(t('Could not copy the reply', 'تعذّر نسخ الرد'));
    }
  };

  return <details className="reply-library" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><MessageCircle size={16} /> {t('Reply templates', 'قوالب الردود')}</summary>
    {!templates && <p className="u-sm u-muted" role={loadError ? 'alert' : 'status'}>{loadError
      ? t('Could not load templates. Close and reopen to retry.', 'تعذّر تحميل القوالب. اقفل القائمة وافتحها عشان تحاول تاني.')
      : t('Loading templates…', 'بنحمّل القوالب…')}</p>}
    {templates && <div className="reply-library__body u-stack">
      <div className="u-row u-row--wrap">
        {(Object.keys(platforms) as Platform[]).map(key => <button type="button" key={key}
          className={`ui-btn ui-btn--sm ui-btn--${key === platform ? 'primary' : 'secondary'}`}
          aria-pressed={key === platform} onClick={() => setPlatform(key)}>{platforms[key]}</button>)}
      </div>
      {templates[platform].map(({ status, replies }) => <details key={`${platform}-${status}`} className="reply-library__group">
        <summary>{t(status === 'comment' ? 'Comment' : status, statuses[status] ?? status)}</summary>
        {replies.map(({ destination, text, day }, index) => <div className="reply-library__item" key={index}>
          <div className="u-row u-row--wrap">
            <strong>{t(...destinations[destination])}{day && ` · ${t(day, day.replace('Day', 'اليوم'))}`}</strong>
            <Button size="sm" variant="ghost" icon={<Copy size={14} />} onClick={() => void copy(text)}>{t('Copy', 'انسخ الرد')}</Button>
          </div>
          <p dir="auto">{text}</p>
        </div>)}
      </details>)}
    </div>}
  </details>;
}
