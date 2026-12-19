import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  prisma,
  Prisma,
  AccountRole,
  BeneficiaryReviewStatus,
  DeviceType,
  NeedDecisionStatus,
  NeedFulfillmentStatus,
  BeneficiaryListType,
  DeviceAllocationStatus,
  DeliveryStatus,
  EscalationStatus,
  OutboxEventType,
  OutboxEventStatus,
} from '@alzad/db';
import { ApiError, authForbidden } from '../../common/api-error';
import { PublicCodeService } from '../../common/public-code.service';
import { IdempotencyService } from '../../common/idempotency.service';
import { lockParticipationForOperationalWrite } from '../../common/participation-write-lock.util';
import { AuditService } from '../audit/audit.service';
import { cleanText, requiredText } from '../../common/validation/text.util';
import { normalizeSaudiPhone } from '../../common/validation/phone.util';
import { normalizePagination, toPaginatedResult, type PaginatedResult, type PaginationParams } from '../../common/pagination.util';
import { validateRegionCity } from '../applications/application-reference.util';
import { validateSocialStatus } from './beneficiary-reference.util';
import { beneficiaryOrderBy, type BeneficiarySortField } from './beneficiary-sort.util';
import {
  buildLocationWrite,
  canonicalizeLocationIntent,
  locationConfirmed,
  normalizeNameForMatch,
} from './beneficiary-location.util';
import { acquirePhoneLocks } from './beneficiary-phone-lock.util';
import { parseXlsxBeneficiaryRows, parseXlsxRowToImportRow } from './xlsx-import.util';
import { deliveryLocationCohort, deliveryLocationWorkbook, locationCollectionOpen, locationTestAssociation, LOCATION_ROWS_LIMIT, readDeliveryLocationWorkbook, resolveDeliveryPoint } from './delivery-location.util';
import { validateNeedPriority, validateThreeDeviceReason } from './beneficiary-onboarding.util';
import { ALLOCATION_TRIGGER_PORT, type AllocationTriggerPort } from '../allocation/allocation-trigger.port';
import type { AuthContext } from '../auth/auth.types';
import { adminAssociationScopeWhere, assertAdminAssociationScope, lockAdminApplicationScope } from '../auth/admin-route-permissions';

type ImportReference = { id: string; type: string; value: string; parentId: string | null };

/**
 * حدود النصوص — مأخوذة حرفيًا من `Beneficiaries.gs::buildBeneficiaryFieldValues_`
 * و`BeneficiaryNeeds.gs::requiredIfRejected_` على الـbaseline القديم.
 *
 * ملاحظة parity مهمة: سبب الرفض هنا 500 حرفًا لا 300. الـ300 هي حد
 * `rejectReason` لطلبات الانضمام (NODE-2)، بينما مسار المستفيد يستخدم
 * `cleanText_(reason, 500)` في `requiredIfRejected_` — حدّان مختلفان
 * فعلًا في النظام القديم، فلا يجوز توحيدهما.
 */
export const BENEFICIARY_LIMITS = {
  name: 120,
  district: 120,
  address: 250,
  landmark: 200,
  notes: 1000,
  rejectReason: 500,
  familyCountMin: 1,
  familyCountMax: 99,
  incomeMin: 0,
  incomeMax: 1_000_000,
} as const;

/** `Config.gs::NEW_NEED_DEVICE_TYPES` = ['ثلاجة','فرن','غسالة'] — الثلاثة فقط، لا غير. */
const NEW_NEED_DEVICE_TYPES: DeviceType[] = [DeviceType.REFRIGERATOR, DeviceType.OVEN, DeviceType.WASHING_MACHINE];

export interface BeneficiaryWriteInput {
  needPriority?: number;
  threeDeviceReason?: string;
  associationId?: string;
  name: string;
  region: string;
  city: string;
  district: string;
  phone: string;
  phone2?: string;
  familyCount: number;
  socialSecurity?: boolean;
  socialStatus: string;
  income?: number;
  notes?: string;
  lat?: number | null;
  lng?: number | null;
  locationSource?: string;
  deviceTypes?: DeviceType[];
  opId: string;
}

/**
 * تنبيه "مطابق محتمل" غير حاجب — `findPossibleDuplicateBeneficiary_`.
 * يحمل `publicCode` البشري فقط، ولا يُسرَّب معه أي معرّف داخلي (UUID).
 */
export interface PossibleDuplicateWarning {
  publicCode: string;
  message: string;
}

export interface NeedDecisionInput {
  needId: string;
  decision: 'APPROVED' | 'REJECTED';
  rejectReason?: string;
}

export interface ReviewInput {
  beneficiaryDecision: 'APPROVED' | 'REJECTED';
  beneficiaryRejectReason?: string;
  needDecisions?: NeedDecisionInput[];
  opId: string;
}

export interface BulkReviewItemInput extends ReviewInput {
  beneficiaryId: string;
}

interface ReviewOutcome {
  beneficiaryId: string;
  beneficiaryDecision: BeneficiaryReviewStatus;
  approvedCount: number;
  rejectedCount: number;
  associationId: string;
}

@Injectable()
export class BeneficiariesService {
  private readonly logger = new Logger('BeneficiariesService');

  constructor(
    private readonly publicCode: PublicCodeService,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    @Inject(ALLOCATION_TRIGGER_PORT) private readonly allocationTrigger: AllocationTriggerPort,
  ) {}

  private async deliveryLocationScope(ctx: AuthContext) {
    if (ctx.role !== AccountRole.ASSOCIATION || !ctx.associationId) throw authForbidden();
    const association = await prisma.association.findFirst({
      where: { id: ctx.associationId, archivedAt: null, status: 'ACTIVE' },
      select: { id: true, name: true, participation: { select: { status: true, application: { select: { publicCode: true } } } } },
    });
    if (!association || !locationCollectionOpen(association.participation?.status)) {
      throw new ApiError('LOCATION_COLLECTION_CLOSED', 'استكمال المواقع يتطلب مشاركة نشطة. تواصلوا مع فريق مشروع الأجهزة لتأكيد حالة مشاركة جمعيتكم.', 403);
    }
    return deliveryLocationCohort(association.id, locationTestAssociation(association.name, association.participation?.application?.publicCode));
  }

  async listDeliveryLocations(ctx: AuthContext) {
    return prisma.beneficiary.findMany({
      where: await this.deliveryLocationScope(ctx),
      orderBy: [{ needPriority: 'asc' }, { publicCode: 'asc' }],
      select: { id: true, publicCode: true, name: true, phone: true, city: true, latitude: true, longitude: true, locationUpdatedAt: true },
    });
  }

  async downloadDeliveryLocations(ctx: AuthContext) {
    const where = await this.deliveryLocationScope(ctx);
    const rows = await prisma.beneficiary.findMany({
      where: { ...where, OR: [{ latitude: null }, { longitude: null }] },
      orderBy: [{ needPriority: 'asc' }, { publicCode: 'asc' }],
      take: LOCATION_ROWS_LIMIT,
      select: { publicCode: true, name: true, phone: true },
    });
    return deliveryLocationWorkbook(rows);
  }

  async previewDeliveryLocation(ctx: AuthContext, link: string) {
    await this.deliveryLocationScope(ctx);
    try {
      return await resolveDeliveryPoint(link);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('LOCATION_LINK_UNREADABLE', 'تعذّر قراءة الدبوس. انسخ رابط مشاركة الموقع من خرائط Google وأعد المحاولة', 400);
    }
  }

