import { resolveStaff, staffData, staffWhere } from "@/lib/staff-identity";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import type { PosAccurateCredentials, PosProduct } from "@/lib/accurate/pos";
import { calculateStaffAllowanceBreakdown, getRecurringAllowancePeriod, startOfDate, type AllowancePeriod } from "@/lib/pos";
import { allocatePayment, PaymentAllocationError, type PaymentIntent } from "@/lib/pos-payments";

export type PosDatabaseClient = typeof prisma | Prisma.TransactionClient;

export async function lockPosSynchronization(tx: Prisma.TransactionClient, credentialId: string) {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`pos-sync:${credentialId}`}, 0))::text AS lock_result`);
}

export async function hasOutstandingPosSaleForProduct(
  tx: PosDatabaseClient,
  credentialId: string,
  itemCode: string,
) {
  return !!await tx.posSale.findFirst({
    where: {
      credentialId,
      status: { in: ["pending_sync", "sync_error", "voiding"] },
      items: { some: { itemCode } },
    },
    select: { id: true },
  });
}

async function getOwnedCredential(userId: string, credentialId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { organizationId: true },
  });
  if (!user) return null;

  return prisma.accurateCredentials.findFirst({
    where: { id: credentialId, organizationId: user.organizationId, disconnectedAt: null },
  });
}

export async function getPosContext(userId: string, credentialId: string) {
  const credential = await getOwnedCredential(userId, credentialId);
  if (!credential) return null;
  const settings = await prisma.posSettings.findUnique({ where: { credentialId } });
  if (!settings) return { credential, settings: null };
  if (!credential.host || !credential.session) return { credential, settings, accurate: null };
  return {
    credential,
    settings,
    accurate: {
      apiToken: credential.apiToken,
      signatureSecret: credential.signatureSecret,
      host: credential.host,
      session: credential.session,
    } satisfies PosAccurateCredentials,
  };
}

export type SaleTotalItem = {
  quantity: number;
  unitPrice: Prisma.Decimal | number | string;
};

export function saleTotal(items: readonly SaleTotalItem[]) {
  return items.reduce(
    (total, item) => total.add(new Prisma.Decimal(item.unitPrice).mul(item.quantity)),
    new Prisma.Decimal(0),
  );
}


export async function getDefaultPosStore(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { organizationId: true },
  });
  if (!user) return null;

  return prisma.posSettings.findFirst({
    where: {
      organizationId: user.organizationId,
      isActive: true,
      credential: { organizationId: user.organizationId, disconnectedAt: null },
    },
    orderBy: { updatedAt: "desc" },
  });
}

export async function resolveStaffAllowancePeriod(
  credentialId: string,
  cutoffDay: number,
  now = new Date(),
  requestedPeriod?: AllowancePeriod,
  db: PosDatabaseClient = prisma,
) {
  if (requestedPeriod) {
    return {
      period: { startsAt: startOfDate(requestedPeriod.startsAt), endsAt: startOfDate(requestedPeriod.endsAt) },
      isCustom: true,
    };
  }

  const today = startOfDate(now);
  const override = await db.posAllowancePeriodOverride.findFirst({
    where: { credentialId, startsAt: { lte: today }, endsAt: { gte: today } },
    orderBy: { startsAt: "desc" },
  });
  return override
    ? { period: { startsAt: startOfDate(override.startsAt), endsAt: startOfDate(override.endsAt) }, isCustom: true }
    : { period: getRecurringAllowancePeriod(cutoffDay, now), isCustom: false };
}

export async function getStaffAllowance(
  credentialId: string,
  staffEmail: string,
  now = new Date(),
  requestedPeriod?: AllowancePeriod,
  db: PosDatabaseClient = prisma,
) {
  const staff = await resolveStaff(staffEmail, db);
  const settings = await db.posSettings.findUnique({ where: { credentialId } });
  const allowancePerWorkingDay = Number(settings?.allowancePerWorkingDay ?? 0);
  const workingDays = settings?.workingDays ?? [1, 2, 3, 4, 5];
  const holidayDates = settings?.holidayDates ?? [];
  const { period, isCustom } = await resolveStaffAllowancePeriod(
    credentialId,
    settings?.allowanceCutoffDay ?? 22,
    now,
    requestedPeriod,
    db,
  );
  const periodEndExclusive = new Date(period.endsAt);
  periodEndExclusive.setDate(periodEndExclusive.getDate() + 1);

  const [daysOff, adjustment, spent] = await Promise.all([
    db.posStaffDayOff.findMany({
      where: { credentialId, AND: [staffWhere(staff)], date: { gte: period.startsAt, lt: periodEndExclusive } },
      select: { date: true },
    }),
    db.posStaffAllowanceAdjustment.findFirst({
      where: {
        credentialId,
        AND: [staffWhere(staff)],
        periodStartsAt: period.startsAt,
        periodEndsAt: period.endsAt,
      },
      select: { amount: true },
    }),
    db.posSale.aggregate({
      where: {
        credentialId,
        AND: [staffWhere(staff)],
        status: { not: "voided" },
        allowanceUsed: { gt: 0 },
        OR: [
          { allowancePeriodStartsAt: period.startsAt, allowancePeriodEndsAt: period.endsAt },
          {
            allowancePeriodStartsAt: null,
            createdAt: { gte: period.startsAt, lt: periodEndExclusive },
          },
        ],
      },
      _sum: { allowanceUsed: true },
    }),
  ]);

  const breakdown = calculateStaffAllowanceBreakdown(
    allowancePerWorkingDay,
    workingDays,
    period,
    holidayDates,
    daysOff.map((entry) => entry.date),
    Number(adjustment?.amount ?? 0),
    Number(spent._sum.allowanceUsed ?? 0),
  );

  return {
    staffEmail: staff.email,
    staffPersonId: staff.personId,
    ...breakdown,
    total: breakdown.totalAllowance,
    used: breakdown.allowanceSpent,
    remaining: breakdown.remainingAllowance,
    period: { startsAt: period.startsAt.toISOString(), endsAt: period.endsAt.toISOString(), isCustom },
  };
}

export function getStaffPaydayForPeriod(currentPeriod: AllowancePeriod, paydayDay: number) {
  const periodStart = startOfDate(currentPeriod.startsAt);
  const safePaydayDay = Math.min(28, Math.max(1, Math.trunc(paydayDay)));
  const payday = new Date(periodStart.getFullYear(), periodStart.getMonth(), safePaydayDay);
  if (payday < periodStart) payday.setMonth(payday.getMonth() + 1);
  return startOfDate(payday);
}

export function buildPreviousAllowanceDebt(
  previousRemaining: number,
  paidSum: number,
  period: AllowancePeriod,
  payday: Date | null,
  now = new Date(),
) {
  const debt = Math.max(0, Number((-previousRemaining).toFixed(2)));
  const paid = Math.max(0, paidSum);
  const outstanding = Math.max(0, Number((debt - paid).toFixed(2)));
  const normalizedPayday = payday ? startOfDate(payday) : null;
  const overdue = outstanding > 0 && normalizedPayday !== null && startOfDate(now) > normalizedPayday;
  return {
    hasOutstanding: outstanding > 0,
    blocked: overdue,
    overdue,
    debt,
    paid,
    outstanding,
    payday: normalizedPayday?.toISOString() ?? null,
    period: {
      startsAt: period.startsAt.toISOString(),
      endsAt: period.endsAt.toISOString(),
    },
  };
}

export async function getOutstandingAllowanceDebtForPeriod(
  credentialId: string,
  staffEmail: string,
  period: AllowancePeriod,
  now = new Date(),
  payday: Date | null = null,
  db: PosDatabaseClient = prisma,
) {
  const staff = await resolveStaff(staffEmail, db);
  const allowance = await getStaffAllowance(credentialId, staff.email, now, period, db);
  const settlements = await db.posStaffAllowanceDebtSettlement.aggregate({
    where: {
      credentialId,
      AND: [staffWhere(staff)],
      periodStartsAt: startOfDate(period.startsAt),
      periodEndsAt: startOfDate(period.endsAt),
      OR: [{ saleId: null }, { sale: { status: { not: "voided" } } }],
    },
    _sum: { amount: true },
  });
  return buildPreviousAllowanceDebt(
    allowance.remaining,
    Number(settlements._sum.amount ?? 0),
    { startsAt: startOfDate(period.startsAt), endsAt: startOfDate(period.endsAt) },
    payday,
    now,
  );
}

export async function getOutstandingCurrentAllowanceDebt(
  credentialId: string,
  staffEmail: string,
  now = new Date(),
  currentPeriod?: AllowancePeriod,
  db: PosDatabaseClient = prisma,
) {
  const settings = await db.posSettings.findUnique({
    where: { credentialId },
    select: { allowanceCutoffDay: true },
  });
  const resolved = currentPeriod
    ? { period: { startsAt: startOfDate(currentPeriod.startsAt), endsAt: startOfDate(currentPeriod.endsAt) } }
    : await resolveStaffAllowancePeriod(credentialId, settings?.allowanceCutoffDay ?? 22, now, undefined, db);
  return getOutstandingAllowanceDebtForPeriod(credentialId, staffEmail, resolved.period, now, null, db);
}

export async function getOutstandingPreviousAllowanceDebt(
  credentialId: string,
  staffEmail: string,
  now = new Date(),
  currentPeriod?: AllowancePeriod,
  db: PosDatabaseClient = prisma,
) {
  const normalizedEmail = staffEmail.toLowerCase().trim();
  const settings = await db.posSettings.findUnique({
    where: { credentialId },
    select: { allowanceCutoffDay: true, staffPaydayDay: true },
  });
  const resolvedCurrent = currentPeriod
    ? { period: { startsAt: startOfDate(currentPeriod.startsAt), endsAt: startOfDate(currentPeriod.endsAt) } }
    : await resolveStaffAllowancePeriod(credentialId, settings?.allowanceCutoffDay ?? 22, now, undefined, db);
  const previousPeriodAnchor = new Date(resolvedCurrent.period.startsAt);
  previousPeriodAnchor.setDate(previousPeriodAnchor.getDate() - 1);
  const { period: previousPeriod } = await resolveStaffAllowancePeriod(
    credentialId,
    settings?.allowanceCutoffDay ?? 22,
    previousPeriodAnchor,
    undefined,
    db,
  );
  return getOutstandingAllowanceDebtForPeriod(
    credentialId,
    normalizedEmail,
    previousPeriod,
    now,
    getStaffPaydayForPeriod(resolvedCurrent.period, settings?.staffPaydayDay ?? 28),
    db,
  );
}

export async function lockStaffAllowancePeriod(
  tx: Prisma.TransactionClient,
  credentialId: string,
  staffEmail: string,
  period: AllowancePeriod,
) {
  // Locked by person, so an old and a new email of the same staff member share one lock.
  const staff = await resolveStaff(staffEmail, tx);
  const lockKey = `${credentialId}:${staff.personId ?? staff.email}:${period.startsAt.toISOString()}:${period.endsAt.toISOString()}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
}

