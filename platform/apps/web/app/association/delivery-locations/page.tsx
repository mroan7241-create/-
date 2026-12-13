'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AppShell } from '../../components/AppShell';
import { LoadingState } from '../../components/States';
import { apiFetch, apiUpload, downloadXlsxTemplate, newOpId } from '../../lib/api';
import { useRoleGuard } from '../../lib/use-role-guard';
import styles from './locations.module.css';

const endpoint = '/beneficiaries/delivery-locations';
type Person = { id: string; publicCode: string; name: string; phone: string; city: string; latitude: string | null; longitude: string | null; locationUpdatedAt: string | null };
type Point = { lat: number; lng: number };
type ReadyRow = { row: number; id: string; name: string; version: string | null } & Point;
type PreviewRow = ReadyRow | { row: number; error: string };
const hasLocation = (person: Person) => person.latitude !== null && person.longitude !== null;
const mapUrl = (lat: number | string, lng: number | string) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lng}`)}`;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'تعذّر إكمال الطلب';

export default function DeliveryLocationsPage() {
  const { user, loading } = useRoleGuard(['ASSOCIATION']);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [search, setSearch] = useState('');
  const [missingOnly, setMissingOnly] = useState(true);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [selected, setSelected] = useState<Person | null>(null);
  const [link, setLink] = useState('');
  const [point, setPoint] = useState<Point | null>(null);

  useEffect(() => {
    if (!user) return;
    const controller = new AbortController();
    apiFetch<Person[]>(endpoint, { signal: controller.signal })
      .then(setPeople)
      .catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)); });
    return () => controller.abort();
  }, [user]);

  const ready = people?.filter(hasLocation).length ?? 0;
  const results = people?.filter(person => (!missingOnly || !hasLocation(person)) &&
    [person.name, person.phone, person.city, person.publicCode].some(value => value.includes(search.trim()))) ?? [];
  const validRows = (preview ?? []).filter((row): row is ReadyRow => 'id' in row);

  async function run(action: () => Promise<void>) {
    setWorking(true);
    setNotice('');
    setError('');
    try { await action(); }
    catch (error) { setError(errorMessage(error)); }
    finally { setWorking(false); }
  }

  async function save(id: string, version: string | null, point: Point, source: 'MAP' | 'IMPORT') {
    await apiFetch(`${endpoint}/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ version, lat: point.lat, lng: point.lng, source, opId: newOpId() }),
    });
  }

  function select(person: Person | null) {
    setSelected(person);
    setLink('');
    setPoint(null);
  }

  async function saveSelected(next: boolean) {
    if (!selected || !point) return;
    const nextPerson = results.find(person => person.id !== selected.id && !hasLocation(person)) ?? null;
    await run(async () => {
      await save(selected.id, selected.locationUpdatedAt, point, 'MAP');
      select(next ? nextPerson : null);
      setNotice('تم حفظ موقع التسليم');
      setPeople(await apiFetch<Person[]>(endpoint));
    });
  }

  async function upload(file: File) {
    setPreview(null);
    await run(async () => {
      const form = new FormData();
      form.set('file', file);
      setPreview(await apiUpload<PreviewRow[]>(`${endpoint}/preview-xlsx`, form));
    });
  }

  async function saveRows() {
    await run(async () => {
      const problems = (preview ?? []).filter(row => 'error' in row);
      let saved = 0;
      for (let offset = 0; offset < validRows.length; offset += 4) {
        const batch = validRows.slice(offset, offset + 4);
        const outcome = await Promise.allSettled(batch.map(row => save(row.id, row.version, row, 'IMPORT')));
        outcome.forEach((result, index) => {
          if (result.status === 'fulfilled') saved += 1;
          else problems.push({ row: batch[index].row, error: errorMessage(result.reason) });
        });
      }
      setPreview(problems.length ? problems : null);
      setNotice(`تم حفظ ${saved} موقعًا`);
      setPeople(await apiFetch<Person[]>(endpoint));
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
        {!people && !error && <LoadingState label="جارٍ تحميل المواقع…" />}

        {people && <section className={styles.panel} aria-label="قائمة المستفيدين">
          <div className={styles.tools}>
            <label>البحث<input type="search" placeholder="الاسم أو رقم الجوال" value={search} onChange={event => setSearch(event.target.value)} /></label>
            <label className={styles.check}><input type="checkbox" checked={missingOnly} onChange={event => setMissingOnly(event.target.checked)} />المواقع الناقصة فقط</label>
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
            <h2>معاينة Excel</h2>
            <p>{validRows.length} جاهز للحفظ · {preview.length - validRows.length} يحتاج مراجعة</p>
            {!preview.length && <p>لم نجد روابط في الملف. عبّئوا عمود رابط خرائط Google ثم أعيدوا الرفع.</p>}
            <div className={styles.previewRows}>
              {preview.map(row => <p key={row.row}>الصف {row.row} · {'error' in row ? row.error : <>{row.name} · <a href={mapUrl(row.lat, row.lng)} target="_blank" rel="noreferrer">فتح الدبوس</a></>}</p>)}
            </div>
            {!!validRows.length && <button className={styles.primary} disabled={working} onClick={() => void saveRows()}>حفظ المواقع السليمة</button>}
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
              <div><strong>{person.name}</strong><div className={styles.meta}>{person.city} · <bdi>{person.phone}</bdi></div></div>
              <div className={styles.tools}>
                {hasLocation(person) && <a href={mapUrl(person.latitude!, person.longitude!)} target="_blank" rel="noreferrer">فتح الموقع</a>}
                <button className={styles.secondary} disabled={working} onClick={() => select(person)}>{hasLocation(person) ? 'تعديل الموقع' : 'إضافة الموقع'}</button>
              </div>
            </li>)}
          </ul>
          {!results.length && <p>{people.length ? 'لا توجد نتائج لهذا العرض.' : 'ستظهر الأسر هنا عند تسجيل تخصيص أجهزة للتسليم لجمعيتكم.'}</p>}
        </section>}
      </div>
    </AppShell>
  );
}