  async previewDeliveryLocationsFile(ctx: AuthContext, buffer: Buffer) {
    const beneficiaries = new Map((await this.listDeliveryLocations(ctx)).map(row => [row.publicCode, row]));
    const items = await readDeliveryLocationWorkbook(buffer);
    const counts = new Map<string, number>();
    for (const item of items) {
      if (item.populated && item.code) counts.set(item.code, (counts.get(item.code) ?? 0) + 1);
    }

    const lookupDeadline = AbortSignal.timeout(15_000);
    const previewRow = async ({ row, code, link, populated }: (typeof items)[number]) => {
      if (!populated) return { row, code, status: 'empty' as const, error: 'لم يُضف رابط في عمود خرائط Google لهذا الصف.' };
      if (!code) return { row, status: 'invalid' as const, error: 'رقم المستفيد فارغ. انسخه من قالب الجمعية.' };
      const target = beneficiaries.get(code);
      if (!target) return { row, code, status: 'invalid' as const, error: 'رقم المستفيد غير موجود في قائمة جمعيتكم. راجعوا الرقم في القالب المحدث.' };
      const entry = { row, code, name: target.name };
      if (counts.get(code)! > 1) return { ...entry, status: 'invalid' as const, error: 'رقم المستفيد مكرر. اتركوا رابطًا واحدًا لهذا المستفيد.' };
      if (locationConfirmed(target)) return { ...entry, status: 'already_saved' as const, error: 'الموقع محفوظ مسبقًا. يمكن تصحيحه من بطاقة المستفيد.' };
      try {
        if (!link) return { ...entry, status: 'invalid' as const, error: 'تعذّر قراءة خلية الرابط. الصقوا رابط خرائط Google نفسه في الخلية.' };
        const point = await resolveDeliveryPoint(link, lookupDeadline);
        return { ...entry, status: 'ready' as const, ...point, id: target.id, version: target.locationUpdatedAt?.toISOString() ?? null };
      } catch (error) {
        return { ...entry, status: 'invalid' as const, error: error instanceof ApiError ? error.message : 'تعذّرت قراءة الرابط. أعيدوا نسخ رابط الدبوس من خرائط Google.' };
      }
    };

    const result = new Array<Awaited<ReturnType<typeof previewRow>>>(items.length);
    const pending = items.entries();
    // Each worker takes the next row as soon as it finishes. Keep the file's order in the response.
    await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
      for (const [index, item] of pending) result[index] = await previewRow(item);
    }));
    return result;
  }

  async saveDeliveryLocation(ctx: AuthContext, id: string, input: { lat: number; lng: number; source: 'MAP' | 'IMPORT'; opId: string; version: string | null }) {
    const scope = await this.deliveryLocationScope(ctx);
    if (input.lat === 0 && input.lng === 0) throw new ApiError('LOCATION_PIN_REQUIRED', 'حدّد دبوس مدخل منزل المستفيد', 400);
    return this.updateBeneficiaryLocation(ctx, id, { ...input, locationSource: input.source }, { scope, version: input.version, missingOnly: input.source === 'IMPORT' });
  }

  async cleanupTestImport(ctx: AuthContext, beneficiaryIds: string[]) {
    const denied = () => new ApiError('TEST_IMPORT_SCOPE_INVALID', 'الحذف مخصص لدفعة الاختبار الموثقة في جمعية تجربة فقط', 403);
    if (ctx.role !== AccountRole.ASSOCIATION || !ctx.associationId || !beneficiaryIds.length || beneficiaryIds.length > 50 || new Set(beneficiaryIds).size !== beneficiaryIds.length) throw denied();
    return prisma.$transaction(async tx => {
      const association = await tx.association.findUnique({ where: { id: ctx.associationId! }, include: { participation: { include: { application: true } } } });
      if (association?.name !== 'جمعية تجربة' || association.participation?.application?.publicCode !== 'APP-000328') throw denied();
      await lockParticipationForOperationalWrite(tx, ctx.associationId!);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`beneficiary-priority:${ctx.associationId}`}, 0))`;
      const ids = [...beneficiaryIds].sort();
      await tx.$queryRaw`SELECT id FROM beneficiaries WHERE id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`;
      const rows = await tx.beneficiary.findMany({ where: { id: { in: ids }, associationId: ctx.associationId!, archivedAt: null }, include: { needs: true } });
      if (rows.length !== ids.length || rows.some(row => row.reviewStatus !== 'UNDER_REVIEW' || row.listType || !/^اختبار رفع الأسر — \d+$/.test(row.name) || !/^ONBOARDING-TEST-20261029-[a-f0-9-]{36}$/.test(row.notes ?? '') || row.needs.some(need => need.decisionStatus !== 'PENDING' || need.fulfillmentStatus))) throw denied();
      if (new Set(rows.map(row => row.notes)).size !== 1) throw denied();
      const batches = await tx.idempotencyKey.findMany({ where: { accountId: ctx.accountId, scope: 'beneficiary-import', status: 'COMPLETED', createdAt: { gte: new Date(Date.now() - 86400000) } }, select: { responseJson: true } });
      const owned = batches.some(batch => {
        const response = batch.responseJson as { beneficiaryIds?: string[] } | null;
        return Array.isArray(response?.beneficiaryIds) && JSON.stringify([...response.beneficiaryIds].sort()) === JSON.stringify(ids);
      });
      if (!owned) throw denied();
      // Only this verified, actor-owned disposable demo batch may remove its test information requests.
      const informationRequestsRemoved = await tx.beneficiaryInformationRequest.deleteMany({ where: { beneficiaryId: { in: ids }, associationId: ctx.associationId! } });
      // Foreign keys also fail closed if any operational record was attached.
      await tx.beneficiaryNeed.deleteMany({ where: { beneficiaryId: { in: ids }, associationId: ctx.associationId! } });
      const removed = await tx.beneficiary.deleteMany({ where: { id: { in: ids }, associationId: ctx.associationId! } });
      await tx.auditLog.create({ data: { actorAccountId: ctx.accountId, actorRole: ctx.role, associationId: ctx.associationId!, action: 'TEST_BENEFICIARY_IMPORT_REMOVED', entityType: 'beneficiaries', metadata: { count: removed.count, beneficiaryIds: ids, informationRequestsRemoved: informationRequestsRemoved.count } } });
      return { ok: true as const, removedCount: removed.count };
    });
  }

  // ================================================================
  // listBeneficiaries — Beneficiaries.gs::listBeneficiaries_
  // ================================================================
  async listBeneficiaries(
    ctx: AuthContext,
    params: PaginationParams & {
      search?: string;
      associationId?: string;
      reviewStatus?: BeneficiaryReviewStatus;
      locationStatus?: 'PENDING' | 'CONFIRMED';
      sortBy?: BeneficiarySortField;
      sortDir?: 'asc' | 'desc';
    },
  ): Promise<PaginatedResult<unknown>> {
    const { page, pageSize, skip, take } = normalizePagination(params);

    const where: Prisma.BeneficiaryWhereInput = { archivedAt: null, association: { is: adminAssociationScopeWhere(ctx) } };

    // العزل بين الجمعيات مفروض **قبل** أي بحث أو ترقيم، تمامًا كِLegacy:
    // «جمعية لا تستطيع طلب صفحة تخص جمعية أخرى مهما كانت options.associationId».
    // مصدر associationId لفاعل ASSOCIATION هو AuthContext حصرًا — أي قيمة
    // مرسَلة من العميل تُتجاهَل تمامًا هنا (وترفضها الـDTO أصلًا).
    where.associationId = this.resolveTenantScope(ctx, params.associationId);

    if (params.reviewStatus) where.reviewStatus = params.reviewStatus;

    // NODE-3.1 — "بانتظار تحديد الموقع" مشتقة لا مخزَّنة، مطابقةً لِ
    // `beneficiaryLocationConfirmed_`: مؤكَّد ⇔ العمودان موجودان معًا،
    // ومعلَّق ⇔ أحدهما (أو كلاهما) غائب. يُوضَع الشرط في `AND` لا في `OR`
    // حتى لا يصطدم بشرط البحث الحر أدناه (الذي يحجز `where.OR` لنفسه).
    if (params.locationStatus === 'PENDING') {
      where.AND = [{ OR: [{ latitude: null }, { longitude: null }] }];
    } else if (params.locationStatus === 'CONFIRMED') {
      where.AND = [{ latitude: { not: null } }, { longitude: { not: null } }];
    }

    if (params.search) {
      const q = params.search.trim();
      // يطابق applySearch_(items, search, ['name','id','phone','region','city'])
      // حيث `id` القديم هو الرقم المعروض للمستخدم = publicCode الجديد.
      const or: Prisma.BeneficiaryWhereInput[] = [
        { name: { contains: q, mode: 'insensitive' } },
        { publicCode: { contains: q, mode: 'insensitive' } },
        { region: { contains: q, mode: 'insensitive' } },
        { city: { contains: q, mode: 'insensitive' } },
      ];
      // الجوال مخزَّن مطبَّعًا (05XXXXXXXX)؛ نطبّع مُدخَل البحث بنفس الدالة
      // فيُطابَق بأي صيغة مقبولة. مُدخَل غير قابل للتطبيع (بحث بالاسم) لا
      // يضيف شرطًا ولا يُفشل البحث — نفس نمط NODE-2.1 في الجمعيات.
      const normalizedPhone = tryNormalizePhone(q);
      if (normalizedPhone) {
        or.push({ phone: normalizedPhone }, { secondaryPhone: normalizedPhone });
      } else {
        or.push({ phone: { contains: q } });
      }
      where.OR = or;
    }

    const [rows, total] = await Promise.all([
      prisma.beneficiary.findMany({ where, orderBy: beneficiaryOrderBy(params.sortBy, params.sortDir), skip, take }),
      prisma.beneficiary.count({ where }),
    ]);

    // لا N+1: استعلام تجميعي **واحد** لكل الصفحة (لا استعلام لكل صف)،
    // بنفس مبدأ `attachNeedsSummaryToBeneficiaries_` القديمة (قراءة واحدة
    // لورقة الاحتياجات ثم Map)، وبنفس نمط `countsByAssociation` في NODE-2.
    const counts = await this.needCountsByBeneficiary(rows.map((r) => r.id));

    return toPaginatedResult(
      rows.map((row) => ({ ...mapBeneficiary(row), ...counts[row.id] })),
      total,
      page,
      pageSize,
    );
  }

  async getBeneficiaryDetail(ctx: AuthContext, id: string) {
    const beneficiary = await prisma.beneficiary.findFirst({
      where: { id, archivedAt: null, association: { is: adminAssociationScopeWhere(ctx) } },
      include: { needs: { orderBy: { createdAt: 'asc' } } },
    });
    if (!beneficiary) throw beneficiaryNotFound();
    this.assertTenantAccess(ctx, beneficiary.associationId);

    return { ...mapBeneficiary(beneficiary), needs: beneficiary.needs.map(mapNeed) };
  }

  // ================================================================
  // createBeneficiaryWithNeeds_ — إنشاء ذرّي: مستفيد + احتياجاته معًا
  // ================================================================
  async createBeneficiary(ctx: AuthContext, input: BeneficiaryWriteInput) {
    // «كل مستفيد جديد يجب أن يحمل احتياجًا واحدًا على الأقل»
    // (validateNewNeedDeviceTypes_ — Phase 2.2 المعتمدة).
    const deviceTypes = validateNewNeedDeviceTypes(input.deviceTypes);
    validateNeedPriority(input.needPriority);
    validateThreeDeviceReason(deviceTypes.length, input.threeDeviceReason);

    const associationId = this.resolveWriteAssociation(ctx, input.associationId);
    const fields = await this.buildFieldValues(input, null);
    // سجل جديد ⇒ لا موقع سابق للمقارنة؛ أي إحداثيات مُرسَلة تُعَدّ تغييرًا
    // (وهو حرفيًا شرط `!existing` في `buildBeneficiaryFieldValues_`).
    const location = buildLocationWrite(input, null, new Date());

    // NODE-3.2 — البصمة تأخذ **نيّة** الموقع المعيارية لا أمر الكتابة:
    // `location` أعلاه يحمل `locationUpdatedAt = new Date()`، وإدخاله في
    // الحمولة كان يغيّر التجزئة في كل استدعاء فيُرَدّ على كل إعادة محاولة
    // مشروعة بـ409. `buildLocationWrite` نفسه لم يتغيّر ولا يزال هو مصدر
    // الكتابة الفعلية في `create` أدناه — الفارق أنه لم يعد مُدخَلًا للبصمة.
    // على سجل جديد لا موقع سابق له إطلاقًا، فغياب `lat`/`lng` يُعيَّر
    // `PRESERVE` (لا `CLEAR`) بنفس دالة المسار الآخر حرفيًا: لا حالة خاصة
    // للإنشاء أصلًا، ونيّة «لم أرسل موقعًا» تبقى متميّزة عن «امسح الموقع
    // صراحةً» — تمييز محافظ يميل دائمًا إلى 409 صريح بدل إعادة تشغيل
    // صامتة لطلب نيّته مختلفة.
    const locationIntent = canonicalizeLocationIntent(input);

    const payload = { associationId, ...fields, locationIntent, deviceTypes, phone: fields.phone };

    const outcome = await prisma.$transaction(async (tx) => {
      const claim = await this.idempotency.claim<{ beneficiaryId: string; possibleDuplicate?: PossibleDuplicateWarning }>(
        tx,
        ctx.accountId,
        'beneficiary-create',
        input.opId,
        payload,
      );
      if (!claim.claimed) return { replayed: true as const, response: claim.existingResponse! };

      const association = await tx.association.findUnique({ where: { id: associationId }, select: { id: true } });
      if (!association) throw new ApiError('BENEFICIARY_ASSOCIATION_NOT_FOUND', 'اختر جمعية صحيحة', 400);
      await assertAdminAssociationScope(await lockAdminApplicationScope(tx, ctx), associationId, tx);
      await lockParticipationForOperationalWrite(tx, associationId);

      await this.assertAvailablePriorities(tx, associationId, [fields.needPriority], undefined, 1);

      // قفل استشاري لكل (جمعية، جوال) **قبل** فحص التكرار وقبل الكتابة —
      // يغلق سباق TOCTOU الذي كان يسمح لطلبين متزامنين بالمرور معًا.
      await acquirePhoneLocks(tx, associationId, [fields.phone, fields.secondaryPhone]);
      await this.assertNoConfirmedDuplicate(tx, associationId, fields.phone, fields.secondaryPhone, null);

      const possibleDuplicate = await this.findPossibleDuplicate(tx, associationId, fields.name, fields.city, null);

      const beneficiary = await tx.beneficiary.create({
        data: {
          publicCode: await this.publicCode.nextPublicCode(tx, 'BEN'),
          associationId,
          ...fields,
          ...location,
          reviewStatus: BeneficiaryReviewStatus.UNDER_REVIEW,
        },
      });

      // كل احتياج صف مستقل بنوع جهاز واحد — بلا حقل كمية إطلاقًا (قرار
      // تصميمي محافِظ على سلوك Legacy حرفيًا: صف = استحقاق جهاز واحد).
      for (const deviceType of deviceTypes) {
        await tx.beneficiaryNeed.create({
          data: {
            publicCode: await this.publicCode.nextPublicCode(tx, 'NED'),
            beneficiaryId: beneficiary.id,
            associationId,
            deviceType,
            decisionStatus: NeedDecisionStatus.PENDING,
          },
        });
      }

      // التنبيه جزء من الرد المخزَّن حتى تُعيد إعادة المحاولة بنفس opId
      // نفس التنبيه بالضبط بدل ردٍّ مختلف عن الأصل.
      const response = { beneficiaryId: beneficiary.id, ...(possibleDuplicate ? { possibleDuplicate } : {}) };
      await this.idempotency.complete(tx, ctx.accountId, 'beneficiary-create', input.opId, response);
      return { replayed: false as const, response };
    });

    if (!outcome.replayed) {
      await this.audit.log(this.actor(ctx), 'BENEFICIARY_CREATED', 'beneficiaries', outcome.response.beneficiaryId, {
        deviceTypes,
      });
    }

    return {
      ok: true as const,
      beneficiaryId: outcome.response.beneficiaryId,
      replayed: outcome.replayed,
      ...(outcome.response.possibleDuplicate ? { possibleDuplicate: outcome.response.possibleDuplicate } : {}),
    };
  }

  // ================================================================
  // importBeneficiaries — BEN-013: استيراد جماعي ذرّي (JSON/CSV-row)
  // ================================================================
  /**
   * يوازي `importBeneficiaries` القديمة (Beneficiaries.gs:363-517):
   * تحقق كامل لكل صف أولًا (بلا أي كتابة) — أي خطأ في أي صف يُسقط الدفعة
   * كاملة، حتى 50 خطأً تُعاد. عند النجاح: حجز نطاقات أكواد BEN/NED ذرّية
   * دفعة واحدة + `createMany` بدل حلقة إنشاء لكل صف (لازم أداءً حتى
   * 1000 صف، خلافًا لـLegacy الذي لم يواجه هذا القيد على Sheets المتسلسلة
   * أصلًا). المعاملة الحقيقية هنا تُغني عن "لقطة/تراجع يدوي" التي كان
   * Legacy يحتاجها — فشل أي خطوة يُرجع كل شيء تلقائيًا (rule B).
   */
  async importBeneficiaries(
    ctx: AuthContext,
    input: { associationId?: string; acceptedPledge: boolean; rows: Omit<BeneficiaryWriteInput, 'opId'>[]; opId: string },
  ): Promise<
    | { ok: true; createdCount: number; beneficiaryIds: string[]; replayed: boolean }
    | { ok: false; errors: { row: number; message: string }[] }
  > {
    if (!input.acceptedPledge) {
      throw new ApiError('BENEFICIARY_IMPORT_PLEDGE_REQUIRED', 'يجب تأكيد الإقرار قبل الاستيراد', 400);
    }
    if (!Array.isArray(input.rows) || input.rows.length === 0) {
      throw new ApiError('BENEFICIARY_IMPORT_EMPTY', 'لا توجد صفوف للاستيراد', 400);
    }

    const associationId = this.resolveWriteAssociation(ctx, input.associationId);
    const { ok, errors } = await this.validateImportRows(input.rows);

    if (errors.length > 0) {
      return { ok: false as const, errors };
    }

    const payload = { associationId, rows: input.rows };

    const outcome = await prisma.$transaction(
      async (tx) => {
        const claim = await this.idempotency.claim<{ ok: true; createdCount: number; beneficiaryIds: string[] }>(
          tx,
          ctx.accountId,
          'beneficiary-import',
          input.opId,
          payload,
        );
        if (!claim.claimed) return { replayed: true as const, response: claim.existingResponse! };

        const association = await tx.association.findUnique({ where: { id: associationId }, select: { id: true } });
        if (!association) throw new ApiError('BENEFICIARY_ASSOCIATION_NOT_FOUND', 'اختر جمعية صحيحة', 400);
        await assertAdminAssociationScope(await lockAdminApplicationScope(tx, ctx), associationId, tx);
        await lockParticipationForOperationalWrite(tx, associationId);

        await this.assertAvailablePriorities(tx, associationId, ok.map(row => row.fields.needPriority), undefined, ok.length);

        const allPhones = ok.flatMap((r) => [r.fields.phone, r.fields.secondaryPhone]);
        await acquirePhoneLocks(tx, associationId, allPhones);

        // إعادة فحص التكرار مقابل القاعدة **بعد** اكتساب الأقفال — يغلق
        // نافذة TOCTOU لسباق كتابة متزامنة بنفس الرقم أثناء الانتظار،
        // تمامًا كإعادة الفحص بعد القفل في createBeneficiary.
        const phones = [...new Set(allPhones.filter((phone): phone is string => !!phone))];
        const duplicate = await tx.beneficiary.findFirst({ where: { associationId, archivedAt: null, OR: [{ phone: { in: phones } }, { secondaryPhone: { in: phones } }] }, select: { id: true } });
        if (duplicate) throw new ApiError('BENEFICIARY_DUPLICATE_PHONE', 'يوجد مستفيد بنفس رقم الجوال لدى الجمعية؛ راجع التكرار قبل إعادة الاستيراد', 409);

        const beneficiaryCodes = await this.publicCode.nextPublicCodes(tx, 'BEN', ok.length);
        const idRows = await tx.$queryRaw<{ id: string }[]>`SELECT uuidv7()::text AS id FROM generate_series(1, ${ok.length})`;
        const beneficiaryIds = idRows.map((r) => r.id);

        await tx.beneficiary.createMany({
          data: ok.map((r, i) => ({
            id: beneficiaryIds[i],
            publicCode: beneficiaryCodes[i],
            associationId,
            ...r.fields,
            ...r.location,
            reviewStatus: BeneficiaryReviewStatus.UNDER_REVIEW,
          })),
        });

        const totalNeeds = ok.reduce((sum, r) => sum + r.deviceTypes.length, 0);
        const needCodes = await this.publicCode.nextPublicCodes(tx, 'NED', totalNeeds);
        const needRows: Prisma.BeneficiaryNeedCreateManyInput[] = [];
        let needCursor = 0;
        for (let i = 0; i < ok.length; i++) {
          for (const deviceType of ok[i].deviceTypes) {
            needRows.push({
              publicCode: needCodes[needCursor++],
              beneficiaryId: beneficiaryIds[i],
              associationId,
              deviceType,
              decisionStatus: NeedDecisionStatus.PENDING,
            });
          }
        }
        await tx.beneficiaryNeed.createMany({ data: needRows });

        const response = { ok: true as const, createdCount: ok.length, beneficiaryIds };
        await this.idempotency.complete(tx, ctx.accountId, 'beneficiary-import', input.opId, response);
        return { replayed: false as const, response };
      },
      { timeout: 30000, maxWait: 10000 },
    );

    if (!outcome.replayed) {
      await this.audit.log(this.actor(ctx), 'BENEFICIARIES_IMPORTED', 'beneficiaries', null, {
        associationId,
        createdCount: outcome.response.createdCount,
      });
    }

    return { ...outcome.response, replayed: outcome.replayed };
  }

  /**
   * تحقق تنسيقي بحت لصفوف استيراد (JSON/CSV/XLSX) — بلا أي I/O كتابة،
   * مُستخرَجة من `importBeneficiaries` نفسها حتى يشترك مساران (الالتزام
   * الفعلي، والمعاينة قبل الالتزام في مسار XLSX) بنفس منطق التحقق حرفيًا
   * بلا ازدواج. يتضمَّن كشف تكرار الجوال **داخل الملف نفسه** فقط — تكرار
   * القاعدة الفعلي يُكتشَف عند الالتزام الحقيقي حصرًا (بعد قفل استشاري).
   */
  private async validateImportRows(rows: Omit<BeneficiaryWriteInput, 'opId'>[]): Promise<{
    ok: { index: number; fields: Awaited<ReturnType<BeneficiariesService['buildFieldValues']>>; location: ReturnType<typeof buildLocationWrite>; deviceTypes: DeviceType[] }[];
    errors: { row: number; message: string }[];
  }> {
    const now = new Date();
    const ok: { index: number; fields: Awaited<ReturnType<BeneficiariesService['buildFieldValues']>>; location: ReturnType<typeof buildLocationWrite>; deviceTypes: DeviceType[] }[] = [];
    const errors: { row: number; message: string }[] = [];
    const references = await prisma.referenceValue.findMany({ where: { active: true, type: { in: ['REGION', 'CITY', 'SOCIAL_STATUS'] } }, select: { id: true, type: true, value: true, parentId: true } });

    for (let i = 0; i < rows.length; i++) {
      if (errors.length >= 50) break;
      try {
        const deviceTypes = validateNewNeedDeviceTypes(rows[i].deviceTypes);
        validateNeedPriority(rows[i].needPriority);
        validateThreeDeviceReason(deviceTypes.length, rows[i].threeDeviceReason);
        const fields = await this.buildFieldValues(rows[i] as BeneficiaryWriteInput, null, references);
        const location = buildLocationWrite(rows[i], null, now);
        ok.push({ index: i, fields, location, deviceTypes });
      } catch (err) {
        errors.push({ row: i + 1, message: err instanceof ApiError ? err.message : 'بيانات غير صالحة' });
      }
    }

    if (errors.length < 50) {
      const seenPriorities = new Map<number, number>();
      for (const r of ok) {
        const priority = r.fields.needPriority!;
        const first = seenPriorities.get(priority);
        if (first !== undefined) errors.push({ row: r.index + 1, message: `ترتيب الحاجة ${priority} مكرر داخل الملف (الصف ${first})` });
        else seenPriorities.set(priority, r.index + 1);
        if (errors.length >= 50) break;
      }
    }

    if (errors.length < 50) {
      const seenPhones = new Map<string, number>();
      outer: for (const r of ok) {
        for (const p of [r.fields.phone, r.fields.secondaryPhone]) {
          if (!p) continue;
          const firstRow = seenPhones.get(p);
          if (firstRow !== undefined) {
            errors.push({ row: r.index + 1, message: `رقم الجوال مكرَّر داخل الملف نفسه (يطابق الصف ${firstRow})` });
            if (errors.length >= 50) break outer;
          } else {
            seenPhones.set(p, r.index + 1);
          }
        }
      }
    }

    return { ok, errors };
  }

  // ================================================================
  // previewXlsxImport — BEN-014: معاينة فقط، بلا أي كتابة (يوازي inspectBeneficiaryExcel)
  // ================================================================
  async previewXlsxImport(ctx: AuthContext, buffer: Buffer): Promise<{
    ok: true;
    headers: string[];
    rows: { row: number; raw: Record<string, string>; valid: boolean; error?: string; parsed?: Omit<BeneficiaryWriteInput, 'opId'> }[];
  }> {
    const { headers, rows: rawRows } = await parseXlsxBeneficiaryRows(buffer);

    const conversionErrors = new Map<number, string>();
    const parsedRows = rawRows.map((r, i) => {
      try { return parseXlsxRowToImportRow(r.raw); }
      catch (error) { conversionErrors.set(i, error instanceof Error ? error.message : 'تعذر قراءة الصف'); return null; }
    });
    const validIndexes = parsedRows.flatMap((row, i) => row ? [i] : []);
    const { errors } = await this.validateImportRows(validIndexes.map(i => parsedRows[i]!));
    const errorByRow = new Map(errors.map((e) => [validIndexes[e.row - 1], e.message]));
    const intake = ctx.role === AccountRole.ASSOCIATION ? await this.intakeStatus(ctx) : null;
    const capacityError = intake && rawRows.length > intake.remaining ? `الملف يحتوي ${rawRows.length} أسرة، والمتاح للجمعية ${intake.remaining} من حدها المعتمد ${intake.limit}. لا يمكن استيراد الدفعة` : undefined;

    return {
      ok: true as const,
      headers,
      rows: rawRows.map((r, i) => {
        const error = conversionErrors.get(i) ?? errorByRow.get(i) ?? capacityError ?? (intake && parsedRows[i]?.needPriority! > intake.limit ? `ترتيب الحاجة يتجاوز الحد المعتمد ${intake.limit}` : undefined);
        return {
          row: r.index,
          raw: r.raw,
          valid: !error,
          error,
          parsed: error ? undefined : parsedRows[i]!,
        };
      }),
    };
  }

  // ================================================================
  // updateBeneficiaryWithNeeds_ — تعديل + مزامنة قائمة الاحتياجات
  // ================================================================
  async updateBeneficiary(ctx: AuthContext, id: string, input: BeneficiaryWriteInput) {
    const existing = await prisma.beneficiary.findFirst({ where: { id, archivedAt: null } });
    if (!existing) throw beneficiaryNotFound();
    this.assertTenantAccess(ctx, existing.associationId);
    await assertAdminAssociationScope(ctx, existing.associationId);

    // «جمعية المستفيد الحالية هي مصدر الحقيقة الوحيد من مسار التعديل
    // العام» — لا ADMIN ولا ASSOCIATION ينقل مستفيدًا بين جمعيتين من هنا.
    // أي associationId مختلف يُرفض صراحة، لا يُتجاهَل بصمت (Phase 2.3.4).
    if (input.associationId && input.associationId !== existing.associationId) {
      throw new ApiError(
        'BENEFICIARY_ASSOCIATION_IMMUTABLE',
        'لا يمكن تغيير جمعية المستفيد من نموذج التعديل العام — يتطلب النقل بين الجمعيات عملية مستقلة صريحة',
        400,
      );
    }

    // deviceTypes غائبة تمامًا ⇒ لا تُمسّ قائمة الاحتياجات إطلاقًا.
    // مُرسَلة ⇒ تُعامَل كقائمة نهائية كاملة (وفارغة صراحةً تُرفض دائمًا).
    const touchesNeeds = input.deviceTypes !== undefined && input.deviceTypes !== null;
    const requestedTypes = touchesNeeds ? validateNewNeedDeviceTypes(input.deviceTypes) : null;

    if (touchesNeeds && isFinalReviewStatus(existing.reviewStatus)) {
      throw needsLocked();
    }

    const fields = await this.buildFieldValues(input, existing);
    // NODE-3.2 — كان هنا `lat: input.lat ?? null, lng: input.lng ?? null`،
    // وهو طيّ يجعل «الحقل غائب» (= احفظ الموقع كما هو) و«الحقل = null
    // صراحةً» (= امسح الموقع) يتقاسمان بصمة واحدة، فيمرّ طلب مسح متنكّرًا
    // في هيئة إعادة محاولة لطلب حفظ — أو العكس. النيّة المعيارية تفصلهما
    // إلى `PRESERVE` و`CLEAR`، وتُدخِل `locationSource` المطبَّع في حالة
    // `SET` لأنه جزء أصيل من نيّة الطلب لا زينة.
    const payload = { id, ...fields, locationIntent: canonicalizeLocationIntent(input), deviceTypes: requestedTypes };

    const outcome = await prisma.$transaction(async (tx) => {
      const scope = `beneficiary-update:${id}`;
      const claim = await this.idempotency.claim<{ ok: true; possibleDuplicate?: PossibleDuplicateWarning }>(
        tx,
        ctx.accountId,
        scope,
        input.opId,
        payload,
      );
      if (!claim.claimed) return { replayed: true as const, response: claim.existingResponse ?? { ok: true as const } };
      await lockParticipationForOperationalWrite(tx, existing.associationId);
      await assertAdminAssociationScope(await lockAdminApplicationScope(tx, ctx), existing.associationId, tx);

      await this.assertAvailablePriorities(tx, existing.associationId, [fields.needPriority], id);

      // إعادة قراءة الحالة **داخل** المعاملة مع قفل الصف — القرار لا يُبنى
      // على قراءة سابقة تجاوزها الزمن (سباق: الإدارة تبتّ بينما التعديل
      // في الطريق). نفس مبدأ «كل قراءة يُبنى عليها قرار تحدث داخل القفل».
      // NODE-3.1 — الأقفال الاستشارية تُكتسَب على **اتحاد** الأرقام:
      // القيم المخزَّنة حاليًا (قد يتسابق طلب آخر على ادّعاء الرقم الذي
      // نتخلّى عنه) + القيم الجديدة المستهدَفة. الترتيب حتمي داخل
      // `acquirePhoneLocks`، فمعاملتان تتبادلان رقمين لا تتجمّدان.
      await acquirePhoneLocks(tx, existing.associationId, [
        existing.phone,
        existing.secondaryPhone,
        fields.phone,
        fields.secondaryPhone,
      ]);

      // إعادة القراءة **بعد** اكتساب الأقفال: قرار الكتابة لا يُبنى على أي
      // قراءة سبقت القفل. `FOR UPDATE` هنا يجلب أيضًا الإحداثيات المخزَّنة
      // فعليًا لحظة القرار، فيُبنى قرار "هل تغيّر الموقع؟" على الحالة
      // الراهنة لا على لقطة قديمة.
      const locked = await this.lockBeneficiary(tx, id);
      if (!locked) throw beneficiaryNotFound();
      await this.assertNoInformationRequest(tx, id);
      if (isFinalReviewStatus(locked.review_status as BeneficiaryReviewStatus) && ((input.needPriority !== undefined && input.needPriority !== locked.need_priority) || (input.threeDeviceReason !== undefined && (input.threeDeviceReason?.trim() ?? '') !== (locked.three_device_reason ?? '')))) {
        throw new ApiError('BENEFICIARY_PRIORITY_LOCKED', 'لا يمكن تغيير ترتيب الحاجة أو مبرر الأجهزة بعد البت في المستفيد', 409);
      }
      if (input.needPriority === undefined) fields.needPriority = locked.need_priority;
      if (input.threeDeviceReason === undefined) fields.threeDeviceReason = locked.three_device_reason;
      const effectiveTypes = requestedTypes ?? (await tx.beneficiaryNeed.findMany({ where: { beneficiaryId: id }, select: { deviceType: true } })).map(n => n.deviceType);
      if (!isFinalReviewStatus(locked.review_status as BeneficiaryReviewStatus)) validateThreeDeviceReason(effectiveTypes.length, fields.threeDeviceReason);
      if (touchesNeeds && isFinalReviewStatus(locked.review_status as BeneficiaryReviewStatus)) {
        throw needsLocked();
      }

      await this.assertNoConfirmedDuplicate(tx, existing.associationId, fields.phone, fields.secondaryPhone, id);

      const location = buildLocationWrite(
        input,
        { latitude: locked.latitude, longitude: locked.longitude },
        new Date(),
      );

      const possibleDuplicate = await this.findPossibleDuplicate(tx, existing.associationId, fields.name, fields.city, id);

      // `address`/`landmark` **لا يُذكران هنا إطلاقًا** — لا مفتاحًا ولا
      // قيمة `undefined`. قيمتهما التاريخية تبقى كما هي حرفيًا (البند 1).
      await tx.beneficiary.update({ where: { id }, data: { ...fields, ...location } });

      if (touchesNeeds && requestedTypes) {
        await this.syncNeeds(tx, id, existing.associationId, requestedTypes);
      }

      const response = { ok: true as const, ...(possibleDuplicate ? { possibleDuplicate } : {}) };
      await this.idempotency.complete(tx, ctx.accountId, scope, input.opId, response);
      return { replayed: false as const, response };
    });

    if (!outcome.replayed) {
      await this.audit.log(this.actor(ctx), 'BENEFICIARY_UPDATED', 'beneficiaries', id);
    }

    return {
      ok: true as const,
      replayed: outcome.replayed,
      ...(outcome.response.possibleDuplicate ? { possibleDuplicate: outcome.response.possibleDuplicate } : {}),
    };
  }

  /**
   * مزامنة قائمة الاحتياجات النهائية (يطابق فرع `touchesNeeds` في
   * `updateBeneficiaryWithNeeds_`):
   *  - يُضاف كل نوع مطلوب غير موجود.
   *  - يُحذف كل احتياج **معلَّق** غاب عن القائمة الجديدة.
   *  - محاولة حذف احتياج **محسوم** (معتمد/مرفوض) تُرفض بلا أي كتابة.
   *  - لا يجوز أن ينتهي المستفيد بلا أي احتياج.
   */
  private async syncNeeds(tx: Prisma.TransactionClient, beneficiaryId: string, associationId: string, requestedTypes: DeviceType[]) {
    const existingNeeds = await tx.beneficiaryNeed.findMany({ where: { beneficiaryId } });
    const existingByType = new Map(existingNeeds.map((n) => [n.deviceType, n]));

    const toAdd = requestedTypes.filter((t) => !existingByType.has(t));
    const toRemove = existingNeeds.filter((n) => !requestedTypes.includes(n.deviceType));

    for (const need of toRemove) {
      if (need.decisionStatus !== NeedDecisionStatus.PENDING) {
        throw new ApiError(
          'BENEFICIARY_NEED_ALREADY_DECIDED',
          `لا يمكن إزالة احتياج سبق البتّ فيه من القائمة (${need.deviceType}) — الحالة الحالية: ${need.decisionStatus}`,
          409,
        );
      }
    }

    if (existingNeeds.length - toRemove.length + toAdd.length === 0) {
      throw requiresNeed();
    }

    if (toRemove.length) {
      await tx.beneficiaryNeed.deleteMany({ where: { id: { in: toRemove.map((n) => n.id) } } });
    }
    for (const deviceType of toAdd) {
      await tx.beneficiaryNeed.create({
        data: {
          publicCode: await this.publicCode.nextPublicCode(tx, 'NED'),
          beneficiaryId,
          associationId,
          deviceType,
          decisionStatus: NeedDecisionStatus.PENDING,
        },
      });
    }
  }

  // ================================================================
  // updateBeneficiaryLocation — BEN-016/017 (نطاق ضيّق، DELEGATE-writable)
  // ================================================================
  /**
   * يوازي `updateBeneficiaryLocation`/`assertLocationUpdatePermission_`
   * القديمتين (Beneficiaries.gs:855-911): مسار ضيّق يمسّ الموقع فقط — لا
   * اسم/جوال/احتياجات مهما كان محتوى الطلب. إحداثيات إلزامية (لا مسح عبر
   * هذا المسار). المسار الوحيد المفتوح لدور DELEGATE في وحدة المستفيدين
   * كلها. مقفَل تمامًا لمستفيد اكتمل تسليمه.
   */
  async previewDelegateLocation(ctx: AuthContext, id: string, link: string) {
    if (ctx.role !== AccountRole.DELEGATE) throw authForbidden();
    const beneficiary = await prisma.beneficiary.findFirst({ where: { id, archivedAt: null }, select: { associationId: true } });
    if (!beneficiary) throw beneficiaryNotFound();
    await this.assertLocationUpdatePermission(prisma, ctx, beneficiary.associationId, id);
    try { return await resolveDeliveryPoint(link); }
    catch { throw new ApiError('LOCATION_LINK_UNREADABLE', 'انسخ رابط مشاركة دبوس المنزل من خرائط Google وأعد المحاولة', 400); }
  }

  async updateBeneficiaryLocation(ctx: AuthContext, id: string, input: { lat: number; lng: number; locationSource?: string; opId: string }, expected?: { scope: Prisma.BeneficiaryWhereInput; version: string | null; missingOnly: boolean }) {
    const outcome = await prisma.$transaction(async (tx) => {
      const claim = await this.idempotency.claim<{ ok: true }>(tx, ctx.accountId, 'beneficiary-location-update', input.opId, { id, lat: input.lat, lng: input.lng });
      if (!claim.claimed) return { replayed: true as const, response: claim.existingResponse! };

      await this.lockParticipationForBeneficiaryWrite(tx, ctx, id);
      if (expected && !(await this.lockBeneficiary(tx, id, ctx.associationId!))) throw beneficiaryNotFound();
      const beneficiary = await tx.beneficiary.findFirst({ where: { ...expected?.scope, id, archivedAt: null } });
      if (!beneficiary) throw beneficiaryNotFound();

      await this.assertLocationUpdatePermission(tx, ctx, beneficiary.associationId, beneficiary.id);
      if (expected && ((beneficiary.locationUpdatedAt?.toISOString() ?? null) !== expected.version || (expected.missingOnly && locationConfirmed(beneficiary)))) {
        throw new ApiError('LOCATION_CHANGED', 'تغيّر الموقع منذ المعاينة. حدّث القائمة وأعد المحاولة', 409);
      }

      const location = buildLocationWrite(input, beneficiary, new Date());
      await tx.beneficiary.update({ where: { id }, data: location });

      const response = { ok: true as const };
      await this.idempotency.complete(tx, ctx.accountId, 'beneficiary-location-update', input.opId, response);
      return { replayed: false as const, response };
    });

    if (!outcome.replayed) {
      await this.audit.log(this.actor(ctx), 'BENEFICIARY_LOCATION_UPDATED', 'beneficiaries', id, {});
    }
    return outcome.response;
  }

  /** `assertLocationUpdatePermission_` — يُعاد الفحص **داخل** المعاملة (بعد أي انتظار قفل ضمني) تمامًا كالقديم. */
  private async assertLocationUpdatePermission(tx: Prisma.TransactionClient, ctx: AuthContext, associationId: string, beneficiaryId: string): Promise<void> {
    if (ctx.role === AccountRole.ASSOCIATION && ctx.associationId !== associationId) throw beneficiaryNotFound();

    // "مقفَل تمامًا لمستفيد اكتمل تسليمه" — لكل الأدوار، لا استثناء لِADMIN/ASSOCIATION.
    const mission = await tx.deliveryMission.findFirst({ where: { beneficiaryId }, orderBy: { createdAt: 'desc' } });
    if (mission?.status === 'DELIVERED' || mission?.status === 'DELIVERY_CLOSED') {
      throw new ApiError('BENEFICIARY_ALREADY_DELIVERED', 'لا يمكن تعديل موقع مستفيد اكتمل تسليمه', 409);
    }

    if (ctx.role === AccountRole.ADMIN || ctx.role === AccountRole.ASSOCIATION) return;

    // DELEGATE: فقط مستفيد مُسنَد له حاليًا فعليًا (عهدة نشطة أو تعذّر قابل لإعادة المحاولة) — لا كشف عن وجود مستفيد لا يخصّه.
    if (!mission || mission.delegateAccountId !== ctx.accountId || (mission.status !== 'OUT_WITH_DELEGATE' && mission.status !== 'DELIVERY_FAILED' && mission.status !== 'DEFERRED')) {
      throw beneficiaryNotFound();
    }
  }

  // ================================================================
  // removePendingBeneficiaryNeed_
  // ================================================================
  async removePendingNeed(ctx: AuthContext, needId: string, opId: string) {
    const outcome = await prisma.$transaction(async (tx) => {
      const scope = `beneficiary-need-remove:${needId}`;
      const claim = await this.idempotency.claim<{ beneficiaryId: string }>(tx, ctx.accountId, scope, opId, { needId });
      if (!claim.claimed) return { replayed: true as const, response: claim.existingResponse! };

      const needScope = await tx.beneficiaryNeed.findUnique({ where: { id: needId }, select: { associationId: true, beneficiaryId: true } });
      if (!needScope) throw new ApiError('BENEFICIARY_NEED_NOT_FOUND', 'الاحتياج غير موجود', 404);
      this.assertTenantAccess(ctx, needScope.associationId);
      await assertAdminAssociationScope(await lockAdminApplicationScope(tx, ctx), needScope.associationId, tx);
      await lockParticipationForOperationalWrite(tx, needScope.associationId);

      const locked = await this.lockBeneficiary(tx, needScope.beneficiaryId);
      if (!locked) throw new ApiError('BENEFICIARY_NOT_FOUND', 'المستفيد المرتبط بهذا الاحتياج غير موجود', 404);
      await this.assertNoInformationRequest(tx, needScope.beneficiaryId);
      const need = await tx.beneficiaryNeed.findUnique({ where: { id: needId } });
      if (!need) throw new ApiError('BENEFICIARY_NEED_NOT_FOUND', 'الاحتياج غير موجود', 404);
      this.assertTenantAccess(ctx, need.associationId);

      // Legacy يشترط «تحت المراجعة» حرفيًا، لا مجرد "ليست نهائية".
      if ((locked.review_status as BeneficiaryReviewStatus) !== BeneficiaryReviewStatus.UNDER_REVIEW) {
        throw needsLocked();
      }
      if (need.decisionStatus !== NeedDecisionStatus.PENDING) {
        throw new ApiError(
          'BENEFICIARY_NEED_ALREADY_DECIDED',
          `لا يمكن إزالة احتياج سبق البتّ فيه (الحالة الحالية: ${need.decisionStatus})`,
          409,
        );
      }

      const remaining = await tx.beneficiaryNeed.count({ where: { beneficiaryId: need.beneficiaryId, id: { not: needId } } });
      if (remaining === 0) {
        throw new ApiError(
          'BENEFICIARY_REQUIRES_NEED',
          'لا يمكن ترك المستفيد بلا أي احتياج — أضف احتياجًا بديلًا أولًا إن أردت إزالة هذا',
          400,
        );
      }

      await tx.beneficiaryNeed.delete({ where: { id: needId } });

      const response = { beneficiaryId: need.beneficiaryId };
      await this.idempotency.complete(tx, ctx.accountId, scope, opId, response);
      return { replayed: false as const, response };
    });

    if (!outcome.replayed) {
      await this.audit.log(this.actor(ctx), 'BENEFICIARY_NEED_REMOVED', 'beneficiary_needs', needId, {
        beneficiaryId: outcome.response.beneficiaryId,
      });
    }

    return { ok: true as const, beneficiaryId: outcome.response.beneficiaryId, replayed: outcome.replayed };
  }

  // ================================================================
  // reviewBeneficiaryNeeds — مراجعة فردية (ADMIN)
  // ================================================================
  async reviewBeneficiary(ctx: AuthContext, id: string, input: ReviewInput) {
    const outcome = await this.runReviewTransaction(ctx, id, input);

    if (!outcome.replayed) {
      await this.audit.log(this.actor(ctx), 'BENEFICIARY_REVIEWED', 'beneficiaries', id, {
        decision: outcome.result.beneficiaryDecision,
        approvedCount: outcome.result.approvedCount,
        rejectedCount: outcome.result.rejectedCount,
      });

      // Patch 3.2A.1 — المراجعة الفردية تشغّل البذرة فورًا بعد الالتزام،
      // وفقط عند اعتماد حقيقي أنتج استحقاقًا واحدًا على الأقل. لا تُستدعى
      // عند الرفض، ولا عند إعادة تشغيل idempotent (لا قرار جديد حدث).
      if (
        outcome.result.beneficiaryDecision === BeneficiaryReviewStatus.APPROVED &&
        outcome.result.approvedCount > 0
      ) {
        await this.fireAllocationTrigger(outcome.result.associationId, [outcome.allocationEventId].filter((eventId): eventId is string => !!eventId));
      }
    }

    return {
      ok: true as const,
      beneficiaryId: id,
      beneficiaryDecision: outcome.result.beneficiaryDecision,
      approvedCount: outcome.result.approvedCount,
      rejectedCount: outcome.result.rejectedCount,
      replayed: outcome.replayed,
    };
  }

  // ================================================================
  // bulkReviewBeneficiaries — Phase 3.2A + Patch 3.2A.1
  // ================================================================
  async bulkReview(ctx: AuthContext, items: BulkReviewItemInput[]) {
    if (!items.length) {
      throw new ApiError('BENEFICIARY_BULK_EMPTY', 'لا توجد عناصر لمراجعتها بالجملة', 400);
    }

    const success: { beneficiaryId: string; approvedCount: number; rejectedCount: number }[] = [];
    const failed: { beneficiaryId: string; code: string; error: string }[] = [];
    const associationIdsToAllocate = new Set<string>();
    const allocationEventIds = new Map<string, string[]>();

    // كل عنصر **معاملته الذرّية المستقلة**: قاعدة "كل شيء أو لا شيء" تبقى
    // محصورة داخل العنصر الواحد، لا عبر الدفعة. فشل عنصر لا يُرجِع أي
    // عنصر نجح قبله ولا يوقف من بعده — يطابق `bulkReviewBeneficiaries`
    // القديمة حرفيًا (try/catch حول كل عنصر داخل forEach).
    for (const item of items) {
      try {
        const outcome = await this.runReviewTransaction(ctx, item.beneficiaryId, item);
        success.push({
          beneficiaryId: item.beneficiaryId,
          approvedCount: outcome.result.approvedCount,
          rejectedCount: outcome.result.rejectedCount,
        });

        if (!outcome.replayed) {
          await this.audit.log(this.actor(ctx), 'BENEFICIARY_REVIEWED', 'beneficiaries', item.beneficiaryId, {
            decision: outcome.result.beneficiaryDecision,
            approvedCount: outcome.result.approvedCount,
            rejectedCount: outcome.result.rejectedCount,
            bulk: true,
          });

          if (
            outcome.result.beneficiaryDecision === BeneficiaryReviewStatus.APPROVED &&
            outcome.result.approvedCount > 0
          ) {
            // Patch 3.2A.1: تُجمَع الجمعيات فقط، ولا يُشغَّل التخصيص هنا.
            associationIdsToAllocate.add(outcome.result.associationId);
            if (outcome.allocationEventId) {
              const ids = allocationEventIds.get(outcome.result.associationId) ?? [];
              ids.push(outcome.allocationEventId);
              allocationEventIds.set(outcome.result.associationId, ids);
            }
          }
        }
      } catch (error) {
        const apiError = error instanceof ApiError ? error : null;
        failed.push({
          beneficiaryId: item.beneficiaryId,
          code: apiError?.code ?? 'BENEFICIARY_BULK_ITEM_FAILED',
          // لا تسريب لأي خطأ Prisma/Postgres خام: الرسالة تُؤخذ فقط من
          // ApiError المعروف، وأي شيء آخر يُستبدَل برسالة عامة (ويُسجَّل
          // داخليًا فقط) — نفس سياسة HttpExceptionFilter.
          error: apiError?.message ?? 'تعذّر تنفيذ قرار المراجعة لهذا العنصر',
        });
        if (!apiError) {
          this.logger.error(
            `فشل غير متوقَّع في عنصر مراجعة بالجملة (beneficiaryId=${item.beneficiaryId}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }

    // Patch 3.2A.1 — تشغيل واحد لكل **جمعية فريدة** بعد انتهاء الدفعة
    // كاملة، لا مرة لكل مستفيد. فشل التخصيص لجمعية لا يحوّل أيًّا من
    // عناصرها الناجحة إلى failed.
    const allocationWarnings: { associationId: string; error: string }[] = [];
    for (const associationId of associationIdsToAllocate) {
      const warning = await this.fireAllocationTrigger(associationId, allocationEventIds.get(associationId) ?? []);
      if (warning) allocationWarnings.push({ associationId, error: warning });
    }

    await this.audit.log(this.actor(ctx), 'BENEFICIARY_BULK_REVIEWED', 'beneficiaries', null, {
      attempted: items.length,
      succeeded: success.length,
      failed: failed.length,
      associationsTriggered: associationIdsToAllocate.size,
    });

    return {
      ok: true as const,
      success,
      failed,
      ...(allocationWarnings.length ? { allocationWarnings } : {}),
    };
  }

  /**
   * جوهر `reviewBeneficiaryNeeds_` — معاملة واحدة ذرّية:
   * idempotency claim → قفل صف المستفيد (`FOR UPDATE`) → تحقق كامل قبل أي
   * كتابة → كتابة قرار المستفيد وكل احتياجاته → تخزين نتيجة opId.
   */
  private async runReviewTransaction(ctx: AuthContext, id: string, input: ReviewInput) {
    const decision = input.beneficiaryDecision;
    if (decision !== 'APPROVED' && decision !== 'REJECTED') {
      throw new ApiError('BENEFICIARY_INVALID_DECISION', 'قرار المستفيد يجب أن يكون APPROVED أو REJECTED', 400);
    }

    // سبب رفض المستفيد **إلزامي** عند الرفض (requiredIfRejected_)، ويُهمَل
    // تمامًا عند الاعتماد.
    const beneficiaryRejectReason = decision === 'REJECTED' ? requireRejectReason(input.beneficiaryRejectReason) : '';

    const requestedDecisions = input.needDecisions ?? [];
    const scope = `beneficiary-review:${id}`;
    const payload = { id, decision, beneficiaryRejectReason, needDecisions: requestedDecisions };

    return prisma.$transaction(async (tx) => {
      const claim = await this.idempotency.claim<ReviewOutcome>(tx, ctx.accountId, scope, input.opId, payload);
      if (!claim.claimed) return { replayed: true as const, result: claim.existingResponse!, allocationEventId: null as string | null };
      await this.lockParticipationForBeneficiaryWrite(tx, ctx, id);

      // `SELECT ... FOR UPDATE` — مراجعتان متزامنتان لنفس المستفيد
      // تتسلسلان هنا؛ الثانية ترى الحالة المبتوتة وتُرفض بـ409 نظيف.
      const locked = await this.lockBeneficiary(tx, id);
      if (!locked) throw beneficiaryNotFound();

      const currentStatus = locked.review_status as BeneficiaryReviewStatus;
      await this.assertNoInformationRequest(tx, id);
      // `assertBeneficiaryReviewTransition_`: UNDER_REVIEW وحدها قابلة
      // للانتقال؛ APPROVED/REJECTED نهائيتان بلا حلقة ذاتية ولا رجوع.
      if (isFinalReviewStatus(currentStatus)) {
        throw new ApiError('BENEFICIARY_ALREADY_REVIEWED', 'سبق البتّ نهائيًا في مراجعة هذا المستفيد', 409);
      }

      const allNeeds = await tx.beneficiaryNeed.findMany({ where: { beneficiaryId: id } });
      const needById = new Map(allNeeds.map((n) => [n.id, n]));
      const pendingNeeds = allNeeds.filter((n) => n.decisionStatus === NeedDecisionStatus.PENDING);
      if (pendingNeeds.length === 0) {
        throw new ApiError('BENEFICIARY_NO_PENDING_NEEDS', 'لا توجد احتياجات بانتظار المراجعة لهذا المستفيد', 409);
      }

      // ---- تحقق كامل أولًا: أول خطأ يوقف العملية قبل أي كتابة ----
      const resolved: { needId: string; decision: NeedDecisionStatus; rejectReason: string }[] = [];
      const seen = new Set<string>();

      for (const entry of requestedDecisions) {
        if (seen.has(entry.needId)) {
          throw new ApiError('BENEFICIARY_NEED_DUPLICATE_DECISION', `الاحتياج «${entry.needId}» مكرَّر أكثر من مرة في نفس الطلب`, 400);
        }
        seen.add(entry.needId);

        const need = needById.get(entry.needId);
        if (!need) throw new ApiError('BENEFICIARY_NEED_NOT_FOUND', `احتياج غير موجود لهذا المستفيد: ${entry.needId}`, 404);
        if (need.decisionStatus !== NeedDecisionStatus.PENDING) {
          throw new ApiError(
            'BENEFICIARY_NEED_ALREADY_DECIDED',
            `سبق اتخاذ قرار لهذا الاحتياج (${need.deviceType}) — لا يمكن إعادة تقرير احتياج محسوم`,
            409,
          );
        }

        // رفض المستفيد يفرض رفض كل احتياجاته بصرف النظر عمّا أُرسل.
        const needDecision =
          decision === 'REJECTED' ? NeedDecisionStatus.REJECTED : toNeedDecision(entry.decision, need.deviceType);

        // سبب رفض الاحتياج الفردي **اختياري دائمًا** — لا يُرفض القرار لغيابه.
        const rejectReason =
          needDecision === NeedDecisionStatus.REJECTED ? cleanText(entry.rejectReason, BENEFICIARY_LIMITS.rejectReason) : '';

        resolved.push({ needId: need.id, decision: needDecision, rejectReason });
      }

      for (const need of pendingNeeds) {
        if (seen.has(need.id)) continue;
        if (decision === 'REJECTED') {
          // رفض المستفيد يغلق كل احتياجاته المعلَّقة تلقائيًا.
          resolved.push({ needId: need.id, decision: NeedDecisionStatus.REJECTED, rejectReason: beneficiaryRejectReason });
        } else {
          throw new ApiError(
            'BENEFICIARY_NEED_DECISION_MISSING',
            `يجب البتّ في كل احتياجات المستفيد المعلَّقة قبل اعتماده — لم يُذكر قرار للاحتياج: ${need.deviceType}`,
            400,
          );
        }
      }

      // سبب موحَّد واحد لكل احتياجات مستفيد مرفوض — بما فيها ما أُرسل له
      // سبب فردي صراحةً (Phase 3.1 القسم 0). لا أسباب متفرقة.
      if (decision === 'REJECTED') {
        for (const item of resolved) item.rejectReason = beneficiaryRejectReason;
      }

      const approvedCount = resolved.filter((r) => r.decision === NeedDecisionStatus.APPROVED).length;

      // اعتماد المستفيد يستلزم احتياجًا معتمدًا واحدًا على الأقل — أي
      // "كل الاحتياجات مرفوضة" يستحيل معه الاعتماد، فينتهي المستفيد
      // مرفوضًا حتمًا. الشرط مفروض لحظة الاعتماد لا كملاحظة استعلام.
      if (decision === 'APPROVED' && approvedCount === 0) {
        throw new ApiError(
          'BENEFICIARY_ALL_NEEDS_REJECTED',
          'لا يمكن قبول المستفيد نهائيًا دون اعتماد احتياج واحد على الأقل',
          400,
        );
      }

      // ---- الكتابة الفعلية (بعد اكتمال كل التحقق) ----
      const now = new Date();
      const finalStatus = decision === 'APPROVED' ? BeneficiaryReviewStatus.APPROVED : BeneficiaryReviewStatus.REJECTED;

      await tx.beneficiary.update({
        where: { id },
        data: {
          reviewStatus: finalStatus,
          beneficiaryRejectReason: decision === 'REJECTED' ? beneficiaryRejectReason : null,
          reviewedById: ctx.accountId,
          reviewedAt: now,
        },
      });

      for (const item of resolved) {
        await tx.beneficiaryNeed.update({
          where: { id: item.needId },
          data: {
            decisionStatus: item.decision,
            rejectReason: item.decision === NeedDecisionStatus.REJECTED ? item.rejectReason || null : null,
            reviewedById: ctx.accountId,
            reviewedAt: now,
            // اعتماد الاحتياج يُنشئ **استحقاقًا معتمدًا** فورًا — حقيقة
            // بيانات/أعمال بحتة، مستقلة تمامًا عن توفر أي جهاز في أي
            // مخزون (لا يوجد فحص مخزون هنا، ولا مخزون أصلًا في NODE-3).
            fulfillmentStatus: item.decision === NeedDecisionStatus.APPROVED ? NeedFulfillmentStatus.APPROVED_ENTITLEMENT : null,
          },
        });
      }

      const result: ReviewOutcome = {
        beneficiaryId: id,
        beneficiaryDecision: finalStatus,
        approvedCount,
        rejectedCount: resolved.length - approvedCount,
        associationId: locked.association_id,
      };
      const allocationEventId = approvedCount > 0 ? (await tx.outboxEvent.create({ data: {
        type: OutboxEventType.ALLOCATION_RETRY_DUE,
        payload: { associationId: locked.association_id, source: 'beneficiary-review', beneficiaryId: id },
      } })).id : null;
      await this.idempotency.complete(tx, ctx.accountId, scope, input.opId, result);
      return { replayed: false as const, result, allocationEventId };
    });
  }

  // ================================================================
  // Approved beneficiary MAIN/RESERVE policy and immutable replacement
  // ================================================================
  async setListDecision(ctx: AuthContext, id: string, listType: BeneficiaryListType, listRank: number | undefined, reasonRaw: string, opId: string) {
    const reason = requiredText(reasonRaw, 'سبب قرار القائمة', 1000);
    const outcome = await prisma.$transaction(async (tx) => {
      const claim = await this.idempotency.claim<{ ok: true }>(tx, ctx.accountId, 'beneficiary-list-decision', opId, { id, listType, listRank: listRank ?? null, reason });
      if (!claim.claimed) return { response: claim.existingResponse!, associationId: null as string | null, triggerAllocation: false, allocationEventId: null as string | null };
      await this.lockParticipationForBeneficiaryWrite(tx, ctx, id);
      await tx.$queryRaw`SELECT id FROM beneficiaries WHERE id=${id}::uuid FOR UPDATE`;
      const beneficiary = await tx.beneficiary.findUnique({ where: { id } });
      if (!beneficiary || beneficiary.reviewStatus !== BeneficiaryReviewStatus.APPROVED) throw new ApiError('BENEFICIARY_LIST_INELIGIBLE', 'المستفيد غير معتمد للقائمة', 409);
      if ((listType === BeneficiaryListType.MAIN || listType === BeneficiaryListType.RESERVE) && (!listRank || listRank < 1)) throw new ApiError('BENEFICIARY_LIST_RANK_REQUIRED', 'ترتيب القائمة مطلوب', 400);
      await tx.beneficiary.update({ where: { id }, data: { listType, listRank: listType === BeneficiaryListType.REJECTED ? null : listRank, listReason: reason, listApprovedAt: new Date(), listApprovedById: ctx.accountId } });
      await tx.auditLog.create({ data: { actorAccountId: ctx.accountId, actorRole: ctx.role, action: 'BENEFICIARY_LIST_DECIDED', entityType: 'beneficiaries', entityId: id, associationId: beneficiary.associationId, metadata: { listType, listRank: listRank ?? null, reason } } });
      const response = { ok: true as const };
      const allocationEventId = listType === BeneficiaryListType.MAIN ? (await tx.outboxEvent.create({ data: {
        type: OutboxEventType.ALLOCATION_RETRY_DUE,
        payload: { associationId: beneficiary.associationId, source: 'beneficiary-list-decision', beneficiaryId: id },
      } })).id : null;
      await this.idempotency.complete(tx, ctx.accountId, 'beneficiary-list-decision', opId, response);
      return { response, associationId: beneficiary.associationId, triggerAllocation: listType === BeneficiaryListType.MAIN, allocationEventId };
    });
    if (outcome.triggerAllocation && outcome.associationId) await this.fireAllocationTrigger(outcome.associationId, [outcome.allocationEventId].filter((eventId): eventId is string => !!eventId));
    return outcome.response;
  }

  async promoteReserve(ctx: AuthContext, id: string, listRank: number | undefined, reasonRaw: string, opId: string) {
    const reason = requiredText(reasonRaw, 'سبب الترقية', 1000);
    return prisma.$transaction(async (tx) => {
      const claim = await this.idempotency.claim<{ ok: true }>(tx, ctx.accountId, 'beneficiary-reserve-promotion', opId, { id, listRank: listRank ?? null, reason }); if (!claim.claimed) return claim.existingResponse!;
      await this.lockParticipationForBeneficiaryWrite(tx, ctx, id);
      await tx.$queryRaw`SELECT id FROM beneficiaries WHERE id=${id}::uuid FOR UPDATE`;
      const beneficiary = await tx.beneficiary.findUnique({ where: { id } });
      if (!beneficiary || beneficiary.listType !== BeneficiaryListType.RESERVE || beneficiary.reviewStatus !== BeneficiaryReviewStatus.APPROVED) throw new ApiError('BENEFICIARY_NOT_RESERVE', 'المستفيد ليس احتياطيًا معتمدًا', 409);
      await tx.beneficiary.update({ where: { id }, data: { listType: BeneficiaryListType.MAIN, listRank: listRank ?? beneficiary.listRank, listReason: reason, listApprovedAt: new Date(), listApprovedById: ctx.accountId } });
      await tx.auditLog.create({ data: { actorAccountId: ctx.accountId, actorRole: ctx.role, associationId: beneficiary.associationId, action: 'BENEFICIARY_RESERVE_PROMOTED', entityType: 'beneficiaries', entityId: id, metadata: { reason, listRank: listRank ?? beneficiary.listRank } } });
      const response = { ok: true as const }; await this.idempotency.complete(tx, ctx.accountId, 'beneficiary-reserve-promotion', opId, response); return response;
    });
  }

  async replaceBeneficiary(ctx: AuthContext, oldId: string, newId: string, escalationCaseId: string, reasonRaw: string, opId: string) {
    const reason = requiredText(reasonRaw, 'سبب الاستبدال', 1000);
    return prisma.$transaction(async (tx) => {
      const claim = await this.idempotency.claim<{ ok: true; replacementId: string }>(tx, ctx.accountId, 'beneficiary-replacement', opId, { oldId, newId, escalationCaseId, reason }); if (!claim.claimed) return claim.existingResponse!;
      await this.lockParticipationForBeneficiaryWrite(tx, ctx, oldId);
      await tx.$queryRaw`SELECT id FROM beneficiaries WHERE id IN (${oldId}::uuid, ${newId}::uuid) ORDER BY id FOR UPDATE`;
      const [oldBeneficiary, newBeneficiary, escalation] = await Promise.all([tx.beneficiary.findUnique({ where: { id: oldId } }), tx.beneficiary.findUnique({ where: { id: newId } }), tx.escalationCase.findUnique({ where: { id: escalationCaseId } })]);
      if (!oldBeneficiary || !newBeneficiary || oldBeneficiary.associationId !== newBeneficiary.associationId) throw new ApiError('BENEFICIARY_REPLACEMENT_INVALID', 'المستفيدان غير موجودين ضمن الجمعية نفسها', 409);
      if (newBeneficiary.listType !== BeneficiaryListType.RESERVE || newBeneficiary.reviewStatus !== BeneficiaryReviewStatus.APPROVED) throw new ApiError('REPLACEMENT_NOT_ELIGIBLE_RESERVE', 'البديل يجب أن يكون احتياطيًا معتمدًا', 409);
      if (!escalation || escalation.associationId !== oldBeneficiary.associationId || escalation.status !== EscalationStatus.APPROVED) throw new ApiError('REPLACEMENT_NOT_AUTHORIZED', 'الاستبدال يحتاج تصعيدًا معتمدًا من زاد', 409);
      const [activeAllocations, custody] = await Promise.all([
        tx.deviceAllocation.count({ where: { beneficiaryId: oldId, status: DeviceAllocationStatus.ACTIVE } }),
        tx.deliveryMission.count({ where: { beneficiaryId: oldId, status: { in: [DeliveryStatus.OUT_WITH_DELEGATE, DeliveryStatus.DEFERRED, DeliveryStatus.PENDING_RETURN_APPROVAL, DeliveryStatus.PENDING_DELIVERY_APPROVAL] } } }),
      ]);
      if (activeAllocations || custody) throw new ApiError('REPLACEMENT_CUSTODY_CONFLICT', 'لا يمكن الاستبدال قبل إغلاق العهدة والإرجاع والتسوية', 409);
      const replacement = await tx.beneficiaryReplacement.create({ data: { associationId: oldBeneficiary.associationId, oldBeneficiaryId: oldId, newBeneficiaryId: newId, escalationCaseId, reason, authorizedById: ctx.accountId } });
      await tx.beneficiary.update({ where: { id: oldId }, data: { listType: BeneficiaryListType.REJECTED, listRank: null, listReason: reason, listApprovedAt: new Date(), listApprovedById: ctx.accountId } });
      await tx.beneficiary.update({ where: { id: newId }, data: { listType: BeneficiaryListType.MAIN, listRank: oldBeneficiary.listRank, listReason: reason, listApprovedAt: new Date(), listApprovedById: ctx.accountId } });
      await tx.auditLog.create({ data: { actorAccountId: ctx.accountId, actorRole: ctx.role, associationId: oldBeneficiary.associationId, action: 'BENEFICIARY_REPLACED', entityType: 'beneficiary_replacements', entityId: replacement.id, metadata: { oldId, newId, escalationCaseId, reason } } });
      const response = { ok: true as const, replacementId: replacement.id }; await this.idempotency.complete(tx, ctx.accountId, 'beneficiary-replacement', opId, response); return response;
    });
  }

  // ================================================================
  // أدوات داخلية
  // ================================================================

  /**
   * البذرة تُستدعى **بعد** التزام معاملة المراجعة حصرًا، وفشلها لا يُسقط
   * قرارًا نجح فعليًا — يُلتقَط ويُعاد كتحذير فقط (نفس عزل audit).
   */
  private async fireAllocationTrigger(associationId: string, eventIds: string[]): Promise<string | null> {
    try {
      await this.allocationTrigger.triggerForAssociation(associationId);
      if (eventIds.length > 0) {
        try {
          await prisma.outboxEvent.updateMany({ where: { id: { in: eventIds }, status: OutboxEventStatus.PENDING }, data: { status: OutboxEventStatus.PROCESSED, processedAt: new Date() } });
        } catch (error) {
          this.logger.warn(`نجح التخصيص لكن تعذّر إغلاق أحداثه للجمعية ${associationId}؛ ستُعاد بأمان: ${String(error)}`);
        }
      }
      return null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`نجح قرار المراجعة فعليًا لكن فشلت إشارة التخصيص للجمعية ${associationId}: ${message}`);
      return message;
    }
  }

  private async assertNoInformationRequest(tx: Prisma.TransactionClient, id: string) {
    if (await tx.beneficiaryInformationRequest.findFirst({ where: { beneficiaryId: id, status: { in: ['OPEN', 'SUBMITTED'] } }, select: { id: true } })) {
      throw new ApiError('BENEFICIARY_INFORMATION_PENDING', 'يوجد طلب استكمال نشط؛ استخدم مسار الرد والمراجعة قبل تعديل الأسرة أو البت في احتياجاتها', 409);
    }
  }

  private async lockParticipationForBeneficiaryWrite(tx: Prisma.TransactionClient, ctx: AuthContext, id: string) {
    const beneficiary = await tx.beneficiary.findUnique({ where: { id }, select: { associationId: true } });
    if (!beneficiary) throw beneficiaryNotFound();
    this.assertTenantAccess(ctx, beneficiary.associationId);
    await assertAdminAssociationScope(await lockAdminApplicationScope(tx, ctx), beneficiary.associationId, tx);
    await lockParticipationForOperationalWrite(tx, beneficiary.associationId);
  }

  private async lockBeneficiary(tx: Prisma.TransactionClient, id: string, associationId?: string) {
    const rows = await tx.$queryRaw<
      {
        id: string;
        review_status: string;
        association_id: string;
        latitude: Prisma.Decimal | null;
        longitude: Prisma.Decimal | null;
        need_priority: number | null;
        three_device_reason: string | null;
      }[]
    >`
      SELECT id, review_status, association_id, latitude, longitude, need_priority, three_device_reason
      FROM beneficiaries WHERE id = ${id}::uuid AND archived_at IS NULL
        ${associationId ? Prisma.sql`AND association_id = ${associationId}::uuid` : Prisma.empty}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  /**
   * `findPossibleDuplicateBeneficiary_` — نفس الاسم بعد التطبيع + نفس
   * المدينة، ضمن **نفس الجمعية حصرًا**، مع استثناء السجل نفسه عند التعديل.
   *
   * تنبيه **غير حاجب**: الحفظ ينجح كما هو (201/200)، ويُرفَق التنبيه في
   * الرد فقط — تمامًا كـ`result.possibleDuplicateWarning` القديمة التي
   * تعرضها الواجهة كـtoast تحذيري لا كنافذة مانعة.
   *
   * التطبيع (`trim` + توحيد المسافات + حالة صغيرة) يُنفَّذ داخل SQL بنفس
   * منطق `normalizeNameForMatch_` حتى تتم المطابقة في القاعدة لا بسحب كل
   * صفوف الجمعية إلى التطبيق. النطاق مقيَّد بـ`association_id` في شرط
   * الاستعلام نفسه، فلا يمكن أن يقرأ صف جمعية أخرى إطلاقًا.
   */
  private async findPossibleDuplicate(
    tx: Prisma.TransactionClient,
    associationId: string,
    name: string,
    city: string,
    excludeId: string | null,
  ): Promise<PossibleDuplicateWarning | null> {
    const normalizedName = normalizeNameForMatch(name);
    if (!normalizedName) return null;

    const rows = await tx.$queryRaw<{ public_code: string }[]>`
      SELECT public_code FROM beneficiaries
      WHERE association_id = ${associationId}::uuid
        AND archived_at IS NULL
        AND (${excludeId}::uuid IS NULL OR id <> ${excludeId}::uuid)
        AND lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = ${normalizedName}
        AND city = ${city}
      ORDER BY created_at ASC
      LIMIT 1
    `;

    const match = rows[0];
    if (!match) return null;

    // الرسالة تذكر الرمز العام البشري فقط — لا UUID داخلي إطلاقًا.
    return {
      publicCode: match.public_code,
      message: `تنبيه: يوجد مستفيد آخر بنفس الاسم والمدينة (رقم ${match.public_code}) — تأكد أنه ليس تكرارًا قبل المتابعة`,
    };
  }

  /**
   * `findConfirmedDuplicateBeneficiary_` — نفس رقم الجوال (الأساسي أو
   * الإضافي) لمستفيد آخر ضمن **نفس الجمعية فقط**؛ لا يفحص جمعيات أخرى
   * إطلاقًا فلا يكشف بياناتها.
   */
  private async assertNoConfirmedDuplicate(
    tx: Prisma.TransactionClient,
    associationId: string,
    phone: string,
    secondaryPhone: string | null,
    excludeId: string | null,
  ) {
    const candidates = [phone, ...(secondaryPhone ? [secondaryPhone] : [])];
    const duplicate = await tx.beneficiary.findFirst({
      where: {
        associationId,
        archivedAt: null,
        ...(excludeId ? { id: { not: excludeId } } : {}),
        OR: [{ phone: { in: candidates } }, { secondaryPhone: { in: candidates } }],
      },
      select: { id: true },
    });
    if (duplicate) {
      throw new ApiError(
        'BENEFICIARY_DUPLICATE_PHONE',
        'يوجد مستفيد آخر بنفس رقم الجوال لدى هذه الجمعية بالفعل — تحقق من عدم تكرار الإضافة',
        409,
      );
    }
  }

  /** عدّادات الاحتياجات لكل مستفيد في الصفحة — استعلام تجميعي واحد، لا N+1. */
  private async needCountsByBeneficiary(
    ids: string[],
  ): Promise<Record<string, { needsTotal: number; needsPending: number; needsApproved: number; needsRejected: number }>> {
    const result: Record<string, { needsTotal: number; needsPending: number; needsApproved: number; needsRejected: number }> = {};
    for (const id of ids) result[id] = { needsTotal: 0, needsPending: 0, needsApproved: 0, needsRejected: 0 };
    if (ids.length === 0) return result;

    const grouped = await prisma.beneficiaryNeed.groupBy({
      by: ['beneficiaryId', 'decisionStatus'],
      where: { beneficiaryId: { in: ids } },
      _count: { _all: true },
    });

    for (const row of grouped) {
      const bucket = result[row.beneficiaryId];
      if (!bucket) continue;
      const count = row._count._all;
      bucket.needsTotal += count;
      if (row.decisionStatus === NeedDecisionStatus.PENDING) bucket.needsPending += count;
      else if (row.decisionStatus === NeedDecisionStatus.APPROVED) bucket.needsApproved += count;
      else if (row.decisionStatus === NeedDecisionStatus.REJECTED) bucket.needsRejected += count;
    }
    return result;
  }

  /** نطاق الاستعلام: ASSOCIATION مقيَّد بجمعيته حصرًا؛ ADMIN حر (أو مُصفّى اختياريًا). */
  private resolveTenantScope(ctx: AuthContext, requested?: string): string | undefined {
    if (ctx.role === AccountRole.ASSOCIATION) {
      if (!ctx.associationId) throw authForbidden();
      return ctx.associationId;
    }
    return requested || undefined;
  }

  /** جمعية الكتابة: من AuthContext لفاعل ASSOCIATION، ومن الطلب لِADMIN. */
  async intakeStatus(ctx: AuthContext) {
    if (ctx.role !== AccountRole.ASSOCIATION || !ctx.associationId) throw authForbidden();
    const [association, count] = await Promise.all([
      prisma.association.findUnique({ where: { id: ctx.associationId }, select: { beneficiaryLimit: true } }),
      prisma.beneficiary.count({ where: { associationId: ctx.associationId, archivedAt: null } }),
    ]);
    if (!association) throw beneficiaryNotFound();
    return { limit: association.beneficiaryLimit, count, remaining: Math.max(0, association.beneficiaryLimit - count) };
  }

  private async assertAvailablePriorities(tx: Prisma.TransactionClient, associationId: string, priorities: (number | null)[], excludeId?: string, additional = 0) {
    // One tenant-scoped lock, before phone/entity locks in every write path.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`beneficiary-priority:${associationId}`}, 0))`;
    const associations = await tx.$queryRaw<{ beneficiary_limit: number }[]>`SELECT beneficiary_limit FROM associations WHERE id=${associationId}::uuid FOR UPDATE`;
    if (!associations[0]) throw new ApiError('BENEFICIARY_ASSOCIATION_NOT_FOUND', 'الجمعية غير موجودة', 404);
    const limit = associations[0].beneficiary_limit;
    if (additional > 0) {
      const count = await tx.beneficiary.count({ where: { associationId, archivedAt: null } });
      if (count + additional > limit) throw new ApiError('BENEFICIARY_LIMIT_REACHED', `الحد المسموح لهذه الجمعية ${limit} أسرة؛ المسجل ${count} والمتاح ${Math.max(0, limit - count)}. يلزم إذن الإدارة لزيادة العدد`, 409);
    }
    const values = priorities.filter((value): value is number => value !== null);
    for (const value of values) validateNeedPriority(value, limit);
    if (!values.length) return;
    const conflict = await tx.beneficiary.findFirst({ where: { associationId, archivedAt: null, needPriority: { in: values }, ...(excludeId ? { id: { not: excludeId } } : {}) }, select: { needPriority: true } });
    if (conflict) throw new ApiError('BENEFICIARY_PRIORITY_DUPLICATE', `ترتيب الحاجة مستخدم لأسرة أخرى؛ اختر ترتيبًا غير مكرر من 1 إلى ${limit}`, 409);
  }

  private resolveWriteAssociation(ctx: AuthContext, requested?: string): string {
    if (ctx.role === AccountRole.ASSOCIATION) {
      if (!ctx.associationId) throw authForbidden();
      return ctx.associationId;
    }
    const associationId = String(requested ?? '').trim();
    if (!associationId) throw new ApiError('BENEFICIARY_ASSOCIATION_REQUIRED', 'اختر جمعية صحيحة', 400);
    return associationId;
  }

  private assertTenantAccess(ctx: AuthContext, associationId: string) {
    if (ctx.role === AccountRole.ASSOCIATION && ctx.associationId !== associationId) {
      // 404 لا 403: فاعل ASSOCIATION لا يجوز أن يستدل حتى على **وجود**
      // سجل لدى جمعية أخرى (منع تعداد المعرّفات).
      throw beneficiaryNotFound();
    }
  }

  private actor(ctx: AuthContext) {
    return { id: ctx.accountId, role: ctx.role, associationId: ctx.associationId };
  }

  /** يطابق `buildBeneficiaryFieldValues_` — تحقق صيغة بحت، بلا أي قراءة/كتابة قرار. */
  private async buildFieldValues(input: BeneficiaryWriteInput, existing: { region: string; city: string; maritalStatus: string; needPriority?: number | null; threeDeviceReason?: string | null; socialSecurity?: boolean; income?: Prisma.Decimal | null } | null, references?: ImportReference[]) {
    const phone = normalizeSaudiPhone(input.phone);
    const secondaryPhone = input.phone2 ? normalizeSaudiPhone(input.phone2) : null;
    if ((!existing || input.socialSecurity !== undefined) && typeof input.socialSecurity !== 'boolean') {
      throw new ApiError('BENEFICIARY_SOCIAL_SECURITY_REQUIRED', 'أجب عن سؤال الاستفادة من الضمان الاجتماعي بنعم أو لا', 400);
    }
    if ((!existing || input.income !== undefined) && (typeof input.income !== 'number' || !Number.isFinite(input.income))) {
      throw new ApiError('BENEFICIARY_INCOME_REQUIRED', 'أدخل دخل المستفيد بالريال، واكتب 0 إذا لم يكن له دخل', 400);
    }

    const region = String(input.region ?? '').trim(), city = String(input.city ?? '').trim();
    const regionRow = references?.find(row => row.type === 'REGION' && row.value === region && row.parentId === null);
    if (references && (!regionRow || !references.some(row => row.type === 'CITY' && row.value === city && row.parentId === regionRow.id))) throw new ApiError('APPLICATION_INVALID_REFERENCE', 'اختر منطقة ومدينة تابعتين لبعضهما من القوائم المعتمدة', 400);
    const place = references ? { region, city } : await validateRegionCity(input.region, input.city);
    const maritalStatus = references ? requiredText(input.socialStatus, 'الحالة الاجتماعية', 80) : await validateSocialStatus(input.socialStatus, existing?.maritalStatus);
    if (references && !references.some(row => row.type === 'SOCIAL_STATUS' && row.value === maritalStatus)) throw new ApiError('BENEFICIARY_INVALID_REFERENCE', `الحالة الاجتماعية «${maritalStatus}» غير معروفة؛ اختر من القائمة`, 400);

    return {
      name: requiredText(input.name, 'اسم المستفيد', BENEFICIARY_LIMITS.name),
      region: place.region,
      city: place.city,
      district: requiredText(input.district, 'الحي', BENEFICIARY_LIMITS.district),
      // NODE-3.1 — `address`/`landmark` غير مذكورين هنا إطلاقًا: لم يعودا
      // حقلَي إدخال، ولا يُكتَب إليهما من أي مسار REST. عند الإنشاء يبقى
      // `address` على قيمته الافتراضية في القاعدة ('') و`landmark` على
      // `null`؛ وعند التعديل تبقى قيمتهما التاريخية سليمة لأن مفتاحهما لا
      // يظهر في `data` أصلًا. (انحراف مقصود عن Legacy — راجع BENEFICIARIES.md.)
      phone,
      secondaryPhone,
      familyCount: boundedInt(input.familyCount, BENEFICIARY_LIMITS.familyCountMin, BENEFICIARY_LIMITS.familyCountMax, 'عدد الأفراد'),
      socialSecurity: input.socialSecurity ?? existing?.socialSecurity ?? false,
      maritalStatus,
      income: new Prisma.Decimal(
        boundedInt(input.income ?? Number(existing?.income ?? 0), BENEFICIARY_LIMITS.incomeMin, BENEFICIARY_LIMITS.incomeMax, 'مبلغ الدخل'),
      ),
      notes: cleanText(input.notes, BENEFICIARY_LIMITS.notes) || null,
      needPriority: input.needPriority === undefined ? existing?.needPriority ?? null : validateNeedPriority(input.needPriority),
      threeDeviceReason: input.threeDeviceReason === undefined ? existing?.threeDeviceReason ?? null : validateThreeDeviceReason(0, input.threeDeviceReason),
    };
  }
}

