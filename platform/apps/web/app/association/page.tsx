'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { apiFetch, type AuditLogEntry } from '../lib/api';
import { useRoleGuard } from '../lib/use-role-guard';
import { AppShell } from '../components/AppShell';
import { LoadingState, ErrorState } from '../components/States';
import { actionLabel } from '../lib/action-labels';
import type { InformationRequest } from '../lib/beneficiary-workspace';
import { AssociationActionCard } from './action-card';
import { associationNextAction, associationProjectStage, hasCompletedBeneficiaryUpload, type AssociationCounts } from './next-action';

/**
 * لوحة تحكم ASSOCIATION — منقولة حرفيًا (البنية/التسلسل البصري) من
 * platform/docs/design/association-r2-2026-08-16.html: هوية مختلفة عمدًا عن
 * admin — مؤشرات الأداء أولًا، ثم تنبيهات الانتباه المبنية على الحالة
 * الفعلية، ثم آخر العمليات.
 * كل استعلام هنا حقيقي ومُصفّى خادميًا لجمعية المستخدم الحالي فقط. فئة "طلبات
 * تصحيح إثبات" من المرجع أُسقطت عمدًا: لا حالة/حقل حقيقي قابل للاستعلام
 * لهذا العدد حاليًا في المخطط، ولا يجوز اختراع صفر دائم يُقرأ كقيمة محسوبة.
 */
