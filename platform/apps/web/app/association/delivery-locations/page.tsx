'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AppShell } from '../../components/AppShell';
import { LoadingState } from '../../components/States';
import { ApiClientError, apiFetch, apiUpload, downloadXlsxTemplate } from '../../lib/api';
import { useRoleGuard } from '../../lib/use-role-guard';
import styles from './locations.module.css';

const endpoint = '/beneficiaries/delivery-locations';
type Person = { id: string; publicCode: string; name: string; phone: string; city: string; latitude: string | null; longitude: string | null; locationUpdatedAt: string | null };
type Point = { lat: number; lng: number };
type RowLabel = { row: number; code?: string; name?: string };
type ReadyRow = RowLabel & { id: string; name: string; version: string | null; saveError?: string } & Point;
type PreviewRow = ReadyRow | (RowLabel & { status?: 'already_saved' | 'invalid' | 'empty' | 'saved'; error: string });
type LocationView = 'all' | 'missing' | 'saved';
const hasLocation = (person: Person) => person.latitude !== null && person.longitude !== null;
const mapUrl = (lat: number | string, lng: number | string) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lng}`)}`;

function newLocationOpId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

const errorMessage = (error: unknown, fallback = 'تعذّر إكمال الطلب. أعيدوا المحاولة.') => {
  if (error instanceof ApiClientError) {
    if (error.code === 'NETWORK_ERROR') return 'تعذّر الاتصال. تحقّقوا من الإنترنت وأعيدوا المحاولة.';
    if (error.code === 'LOCATION_CHANGED') return 'تغيّر الموقع بعد فتح المعاينة. حدّثوا القائمة وافتحوا بطاقة المستفيد مجددًا أو أعيدوا رفع الملف.';
    if (error.code === 'AUTH_VALIDATION_FAILED') return 'تعذّر قبول بيانات الطلب. حدّثوا الصفحة وأعيدوا المحاولة.';
    if (error.code === 'HTTP_413') return 'حجم الملف يتجاوز الحد المسموح. ارفعوا نسخة أصغر من قالب Excel.';
    if (error.code === 'HTTP_429') return 'طلبات كثيرة خلال وقت قصير. انتظروا قليلًا ثم أعيدوا المحاولة.';
    if (error.code === 'UNKNOWN_ERROR' || error.code === 'INTERNAL_ERROR') return fallback;
    return /\p{Script=Arabic}/u.test(error.message) ? error.message : fallback;
  }
  return fallback;
};