// ================================================================
// دوال مساعدة على مستوى الوحدة
// ================================================================

function beneficiaryNotFound(): ApiError {
  return new ApiError('BENEFICIARY_NOT_FOUND', 'المستفيد غير موجود', 404);
}

function needsLocked(): ApiError {
  return new ApiError(
    'BENEFICIARY_NEEDS_LOCKED',
    'تم اتخاذ قرار مراجعة نهائي لهذا المستفيد، ولا يمكن تعديل احتياجاته بعد ذلك',
    409,
  );
}

/**
 * `requiredIfRejected_` — سبب رفض المستفيد إلزامي فعلًا عند الرفض.
 * كود خطأ مخصَّص (لا `BadRequestException` عام) حتى تستطيع الواجهة
 * والمراجعة بالجملة تمييز هذا السبب تحديدًا عن أي خطأ تحقق آخر.
 * فراغ/مسافات فقط = غياب (cleanText يقصّ المسافات أولًا).
 */
function requireRejectReason(value: unknown): string {
  const cleaned = cleanText(value, BENEFICIARY_LIMITS.rejectReason);
  if (!cleaned) {
    throw new ApiError('BENEFICIARY_REJECTION_REASON_REQUIRED', 'سبب رفض المستفيد إلزامي عند الرفض', 400);
  }
  return cleaned;
}

