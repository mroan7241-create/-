'use client';

import { useEffect, useRef, useState, type FormEvent, type PointerEvent } from 'react';
import { Camera, ImagePlus, MapPin } from 'lucide-react';
import { ApiClientError, confirmDelivery, declineHandover, failDelivery, newOpId, previewDelegateDeliveryLocation, rescheduleDelivery, returnDelivery, updateBeneficiaryLocation, type DeliveryFailureReason, type DeliveryMissionSummary } from '../lib/api';
import { riyadhDate } from '../lib/business-date';
import { failureLabels, translate, type Locale, type Translate, type Word } from './delegate-copy';
import { mapsPin } from './delegate-route';
import styles from './delegate.module.css';

export type DialogAction = 'deliver' | 'decline' | 'fail' | 'reschedule' | 'return' | 'updatePin';
const acceptedPhotos = ['image/jpeg', 'image/png', 'image/webp'];
const maxPhotoBytes = 6 * 1024 * 1024;

async function preparePhoto(photo: File) {
  if (acceptedPhotos.includes(photo.type) && photo.size <= 1024 * 1024) return photo;
  if (photo.size > 25 * 1024 * 1024) return null;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(photo);
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext('2d');
    if (context) {
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', .82));
      if (blob && blob.size < photo.size) return new File([blob], 'delivery-photo.jpg', { type: 'image/jpeg' });
    }
  } catch { /* The original is still usable when it meets upload limits. */ }
  finally { bitmap?.close(); }
  return acceptedPhotos.includes(photo.type) && photo.size <= maxPhotoBytes ? photo : null;
}

