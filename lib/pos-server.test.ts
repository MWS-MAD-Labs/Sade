import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { getRecurringAllowancePeriod, startOfDate } from "./pos";
import { allocateSalePayment, buildPreviousAllowanceDebt, canonicalizeRequestedItems, getStaffPaydayForPeriod, hasOutstandingPosSaleForProduct, reconcileSaleImmediateDebtSettlement, saleTotal } from "./pos-server";

test("debt uses currency precision and preserves a real fractional balance", () => {
  const period = getRecurringAllowancePeriod(22, new Date(2026, 8, 24));
  const remaining = 22 * 10000.07 - 230001.54;
  assert.equal(buildPreviousAllowanceDebt(remaining, 10000, period, null).hasOutstanding, false);
  assert.equal(buildPreviousAllowanceDebt(remaining, 9999.99, period, null).outstanding, 0.01);
});

test("new preorders require settled current and previous debt, even before payday and when paying cash", async () => {
  const now = new Date(2026, 8, 24, 12);
  const currentStart = getRecurringAllowancePeriod(22, now).startsAt.getTime();
  for (const debtPeriod of ["current", "previous"] as const) {
    let settled = false;
    const tx = {
      $executeRaw: async () => 0,
      user: { findFirst: async () => null },
      userEmailHistory: { findFirst: async () => null },
      posSettings: { findUnique: async () => ({ allowanceCutoffDay: 22, staffPaydayDay: 28 }) },
      posAllowancePeriodOverride: { findFirst: async () => null },
      posStaffDayOff: { findMany: async () => [] },
      posStaffAllowanceAdjustment: { findFirst: async () => null },
      posSale: {
        aggregate: async ({ where }: { where: { OR: [{ allowancePeriodStartsAt: Date }] } }) => {
          const period = where.OR[0].allowancePeriodStartsAt.getTime() === currentStart ? "current" : "previous";
          return { _sum: { allowanceUsed: period === debtPeriod ? 500 : 0 } };
        },
      },
      posStaffAllowanceDebtSettlement: { aggregate: async () => ({ _sum: { amount: settled ? 500 : 0 } }) },
    };
    const input = {
      credentialId: "store-1",
      buyerType: "staff",
      staffEmail: "staff@example.test",
      total: 100,
      payment: { strategy: "external_only", method: "cash" } as const,
      requireSettledDebt: true,
      now,
    };
    await assert.rejects(allocateSalePayment(tx as never, input), { message: "PREORDER_DEBT_OUTSTANDING" });
    assert.equal((await allocateSalePayment(tx as never, { ...input, requireSettledDebt: false })).paymentMethod, "cash");
    settled = true;
    assert.equal((await allocateSalePayment(tx as never, input)).paymentMethod, "cash");
  }
});

test("canonicalizeRequestedItems merges duplicate item codes into a single line", () => {
  const result = canonicalizeRequestedItems([
    { itemCode: "A", quantity: 1 },
    { itemCode: "A", quantity: 2 },
    { itemCode: "B", quantity: 3 },
  ]);
  assert.deepEqual(result, [
    { itemCode: "A", quantity: 3 },
    { itemCode: "B", quantity: 3 },
  ]);
});

test("canonicalizeRequestedItems returns unique-length output shorter than duplicated input", () => {
  const requested = [
    { itemCode: "A", quantity: 1 },
    { itemCode: "A", quantity: 2 },
  ];
  const result = canonicalizeRequestedItems(requested);
  assert.equal(result.length, 1);
  assert.notEqual(result.length, requested.length);
});

test("product snapshot sync is blocked by a queued sale adjustment for the same item", async () => {
  let where: unknown;
  const tx = {
    posSale: {
      findFirst: async (input: { where: unknown }) => {
        where = input.where;
        return { id: "sale-queued" };
      },
    },
  };

  const blocked = await hasOutstandingPosSaleForProduct(tx as never, "credential-1", "ITEM-1");

  assert.equal(blocked, true);
  assert.deepEqual(where, {
    credentialId: "credential-1",
    status: { in: ["pending_sync", "sync_error", "voiding"] },
    items: { some: { itemCode: "ITEM-1" } },
  });
});

test("product snapshot sync can continue when no queued sale uses the item", async () => {
  const tx = { posSale: { findFirst: async () => null } };
  assert.equal(await hasOutstandingPosSaleForProduct(tx as never, "credential-1", "ITEM-1"), false);
});

test("saleTotal calculates sale values with Decimal precision", () => {
  const total = saleTotal([
    { quantity: 3, unitPrice: new Prisma.Decimal("10.25") },
    { quantity: 2, unitPrice: "4.10" },
  ]);
  assert.equal(total.toFixed(2), "38.95");
});