function requiresNeed(): ApiError {
  return new ApiError('BENEFICIARY_REQUIRES_NEED', 'اختر احتياجًا واحدًا على الأقل من الأنواع المتاحة', 400);
}

function isFinalReviewStatus(status: BeneficiaryReviewStatus): boolean {
  return status === BeneficiaryReviewStatus.APPROVED || status === BeneficiaryReviewStatus.REJECTED;
}

/**
 * `validateNewNeedDeviceTypes_` — قائمة غير فارغة، كل قيمة ضمن الأنواع
 * الثلاثة المعتمدة، والتكرار داخل الطلب يُدمَج بلا خطأ (uniqueTypes).
 *
 * ملاحظة "القيم التاريخية": عمود `device_type` هو enum من ثلاث قيم فقط
 * (`DeviceType` الموحَّد في NODE-0.1)، ولا توجد أي قيمة تاريخية أخرى
 * ممكنة على `beneficiary_needs` — القيد القديم نفسه كان محصورًا في
 * `NEW_NEED_DEVICE_TYPES` الثلاثة. النطاق الأوسع تاريخيًا يخصّ
 * `device_units`/`receipt_items` وحدهما، ولهما بالفعل حقل أرشيف نصي
 * منفصل `legacyDeviceTypeText` (NODE-0.1) — لا علاقة له بالاحتياجات.
 */