export async function reconcileSaleImmediateDebtSettlement(
  tx: Prisma.TransactionClient,
  input: {
    saleId: string;
    credentialId: string;
    staffEmail: string;
    period: AllowancePeriod;
    createdById: string;
    settlement: { method: "cash" | "qris"; amount: Prisma.Decimal } | null;
    createdAt?: Date;
  },
) {
  if (!input.settlement) {
    await tx.posStaffAllowanceDebtSettlement.deleteMany({ where: { saleId: input.saleId } });
    return null;
  }
  const staff = await resolveStaff(input.staffEmail, tx);
  return tx.posStaffAllowanceDebtSettlement.upsert({
    where: { saleId: input.saleId },
    create: {
      credentialId: input.credentialId,
      ...staffData(staff),
      periodStartsAt: startOfDate(input.period.startsAt),
      periodEndsAt: startOfDate(input.period.endsAt),
      amount: input.settlement.amount,
      paymentMethod: input.settlement.method,
      note: "Automatically settled external remainder from split POS sale",
      createdById: input.createdById,
      saleId: input.saleId,
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    },
    update: {
      credentialId: input.credentialId,
      ...staffData(staff),
      periodStartsAt: startOfDate(input.period.startsAt),
      periodEndsAt: startOfDate(input.period.endsAt),
      amount: input.settlement.amount,
      paymentMethod: input.settlement.method,
      note: "Automatically settled external remainder from split POS sale",
      createdById: input.createdById,
    },
  });
}