test("upserts an automatic split settlement linked to its sale", async () => {
  let payload: unknown;
  const period = { startsAt: new Date("2026-08-23T00:00:00.000Z"), endsAt: new Date("2026-09-22T00:00:00.000Z") };
  const tx = {
    user: {
      findFirst: async () => ({ id: "u1", name: "Staff", email: "staff@example.com", centralPersonId: "person-1" }),
    },
    posStaffAllowanceDebtSettlement: {
      upsert: async (input: unknown) => {
        payload = input;
        return { id: "settlement-1" };
      },
      deleteMany: async () => ({ count: 0 }),
    },
  };
  await reconcileSaleImmediateDebtSettlement(tx as never, {
    saleId: "sale-1",
    credentialId: "credential-1",
    staffEmail: "STAFF@example.com ",
    period,
    createdById: "cashier-1",
    settlement: { method: "cash", amount: new Prisma.Decimal(500) },
  });
  assert.deepEqual(payload, {
    where: { saleId: "sale-1" },
    create: {
      credentialId: "credential-1",
      staffPersonId: "person-1",
      staffEmail: "staff@example.com",
      periodStartsAt: startOfDate(period.startsAt),
      periodEndsAt: startOfDate(period.endsAt),
      amount: new Prisma.Decimal(500),
      paymentMethod: "cash",
      note: "Automatically settled external remainder from split POS sale",
      createdById: "cashier-1",
      saleId: "sale-1",
    },
    update: {
      credentialId: "credential-1",
      staffPersonId: "person-1",
      staffEmail: "staff@example.com",
      periodStartsAt: startOfDate(period.startsAt),
      periodEndsAt: startOfDate(period.endsAt),
      amount: new Prisma.Decimal(500),
      paymentMethod: "cash",
      note: "Automatically settled external remainder from split POS sale",
      createdById: "cashier-1",
    },
  });
});

test("removes the automatic settlement when a sale is no longer split", async () => {
  let deletedSaleId: string | undefined;
  const tx = {
    posStaffAllowanceDebtSettlement: {
      upsert: async () => ({ id: "unused" }),
      deleteMany: async (input: { where: { saleId: string } }) => {
        deletedSaleId = input.where.saleId;
        return { count: 1 };
      },
    },
  };
  const result = await reconcileSaleImmediateDebtSettlement(tx as never, {
    saleId: "sale-2",
    credentialId: "credential-1",
    staffEmail: "staff@example.com",
    period: { startsAt: new Date("2026-08-23T00:00:00.000Z"), endsAt: new Date("2026-09-22T00:00:00.000Z") },
    createdById: "cashier-1",
    settlement: null,
  });
  assert.equal(deletedSaleId, "sale-2");
  assert.equal(result, null);
});

test("uses the first staff salary payday on or after the new allowance period starts", () => {
  assert.deepEqual(
    getStaffPaydayForPeriod({ startsAt: new Date(2026, 7, 23), endsAt: new Date(2026, 8, 22) }, 28),
    new Date(2026, 7, 28),
  );
  assert.deepEqual(
    getStaffPaydayForPeriod({ startsAt: new Date(2026, 7, 23), endsAt: new Date(2026, 8, 22) }, 15),
    new Date(2026, 8, 15),
  );
});

test("allows transactions through payday and blocks unpaid previous debt the next day", () => {
  const period = { startsAt: new Date(2026, 6, 23), endsAt: new Date(2026, 7, 22) };
  const payday = new Date(2026, 7, 28);
  const onPayday = buildPreviousAllowanceDebt(-100, 25, period, payday, new Date(2026, 7, 28, 23, 59));
  assert.equal(onPayday.hasOutstanding, true);
  assert.equal(onPayday.blocked, false);
  const afterPayday = buildPreviousAllowanceDebt(-100, 25, period, payday, new Date(2026, 7, 29));
  assert.equal(afterPayday.blocked, true);
  assert.equal(afterPayday.outstanding, 75);
});

test("keeps current-period debt payable without marking it overdue or blocked", () => {
  const period = { startsAt: new Date(2026, 7, 23), endsAt: new Date(2026, 8, 22) };
  const debt = buildPreviousAllowanceDebt(-100, 25, period, null, new Date(2026, 8, 30));
  assert.equal(debt.hasOutstanding, true);
  assert.equal(debt.outstanding, 75);
  assert.equal(debt.payday, null);
  assert.equal(debt.overdue, false);
  assert.equal(debt.blocked, false);
});