function validateNewNeedDeviceTypes(deviceTypes: DeviceType[] | undefined | null): DeviceType[] {
  if (!Array.isArray(deviceTypes) || deviceTypes.length === 0) throw requiresNeed();
  const unique: DeviceType[] = [];
  for (const type of deviceTypes) {
    if (!NEW_NEED_DEVICE_TYPES.includes(type)) {
      throw new ApiError('BENEFICIARY_INVALID_DEVICE_TYPE', `نوع جهاز غير مسموح به في احتياج جديد: «${type}»`, 400);
    }
    if (!unique.includes(type)) unique.push(type);
  }
  if (unique.length === 0) throw requiresNeed();
  return unique;
}

function toNeedDecision(decision: string, deviceType: DeviceType): NeedDecisionStatus {
  if (decision === 'APPROVED') return NeedDecisionStatus.APPROVED;
  if (decision === 'REJECTED') return NeedDecisionStatus.REJECTED;
  throw new ApiError('BENEFICIARY_INVALID_DECISION', `قرار الاحتياج (${deviceType}) يجب أن يكون APPROVED أو REJECTED`, 400);
}

/** يطابق `boundedNumber_` — يرفض غير الرقمي/خارج المدى بدل قصّه بصمت. */
function boundedInt(value: unknown, min: number, max: number, label: string): number {
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > max) {
    throw new ApiError('BENEFICIARY_VALUE_OUT_OF_RANGE', `${label} يجب أن يكون عددًا صحيحًا بين ${min} و${max}`, 400);
  }
  return num;
}