export function MissionDialog({ mission, action, locale, close, done }: {
  mission: DeliveryMissionSummary; action: DialogAction; locale: Locale; close: () => void; done: () => Promise<void>;
}) {
  const t = translate(locale);
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const lastWrite = useRef<{ value: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Word>();
  const [proof, setProof] = useState<File | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [signature, setSignature] = useState<File | null>(null);
  const [reason, setReason] = useState<DeliveryFailureReason | ''>('');
  const [agreed, setAgreed] = useState(false);
  const [link, setLink] = useState('');
  const [pin, setPin] = useState<{ lat: number; lng: number }>();
  const today = riyadhDate(new Date());
  const tomorrow = riyadhDate(new Date(Date.now() + 86_400_000));
  const [dayChoice, setDayChoice] = useState<'today' | 'tomorrow' | 'otherDate'>();

  useEffect(() => { dialog.current?.showModal(); }, []);

  function operation(value: string) {
    if (lastWrite.current?.value === value) return lastWrite.current.id;
    const id = newOpId();
    lastWrite.current = { value, id };
    return id;
  }

  async function selectPhoto(file?: File) {
    if (!file) return;
    setPhotoBusy(true);
    const prepared = await preparePhoto(file);
    if (prepared) {
      lastWrite.current = null;
      setProof(prepared);
    }
    setError(prepared ? undefined : 'imageError');
    setPhotoBusy(false);
  }

  async function verifyLink() {
    setBusy(true);
    setError(undefined);
    try { setPin(await previewDelegateDeliveryLocation(mission.beneficiaryId, link.trim())); }
    catch (caught) { setError(caught instanceof ApiClientError && caught.code === 'NETWORK_ERROR' ? 'offline' : 'invalidPin'); }
    finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || busy) return;
    const values = new FormData(event.currentTarget);
    const notes = String(values.get('notes') ?? '').trim();
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      switch (action) {
        case 'deliver':
          if (!proof || !signature || !values.has('pledge') || photoBusy) return;
          await confirmDelivery(mission.id, proof, signature, true, operation('deliver'));
          break;
        case 'decline': await declineHandover(mission.id, notes); break;
        case 'fail':
        case 'reschedule': {
          const newDate = String(values.get('scheduleDate') ?? '');
          const newHour = String(values.get('scheduleHour') ?? '');
          const scheduledFor = new Date(newDate + 'T' + (newHour || '00:00') + ':00+03:00');
          const kind = newHour ? 'EXACT' : 'DAY_ONLY';
          const appointmentSource = values.has('agreed') ? 'RECIPIENT' : 'DELEGATE';
          const submission = JSON.stringify([action, newDate, newHour, kind, reason, appointmentSource, notes]);
          if (!Number.isFinite(scheduledFor.getTime()) ||
            (lastWrite.current?.value !== submission && (newDate < today || (newHour && scheduledFor.getTime() <= Date.now())))) { setError('invalidDate'); return; }
          if (action === 'fail') {
            if (!reason) return;
            await failDelivery(mission.id, { failureReason: reason, notes: notes || undefined, scheduledFor: scheduledFor.toISOString(), appointmentKind: newHour ? 'EXACT' : 'DAY_ONLY', appointmentSource, opId: operation(submission) });
          } else {
            await rescheduleDelivery(mission.id, t('changeAppointment'), scheduledFor.toISOString(), kind, operation(submission));
          }
          break;
        }
        case 'return':
          if (!values.has('pledge')) return;
          await returnDelivery(mission.id, notes || undefined);
          break;
        case 'updatePin':
          if (!pin) return;
          await updateBeneficiaryLocation(mission.beneficiaryId, { ...pin, locationSource: 'MAP' });
          break;
      }
      await done();
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.code === 'DELIVERY_INVALID_TRANSITION') setError('stale');
      else if (caught instanceof ApiClientError && caught.code === 'DELIVERY_RESCHEDULE_INVALID') setError('invalidDate');
      else if (action === 'deliver') setError('proofRetry');
      else setError(caught instanceof ApiClientError && caught.code === 'NETWORK_ERROR' ? 'offline' : 'error');
    } finally { submitting.current = false; setBusy(false); }
  }

  return <dialog ref={dialog} className={styles.dialog} lang={locale} dir={locale === 'en' ? 'ltr' : 'rtl'} aria-labelledby="mission-dialog-title" onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
    <form className={styles.form} onSubmit={(event) => void submit(event)}>
      <div className={styles.sectionTop}><h2 id="mission-dialog-title">{t(action)}</h2><button type="button" className={styles.quiet} onClick={close} disabled={busy}>{t('close')}</button></div>
      <p className={styles.dialogName}><bdi>{mission.beneficiary.name}</bdi></p>
      {action === 'deliver' && <>
        <div className={styles.fileActions}>
          <label className={styles.quiet}><Camera size={19} aria-hidden="true" />{t('capturePhoto')}<input aria-label={t('capturePhoto')} type="file" accept="image/*" capture="environment" disabled={photoBusy || busy} onChange={(event) => { void selectPhoto(event.target.files?.[0]); event.target.value = ''; }} /></label>
          <label className={styles.quiet}><ImagePlus size={19} aria-hidden="true" />{t('choosePhoto')}<input aria-label={t('choosePhoto')} type="file" accept="image/*" disabled={photoBusy || busy} onChange={(event) => { void selectPhoto(event.target.files?.[0]); event.target.value = ''; }} /></label>
        </div>
        {photoBusy && <p role="status">{t('preparingPhoto')}</p>}
        {proof && <p className={styles.photoName}><bdi>{proof.name}</bdi></p>}
        <SignatureInput t={t} name={mission.beneficiary.name} disabled={busy} onChange={(value) => { lastWrite.current = null; setSignature(value); }} />
        <label className={styles.check}><input type="checkbox" name="pledge" required />{t('pledge')}</label>
      </>}
      {action === 'decline' && <p>{t('declineNote')}</p>}
      {action === 'fail' && <label>{t('reason')}<select required value={reason} onChange={(event) => {
        const selected = event.target.value as DeliveryFailureReason | '';
        setReason(selected);
        setAgreed(selected === 'POSTPONEMENT_REQUESTED');
      }}>
        <option value="">{t('pickReason')}</option>{failureLabels(locale).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>}
      {(action === 'reschedule' || (action === 'fail' && reason)) && <>
        <div className={styles.chips} role="group" aria-label={t('exactDate')}>
          {(['today', 'tomorrow', 'otherDate'] as const).map((day) =>
            <button key={day} type="button" aria-pressed={dayChoice === day} onClick={() => setDayChoice(day)}>{t(day)}</button>)}
        </div>
        {dayChoice === 'otherDate'
          ? <label className={styles.scheduleField} key="custom-date">{t('exactDate')}<input type="date" name="scheduleDate" min={today} required /></label>
          : <input key="shortcut-date" type="hidden" name="scheduleDate" value={dayChoice === 'today' ? today : dayChoice === 'tomorrow' ? tomorrow : ''} />}
        <label className={styles.scheduleField}>{t('optionalTime')}<input type="time" name="scheduleHour" /></label>
        {action === 'fail' && <label className={styles.check}><input type="checkbox" name="agreed" checked={agreed} onChange={(event) => setAgreed(event.target.checked)} />{t('retryAgreedCheck')}</label>}
      </>}
      {action === 'return' && <><p>{t('returnNote')}</p><label className={styles.check}><input type="checkbox" name="pledge" required />{t('returnPledge')}</label></>}
      {(action === 'decline' || action === 'return' || (action === 'fail' && reason === 'RECEIPT_REFUSED')) && <label>{t(action === 'decline' ? 'reason' : 'notes')}
        <textarea name="notes" rows={3} maxLength={action === 'decline' ? 500 : 1000} required={action === 'decline' || reason === 'RECEIPT_REFUSED'} />
      </label>}
      {action === 'updatePin' && <>
        <p>{t('pasteMaps')}</p>
        <label>{t('mapsLink')}<input dir="ltr" type="url" maxLength={2048} value={link} required disabled={busy} onChange={(event) => { setLink(event.target.value); setPin(undefined); setError(undefined); }} /></label>
        <button type="button" className={styles.quiet} disabled={busy || !link.trim()} onClick={() => void verifyLink()}>{t('checkPin')}</button>
        {pin && <a className={styles.quiet} href={mapsPin({ latitude: pin.lat, longitude: pin.lng })} target="_blank" rel="noreferrer"><MapPin size={17} aria-hidden="true" />{t('openPin')}</a>}
      </>}
      {error && <p className={styles.feedback} role="alert">{t(error)}</p>}
      <button className={styles.primary} type="submit" disabled={busy || (action === 'updatePin' && !pin) || (action === 'deliver' && (!proof || !signature || photoBusy)) || (action === 'fail' && !reason) || ((action === 'fail' || action === 'reschedule') && !dayChoice)}>{t(busy ? 'saving' : action === 'deliver' ? 'review' : action === 'fail' ? 'saveRetry' : 'save')}</button>
    </form>
  </dialog>;
}