export async function allocateSalePayment(
  tx: Prisma.TransactionClient,
  input: {
    credentialId: string;
    buyerType: string;
    staffEmail?: string | null;
    total: Prisma.Decimal.Value;
    payment: PaymentIntent;
    now?: Date;
    requireSettledDebt?: boolean;
  },
) {
  if (input.buyerType !== "staff") {
    return {
      ...allocatePayment({ buyerType: input.buyerType, saleTotal: input.total, intent: input.payment }),
      period: null,
      previousDebt: null,
    };
  }
  const normalizedEmail = input.staffEmail?.toLowerCase().trim();
  if (!normalizedEmail) throw new PaymentAllocationError("ALLOWANCE_REQUIRES_STAFF");
  const now = input.now ?? new Date();
  const settings = await tx.posSettings.findUnique({ where: { credentialId: input.credentialId } });
  const resolved = await resolveStaffAllowancePeriod(
    input.credentialId,
    settings?.allowanceCutoffDay ?? 22,
    now,
    undefined,
    tx,
  );
  await lockStaffAllowancePeriod(tx, input.credentialId, normalizedEmail, resolved.period);
  const previousDebt = await getOutstandingPreviousAllowanceDebt(
    input.credentialId,
    normalizedEmail,
    now,
    resolved.period,
    tx,
  );
  if (input.requireSettledDebt) {
    if (previousDebt.hasOutstanding) throw new Error("PREORDER_DEBT_OUTSTANDING");
    const currentDebt = await getOutstandingAllowanceDebtForPeriod(input.credentialId, normalizedEmail, resolved.period, now, null, tx);
    if (currentDebt.hasOutstanding) throw new Error("PREORDER_DEBT_OUTSTANDING");
  }
  if (previousDebt.blocked) throw new Error("PREVIOUS_ALLOWANCE_DEBT_BLOCKED");
  if (input.payment.strategy === "external_only") {
    return {
      ...allocatePayment({ buyerType: input.buyerType, saleTotal: input.total, intent: input.payment }),
      period: null,
      previousDebt,
    };
  }
  const allowance = await getStaffAllowance(input.credentialId, normalizedEmail, now, resolved.period, tx);
  return {
    ...allocatePayment({
      buyerType: input.buyerType,
      saleTotal: input.total,
      currentAllowanceBalance: allowance.remaining,
      intent: input.payment,
    }),
    period: resolved.period,
    previousDebt,
  };
}

