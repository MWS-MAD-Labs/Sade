import assert from "node:assert/strict";
import test from "node:test";
import {
  availableQuantity,
  calculateAllowanceForPeriod,
  calculateMonthlyAllowance,
  calculateStaffAllowanceBreakdown,
  countEffectiveDaysOffInPeriod,
  calculateProfit,
  calculateRemainingAllowance,
  countWorkingDaysInMonth,
  getRecurringAllowancePeriod,
  getEffectiveAllowancePeriod,
  listStartedAllowancePeriods,
  parseDateOnly,
  toDateOnlyValue,
  isReservationActive,
  reservationStatusAt,
  toggleHolidayDate,
  saleRequestSchema,
  reservationRequestSchema,
  selectAllowanceDebtPeriod,
} from "./pos";

test("an early cutoff replaces the regular period and starts the next period the following day", () => {
  const override = { startsAt: parseDateOnly("2026-11-23"), endsAt: parseDateOnly("2026-12-15") };
  const cases = [
    ["2026-11-22", "2026-10-23", "2026-11-22", false],
    ["2026-11-23", "2026-11-23", "2026-12-15", true],
    ["2026-12-15", "2026-11-23", "2026-12-15", true],
    ["2026-12-16", "2026-12-16", "2027-01-22", false],
    ["2026-12-23", "2026-12-16", "2027-01-22", false],
    ["2027-01-22", "2026-12-16", "2027-01-22", false],
    ["2027-01-23", "2027-01-23", "2027-02-22", false],
  ] as const;
  for (const [date, startsAt, endsAt, custom] of cases) {
    const result = getEffectiveAllowancePeriod(22, parseDateOnly(date), [override]);
    assert.deepEqual([toDateOnlyValue(result.period.startsAt), toDateOnlyValue(result.period.endsAt), result.isCustom], [startsAt, endsAt, custom], date);
  }
  const today = parseDateOnly("2026-12-16");
  const ranges = (year: number) => listStartedAllowancePeriods(22, today, year, [override])
    .map(({ period }) => `${toDateOnlyValue(period.startsAt)}:${toDateOnlyValue(period.endsAt)}`);
  assert.deepEqual(ranges(2027), ["2026-12-16:2027-01-22"]);
  assert.deepEqual(ranges(2026).slice(0, 2), ["2026-11-23:2026-12-15", "2026-10-23:2026-11-22"]);
});

test("regular allowance dates fit between extended and upcoming overrides", () => {
  const overrides = [
    { startsAt: parseDateOnly("2026-11-23"), endsAt: parseDateOnly("2026-12-24") },
    { startsAt: parseDateOnly("2027-01-15"), endsAt: parseDateOnly("2027-01-18") },
  ];
  const result = getEffectiveAllowancePeriod(22, parseDateOnly("2027-01-01"), overrides);
  assert.equal(toDateOnlyValue(result.period.startsAt), "2026-12-25");
  assert.equal(toDateOnlyValue(result.period.endsAt), "2027-01-14");
});

test("selects payable allowance debt periods and honors an outstanding preferred period", () => {
  const outstanding = { hasOutstanding: true };
  const settled = { hasOutstanding: false };

  assert.equal(selectAllowanceDebtPeriod(outstanding, settled), "current");
  assert.equal(selectAllowanceDebtPeriod(settled, outstanding), "previous");
  assert.equal(selectAllowanceDebtPeriod(outstanding, outstanding), "previous");
  assert.equal(selectAllowanceDebtPeriod(outstanding, outstanding, "current"), "current");
  assert.equal(selectAllowanceDebtPeriod(settled, settled), null);
});

test("normalizes legacy sale payment payloads during the compatibility window", () => {
  const parsed = saleRequestSchema.parse({
    credentialId: "00000000-0000-4000-8000-000000000001",
    paymentMethod: "cash",
    idempotencyKey: "legacy-sale-key",
    buyerType: "guest",
    items: [{ itemCode: "A", quantity: 1 }],
  });
  assert.deepEqual(parsed.payment, { strategy: "external_only", method: "cash" });
});

test("rejects legacy allowance preorder preferences with checkout guidance", () => {
  const parsed = reservationRequestSchema.safeParse({
    preferredPaymentMethod: "allowance",
    idempotencyKey: "legacy-reservation-key",
    items: [{ itemCode: "A", quantity: 1 }],
  });
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  assert.deepEqual(parsed.error.issues[0].path, ["preferredPaymentMethod"]);
  assert.match(parsed.error.issues[0].message, /Use payment:/);
  assert.match(parsed.error.issues[0].message, /expectedResultingDebt/);
});

for (const method of ["cash", "qris"] as const) {
  test(`continues to normalize legacy ${method} preorder preferences`, () => {
    const parsed = reservationRequestSchema.parse({
      preferredPaymentMethod: method,
      idempotencyKey: "legacy-reservation-key",
      items: [{ itemCode: "A", quantity: 1 }],
    });
    assert.deepEqual(parsed.payment, { strategy: "external_only", method });
  });
}

test("accepts explicit staff-approved debt at reservation checkout", () => {
  const payment = { strategy: "allowance_debt", debtConfirmed: true, expectedResultingDebt: "25000.00" };
  const parsed = reservationRequestSchema.parse({
    payment,
    idempotencyKey: "approved-debt-reservation-key",
    items: [{ itemCode: "A", quantity: 1 }],
  });
  assert.deepEqual(parsed.payment, payment);
});