function tryNormalizePhone(search: string): string | undefined {
  if (!/\d/.test(search)) return undefined;
  try {
    return normalizeSaudiPhone(search);
  } catch {
    return undefined;
  }
}

function mapBeneficiary(row: {
  id: string;
  publicCode: string;
  associationId: string;
  name: string;
  region: string;
  city: string;
  district: string | null;
  address: string;
  phone: string;
  secondaryPhone: string | null;
  familyCount: number;
  socialSecurity: boolean;
  maritalStatus: string;
  income: Prisma.Decimal | null;
  landmark: string | null;
  notes: string | null;
  needPriority?: number | null;
  threeDeviceReason?: string | null;
  latitude: Prisma.Decimal | null;
  longitude: Prisma.Decimal | null;
  locationSource: string | null;
  locationUpdatedAt: Date | null;
  reviewStatus: string;
  beneficiaryRejectReason: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    publicCode: row.publicCode,
    associationId: row.associationId,
    name: row.name,
    region: row.region,
    city: row.city,
    district: row.district,
    address: row.address,
    phone: row.phone,
    phone2: row.secondaryPhone,
    familyCount: row.familyCount,
    socialSecurity: row.socialSecurity,
    socialStatus: row.maritalStatus,
    income: row.income === null ? null : Number(row.income),
    // NODE-3.1 — `address`/`landmark` حقلا **قراءة تاريخية** فقط: يبقيان في
    // شكل الرد كما هما (سجلات مهاجَرة قد تحملهما)، لكنهما ليسا حقلَي إدخال.
    landmark: row.landmark,
    notes: row.notes,
    needPriority: row.needPriority ?? null,
    threeDeviceReason: row.threeDeviceReason ?? null,
    lat: row.latitude === null ? null : Number(row.latitude),
    lng: row.longitude === null ? null : Number(row.longitude),
    locationSource: row.locationSource,
    locationUpdatedAt: row.locationUpdatedAt,
    // حالة مشتقة لا عمود لها — `beneficiaryLocationConfirmed_`.
    locationConfirmed: locationConfirmed(row),
    reviewStatus: row.reviewStatus,
    beneficiaryRejectReason: row.beneficiaryRejectReason,
    reviewedAt: row.reviewedAt,
    createdAt: row.createdAt,
  };
}

function mapNeed(row: {
  id: string;
  publicCode: string;
  deviceType: string;
  decisionStatus: string;
  rejectReason: string | null;
  fulfillmentStatus: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    publicCode: row.publicCode,
    deviceType: row.deviceType,
    decisionStatus: row.decisionStatus,
    rejectReason: row.rejectReason,
    fulfillmentStatus: row.fulfillmentStatus,
    reviewedAt: row.reviewedAt,
    createdAt: row.createdAt,
  };
}
