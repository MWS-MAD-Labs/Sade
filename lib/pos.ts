import crypto from "node:crypto";
import { z } from "zod";
import {
  legacyPaymentIntent,
  legacyPaymentMethodSchema,
  legacyReservationPaymentPreference,
  paymentIntentSchema,
} from "@/lib/pos-payments";

import { reservationCheckoutPaymentSchema } from "./pos-reservation-payment";

export const dateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const DAY_MS = 24 * 60 * 60 * 1000;
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;

export function dateOnlyOrdinal(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

export function addDateOnly(value: string, days: number) {
  return new Date(dateOnlyOrdinal(value) + days * DAY_MS).toISOString().slice(0, 10);
}

export function jakartaDateStart(value: string) {
  return new Date(dateOnlyOrdinal(value) - JAKARTA_OFFSET_MS);
}

export function jakartaDateKey(value: Date) {
  return new Date(value.getTime() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10);
}

export interface AllowanceDebtStatus {
  hasOutstanding: boolean;
}

export function selectAllowanceDebtPeriod(
  currentDebt: AllowanceDebtStatus,
  previousDebt: AllowanceDebtStatus,
  preferredPeriod?: "current" | "previous",
) {
  const debts = { current: currentDebt, previous: previousDebt };
  if (preferredPeriod && debts[preferredPeriod].hasOutstanding) return preferredPeriod;
  if (previousDebt.hasOutstanding) return "previous" as const;
  if (currentDebt.hasOutstanding) return "current" as const;
  return null;
}

export function parseDateOnly(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day);
}


export const buyerTypeSchema = z.enum(["staff", "guest"]);

export const posItemRequestSchema = z.object({
  itemCode: z.string().trim().min(1),
  quantity: z.number().int().positive(),
});

export const posItemSchema = posItemRequestSchema.extend({
  itemName: z.string().trim().min(1),
  unitPrice: z.number().finite().nonnegative(),
  unitCost: z.number().finite().nonnegative(),
});

export const saleRequestSchema = z
  .object({
    credentialId: z.string().uuid(),
    payment: paymentIntentSchema.optional(),
    paymentMethod: legacyPaymentMethodSchema.optional(),
    idempotencyKey: z.string().trim().min(8).max(128),
    items: z.array(posItemRequestSchema).min(1),
    buyerType: buyerTypeSchema.default("guest"),
    staffEmail: z.string().trim().email().optional(),
    staffName: z.string().trim().min(1).optional(),
  })
  .refine((data) => !!data.payment !== !!data.paymentMethod, {
    message: "Provide exactly one payment intent",
    path: ["payment"],
  })
  .transform((data) => ({
    ...data,
    payment: data.payment ?? legacyPaymentIntent(data.paymentMethod!),
  }))
  .refine((data) => data.buyerType !== "staff" || !!data.staffEmail, {
    message: "staffEmail is required when buyerType is staff",
    path: ["staffEmail"],
  })
  .refine((data) => data.payment.strategy === "external_only" || data.buyerType === "staff", {
    message: "Only staff can use allowance",
    path: ["payment"],
  });

export const reservationRequestSchema = z.object({
  credentialId: z.string().uuid().optional(),
  idempotencyKey: z.string().trim().min(8).max(128),
  payment: reservationCheckoutPaymentSchema.optional(),
  preferredPaymentMethod: legacyPaymentMethodSchema.optional(),
  items: z.array(posItemRequestSchema).min(1),
}).refine((data) => !!data.payment !== !!data.preferredPaymentMethod, {
  message: "Provide exactly one payment preference",
  path: ["payment"],
}).refine((data) => data.preferredPaymentMethod !== "allowance", {
  message: 'Legacy allowance preferences are not supported. Use payment: { strategy: "allowance_debt", debtConfirmed: true, expectedResultingDebt: "0.00" }, with expectedResultingDebt set to the staff-approved resulting debt amount.',
  path: ["preferredPaymentMethod"],
}).transform((data) => ({
  ...data,
  payment: data.payment ?? legacyReservationPaymentPreference(data.preferredPaymentMethod!),
}));

export type PosItem = z.infer<typeof posItemSchema>;

export function calculateTotals(items: readonly PosItem[]) {
  return items.reduce(
    (totals, item) => {
      totals.revenue += item.quantity * item.unitPrice;
      totals.cost += item.quantity * item.unitCost;
      return totals;
    },
    { revenue: 0, cost: 0 },
  );
}