export default function DeliveryLocationsPage() {
  const { user, loading } = useRoleGuard(['ASSOCIATION']);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [search, setSearch] = useState('');
  const [view, setView] = useState<LocationView>('all');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [selected, setSelected] = useState<Person | null>(null);
  const [link, setLink] = useState('');
  const [point, setPoint] = useState<Point | null>(null);
  const inProgress = useRef(false);
  const operations = useRef(new Map<string, string>());

  useEffect(() => {
    if (!user) return;
    const controller = new AbortController();
    apiFetch<Person[]>(endpoint, { signal: controller.signal, cache: 'no-store' })
      .then(setPeople)
      .catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)); });
    return () => controller.abort();
  }, [user]);

  const ready = people?.filter(hasLocation).length ?? 0;
  const results = people?.filter(person => (view === 'all' || hasLocation(person) === (view === 'saved')) &&
    [person.name, person.phone, person.city, person.publicCode].some(value => value.includes(search.trim()))) ?? [];
  const validRows = (preview ?? []).filter((row): row is ReadyRow => 'id' in row);

  async function run(action: () => Promise<void>) {
    if (inProgress.current) return;
    inProgress.current = true;
    setWorking(true);
    setNotice('');
    setError('');
    try { await action(); }
    catch (error) { setError(errorMessage(error)); }
    finally { inProgress.current = false; setWorking(false); }
  }

  async function save(id: string, version: string | null, point: Point, source: 'MAP' | 'IMPORT') {
    const key = JSON.stringify([id, version, point.lat, point.lng, source]);
    const opId = operations.current.get(key) ?? newLocationOpId();
    operations.current.set(key, opId);
    const response = await apiFetch<{ ok: true }>(`${endpoint}/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ version, lat: point.lat, lng: point.lng, source, opId }),
    });
    if (!response?.ok) throw new ApiClientError('LOCATION_SAVE_UNCONFIRMED', 'لم يصل تأكيد الحفظ من المنصة. أعيدوا المحاولة.');
    operations.current.delete(key);
    setPeople(current => current?.map(person => person.id === id
      ? { ...person, latitude: String(point.lat), longitude: String(point.lng) }
      : person) ?? null);
  }

  async function refreshList(afterSave = false) {
    try { setPeople(await apiFetch<Person[]>(endpoint, { cache: 'no-store' })); }
    catch (caught) {
      setError((afterSave ? 'تم الحفظ، وتعذّر تحديث قائمة المستفيدين. ' : '') +
        errorMessage(caught, 'تعذّر تحميل قائمة المستفيدين. اضغطوا «تحديث القائمة» للمحاولة مجددًا.'));
    }
  }

  function select(person: Person | null) {
    setSelected(person);
    setLink('');
    setPoint(null);
  }

  async function saveSelected(next: boolean) {
    if (!selected || !point) return;
    const nextPerson = people?.find(person => person.id !== selected.id && !hasLocation(person)) ?? null;
    await run(async () => {
      await save(selected.id, selected.locationUpdatedAt, point, 'MAP');
      select(next ? nextPerson : null);
      setNotice('تم حفظ موقع التسليم');
      setView('all');
      await refreshList(true);
    });
  }

  async function upload(file: File) {
    await run(async () => {
      setPreview(null);
      if (!/\.xlsx$/i.test(file.name)) throw new ApiClientError('LOCATION_FILE_INVALID', 'اختاروا ملف قالب مواقع التسليم بصيغة .xlsx.');
      if (file.size > 1024 * 1024) throw new ApiClientError('LOCATION_FILE_SIZE', 'حجم الملف يتجاوز 1 ميجابايت. ارفعوا نسخة أصغر بصيغة .xlsx.');
      const form = new FormData();
      form.set('file', file);
      try {
        const rows = await apiUpload<PreviewRow[]>(`${endpoint}/preview-xlsx`, form);
        if (!Array.isArray(rows)) throw new Error();
        setPreview(rows);
      } catch (caught) {
        throw new ApiClientError('LOCATION_PREVIEW_FAILED', errorMessage(caught, 'تعذّرت معاينة الملف. تأكّدوا من الاتصال ومن استخدام قالب مواقع التسليم، ثم أعيدوا رفعه.'));
      }
    });
  }

  async function saveRows() {
    await run(async () => {
      const outcomes = new Map<number, PreviewRow>();
      let saved = 0;
      for (let offset = 0; offset < validRows.length; offset += 4) {
        const batch = validRows.slice(offset, offset + 4);
        const outcome = await Promise.allSettled(batch.map(row => save(row.id, row.version, row, 'IMPORT')));
        outcome.forEach((result, index) => {
          const row = batch[index];
          if (result.status === 'fulfilled') {
            saved += 1;
            outcomes.set(row.row, { row: row.row, code: row.code, name: row.name, status: 'saved', error: 'تم حفظ الموقع.' });
          } else {
            outcomes.set(row.row, { ...row, saveError: errorMessage(result.reason, 'لم يصل تأكيد حفظ هذا الصف. أعيدوا المحاولة.') });
          }
        });
      }
      setPreview(current => current?.map(row => outcomes.get(row.row) ?? row) ?? null);
      const failed = validRows.length - saved;
      if (saved) {
        setNotice(`تم حفظ ${saved} موقعًا${failed ? `، وتعذّر تأكيد حفظ ${failed} صف.` : '.'}`);
        setView('all');
      } else setError('تعذّر تأكيد حفظ الصفوف. راجعوا سبب كل صف في نتيجة الرفع.');
      await refreshList(saved > 0);
    });
  }

  if (loading || !user) return <LoadingState label="جارٍ فتح بوابة الجمعية…" />;
  return (
    <AppShell user={user}>
      <div className={styles.page} dir="rtl" aria-busy={working}>
        <header className={styles.header}>
          <div><Link href="/association">لوحة التحكم</Link><h1>مواقع التسليم</h1><p>أضيفوا دبوس مدخل منزل المستفيد ليظهر للمندوب عند الإسناد.</p></div>
          {people && <strong className={styles.count}>{ready} من {people.length} موقعًا محفوظًا</strong>}
        </header>

        <p className={styles.disclaimer}>تسجيل موقع المستفيد إجراء تحضيري لتسهيل عمليات التسليم، ولا يعني اعتماد استحقاقه أو تخصيص جهاز له.</p>

        {notice && <p className={styles.notice} role="status">{notice}</p>}
        {error && <p className={styles.error} role="alert">{error}</p>}
        {error && <button type="button" className={`${styles.secondary} ${styles.refresh}`} disabled={working} onClick={() => void run(() => refreshList())}>تحديث القائمة</button>}
        {!people && !error && <LoadingState label="جارٍ تحميل المواقع…" />}

        {people && <section className={styles.panel} aria-label="قائمة المستفيدين">
          <div className={styles.tools}>
            <label>البحث<input type="search" placeholder="الاسم أو رقم الجوال" value={search} onChange={event => setSearch(event.target.value)} /></label>
            <label>عرض المواقع<select value={view} onChange={event => setView(event.target.value as LocationView)}>
              <option value="all">جميع المواقع</option><option value="missing">الناقصة فقط</option><option value="saved">المحفوظة فقط</option>
            </select></label>
          </div>
          <div className={styles.tools}>
            <button className={styles.secondary} disabled={working || ready === people.length} onClick={() => void run(() => downloadXlsxTemplate(`${endpoint}/template.xlsx`, 'مواقع التسليم.xlsx'))}>تنزيل Excel للناقص</button>
            <label className={styles.file}>رفع Excel ومعاينته<input type="file" aria-label="رفع Excel ومعاينته" accept=".xlsx" disabled={working} onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void upload(file);
            }} /></label>
            {working && <span role="status">جارٍ المعالجة…</span>}
          </div>
          {preview && <section className={styles.preview} aria-label="معاينة Excel">
            <h2>نتيجة رفع Excel</h2>
            <p>{validRows.filter(row => !row.saveError).length} جاهز للحفظ · {preview.filter(row => 'status' in row && (row.status === 'saved' || row.status === 'already_saved')).length} محفوظ · {preview.filter(row => 'error' in row ? row.status !== 'saved' && row.status !== 'already_saved' : !!row.saveError).length} يحتاج مراجعة</p>
            {validRows.some(row => !row.saveError) && <p>اضغطوا «حفظ المواقع السليمة» لتسجيل المواقع الجاهزة في المنصة.</p>}
            {!preview.length && <p>لم نجد روابط في الملف. عبّئوا عمود رابط خرائط Google ثم أعيدوا الرفع.</p>}
            <div className={styles.previewRows}>
              {preview.map(row => <div className={styles.previewResult} key={row.row} data-result={'error' in row ? row.status === 'saved' || row.status === 'already_saved' ? 'saved' : 'issue' : row.saveError ? 'issue' : 'ready'}>
                <strong>الصف {row.row}{row.name ? ` · ${row.name}` : row.code ? <> · <bdi>{row.code}</bdi></> : ''}</strong>
                {'error' in row ? <span>{row.error}</span> : <>
                  {row.saveError && <span>{row.saveError}</span>}
                  <a href={mapUrl(row.lat, row.lng)} target="_blank" rel="noreferrer">فتح الدبوس</a>
                </>}
              </div>)}
            </div>
            {!!validRows.length && <button className={styles.primary} disabled={working} onClick={() => void saveRows()}>{validRows.some(row => row.saveError) ? 'إعادة محاولة الحفظ' : 'حفظ المواقع السليمة'}</button>}
            <button className={styles.secondary} disabled={working} onClick={() => setPreview(null)}>إغلاق المعاينة</button>
          </section>}

          {selected && <form className={styles.preview} onSubmit={event => {
            event.preventDefault();
            void run(async () => setPoint(await apiFetch<Point>(`${endpoint}/preview`, { method: 'POST', body: JSON.stringify({ link: link.trim() }) })));
          }}>
            <h2>{hasLocation(selected) ? 'تعديل' : 'إضافة'} موقع {selected.name}</h2>
            <label>رابط خرائط Google<input dir="ltr" value={link} required maxLength={2048} placeholder="https://maps.app.goo.gl/…" onChange={event => { setLink(event.target.value); setPoint(null); }} /></label>
            <div className={styles.tools}>
              <button className={styles.secondary} disabled={working || !link.trim()}>معاينة الدبوس</button>
              {point && <><a href={mapUrl(point.lat, point.lng)} target="_blank" rel="noreferrer">فتح الموقع للتحقق</a><button type="button" className={styles.primary} disabled={working} onClick={() => void saveSelected(false)}>تأكيد الموقع وحفظه</button><button type="button" className={styles.secondary} disabled={working} onClick={() => void saveSelected(true)}>حفظ والتالي</button></>}
              <button type="button" className={styles.secondary} disabled={working} onClick={() => select(null)}>إلغاء</button>
            </div>
          </form>}

          <ul className={styles.list}>
            {results.map(person => <li key={person.id}>
              <div><strong>{person.name}</strong><div className={styles.meta}>{person.city} · <bdi>{person.phone}</bdi> · <span className={hasLocation(person) ? styles.isSaved : undefined}>{hasLocation(person) ? 'موقع محفوظ' : 'الموقع ناقص'}</span></div></div>
              <div className={styles.tools}>
                {hasLocation(person) && <a href={mapUrl(person.latitude!, person.longitude!)} target="_blank" rel="noreferrer">فتح الموقع</a>}
                <button className={styles.secondary} disabled={working} onClick={() => select(person)}>{hasLocation(person) ? 'تعديل الموقع' : 'إضافة الموقع'}</button>
              </div>
            </li>)}
          </ul>
          {!results.length && <p>{people.length ? 'لا توجد نتائج لهذا العرض.' : 'لا توجد أسر مسجلة ضمن قائمة استكمال المواقع لجمعيتكم.'}</p>}
        </section>}
      </div>
    </AppShell>
  );
}
