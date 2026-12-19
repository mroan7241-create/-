CREATE TYPE "DeliveryAppointmentKind" AS ENUM ('EXACT', 'DAY_ONLY', 'MORNING', 'EVENING');

ALTER TABLE "delivery_missions"
  ADD COLUMN "appointment_kind" "DeliveryAppointmentKind",
  ADD COLUMN "assigned_by_role" "AccountRole";