test("rejects requests that send both legacy and normalized payment fields", () => {
  const parsed = saleRequestSchema.safeParse({
    credentialId: "00000000-0000-4000-8000-000000000001",
    paymentMethod: "cash",
    payment: { strategy: "external_only", method: "cash" },
    idempotencyKey: "duplicate-payment-fields",
    buyerType: "guest",
    items: [{ itemCode: "A", quantity: 1 }],
  });
  assert.equal(parsed.success, false);
});

test("calculates revenue, cost, profit, and margin from immutable line values", () => {
  assert.deepEqual(calculateProfit([
    { itemCode: "A", itemName: "A", quantity: 2, unitPrice: 10, unitCost: 6 },
    { itemCode: "B", itemName: "B", quantity: 1, unitPrice: 5, unitCost: 2 },
  ]), { revenue: 25, cost: 14, profit: 11, margin: 11 / 25 });
});

test("computes sellable quantity after reservation holds", () => {
  assert.equal(availableQuantity(10, 3, 4), 3);
  assert.equal(availableQuantity(10, 11, 1), 0);
});

test("expires only active reservations past their expiry", () => {
  const now = new Date("2026-08-05T10:00:00.000Z");
  const expired = new Date("2026-08-05T09:00:00.000Z");
  assert.equal(isReservationActive("active", expired, now), false);
  assert.equal(reservationStatusAt("active", expired, now), "expired");
  assert.equal(reservationStatusAt("cancelled", expired, now), "cancelled");
});

test("counts Mon-Fri working days in a given month", () => {
  // August 2026: 31 days, starts on a Saturday (Aug 1, 2026 is a Saturday)
  assert.equal(countWorkingDaysInMonth(2026, 8, [1, 2, 3, 4, 5]), 21);
  // Every day counted when all 7 weekdays are "working days"
  assert.equal(countWorkingDaysInMonth(2026, 8, [0, 1, 2, 3, 4, 5, 6]), 31);
});

test("excludes weekday holidays without counting weekend holiday entries", () => {
  assert.equal(
    countWorkingDaysInMonth(2026, 8, [1, 2, 3, 4, 5], ["2026-08-03", "2026-08-08"]),
    20,
  );
});

test("ignores holidays outside the requested month", () => {
  assert.equal(countWorkingDaysInMonth(2026, 8, [1, 2, 3, 4, 5], ["2026-07-31", "2026-09-01"]), 21);
});

test("toggles a holiday back to a working date", () => {
  assert.deepEqual(toggleHolidayDate([], "2026-08-03"), ["2026-08-03"]);
  assert.deepEqual(toggleHolidayDate(["2026-08-03"], "2026-08-03"), []);
});

test("uses a 23rd–22nd recurring allowance period for cutoff day 22", () => {
  assert.deepEqual(
    getRecurringAllowancePeriod(22, new Date(2026, 8, 10)),
    { startsAt: new Date(2026, 7, 23), endsAt: new Date(2026, 8, 22) },
  );
  assert.deepEqual(
    getRecurringAllowancePeriod(22, new Date(2026, 8, 23)),
    { startsAt: new Date(2026, 8, 23), endsAt: new Date(2026, 9, 22) },
  );
});

test("calculates an allowance across a custom inclusive period", () => {
  const total = calculateAllowanceForPeriod(
    50000,
    [1, 2, 3, 4, 5],
    { startsAt: new Date(2026, 5, 10), endsAt: new Date(2026, 6, 5) },
    ["2026-06-17"],
  );
  assert.equal(total, 17 * 50000);
});

test("deduplicates staff days off and ignores holidays, weekends, and out-of-period dates", () => {
  const period = { startsAt: new Date(2026, 7, 23), endsAt: new Date(2026, 8, 22) };
  assert.equal(countEffectiveDaysOffInPeriod([
    new Date(2026, 8, 2),
    new Date(2026, 8, 2),
    new Date(2026, 8, 5),
    new Date(2026, 8, 6),
    new Date(2026, 7, 20),
  ], period, [1, 2, 3, 4, 5], ["2026-09-05"]), 1);
});

test("calculates per-user allowance with days off and a positive adjustment", () => {
  const breakdown = calculateStaffAllowanceBreakdown(
    25000,
    [1, 2, 3, 4, 5],
    { startsAt: new Date(2026, 7, 23), endsAt: new Date(2026, 8, 22) },
    [],
    [new Date(2026, 8, 2), new Date(2026, 8, 3)],
    50000,
    120000,
  );
  assert.equal(breakdown.daysOffCount, 2);
  assert.equal(breakdown.totalAllowance, breakdown.effectiveWorkingDays * 25000 + 50000);
  assert.equal(breakdown.remainingAllowance, breakdown.totalAllowance - 120000);
});

test("allows a negative period adjustment to create debt", () => {
  const breakdown = calculateStaffAllowanceBreakdown(
    100,
    [1, 2, 3, 4, 5],
    { startsAt: new Date(2026, 7, 3), endsAt: new Date(2026, 7, 3) },
    [],
    [],
    -500,
    20,
  );
  assert.equal(breakdown.totalAllowance, -400);
  assert.equal(breakdown.remainingAllowance, -420);
});

test("calculates the monthly staff allowance total from a daily rate", () => {
  const total = calculateMonthlyAllowance(
    50000,
    [1, 2, 3, 4, 5],
    new Date("2026-08-15T00:00:00.000Z"),
    ["2026-08-03"],
  );
  assert.equal(total, 20 * 50000);
});

test("allows remaining allowance to go negative for end-of-period repayment", () => {
  assert.equal(calculateRemainingAllowance(100, 40), 60);
  assert.equal(calculateRemainingAllowance(100, 150), -50);
});