export function canonicalizeRequestedItems(items: Array<{ itemCode: string; quantity: number }>) {
  const quantities = new Map<string, number>();
  for (const item of items) quantities.set(item.itemCode, (quantities.get(item.itemCode) || 0) + item.quantity);
  return [...quantities.entries()].map(([itemCode, quantity]) => ({ itemCode, quantity }));
}

export function canonicalSaleItems(
  requested: Array<{ itemCode: string; quantity: number }>,
  products: PosProduct[],
) {
  const productByCode = new Map(products.map((product) => [product.itemCode, product]));
  return canonicalizeRequestedItems(requested).map((item) => {
    const product = productByCode.get(item.itemCode);
    if (!product) throw new Error("PRODUCT_NOT_FOUND");
    return { ...item, itemName: product.itemName, unitPrice: product.unitPrice, unitCost: product.unitCost };
  });
}

export async function resolveLocalPosProducts(
  credentialId: string,
  warehouse: { id: number; name: string },
  requestedCodes?: readonly string[],
  query = "",
): Promise<PosProduct[]> {
  const codes = requestedCodes ? [...new Set(requestedCodes)] : undefined;
  const catalog = await prisma.posProduct.findMany({
    where: {
      credentialId,
      isActive: true,
      ...(codes ? { itemCode: { in: codes } } : {}),
      ...(query.trim()
        ? { OR: [{ itemCode: { contains: query.trim(), mode: "insensitive" } }, { itemName: { contains: query.trim(), mode: "insensitive" } }] }
        : {}),
    },
    orderBy: { itemName: "asc" },
  });
  const allocations = await prisma.posStockAllocation.findMany({
    where: { credentialId, warehouseId: warehouse.id, itemCode: { in: catalog.map((entry) => entry.itemCode) } },
    select: { itemCode: true, heldQuantity: true },
  });
  const heldByCode = new Map(allocations.map((allocation) => [allocation.itemCode, allocation.heldQuantity]));
  return catalog.map((entry) => ({
    id: entry.accurateItemId ?? 0,
    itemCode: entry.itemCode,
    itemName: entry.itemName,
    stock: Math.max(0, entry.stock - (heldByCode.get(entry.itemCode) ?? 0)),
    unitPrice: Number(entry.sellPrice),
    unitCost: Number(entry.buyPrice),
    warehouseId: warehouse.id,
    warehouseName: warehouse.name,
  }));
}

export async function expireReservations(credentialId: string) {
  await withSerializableRetry(() => prisma.$transaction(async (tx) => {
    const settings = await tx.posSettings.findUnique({ where: { credentialId } });
    if (!settings) return;
    const expired = await tx.posReservation.findMany({ where: { credentialId, status: "active", expiresAt: { lte: new Date() } }, include: { items: true } });
    for (const reservation of expired) {
      const changed = await tx.posReservation.updateMany({ where: { id: reservation.id, status: "active" }, data: { status: "expired" } });
      if (changed.count !== 1) continue;
      for (const item of reservation.items) {
        await tx.posStockAllocation.updateMany({ where: { credentialId, warehouseId: reservation.warehouseId, itemCode: item.itemCode, heldQuantity: { gte: item.quantity } }, data: { heldQuantity: { decrement: item.quantity } } });
      }
    }
  }));
}

export async function withSerializableRetry<T>(operation: () => Promise<T>) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try { return await operation(); } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2034" || attempt === 2) throw error;
    }
  }
  throw new Error("Transaction retry exhausted");
}
