'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiClientError,
  DELIVERY_STATUS_LABELS,
  assignDelegate,
  listDeliveryAssignmentCandidates,
  newOpId,
  type DeliveryAssignmentCandidate,
  listDeliveries,
  retryDelivery,
  type DeliveryMissionSummary,
  type DeliveryStatus,
  type Paginated,
} from '../../lib/api';
import { useRoleGuard } from '../../lib/use-role-guard';
import { canAdmin, canAdminAll } from '../../lib/admin-access';
import { AppShell } from '../../components/AppShell';
import { AssociationSelect } from '../../lib/association-select';
import { DelegateSelect } from '../../lib/delegate-select';
import { initialQueryParam } from '../../lib/query';
import { cardStyle, errorStyle, inputStyle, labelStyle, mutedStyle, primaryButtonStyle, secondaryButtonStyle, statusBadgeStyle, successStyle, tableStyle, tdStyle, thStyle } from '../../lib/ui';

const PAGE_SIZE = 25;
const STATUS_TONE: Record<DeliveryStatus, 'neutral' | 'good' | 'bad'> = {
  NOT_STARTED: 'neutral', PREPARING: 'neutral', PENDING_DELEGATE_ACKNOWLEDGEMENT: 'neutral', OUT_WITH_DELEGATE: 'neutral', DELIVERED: 'good', DELIVERY_FAILED: 'bad', RETURNED: 'bad', PENDING_DELIVERY_APPROVAL: 'neutral', DEFERRED: 'neutral', PENDING_RETURN_APPROVAL: 'neutral', DELIVERY_CLOSED: 'good',
};