export function calculateProfit(items: readonly PosItem[]) {
  const { revenue, cost } = calculateTotals(items);
  return { revenue, cost, profit: revenue - cost, margin: revenue === 0 ? 0 : (revenue - cost) / revenue };
}

export function availableQuantity(stock: number, held: number, requested: number) {
  if (!Number.isInteger(stock) || !Number.isInteger(held) || !Number.isInteger(requested)) {
    throw new Error("Quantity must be an integer");
  }
  if (stock < 0 || held < 0 || requested <= 0) throw new Error("Invalid quantity");
  return Math.max(0, stock - held - requested);
}

export function isReservationActive(status: string, expiresAt: Date, now = new Date()) {
  return status === "active" && expiresAt.getTime() > now.getTime();
}

export function reservationStatusAt(status: string, expiresAt: Date, now = new Date()) {
  return isReservationActive(status, expiresAt, now) ? status : status === "active" ? "expired" : status;
}

export function makeReservationReference(now = new Date()) {
  const date = now.toISOString().slice(0, 10).replaceAll("-", "");
  const suffix = crypto.randomUUID().slice(0, 8).toUpperCase();
  return `RES-${date}-${suffix}`;
}

export function toDateOnlyValue(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function toggleHolidayDate(holidayDates: readonly string[], date: string) {
  const values = new Set(holidayDates);
  if (values.has(date)) values.delete(date);
  else values.add(date);
  return [...values].sort();
}

/**
 * Counts how many days in [year, month] (1-12) fall on one of `workingDays`,
 * excluding date-specific holidays represented as YYYY-MM-DD values.
 */
export function countWorkingDaysInMonth(
  year: number,
  month: number,
  workingDays: readonly number[],
  holidayDates: readonly string[] = [],
) {
  const workingDaySet = new Set(workingDays);
  const holidayDateSet = new Set(holidayDates);
  const daysInMonth = new Date(year, month, 0).getDate();
  let count = 0;
  for (let day = 1; day <= daysInMonth; day += 1) {
    const date = new Date(year, month - 1, day);
    if (workingDaySet.has(date.getDay()) && !holidayDateSet.has(toDateOnlyValue(date))) count += 1;
  }
  return count;
}

export interface AllowancePeriod {
  startsAt: Date;
  endsAt: Date;
}

export function startOfDate(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function getRecurringAllowancePeriod(cutoffDay: number, now = new Date()): AllowancePeriod {
  const currentDate = startOfDate(now);
  const endsThisMonth = new Date(currentDate.getFullYear(), currentDate.getMonth(), cutoffDay);
  const endsAt = currentDate <= endsThisMonth
    ? endsThisMonth
    : new Date(currentDate.getFullYear(), currentDate.getMonth() + 1, cutoffDay);
  const startsAt = new Date(endsAt.getFullYear(), endsAt.getMonth() - 1, cutoffDay + 1);
  return { startsAt, endsAt };
}

function shiftAllowanceDate(date: Date, days: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

export function getEffectiveAllowancePeriod(cutoffDay: number, date: Date, overrides: readonly AllowancePeriod[]) {
  const today = startOfDate(date);
  let previous: AllowancePeriod | undefined;
  let next: AllowancePeriod | undefined;
  for (const override of overrides) {
    if (override.startsAt <= today && today <= override.endsAt) {
      return { period: override, isCustom: true };
    }
    if (override.endsAt < today && (!previous || override.endsAt > previous.endsAt)) previous = override;
    if (override.startsAt > today && (!next || override.startsAt < next.startsAt)) next = override;
  }

  // A special period starting on the regular cycle's first day can move its cutoff earlier.
  const replacesCutoff = (cycle: AllowancePeriod) => overrides.some((override) =>
    override.startsAt.getTime() === cycle.startsAt.getTime() && override.endsAt < cycle.endsAt,
  );
  const period = getRecurringAllowancePeriod(cutoffDay, today);
  let endingCycle = period;
  while (replacesCutoff(endingCycle)) {
    endingCycle = getRecurringAllowancePeriod(cutoffDay, shiftAllowanceDate(endingCycle.endsAt, 1));
  }
  const previousCycle = getRecurringAllowancePeriod(cutoffDay, shiftAllowanceDate(period.startsAt, -1));
  const startsAt = previous && (previous.endsAt >= period.startsAt || replacesCutoff(previousCycle))
    ? shiftAllowanceDate(previous.endsAt, 1)
    : period.startsAt;
  const endsAt = next && next.startsAt <= endingCycle.endsAt
    ? shiftAllowanceDate(next.startsAt, -1)
    : endingCycle.endsAt;
  return { period: { startsAt, endsAt }, isCustom: false };
}

export function listStartedAllowancePeriods(cutoffDay: number, today: Date, year: number, overrides: readonly AllowancePeriod[]) {
  const yearEnd = new Date(year, 11, 31);
  const periods = [];
  let cursor = today < yearEnd ? today : yearEnd;
  while (true) {
    const entry = getEffectiveAllowancePeriod(cutoffDay, cursor, overrides);
    const endingYear = entry.period.endsAt.getFullYear();
    if (endingYear < year) break;
    if (endingYear === year) periods.push(entry);
    cursor = shiftAllowanceDate(entry.period.startsAt, -1);
  }
  return periods;
}

export function countWorkingDaysInPeriod(
  startsAt: Date,
  endsAt: Date,
  workingDays: readonly number[],
  holidayDates: readonly string[] = [],
) {
  const workingDaySet = new Set(workingDays);
  const holidayDateSet = new Set(holidayDates);
  let count = 0;
  for (let cursor = startOfDate(startsAt); cursor <= endsAt; cursor.setDate(cursor.getDate() + 1)) {
    if (workingDaySet.has(cursor.getDay()) && !holidayDateSet.has(toDateOnlyValue(cursor))) count += 1;
  }
  return count;
}

export function countEffectiveDaysOffInPeriod(
  dates: readonly Date[],
  period: AllowancePeriod,
  workingDays: readonly number[],
  holidayDates: readonly string[] = [],
) {
  const startsAt = startOfDate(period.startsAt).getTime();
  const endsAt = startOfDate(period.endsAt).getTime();
  const workingDaySet = new Set(workingDays);
  const holidayDateSet = new Set(holidayDates);
  const effectiveDates = new Set<string>();

  for (const value of dates) {
    const date = startOfDate(value);
    const timestamp = date.getTime();
    const dateOnly = toDateOnlyValue(date);
    if (timestamp >= startsAt && timestamp <= endsAt && workingDaySet.has(date.getDay()) && !holidayDateSet.has(dateOnly)) {
      effectiveDates.add(dateOnly);
    }
  }

  return effectiveDates.size;
}

export function calculateStaffAllowanceBreakdown(
  allowancePerWorkingDay: number,
  workingDays: readonly number[],
  period: AllowancePeriod,
  holidayDates: readonly string[] = [],
  daysOff: readonly Date[] = [],
  manualAdjustment = 0,
  allowanceSpent = 0,
) {
  const baseWorkingDays = countWorkingDaysInPeriod(period.startsAt, period.endsAt, workingDays, holidayDates);
  const daysOffCount = countEffectiveDaysOffInPeriod(daysOff, period, workingDays, holidayDates);
  const effectiveWorkingDays = Math.max(0, baseWorkingDays - daysOffCount);
  const standardAllowance = effectiveWorkingDays * allowancePerWorkingDay;
  const totalAllowance = standardAllowance + manualAdjustment;

  return {
    baseWorkingDays,
    daysOffCount,
    effectiveWorkingDays,
    dailyRate: allowancePerWorkingDay,
    standardAllowance,
    manualAdjustment,
    totalAllowance,
    allowanceSpent,
    remainingAllowance: totalAllowance - allowanceSpent,
  };
}

export function calculateAllowanceForPeriod(
  allowancePerWorkingDay: number,
  workingDays: readonly number[],
  period: AllowancePeriod,
  holidayDates: readonly string[] = [],
) {
  return countWorkingDaysInPeriod(period.startsAt, period.endsAt, workingDays, holidayDates) * allowancePerWorkingDay;
}

export function calculateMonthlyAllowance(
  allowancePerWorkingDay: number,
  workingDays: readonly number[],
  now = new Date(),
  holidayDates: readonly string[] = [],
) {
  const workingDayCount = countWorkingDaysInMonth(now.getFullYear(), now.getMonth() + 1, workingDays, holidayDates);
  return workingDayCount * allowancePerWorkingDay;
}

export function calculateRemainingAllowance(monthlyTotal: number, usedThisMonth: number) {
  return monthlyTotal - usedThisMonth;
}
