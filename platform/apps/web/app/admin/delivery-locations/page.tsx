'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { RefreshCw } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { LoadingState } from '../../components/States';
import { canAdmin } from '../../lib/admin-access';
import { ApiClientError, apiFetch } from '../../lib/api';
import { useRoleGuard } from '../../lib/use-role-guard';
import styles from './tracking.module.css';

type Progress = { total: number; saved: number; lastSavedAt: number | null };
type Association = { id: string; name: string; allocated: Progress; targeted: Progress; report: string | null };
type Snapshot = { associations: Association[]; canReadReports: boolean; updatedAt: string };
type Mode = 'allocated' | 'targeted';
type Filter = 'all' | 'pending' | 'none' | 'blocked' | 'done';

const number = new Intl.NumberFormat('ar-SA');
const percent = new Intl.NumberFormat('ar-SA', { style: 'percent' });
const date = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Riyadh' });
const filters: { value: Filter; label: string }[] = [
  { value: 'all', label: 'الكل' },
  { value: 'pending', label: 'تحتاج متابعة' },
  { value: 'none', label: 'لم تبدأ' },
  { value: 'blocked', label: 'لديها بلاغ' },
  { value: 'done', label: 'مكتملة' },
];
const labels = { none: 'لم تبدأ', partial: 'جارٍ الاستكمال', done: 'مكتملة', empty: 'لا توجد أسر' };
const pageSize = 8;
const path = '/dashboard/admin/delivery-locations';
const ratio = ({ total, saved }: Progress) => total ? percent.format(saved / total) : '—';
const detailsUrl = (id: string) => `/admin/associations?profile=${encodeURIComponent(id)}`;

