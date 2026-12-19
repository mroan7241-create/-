import { Transform } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import { DeliveryAppointmentKind, DeliveryFailureReason, DeliveryStatus } from '@alzad/db';
import { DeliveryApprovalDecision, ReturnCondition } from '@alzad/db';
import { PaginationQueryDto } from '../../../common/validation/pagination-query.dto';
import { MAX_PAGE, MAX_PAGE_SIZE } from '../../../common/pagination.util';

export class DelegatePortalQueryDto {
  @IsOptional()
  @IsIn(['today', 'tomorrow'])
  routeDay?: 'today' | 'tomorrow';

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  routeDate?: string;

  @IsOptional()
  @Transform(({ value }) => (value === undefined || value === '' ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  activePage?: number;

  @IsOptional()
  @Transform(({ value }) => (value === undefined || value === '' ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  historyPage?: number;

  @IsOptional()
  @Transform(({ value }) => (value === undefined || value === '' ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  pageSize?: number;
}

export class DeliveryAssignmentQueryDto extends PaginationQueryDto {
  @IsUUID()
  associationId!: string;
}

/** يوازي assignDelegate القديمة — يشترط اكتمال كل احتياجات المستفيد المعتمدة (NODE-5) أولًا. */
export class AssignDelegateDto {
  @IsUUID()
  beneficiaryId!: string;

  @IsUUID()
  delegateId!: string;

  @IsString()
  opId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  contactExceptionReason?: string;
}

export class ConfirmHandoverDto {
  @IsString()
  opId!: string;
}

export class DeclineHandoverDto {
  @IsString()
  @MaxLength(500)
  reason!: string;

  @IsString()
  opId!: string;
}

export class ConfirmDeliveryDto {
  @IsIn(['true'])
  acknowledgement!: string;

  @IsString()
  opId!: string;
}

export type DeliveryRetrySource = 'RECIPIENT' | 'DELEGATE';

/** سبب تعذّر التسليم وموعد المحاولة التالية يُحفظان معًا. */
export class FailDeliveryDto {
  @IsIn(Object.values(DeliveryFailureReason))
  failureReason!: DeliveryFailureReason;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsDateString({ strict: true })
  @Matches(/T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/)
  scheduledFor!: string;

  @IsOptional()
  @IsIn([DeliveryAppointmentKind.EXACT, DeliveryAppointmentKind.DAY_ONLY])
  appointmentKind?: 'EXACT' | 'DAY_ONLY';

  @IsIn(['RECIPIENT', 'DELEGATE'])
  appointmentSource!: DeliveryRetrySource;

  @IsString()
  opId!: string;
}

export class RetryDeliveryDto {
  @IsString()
  opId!: string;
}

/**
 * تخلٍّ نهائي عن مهمة تسليم — يوازي الانتقال القديم "خرج مع المندوب" →
 * "بانتظار تأكيد الإرجاع" → "أعيد للجمعية/المستودع" (STATE_MAPPING.md)،
 * مُبسَّطًا لخطوة ذرّية واحدة (معاملة DB حقيقية تُغني عن تأكيد بشري
 * من مرحلتين كان يعوّض غياب الذرّية في Sheets — rule B). خلافًا لـ
 * "تعذّر" (يبقي الجهاز مع المندوب لإعادة محاولة)، هذا يُعيد الجهاز
 * فعليًا للمستودع ويُعيد الاحتياج لبداية طابور التخصيص.
 */
export class ReturnDeliveryDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsString()
  opId!: string;
}

export class ApproveDeliveryDto {
  @IsIn(Object.values(DeliveryApprovalDecision)) decision!: DeliveryApprovalDecision;
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
  @IsString() opId!: string;
}
export class RescheduleDeliveryDto {
  @IsString() @MaxLength(500) reason!: string;
  @IsString() scheduledFor!: string;
  @IsOptional() @IsIn(Object.values(DeliveryAppointmentKind)) appointmentKind?: DeliveryAppointmentKind;
  @IsString() opId!: string;
}
export class ConfirmReturnDto {
  @IsIn(Object.values(ReturnCondition)) condition!: ReturnCondition;
  @IsString() @MaxLength(1000) notes!: string;
  @IsString() opId!: string;
}

export class ListDeliveriesQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsUUID()
  associationId?: string;

  @IsOptional()
  @IsUUID()
  delegateId?: string;

  @IsOptional()
  @IsUUID()
  beneficiaryId?: string;

  @IsOptional()
  @IsIn(Object.values(DeliveryStatus))
  status?: DeliveryStatus;
}
