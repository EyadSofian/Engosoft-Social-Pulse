import { useRef } from 'react';
import { FileBadge, UserRound } from 'lucide-react';
import { useI18n } from '../../i18n/I18nProvider';

/** What a photo given for a design is: the person (kept exactly), a document such as a certificate, or any photo. */
export type FollowPhotoKind = 'person' | 'document' | 'photo';
export interface FollowPhotoPick { kind: FollowPhotoKind; label: string; dataUrl: string; name: string }

/**
 * An image as a JPEG data URL of at most `max` px on its longest side, so a phone photo and a certificate scan fit in
 * one request together with the design. The server keeps them at 1536 px anyway.
 */
export async function photoDataUrl(file: File, max = 1800): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', 0.92);
}

const SLOTS: { kind: Exclude<FollowPhotoKind, 'photo'>; icon: typeof UserRound; label: [string, string]; hint: [string, string] }[] = [
  { kind: 'person', icon: UserRound, label: ['Photo of the person', 'صورة الشخص'], hint: ['Kept exactly: the face is never redrawn', 'هتفضل زي ما هي: الوش مش هيتغير'] },
  { kind: 'document', icon: FileBadge, label: ['Certificate or document', 'الشهادة أو المستند'], hint: ['Shown as the real paper, its text untouched', 'هتظهر زي ما هي بكلامها'] },
];

/**
 * The person's own photos for a design the AI follows: the person and the certificate, each sent to the image model
 * as the real picture instead of being drawn from a description.
 */
export function FollowPhotos({ value, onChange, onError }: { value: FollowPhotoPick[]; onChange: (photos: FollowPhotoPick[]) => void; onError: (message: string) => void }) {
  const { t } = useI18n();
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});
  const pick = async (kind: FollowPhotoKind, label: string, file: File | undefined) => {
    const input = inputs.current[kind];
    if (input) input.value = '';
    if (!file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { onError(t('Use a PNG, JPEG or WebP image.', 'استخدم صورة PNG أو JPEG أو WebP.')); return; }
    try {
      const dataUrl = await photoDataUrl(file);
      onChange([...value.filter((p) => p.kind !== kind), { kind, label, dataUrl, name: file.name }]);
    } catch { onError(t(`${file.name} could not be read as an image.`, `${file.name} مش صورة ينفع تتقري.`)); }
  };
  return <div className="follow-photos" role="group" aria-label={t('Your photos for the design', 'صورك للتصميم')}>
    {SLOTS.map((slot) => {
      const chosen = value.find((p) => p.kind === slot.kind);
      const Icon = slot.icon;
      return <div key={slot.kind} className={chosen ? 'follow-photos__slot follow-photos__slot--on' : 'follow-photos__slot'}>
        <input ref={(el) => { inputs.current[slot.kind] = el; }} hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => void pick(slot.kind, slot.label[0], event.target.files?.[0])} />
        <button type="button" onClick={() => inputs.current[slot.kind]?.click()}>
          {chosen ? <img src={chosen.dataUrl} alt="" /> : <span className="follow-photos__icon"><Icon size={18} /></span>}
          <span><b>{t(slot.label[0], slot.label[1])}</b><small>{chosen ? chosen.name : t(slot.hint[0], slot.hint[1])}</small></span>
        </button>
        {chosen && <button type="button" className="follow-photos__remove" onClick={() => onChange(value.filter((p) => p.kind !== slot.kind))} aria-label={t('Remove the photo', 'شيل الصورة')}>×</button>}
      </div>;
    })}
  </div>;
}