export default function AdminDeliveryLocationTracking() {
  const { user, loading } = useRoleGuard(['ADMIN']);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const [mode, setMode] = useState<Mode>('allocated');
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<Association | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!user) return;
    const controller = new AbortController();
    setBusy(true);
    setError('');
    apiFetch<Snapshot>(path, { cache: 'no-store', signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setSnapshot(result); })
      .catch(reason => {
        if (!controller.signal.aborted) setError(reason instanceof ApiClientError && /\p{Script=Arabic}/u.test(reason.message)
          ? reason.message : 'تعذّر تحديث متابعة المواقع. أعيدوا المحاولة.');
      })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [user, refresh]);

  useEffect(() => {
    if (selected) dialog.current?.showModal();
  }, [selected]);

  if (loading || !user) return <LoadingState />;

  const associations = snapshot?.associations ?? [];
  const canOpenProfile = canAdmin(user, 'associations.read');
  const modeLabel = mode === 'allocated' ? 'الأسر المخصّصة' : 'الأسر المستهدفة';
  const rows = associations.map(association => {
    const progress = association[mode];
    const left = progress.total - progress.saved;
    const status = !progress.total ? 'empty' : !left ? 'done' : progress.saved ? 'partial' : 'none';
    return { association, progress, left, status } as const;
  });
  const total = rows.reduce((sum, row) => sum + row.progress.total, 0);
  const saved = rows.reduce((sum, row) => sum + row.progress.saved, 0);
  const done = rows.filter(row => row.status === 'done').length;
  const matching = rows.filter(row => row.association.name.includes(search.trim()) &&
    (filter === 'all' || (filter === 'pending' ? row.left > 0 :
      filter === 'blocked' ? !!row.association.report : row.status === filter)))
    .sort((a, b) => b.left - a.left || a.association.name.localeCompare(b.association.name, 'ar'));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(matching.length / pageSize) - 1));
  const start = currentPage * pageSize;
  const visible = matching.slice(start, start + pageSize);
  const selectedProgress = selected?.[mode];

  return <AppShell user={user}>
    <div className={styles.page} dir="rtl">
      <section className={styles.hero} aria-labelledby="location-tracking-title">
        <div><h1 id="location-tracking-title">متابعة مواقع التسليم</h1>
          <p>{mode === 'allocated' ? 'متابعة مواقع منازل الأسر التي خُصصت لها أجهزة' : 'متابعة رفع المواقع لجميع الأسر المستهدفة في الجمعيات المشاركة'}</p>
        </div>
        <div className={styles.overall}>
          <div><span>اكتمال المواقع</span><strong>{total ? percent.format(saved / total) : '—'}</strong></div>
          <progress max={total || 1} value={saved} aria-label="نسبة اكتمال المواقع" />
        </div>
      </section>
      <div className={styles.toolbar}>
        <label className={styles.basis}>عرض المتابعة حسب
          <select value={mode} onChange={event => { setMode(event.target.value as Mode); setFilter('all'); setPage(0); }}>
            <option value="allocated">الأسر المخصّصة</option>
            <option value="targeted">جميع الأسر المستهدفة بالرفع</option>
          </select>
        </label>
        <button type="button" className={styles.control} disabled={busy} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={16} aria-hidden /> تحديث البيانات</button>
        {snapshot && <small>آخر تحديث {date.format(new Date(snapshot.updatedAt))}</small>}
      </div>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {busy && <LoadingState label="جارٍ تحميل بيانات مواقع التسليم…" />}
      {snapshot && <>
        {mode === 'allocated' && total === 0 && associations.length > 0 && <p className={styles.hint}>لا توجد تخصيصات أجهزة نشطة ضمن النطاق المعروض. اختر «جميع الأسر المستهدفة بالرفع» لمتابعة التقدّم في جمع المواقع.</p>}
        <section aria-label="ملخص المتابعة" className={styles.metrics}>
          <div><span>{modeLabel}</span><strong>{number.format(total)}</strong></div>
          <div><span>المواقع المحفوظة</span><strong>{number.format(saved)}</strong></div>
          <div className={styles.due}><span>المواقع المتبقية</span><strong>{number.format(total - saved)}</strong></div>
          <div><span>الجمعيات المكتملة</span><strong>{number.format(done)} من {number.format(associations.length)}</strong></div>
        </section>

        <section className={styles.panel} aria-labelledby="association-tracking-title">
          <header className={styles.panelHead}>
            <div><h2 id="association-tracking-title">متابعة الجمعيات</h2><p>مرتبة حسب عدد المواقع المتبقية</p></div>
            <input type="search" aria-label="البحث باسم الجمعية" placeholder="ابحث باسم الجمعية" value={search} onChange={event => { setSearch(event.target.value); setPage(0); }} />
          </header>
          <div className={styles.filters} aria-label="تصفية حسب الحالة">
            {filters.filter(item => item.value !== 'blocked' || snapshot.canReadReports).map(item =>
              <button type="button" key={item.value} aria-pressed={filter === item.value} className={styles.control}
                onClick={() => { setFilter(item.value); setPage(0); }}>{item.label}</button>)}
          </div>
          <table className={styles.table}>
            <thead><tr><th scope="col">الجمعية</th><th scope="col">{modeLabel}</th><th scope="col">المحفوظة</th><th scope="col">المتبقية</th><th scope="col">الاكتمال</th><th scope="col">الحالة</th><th scope="col">التفاصيل</th></tr></thead>
            <tbody>
              {visible.map(({ association, progress, left, status }) => <tr key={association.id}>
                <td className={styles.association} data-title="الجمعية">{canOpenProfile ? <Link href={detailsUrl(association.id)}>{association.name}</Link> : association.name}</td>
                <td data-title={modeLabel}>{number.format(progress.total)}</td>
                <td data-title="المحفوظة">{number.format(progress.saved)}</td>
                <td data-title="المتبقية"><strong className={styles.remaining}>{number.format(left)}</strong></td>
                <td data-title="الاكتمال"><div className={styles.rowProgress}>
                  {progress.total > 0 && <progress max={progress.total} value={progress.saved} aria-label={`اكتمال مواقع ${association.name}`} />}<bdi>{ratio(progress)}</bdi>
                </div></td>
                <td data-title="الحالة"><span className={styles.badge} data-status={association.report && status !== 'done' ? 'blocked' : status}>
                  {association.report && status !== 'done' ? 'لديها بلاغ' : labels[status]}
                </span></td>
                <td data-title="التفاصيل"><button className={styles.control} type="button" aria-label={`عرض تفاصيل ${association.name}`} onClick={() => setSelected(association)}>عرض</button></td>
              </tr>)}
              {!visible.length && <tr><td className={styles.empty} colSpan={7}>{associations.length ? 'لا توجد جمعيات مطابقة للبحث.' : 'لا توجد جمعيات مشاركة في النطاق المتاح لحسابك.'}</td></tr>}
            </tbody>
          </table>
          <footer className={styles.footer}>
            <span aria-live="polite">{matching.length ? `عرض ${number.format(start + 1)}–${number.format(start + visible.length)} من ${number.format(matching.length)} جمعية` : '٠ جمعيات'}</span>
            <div><button type="button" className={styles.control} disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>السابق</button>
              <button type="button" className={styles.control} disabled={start + pageSize >= matching.length} onClick={() => setPage(currentPage + 1)}>التالي</button></div>
          </footer>
        </section>
      </>}

      <dialog className={styles.dialog} ref={dialog} onClose={() => setSelected(null)} aria-labelledby="tracking-details-title">
        {selected && selectedProgress && <>
          <header><h2 id="tracking-details-title">{canOpenProfile ? <Link href={detailsUrl(selected.id)}>{selected.name}</Link> : selected.name}</h2>
            <form method="dialog"><button type="submit" className={styles.control}>إغلاق</button></form>
          </header>
          <dl><div><dt>{modeLabel}</dt><dd>{number.format(selectedProgress.total)}</dd></div><div><dt>المحفوظة</dt><dd>{number.format(selectedProgress.saved)}</dd></div><div><dt>المتبقية</dt><dd>{number.format(selectedProgress.total - selectedProgress.saved)}</dd></div></dl>
          {selectedProgress.lastSavedAt && <p className={styles.lastSaved}>آخر حفظ موقع {date.format(selectedProgress.lastSavedAt)}</p>}
          {selected.report && <p className={styles.hint}><strong>أحدث بلاغ مفتوح</strong><br />{selected.report}</p>}
        </>}
      </dialog>
    </div>
  </AppShell>;
}
