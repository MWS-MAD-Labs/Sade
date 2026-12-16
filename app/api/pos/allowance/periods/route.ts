import { hasPermission } from "@/lib/access-control";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/session";
import { z } from "zod";
import { getOperationalPosCredential } from "@/lib/credential-access";
import { prisma } from "@/lib/prisma";
import { getEffectiveAllowancePeriod, jakartaDateKey, listStartedAllowancePeriods, parseDateOnly, toDateOnlyValue } from "@/lib/pos";
import { getAllowancePeriodOverrides } from "@/lib/pos-server";

export async function GET(req: NextRequest) {
  const session = await getServerSession();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!hasPermission(session.user.permissions, "allowance.manage")) return NextResponse.json({ error: "Admin access required" }, { status: 403 });

  const parsed = z.object({
    credentialId: z.string().uuid(),
    year: z.coerce.number().int().min(2000).max(2100).optional(),
  }).safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!parsed.success) return NextResponse.json({ error: "Invalid query" }, { status: 400 });

  const { credentialId, year: requestedYear } = parsed.data;
  const credential = await getOperationalPosCredential(session.user.id, session.user.permissions, credentialId);
  if (!credential) return NextResponse.json({ error: "Credential not found" }, { status: 404 });

  const [settings, overrides] = await Promise.all([
    prisma.posSettings.findUnique({ where: { credentialId }, select: { allowanceCutoffDay: true } }),
    getAllowancePeriodOverrides(credentialId),
  ]);
  const cutoffDay = settings?.allowanceCutoffDay ?? 22;
  const today = parseDateOnly(jakartaDateKey(new Date()));
  const { period: ongoingPeriod } = getEffectiveAllowancePeriod(cutoffDay, today, overrides);
  const year = requestedYear ?? ongoingPeriod.endsAt.getFullYear();
  const periods = listStartedAllowancePeriods(cutoffDay, today, year, overrides).map(({ period, isCustom }) => ({
    startsAt: toDateOnlyValue(period.startsAt),
    endsAt: toDateOnlyValue(period.endsAt),
    isCustom,
    isOngoing: period.startsAt.getTime() === ongoingPeriod.startsAt.getTime(),
  }));
  return NextResponse.json({ year, cutoffDay, periods });
}