export default function AssociationDashboardPage() {
  const { user, loading: guardLoading } = useRoleGuard(['ASSOCIATION']);
  const todayLabel = new Date().toLocaleDateString('ar-SA-u-ca-gregory', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const [counts, setCounts] = useState<AssociationCounts | null>(null);
  const [stage, setStage] = useState<string | null>(null);
  const [locationAction, setLocationAction] = useState<{ pending: number } | null>(null);
  const [associationName, setAssociationName] = useState<string | null>(null);
  const [covenantCompleted, setCovenantCompleted] = useState(false);
  const [informationStatus, setInformationStatus] = useState<'clear' | 'pending'>();
  const [error, setError] = useState<string | null>(null);
  const [latestOps, setLatestOps] = useState<AuditLogEntry[] | null>(null);

  useEffect(() => {
    if (!user) return;
    const controller = new AbortController();
    const { signal } = controller;
    setInformationStatus(undefined);
    (async () => {
      try {
        const result = await apiFetch<{ counts: AssociationCounts; recentOperations: AuditLogEntry[]; participationStatus: string | null; associationName: string | null; covenantCompleted: boolean; deliveryLocationsRequired?: boolean; deliveryLocationsPending?: number }>('/dashboard/association', { signal });
        if (signal.aborted) return;
        setCounts(result.counts);
        setLatestOps(result.recentOperations);
        setStage(result.participationStatus);
        setAssociationName(result.associationName);
        setLocationAction(result.deliveryLocationsRequired ? { pending: result.deliveryLocationsPending ?? 0 } : null);
        setCovenantCompleted(result.covenantCompleted === true);
        if (associationProjectStage(result.participationStatus, result.covenantCompleted) && hasCompletedBeneficiaryUpload(result.counts)) {
          // Keep the existing action if the inbox cannot confirm there is no open request.
          void apiFetch<InformationRequest[]>('/beneficiary-workspace/information', { signal })
            .then((requests) => {
              if (!signal.aborted) setInformationStatus(requests.some((request) => request.status === 'OPEN') ? 'pending' : 'clear');
            })
            .catch(() => {});
        }
      } catch {
        if (!signal.aborted) setError('تعذّر تحميل بيانات لوحة التحكم.');
      }
    })();
    return () => controller.abort();
  }, [user]);

  if (guardLoading || !user) return <LoadingState label="جارٍ فتح بوابة الجمعية…" />;
  const nextAction = counts ? associationNextAction(counts, stage, associationName, covenantCompleted, informationStatus) : null;
  const cardAction = nextAction && locationAction ? {
    ...nextAction,
    kind: 'task' as const,
    title: 'استكمال مواقع التسليم',
    owner: associationName ?? 'جمعيتكم',
    detail: locationAction.pending > 0
      ? `عدد المواقع المتبقية: ${locationAction.pending}. أضيفوا روابط خرائط Google فرديًا أو برفع ملف Excel.`
      : 'راجعوا مواقع المستفيدين أو صحّحوها من صفحة مواقع التسليم.',
    label: 'فتح مواقع التسليم',
    href: '/association/delivery-locations',
  } : nextAction;
  const projectStage = locationAction ? null : associationProjectStage(stage, covenantCompleted);

  const queues = counts
    ? [
        { key: 'approval', n: counts.deliveriesPendingApproval, severity: 'حرج', t: 'تسليمات بانتظار الاعتماد', d: 'إثبات وصل، بانتظار مراجعتكم', href: '/association/deliveries?status=PENDING_DELIVERY_APPROVAL' },
        { key: 'return', n: counts.deliveriesPendingReturnApproval, severity: 'حرج', t: 'إعادة بانتظار الاستلام الفعلي', d: 'جهاز عائد من مندوب', href: '/association/deliveries?status=PENDING_RETURN_APPROVAL' },
        { key: 'receipt', n: counts.receiptsAwaitingConfirmation, severity: 'متوسط', t: 'محضر استلام يحتاج تأكيدكم', d: 'وصل من إدارة الزاد', href: '/association/receipts?status=AWAITING_ASSOCIATION_CONFIRMATION' },
        { key: 'ben', n: counts.beneficiariesPendingReview, severity: 'للمتابعة', t: 'مستفيدون بانتظار إدارة الزاد', d: 'لا يلزم إعادة رفعهم', href: '/association/beneficiaries?reviewStatus=UNDER_REVIEW' },
        { key: 'deferred', n: counts.deliveriesDeferred, severity: 'منخفض', t: 'تسليمات مؤجَّلة', d: 'بانتظار إعادة الجدولة', href: '/association/deliveries?status=DEFERRED' },
      ].filter((queue) => queue.n > 0)
    : [];

  return (
    <AppShell user={user}>
      <header className="zad-hero2">
        <div className="zad-hero2-decor" aria-hidden="true">
          <span className="zad-hero2-ring-a" />
          <span className="zad-hero2-ring-b" />
        </div>
        <div className="zad-hero2-text">
          <h1>مرحبًا، {user.name}</h1>
          <div className="zad-hero2-fresh">نظرة عامة على عمليات جمعيتكم</div>
        </div>
        <span className="zad-hero2-chip">{todayLabel}</span>
      </header>

      {error && <ErrorState message={error} />}
      {!counts && !error && <LoadingState />}
      {counts && (
        <>
          {cardAction && <AssociationActionCard action={cardAction} projectStage={projectStage} />}
          <div className="zad-section-head2">
            <div className="zad-framed-title2"><div className="zad-rule2" /><h2>المؤشرات الرئيسية</h2></div>
          </div>
          <div className="zad-summary-strip2">
            <Link className="zad-sum-card2" href="/association/beneficiaries"><div className="zad-sv2b">{counts.beneficiariesTotal}</div><div className="zad-sl2b">إجمالي المستفيدين</div></Link>
            <Link className="zad-sum-card2" href="/association/inventory?status=ALLOCATED"><div className="zad-sv2b">{counts.devicesAllocated}</div><div className="zad-sl2b">أجهزة مخصَّصة حاليًا</div></Link>
            <Link className="zad-sum-card2" href="/association/delegates"><div className="zad-sv2b">{counts.delegates}</div><div className="zad-sl2b">مناديبنا</div></Link>
            <Link className="zad-sum-card2" href="/association/deliveries"><div className="zad-sv2b">{counts.devicesWithDelegate}</div><div className="zad-sl2b">أجهزة مع مناديب</div></Link>
            <Link className="zad-sum-card2" href="/association/inventory?status=DELIVERED"><div className="zad-sv2b">{counts.devicesDelivered}</div><div className="zad-sl2b">أجهزة مُسلَّمة</div></Link>
          </div>

          <div className="zad-action-hero2">
            <h2>حالات المتابعة</h2>
            <div className="zad-ah-sub2">تظهر هنا الحالات الفعلية التي تحتاج متابعة، مرتبة بحسب مستوى الخطورة.</div>
            <div className="zad-queue-grid2">
              {queues.map((q) => (
                <a key={q.key} href={q.href} className={`zad-queue-card2${q.n === 0 ? ' zad-is-empty2' : ''}`}>
                  <span className="zad-qn2">{q.n}</span>
                  <span>
                    <span className="zad-section-meta2" style={{ display: 'block' }}>الخطورة: {q.severity}</span>
                    <span className="zad-qt2" style={{ display: 'block' }}>{q.t}</span>
                    <span className="zad-qd2" style={{ display: 'block' }}>{q.d}</span>
                  </span>
                </a>
              ))}
              {queues.length === 0 && <p>لا توجد حالات تشغيلية إضافية.</p>}
            </div>
          </div>

          <div className="zad-section-head2">
            <div className="zad-framed-title2"><div className="zad-rule2" /><h2>آخر العمليات</h2></div>
          </div>
          {!latestOps || latestOps.length === 0 ? (
            <p style={{ fontSize: 14, opacity: 0.7 }}>لا توجد عمليات مسجَّلة بعد.</p>
          ) : (
            <div className="zad-rlist2">
              {latestOps.map((op) => (
                <div className="zad-rcard2" key={op.id} style={{ cursor: 'default' }}>
                  <div className="zad-rcard2-top">
                    <span className="zad-rcard2-name">{actionLabel(op.action)}</span>
                    <span className="zad-section-meta2">{new Date(op.createdAt).toLocaleString('ar-SA')}</span>
                  </div>
                  <div className="zad-rcard2-line">{op.actorAccount ? op.actorAccount.name : 'النظام'}</div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </AppShell>
  );
}
