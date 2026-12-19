import { jest } from '@jest/globals';
import { AccountRole, AccountStatus, BeneficiaryReviewStatus, DeliveryFailureReason, DeliveryStatus, NeedDecisionStatus, NeedFulfillmentStatus, prisma } from '@alzad/db';
import type { AuthContext } from '../auth/auth.types';
import { DeliveriesService } from './deliveries.service';

const ctx: AuthContext = { role: AccountRole.DELEGATE, accountId: 'delegate-a', associationId: 'association-a', sessionId: 'test', mustChangePassword: false };
const service = new DeliveriesService(...([{}, {}, {}, {}, {}] as unknown as ConstructorParameters<typeof DeliveriesService>));

function mockReads() {
  const missions = jest.spyOn(prisma.deliveryMission, 'findMany').mockResolvedValue([]);
  const missionCount = jest.spyOn(prisma.deliveryMission, 'count').mockResolvedValue(0 as never);
  const candidates = jest.spyOn(prisma.beneficiary, 'findMany').mockResolvedValue([]);
  jest.spyOn(prisma.beneficiary, 'count').mockResolvedValue(0 as never);
  const transaction = jest.spyOn(prisma, '$transaction').mockImplementation((reads) => Promise.all(reads as unknown as Promise<unknown>[]) as never);
  return { missions, missionCount, candidates, transaction };
}

