import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '../../components/ui/Button';
import { useToast } from '../../components/feedback/Toast';
import { CAROUSEL_LIMITS } from '../../domain/calendar-post';
import { useI18n } from '../../i18n/I18nProvider';
import { errorMessage } from '../../lib/api';

export function CarouselPdfButton({ contentId, urls, disabled }: { contentId: string; urls: string[]; disabled?: boolean }) {
  const { t } = useI18n();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [min, max] = CAROUSEL_LIMITS.linkedin!;
  const download = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/social/content/${encodeURIComponent(contentId)}/carousel.pdf`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls }),
      });
      const fallback = t('Could not download the PDF', 'تعذّر تنزيل ملف PDF');
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || fallback);
      if (!res.headers.get('content-type')?.startsWith('application/pdf')) throw new Error(fallback);
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'linkedin-carousel.pdf';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      toast.error(errorMessage(error, t('Could not download the PDF', 'تعذّر تنزيل ملف PDF')));
    } finally { setBusy(false); }
  };
  return <Button className="carousel-pdf-download" size="sm" busy={busy} disabled={disabled || urls.length < min || urls.length > max}
    icon={<Download size={15} />} onClick={() => void download()}>{t('Download LinkedIn carousel PDF', 'نزّل كاروسيل LinkedIn بصيغة PDF')}</Button>;
}
