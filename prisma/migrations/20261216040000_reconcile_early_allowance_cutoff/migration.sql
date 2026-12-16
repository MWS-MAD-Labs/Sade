BEGIN;

-- Repair the live store's already-posted rows only if its special period is still configured.
-- Period keys are date-only UTC midnights; sale timestamps cross the boundary at midnight WIB.
DO $$
DECLARE
  store_id CONSTANT text := '3b09d26b-c070-418f-83d2-b56a47b16a68';
  special_start CONSTANT timestamp := '2026-11-23';
  special_end CONSTANT timestamp := '2026-12-15';
  old_end CONSTANT timestamp := '2026-12-22';
  next_start CONSTANT timestamp := '2026-12-16';
  next_end CONSTANT timestamp := '2027-01-22';
  special_start_utc CONSTANT timestamp := '2026-11-22 17:00';
  next_start_utc CONSTANT timestamp := '2026-12-15 17:00';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "PosAllowancePeriodOverride"
    WHERE "credentialId" = store_id AND "startsAt" = special_start AND "endsAt" = special_end
  ) THEN
    RETURN;
  END IF;

  WITH reassigned_sales AS (
    UPDATE "PosSale"
    SET "allowancePeriodStartsAt" = CASE WHEN "createdAt" < next_start_utc THEN special_start ELSE next_start END,
        "allowancePeriodEndsAt" = CASE WHEN "createdAt" < next_start_utc THEN special_end ELSE next_end END
    WHERE "credentialId" = store_id
      AND (
        ("allowancePeriodStartsAt" = special_start AND "allowancePeriodEndsAt" = old_end)
        OR ("allowancePeriodStartsAt" = '2026-10-23' AND "allowancePeriodEndsAt" = '2026-11-22'
            AND "createdAt" >= special_start_utc AND "createdAt" < special_start)
      )
    RETURNING id, "allowancePeriodStartsAt", "allowancePeriodEndsAt"
  )
  UPDATE "PosStaffAllowanceDebtSettlement" AS settlement
  SET "periodStartsAt" = sale."allowancePeriodStartsAt", "periodEndsAt" = sale."allowancePeriodEndsAt"
  FROM reassigned_sales AS sale
  WHERE settlement."saleId" = sale.id;

  -- Manual payments target the old debt even when paid after the new period began.
  UPDATE "PosStaffAllowanceDebtSettlement"
  SET "periodEndsAt" = special_end
  WHERE "credentialId" = store_id AND "periodStartsAt" = special_start AND "periodEndsAt" = old_end
    AND "saleId" IS NULL;

  UPDATE "PosStaffAllowanceAdjustment"
  SET "periodEndsAt" = special_end
  WHERE "credentialId" = store_id AND "periodStartsAt" = special_start AND "periodEndsAt" = old_end;
END $$;

COMMIT;