describe('delegate route and admin assignment lookup', () => {
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  it('uses the full Riyadh route independently of the paginated task list', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-12T21:30:00Z') });
    const { missions, missionCount } = mockReads();
    await service.delegatePortal(ctx, { activePage: 3, historyPage: 1, pageSize: 12, routeDay: 'today' });
    expect(missions).toHaveBeenNthCalledWith(1, expect.objectContaining({ skip: 24, take: 12, where: expect.objectContaining({ delegateAccountId: 'delegate-a' }) }));
    expect(missions).toHaveBeenNthCalledWith(3, expect.objectContaining({ take: 200, where: {
      delegateAccountId: 'delegate-a', OR: [
        { status: { in: [DeliveryStatus.OUT_WITH_DELEGATE, DeliveryStatus.DEFERRED] }, scheduledFor: { lt: new Date('2026-12-13T21:00:00Z') } },
        { status: DeliveryStatus.OUT_WITH_DELEGATE, scheduledFor: null },
      ],
    } }));
    expect(missionCount).toHaveBeenNthCalledWith(3, { where: missions.mock.calls[2][0]?.where });
  });

  it('includes tomorrow appointments precisely and refuses access by another role', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-12T20:30:00Z') });
    const { missions } = mockReads();
    await expect(service.delegatePortal({ ...ctx, role: AccountRole.ASSOCIATION }, { routeDay: 'tomorrow' })).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' });
    expect(missions).not.toHaveBeenCalled();
    await service.delegatePortal(ctx, { routeDay: 'tomorrow' });
    expect(missions).toHaveBeenNthCalledWith(3, expect.objectContaining({ where: {
      delegateAccountId: 'delegate-a', OR: [{ status: { in: [DeliveryStatus.OUT_WITH_DELEGATE, DeliveryStatus.DEFERRED] }, scheduledFor: { gte: new Date('2026-12-12T21:00:00Z'), lt: new Date('2026-12-13T21:00:00Z') } }],
    } }));
  });

  it('queries a custom date without including unscheduled missions', async () => {
    const { missions } = mockReads();
    await service.delegatePortal(ctx, { routeDate: '2026-12-23' });
    expect(missions).toHaveBeenNthCalledWith(3, expect.objectContaining({ where: {
      delegateAccountId: 'delegate-a', OR: [{ status: { in: [DeliveryStatus.OUT_WITH_DELEGATE, DeliveryStatus.DEFERRED] }, scheduledFor: { gte: new Date('2026-12-22T21:00:00Z'), lt: new Date('2026-12-23T21:00:00Z') } }],
    } }));
  });

  it('routes support according to who assigned each mission and keeps private phone lists out of the portal response', async () => {
    const { missions } = mockReads();
    const association = { name: 'Association A', phones: ['0500000001'], participation: { coordinatorPhone: '0500000002' } };
    missions.mockResolvedValueOnce([
      { id: 'from-association', assignedByRole: AccountRole.ASSOCIATION, association },
      { id: 'from-admin', assignedByRole: AccountRole.ADMIN, association },
    ] as never);
    const { active } = await service.delegatePortal(ctx, {});
    expect(active.items.map(row => row.supportContact)).toEqual([
      { source: 'association', phone: '0500000002' },
      { source: 'admin', phone: '+966 53 449 4683' },
    ]);
    expect(active.items[0].association).toEqual({ name: 'Association A' });
  });

  it('requires beneficiary read rights and only returns ready candidates within the chosen association', async () => {
    const { candidates, transaction } = mockReads();
    const admin = { ...ctx, role: AccountRole.ADMIN, adminPermissions: ['deliveries.manage'] as const };
    await expect(service.assignmentCandidates({ ...admin, adminPermissions: [...admin.adminPermissions] }, { associationId: 'association-b' })).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' });
    expect(transaction).not.toHaveBeenCalled();
    await service.assignmentCandidates({ ...admin, adminPermissions: ['deliveries.manage', 'beneficiaries.read'] }, { associationId: 'association-b', search: 'الرياض' });
    candidates.mockResolvedValueOnce([{ id: 'beneficiary-a', phone: '0500000000', latitude: null, longitude: null, _count: { needs: 1 } }] as never);
    const result = await service.assignmentCandidates({ ...admin, adminPermissions: ['deliveries.manage', 'beneficiaries.read'] }, { associationId: 'association-b', search: 'الرياض' });
    expect(candidates).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ associationId: 'association-b', needs: {
        some: { decisionStatus: NeedDecisionStatus.APPROVED },
        none: { decisionStatus: NeedDecisionStatus.APPROVED, fulfillmentStatus: { not: NeedFulfillmentStatus.AWAITING_DELEGATE_ASSIGNMENT } },
      } }),
    }));
    expect(result.items[0]).toMatchObject({ hasPhone: true, hasLocation: false });
    expect(result.items[0]).not.toHaveProperty('phone');
  });

  it('blocks ordinary assignments without a valid mobile number and audits an explicit single assignment by a full admin', async () => {
    const association = { ...ctx, role: AccountRole.ASSOCIATION };
    const admin = { ...ctx, role: AccountRole.ADMIN, adminFullAccess: true };
    const input = { beneficiaryId: 'beneficiary-a', delegateId: 'delegate-a', opId: 'operation-a' };
    const updateNeeds = jest.fn();
    const writeAudit = jest.fn();
    const lookupDelegate = jest.fn().mockReturnValue({ id: 'delegate-a', associationId: ctx.associationId, role: AccountRole.DELEGATE, status: AccountStatus.ACTIVE });
    const tx = {
      $queryRaw: jest.fn().mockReturnValue([]),
      beneficiary: { findUnique: jest.fn().mockReturnValue({ id: input.beneficiaryId, associationId: ctx.associationId, reviewStatus: BeneficiaryReviewStatus.APPROVED, phone: '' }) },
      account: { findUnique: lookupDelegate },
      beneficiaryNeed: { findMany: jest.fn().mockReturnValue([{ id: 'need-a', fulfillmentStatus: NeedFulfillmentStatus.AWAITING_DELEGATE_ASSIGNMENT }]), updateMany: updateNeeds },
      deviceAllocation: { findMany: jest.fn().mockReturnValue([{ id: 'allocation-a' }]) },
      deliveryMission: { findFirst: jest.fn().mockReturnValue({ id: 'mission-a' }), update: jest.fn() },
      auditLog: { create: writeAudit },
    };
    jest.spyOn(prisma, '$transaction').mockImplementation(async (fn) => (fn as unknown as (transaction: typeof tx) => Promise<unknown>)(tx) as never);
    const idempotency = { claim: jest.fn().mockReturnValue({ claimed: true }), complete: jest.fn() };
    const scopedService = new DeliveriesService(...([{}, idempotency, { log: jest.fn() }, {}, {}] as unknown as ConstructorParameters<typeof DeliveriesService>));
    await expect(scopedService.assignDelegate(association, input)).rejects.toMatchObject({ code: 'DELIVERY_PHONE_REQUIRED' });
    await expect(scopedService.assignDelegate(admin, input)).rejects.toMatchObject({ code: 'DELIVERY_PHONE_REQUIRED' });
    await expect(scopedService.assignDelegate({ ...admin, adminFullAccess: false }, { ...input, contactExceptionReason: 'موعد منسق عن طريق الجمعية' })).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' });
    expect(lookupDelegate).not.toHaveBeenCalled();
    expect(updateNeeds).not.toHaveBeenCalled();
    await expect(scopedService.assignDelegate(admin, { ...input, contactExceptionReason: 'موعد منسق عن طريق الجمعية' })).resolves.toMatchObject({ missionId: 'mission-a' });
    expect(writeAudit).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'DELIVERY_ASSIGN_CONTACT_EXCEPTION', entityId: 'mission-a', metadata: { reason: 'موعد منسق عن طريق الجمعية', delegateId: 'delegate-a' } }) });
  });

  it('allows a full admin to assign the same delegate in several associations and keeps the association on the mission', async () => {
    const admin = { ...ctx, role: AccountRole.ADMIN, adminFullAccess: true };
    const delegate = { id: 'delegate-a', associationId: 'association-a', role: AccountRole.DELEGATE, status: AccountStatus.ACTIVE };
    const create = jest.fn().mockReturnValue({ id: 'mission' });
    const lookup = jest.fn();
    const tx = {
      $queryRaw: jest.fn().mockReturnValue([]),
      beneficiary: { findUnique: lookup },
      account: { findUnique: jest.fn().mockReturnValue(delegate) },
      beneficiaryNeed: {
        findMany: jest.fn().mockReturnValue([{ id: 'need', fulfillmentStatus: NeedFulfillmentStatus.AWAITING_DELEGATE_ASSIGNMENT }]),
        updateMany: jest.fn(),
      },
      deviceAllocation: { findMany: jest.fn().mockReturnValue([{ id: 'allocation' }]) },
      deliveryMission: { findFirst: jest.fn().mockReturnValue(null), create },
      auditLog: { create: jest.fn() },
    };
    jest.spyOn(prisma, '$transaction').mockImplementation(async (fn) => (fn as unknown as (transaction: typeof tx) => Promise<unknown>)(tx) as never);
    const idempotency = { claim: jest.fn().mockReturnValue({ claimed: true }), complete: jest.fn() };
    const service = new DeliveriesService(...([{ nextPublicCode: jest.fn().mockReturnValue('DLV-1') }, idempotency, { log: jest.fn() }, {}, {}] as unknown as ConstructorParameters<typeof DeliveriesService>));
    for (const associationId of ['association-b', 'association-c', 'association-d']) {
      const input = { beneficiaryId: associationId + '-beneficiary', delegateId: delegate.id, opId: associationId };
      lookup.mockReturnValue({ id: input.beneficiaryId, associationId, reviewStatus: BeneficiaryReviewStatus.APPROVED, phone: '0501234567' });
      await expect(service.assignDelegate({ ...ctx, role: AccountRole.ASSOCIATION, associationId }, input)).rejects.toMatchObject({ code: 'DELIVERY_ASSOCIATION_MISMATCH' });
      await expect(service.assignDelegate(admin, input)).resolves.toMatchObject({ missionId: 'mission' });
      expect(create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ associationId, delegateAccountId: delegate.id, assignedByRole: AccountRole.ADMIN }) });
    }
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('rejects a delivery outside a restricted administrator’s region before loading candidates', async () => {
    const scopedAdmin: AuthContext = {
      ...ctx, role: AccountRole.ADMIN, adminFullAccess: false,
      adminPermissions: ['deliveries.manage', 'beneficiaries.read'],
      adminApplicationScope: { regionCodes: ['01'] },
    };
    jest.spyOn(prisma.projectParticipation, 'findUnique').mockResolvedValue({ application: { regionOfficialCode: '02' } } as never);
    const lookup = jest.spyOn(prisma.beneficiary, 'findMany');
    await expect(service.assignmentCandidates(scopedAdmin, { associationId: 'outside-region' }))
      .rejects.toMatchObject({ code: 'ADMIN_APPLICATION_SCOPE_FORBIDDEN' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('records the failed visit and the next appointment together, and safely replays an already saved attempt', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-13T08:00:00Z') });
    const tx = {
      $queryRaw: jest.fn().mockReturnValue([]),
      deliveryMission: {
        findUnique: jest.fn().mockReturnValue({ id: 'mission-a', beneficiaryId: 'beneficiary-a', associationId: ctx.associationId, delegateAccountId: ctx.accountId, status: DeliveryStatus.OUT_WITH_DELEGATE }),
        update: jest.fn(),
      },
      deliveryAttempt: { create: jest.fn().mockReturnValue({ id: 'attempt-a' }) },
      auditLog: { create: jest.fn() },
    };
    jest.spyOn(prisma, '$transaction').mockImplementation(async (fn) => (fn as unknown as (transaction: typeof tx) => Promise<unknown>)(tx) as never);
    const idempotency = { claim: jest.fn().mockReturnValue({ claimed: true }), complete: jest.fn() };
    const scopedService = new DeliveriesService(...([{ nextPublicCode: jest.fn().mockReturnValue('DAT-1') }, idempotency, {}, {}, {}] as unknown as ConstructorParameters<typeof DeliveriesService>));
    const input = { failureReason: DeliveryFailureReason.NO_ANSWER, scheduledFor: '2026-12-14T10:30:00+03:00', appointmentSource: 'DELEGATE' as const, opId: 'op-attempt' };
    await expect(scopedService.failDelivery(ctx, 'mission-a', { ...input, scheduledFor: '' })).rejects.toMatchObject({ code: 'DELIVERY_RESCHEDULE_INVALID' });
    expect(tx.deliveryMission.update).not.toHaveBeenCalled();
    expect(tx.deliveryAttempt.create).not.toHaveBeenCalled();
    await expect(scopedService.failDelivery(ctx, 'mission-a', input)).resolves.toMatchObject({ ok: true, attemptId: 'attempt-a' });
    expect(tx.deliveryMission.update).toHaveBeenCalledWith({ where: { id: 'mission-a' }, data: { status: DeliveryStatus.DEFERRED, scheduledFor: new Date(input.scheduledFor), appointmentKind: 'EXACT' } });
    expect(tx.deliveryAttempt.create).toHaveBeenCalledWith({ data: expect.objectContaining({ status: DeliveryStatus.DELIVERY_FAILED, failureReason: DeliveryFailureReason.NO_ANSWER }) });
    expect(tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ metadata: expect.objectContaining({ appointmentSource: 'DELEGATE', scheduledFor: '2026-12-14T07:30:00.000Z' }) }) });
    jest.setSystemTime(new Date('2026-12-15T08:00:00Z'));
    idempotency.claim.mockReturnValue({ claimed: false, existingResponse: { attemptId: 'attempt-a' } });
    await expect(scopedService.failDelivery(ctx, 'mission-a', input)).resolves.toMatchObject({ attemptId: 'attempt-a' });
    expect(tx.deliveryAttempt.create).toHaveBeenCalledTimes(1);
    idempotency.claim.mockReturnValue({ claimed: true });
    const sameDayWithoutHour = { ...input, opId: 'op-no-hour', appointmentKind: 'DAY_ONLY' as const, scheduledFor: '2026-12-15T00:00:00+03:00' };
    await expect(scopedService.failDelivery(ctx, 'mission-a', sameDayWithoutHour)).resolves.toMatchObject({ ok: true });
    expect(tx.deliveryMission.update).toHaveBeenLastCalledWith({
      where: { id: 'mission-a' },
      data: { status: DeliveryStatus.DEFERRED, scheduledFor: new Date('2026-12-14T21:00:00.000Z'), appointmentKind: 'DAY_ONLY' },
    });
  });
});
