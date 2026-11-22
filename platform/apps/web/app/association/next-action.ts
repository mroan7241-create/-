export interface AssociationCounts {
  beneficiaryLimit?: number;
  beneficiariesTotal: number; beneficiariesPendingReview: number; beneficiariesApproved: number; beneficiariesRejected: number;
  receiptsAwaitingConfirmation: number; devicesAllocated: number; delegates: number; devicesWithDelegate: number;
  devicesDelivered: number; deliveriesPendingApproval: number; deliveriesPendingReturnApproval: number; deliveriesDeferred: number;
}
type InformationStatus = 'clear' | 'pending';

// Tanafos bid 20858: published 12 Nov, closes at 23:59 on 24 Nov (Riyadh).
export function isSupplierBidOpen(now = Date.now()): boolean {
  return now >= Date.parse('2026-11-12T00:00:00+03:00')
    && now < Date.parse('2026-11-25T00:00:00+03:00');
}

export function hasCompletedBeneficiaryUpload(counts: AssociationCounts): boolean {
  return counts.beneficiariesTotal > 0 && counts.beneficiariesTotal >= (counts.beneficiaryLimit ?? 50);
}

export function associationProjectStage(stage?: string | null, covenantCompleted = false, now?: number) {
  if (covenantCompleted && (stage === 'ACTIVE' || stage === 'EXECUTING') && isSupplierBidOpen(now)) {
    return { title: 'استقبال عروض الموردين', owner: 'جمعية الزاد' };
  }
  return null;
}

export function associationNextAction(
  c: AssociationCounts,
  stage?: string | null,
  associationName?: string | null,
  covenantCompleted = false,
  informationStatus?: InformationStatus,
  now?: number,
) {
  const limit = c.beneficiaryLimit ?? 50;
  const completed = hasCompletedBeneficiaryUpload(c)
    ? 'رفع بيانات الأسر واحتياجاتها'
    : covenantCompleted ? 'توقيع الميثاق من الطرفين' : 'لا يوجد إجراء مكتمل مؤكّد حتى الآن';
  const action = (title: string, detail: string, label: string, href: string, owner = associationName?.trim() || 'لم يتحدد المسؤول بعد') =>
    ({ kind: 'task' as const, title, detail, label, href, owner, completed });
  if (stage && ['READY_TO_CLOSE', 'CLOSURE_SUBMITTED', 'CLOSED', 'WITHDRAWN'].includes(stage)) return action('متابعة حالة المشاركة', 'المشاركة في مرحلة الإغلاق أو متوقفة؛ راجع الحالة قبل أي إجراء جديد.', 'عرض حالة المشاركة', '/association/participation');
  if (c.deliveriesPendingReturnApproval) return action('تأكيد استلام الأجهزة العائدة', 'أكد الاستلام الفعلي للأجهزة العائدة من المناديب.', 'مراجعة الأجهزة العائدة', '/association/deliveries?status=PENDING_RETURN_APPROVAL');
  if (c.receiptsAwaitingConfirmation) return action('تأكيد استلام الأجهزة', 'لديكم محاضر استلام تنتظر مراجعتكم وتأكيد الكميات الفعلية.', 'مراجعة محاضر الاستلام', '/association/receipts?status=AWAITING_ASSOCIATION_CONFIRMATION');
  if (c.deliveriesPendingApproval) return action('مراجعة إثباتات التسليم', 'توجد تسليمات تنتظر مراجعة الجمعية.', 'مراجعة التسليمات', '/association/deliveries?status=PENDING_DELIVERY_APPROVAL');
  if (informationStatus === 'pending') return action('استكمال بيانات المستفيدين', 'يوجد طلب استكمال ينتظر رد جمعيتكم.', 'عرض طلبات الاستكمال', '/association/beneficiaries');
  if (c.beneficiariesTotal < limit && !c.devicesAllocated && !c.devicesWithDelegate && !c.devicesDelivered) return action('إضافة المستفيدين واحتياجاتهم', `أضيفوا ${limit} أسرة بترتيب الحاجة، عبر Excel أو الإدخال اليدوي. أُضيف ${c.beneficiariesTotal} من ${limit}؛ الأسر والاحتياجات المرفوعة ستخضع للدراسة.`, 'إضافة المستفيدين', '/association/beneficiaries');
  const projectStage = associationProjectStage(stage, covenantCompleted, now);
  if (informationStatus === 'clear' && projectStage
    && hasCompletedBeneficiaryUpload(c) && (c.beneficiariesPendingReview || c.beneficiariesApproved)
    && !c.devicesAllocated && !c.devicesWithDelegate && !c.devicesDelivered && !c.deliveriesDeferred) {
    return { kind: 'supplierBid' as const, ...projectStage, completed };
  }
  if (!c.beneficiariesApproved && c.beneficiariesPendingReview) return action('بانتظار مراجعة المستفيدين', 'بيانات المستفيدين قيد مراجعة جمعية الزاد؛ يمكنكم متابعة القائمة وإكمالها.', 'متابعة المستفيدين', '/association/beneficiaries?reviewStatus=UNDER_REVIEW', 'جمعية الزاد');
  if (!c.beneficiariesApproved && c.beneficiariesRejected) return action('مراجعة نتائج المستفيدين', 'اطلعوا على أسباب الرفض، وتواصلوا مع إدارة المشروع عند الحاجة.', 'عرض النتائج', '/association/beneficiaries?reviewStatus=REJECTED');
  if (c.devicesAllocated && !c.delegates) return action('إضافة مندوب للتسليم', 'توجد أجهزة مخصصة. أضيفوا المندوب ثم أسندوا له التسليم.', 'إضافة مندوب', '/association/delegates');
  if (c.devicesAllocated) return action('إسناد التسليم للمندوب', 'اختروا المستفيد والمندوب بعد اكتمال تخصيص احتياجات المستفيد.', 'فتح التسليمات', '/association/deliveries');
  if (c.deliveriesDeferred) return action('متابعة التسليمات المؤجلة', 'راجعوا أسباب التأجيل ومواعيد المتابعة.', 'عرض المؤجلة', '/association/deliveries?status=DEFERRED');
  if (c.devicesWithDelegate) return action('التسليم جارٍ مع المناديب', 'تابعوا المهام حتى تقديم إثبات التسليم واعتماده.', 'متابعة التسليمات', '/association/deliveries', 'المناديب');
  if (c.devicesDelivered) return action('متابعة إنجاز المشاركة', 'راجعوا الأجهزة المسلمة والمتطلبات المتبقية؛ التسليم وحده لا يعني اكتمال المشاركة.', 'عرض حالة المشاركة', '/association/participation');
  return action('بانتظار تجهيز الأجهزة', 'تابعوا مراجعة المستفيدين ومحاضر الأجهزة الواردة. لا يلزم تكرار رفع نفس القائمة.', 'متابعة المستفيدين', '/association/beneficiaries', 'جمعية الزاد');
}