/** ADMIN — عمليات التسليم: إسناد مندوب لمستفيد مكتمِل التخصيص + متابعة كل المهام عبر الجمعيات. يوازي assignDelegate/listBeneficiaryDeliveryAttempts القديمتين. */
export default function AdminDeliveriesPage() {
  const { user, loading: guardLoading } = useRoleGuard(['ADMIN']);

  const [data, setData] = useState<Paginated<DeliveryMissionSummary> | null>(null);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<'' | DeliveryStatus>(() => (initialQueryParam('status') as DeliveryStatus) || '');
  const [listError, setListError] = useState('');
  const [notice, setNotice] = useState('');
  const [showAssign, setShowAssign] = useState(false);

  const load = useCallback(async () => {
    setListError('');
    try {
      setData(await listDeliveries({ page, pageSize: PAGE_SIZE, status: status || undefined }));
    } catch (err) {
      setListError(err instanceof ApiClientError ? err.message : 'تعذّر تحميل مهام التسليم.');
    }
  }, [page, status]);

  useEffect(() => {
    if (user) void load();
  }, [user, load]);

  async function doRetry(id: string) {
    try {
      await retryDelivery(id);
      setNotice('تمت إعادة فتح مهمة التسليم.');
      await load();
    } catch (err) {
      setListError(err instanceof ApiClientError ? err.message : 'تعذّرت إعادة المحاولة.');
    }
  }

  if (guardLoading || !user) return null;

  return (
    <AppShell user={user}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <h1 style={{ fontSize: 22 }}>عمليات التسليم</h1>
        {canAdminAll(user, ['deliveries.manage', 'associations.read', 'beneficiaries.read', 'delegates.read']) && <button type="button" style={primaryButtonStyle} onClick={() => setShowAssign(true)}>إسناد مندوب</button>}
      </div>
      {canAdmin(user, 'deliveries.manage') && !canAdminAll(user, ['associations.read', 'beneficiaries.read', 'delegates.read']) && <p style={mutedStyle}>الإسناد يتطلب أيضًا قراءة الجمعيات والمستفيدين والمناديب لاختيار الحسابات المرتبطة.</p>}

      <label style={{ ...labelStyle, maxWidth: 260, marginBottom: 16 }}>
        الحالة
        <select value={status} onChange={(e) => { setPage(1); setStatus(e.target.value as '' | DeliveryStatus); }} style={inputStyle}>
          <option value="">الكل</option>
          {Object.entries(DELIVERY_STATUS_LABELS).map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
      </label>

      {listError && <p role="alert" style={errorStyle}>{listError}</p>}
      {notice && <p style={successStyle}>{notice}</p>}

      <div style={{ ...cardStyle, padding: 0, overflowX: 'auto' }}>
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>المستفيد</th>
              <th style={thStyle}>المندوب</th>
              <th style={thStyle}>الحالة</th>
              <th style={thStyle}>تاريخ الإسناد</th>
              <th style={thStyle} />
            </tr>
          </thead>
          <tbody>
            {data?.items.length === 0 && <tr><td style={{ ...tdStyle, textAlign: 'center' }} colSpan={5}>لا توجد مهام تسليم مطابقة.</td></tr>}
            {data?.items.map((row) => (
              <tr key={row.id}>
                <td style={tdStyle}>{row.beneficiary.name}<br /><span style={mutedStyle}>{row.beneficiary.region}/{row.beneficiary.city}</span></td>
                <td style={tdStyle}>{row.delegate?.name ?? '—'}</td>
                <td style={tdStyle}><span style={statusBadgeStyle(STATUS_TONE[row.status])}>{DELIVERY_STATUS_LABELS[row.status]}</span></td>
                <td style={tdStyle}>{row.assignedAt ? new Date(row.assignedAt).toLocaleDateString('ar-SA') : '—'}</td>
                <td style={tdStyle}>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <Link href={`/admin/deliveries/${row.id}`} style={{ ...secondaryButtonStyle, textDecoration: 'none' }}>التفاصيل</Link>
                    {canAdmin(user, 'deliveries.manage') && row.status === 'DELIVERY_FAILED' && (
                      <button type="button" style={secondaryButtonStyle} onClick={() => doRetry(row.id)}>↻ إعادة المحاولة</button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {data && data.totalPages > 1 && (
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginTop: 16, flexWrap: 'wrap' }}>
          <button type="button" style={secondaryButtonStyle} disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>السابق</button>
          <span style={mutedStyle}>صفحة {data.page} من {data.totalPages} — {data.total} مهمة</span>
          <button type="button" style={secondaryButtonStyle} disabled={page >= data.totalPages} onClick={() => setPage((p) => p + 1)}>التالي</button>
        </div>
      )}

      {canAdminAll(user, ['deliveries.manage', 'associations.read', 'beneficiaries.read', 'delegates.read']) && showAssign && (
        <AssignModal
          fullAccess={user.adminFullAccess === true}
          onClose={() => setShowAssign(false)}
          onDone={(message) => {
            setShowAssign(false);
            setNotice(message);
            void load();
          }}
        />
      )}
    </AppShell>
  );
}

function AssignModal({ fullAccess, onClose, onDone }: { fullAccess: boolean; onClose: () => void; onDone: (message: string) => void }) {
  const [associationId, setAssociationId] = useState('');
  const [delegateId, setDelegateId] = useState('');
  const [selection, setSelection] = useState<Record<string, DeliveryAssignmentCandidate>>({});
  const [exception, setException] = useState<DeliveryAssignmentCandidate>();
  const [exceptionReason, setExceptionReason] = useState('');
  const [data, setData] = useState<Paginated<DeliveryAssignmentCandidate>>();
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const operations = useRef(new Map<string, string>());
  const selected = Object.values(selection);
  const limit = 25;

  useEffect(() => {
    if (!associationId) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try { setData(await listDeliveryAssignmentCandidates(associationId, page, query, controller.signal)); }
      catch (caught) { if (!controller.signal.aborted) setError(caught instanceof ApiClientError ? caught.message : 'تعذّر تحميل المستفيدين الجاهزين.'); }
    }, query ? 220 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [associationId, page, query]);

  function changeAssociation(id: string) {
    setAssociationId(id); setDelegateId(''); setSelection({}); setException(undefined); setExceptionReason(''); setData(undefined); setPage(1); setQuery(''); setError(''); setNotice('');
  }
  function toggle(candidate: DeliveryAssignmentCandidate) {
    setSelection((current) => {
      const copy = { ...current };
      if (copy[candidate.id]) delete copy[candidate.id];
      else if (Object.keys(copy).length < limit) copy[candidate.id] = candidate;
      return copy;
    });
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const reason = exceptionReason.trim();
    const assignments = exception ? [exception] : selected;
    if (submitting.current || !associationId || !delegateId || !assignments.length || (exception && reason.length < 10)) return;
    submitting.current = true;
    setBusy(true); setError(''); setNotice('');
    const failures: string[] = [];
    const succeeded: string[] = [];
    try {
      for (const candidate of assignments) {
        const key = `${delegateId}:${candidate.id}:${exception ? reason : ''}`;
        const opId = operations.current.get(key) ?? newOpId();
        operations.current.set(key, opId);
        try { await assignDelegate(candidate.id, delegateId, opId, exception ? reason : undefined); succeeded.push(candidate.id); }
        catch (caught) { failures.push(`${candidate.name} · ${caught instanceof ApiClientError ? caught.message : 'تعذّر الإسناد'}`); }
      }
      if (!failures.length) { onDone(`تم إسناد ${succeeded.length} مهمة. تنتقل العهدة بعد تأكيد استلام المندوب.`); return; }
      setSelection(Object.fromEntries(selected.filter((row) => !succeeded.includes(row.id)).map((row) => [row.id, row])));
      if (!exception) setNotice(`تم إسناد ${succeeded.length} من ${selected.length}. بقيت الحالات المتعثرة محددة.`);
      setError(failures.join('\n'));
      try { setData(await listDeliveryAssignmentCandidates(associationId, page, query)); } catch { /* status is already available */ }
    } finally { submitting.current = false; setBusy(false); }
  }

  return <div style={{ position: 'fixed', inset: 0, background: 'rgba(42,20,32,0.55)', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: 20, overflowY: 'auto', zIndex: 50 }}>
    <form aria-labelledby="admin-assignment-title" role="dialog" aria-modal="true" onSubmit={submit} style={{ ...cardStyle, maxWidth: 720, width: '100%', margin: '22px 0', display: 'grid', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h2 id="admin-assignment-title" style={{ fontSize: 19 }}>إسناد مهام التسليم</h2>
        <button type="button" style={secondaryButtonStyle} onClick={onClose} disabled={busy}>إغلاق</button>
      </div>
      <fieldset disabled={busy} style={{ display: 'grid', gap: 12, border: 0, minWidth: 0, padding: 0 }}>
        <label style={labelStyle}>الجمعية<AssociationSelect value={associationId} onChange={changeAssociation} /></label>
        {associationId && <>
          <div style={labelStyle}><span>المندوب</span><DelegateSelect key={associationId} value={delegateId} onChange={setDelegateId} associationId={fullAccess ? undefined : associationId} showCode /></div>
          <label style={labelStyle}>المستفيدون المخصصة لهم أجهزة<input style={inputStyle} value={query} placeholder="ابحث بالاسم أو الرقم أو المدينة أو الحي" onChange={(event) => { setQuery(event.target.value); setPage(1); setData(undefined); setError(''); }} /></label>
          <p role="status" style={mutedStyle}>{selected.length} محددة من أصل {data?.total ?? '…'} مطابقة · {selected.reduce((total, row) => total + row.devices, 0)} جهاز</p>
          {data?.items.length === 0 && <p style={mutedStyle}>لا توجد أسر جاهزة تطابق البحث.</p>}
          <div style={{ display: 'grid', gap: 6, maxHeight: 270, overflowY: 'auto' }}>{data?.items.map((row) => <div key={row.id} style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', padding: '7px 9px', border: '1px solid var(--line)', borderRadius: 7 }}>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={!!selection[row.id]} disabled={Boolean(exception) || !row.hasPhone || (!selection[row.id] && selected.length >= limit)} onChange={() => toggle(row)} />
              <span><strong>{row.name}</strong><br /><span style={mutedStyle}>{row.city}{row.district ? ` · ${row.district}` : ''} · {row.devices} جهاز{row.hasLocation ? '' : ' · الموقع ناقص'}{row.hasPhone ? '' : ' · يلزم رقم جوال صحيح'}</span></span>
            </label>
            {fullAccess && !row.hasPhone && <button type="button" style={secondaryButtonStyle} disabled={Boolean(exception) || selected.length > 0} onClick={() => { setException(row); setExceptionReason(''); setError(''); }}>إسناد استثنائي</button>}
          </div>)}</div>
          {(data?.totalPages ?? 0) > 1 && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button type="button" style={secondaryButtonStyle} disabled={page <= 1} onClick={() => { setPage(page - 1); setData(undefined); }}>السابق</button>
            <span style={mutedStyle}>{page} / {data?.totalPages}</span>
            <button type="button" style={secondaryButtonStyle} disabled={page >= (data?.totalPages ?? 1)} onClick={() => { setPage(page + 1); setData(undefined); }}>التالي</button>
          </div>}
        </>}
        {exception && <div style={{ ...cardStyle, display: 'grid', gap: 8 }}>
          <strong>إسناد استثنائي لحالة واحدة · {exception.name}</strong>
          <label style={labelStyle}>سبب الاستثناء وطريقة التنسيق مع الأسرة<textarea style={inputStyle} rows={2} required minLength={10} maxLength={500} value={exceptionReason} onChange={(event) => setExceptionReason(event.target.value)} /></label>
          <button type="button" style={secondaryButtonStyle} onClick={() => { setException(undefined); setExceptionReason(''); setError(''); }}>إلغاء الاستثناء</button>
        </div>}
      </fieldset>
      {notice && <p role="status" style={successStyle}>{notice}</p>}
      {error && <p role="alert" style={{ ...errorStyle, whiteSpace: 'pre-line' }}>{error}</p>}
      <button type="submit" disabled={!associationId || !delegateId || busy || (exception ? exceptionReason.trim().length < 10 : !selected.length)} style={primaryButtonStyle}>{busy ? 'جارٍ الإسناد…' : exception ? 'تأكيد الإسناد الاستثنائي' : `إسناد ${selected.length} مهمة بعد الاختيار`}</button>
    </form>
  </div>;
}