function SignatureInput({ t, name, disabled, onChange }: { t: Translate; name: string; disabled: boolean; onChange: (value: File | null) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pointer = useRef<number | null>(null);
  const moved = useRef(false);
  const revision = useRef(0);

  function line(event: PointerEvent<HTMLCanvasElement>, first: boolean) {
    const element = event.currentTarget;
    const box = element.getBoundingClientRect();
    const ctx = element.getContext('2d');
    if (!ctx) return;
    const x = (event.clientX - box.left) * element.width / box.width;
    const y = (event.clientY - box.top) * element.height / box.height;
    if (first) { ctx.beginPath(); ctx.moveTo(x, y); }
    else { ctx.lineWidth = 4; ctx.lineCap = 'round'; ctx.strokeStyle = '#251923'; ctx.lineTo(x, y); ctx.stroke(); }
  }

  function clear() {
    revision.current++;
    canvas.current?.getContext('2d')?.clearRect(0, 0, 640, 220);
    moved.current = false;
    onChange(null);
  }

  function end(event: PointerEvent<HTMLCanvasElement>) {
    if (pointer.current !== event.pointerId) return;
    pointer.current = null;
    if (!moved.current) return;
    const sequence = ++revision.current;
    canvas.current?.toBlob((blob) => {
      if (blob && sequence === revision.current) onChange(new File([blob], 'recipient-signature.png', { type: 'image/png' }));
    });
  }

  return <div className={styles.signature}>
    <strong>{t('recipientTitle')} <bdi>{name}</bdi></strong>
    <p>{t('receiptStart')} <bdi>{name}</bdi> {t('receiptEnd')}</p>
    <canvas ref={canvas} width={640} height={220} aria-label={t('signature')}
      onPointerDown={(event) => {
        if (disabled || pointer.current !== null || event.button !== 0) return;
        pointer.current = event.pointerId;
        event.currentTarget.setPointerCapture(event.pointerId);
        line(event, true);
      }}
      onPointerMove={(event) => { if (pointer.current === event.pointerId) { moved.current = true; line(event, false); } }}
      onPointerCancel={end} onPointerUp={end} />
    <button type="button" className={styles.quiet} onClick={clear} disabled={disabled}>{t('clearSignature')}</button>
  </div>;
}
