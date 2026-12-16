"use server";

// Admin-only Hardware Commissions report (2026-12-16). HubSpot is READ-ONLY
// here (commissionReportData.ts); the only writes are this page's own
// commission_adjustments rows, never hard-deleted.

import { and, asc, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { commissionAdjustments } from "@/lib/db/schema";
import { getEffectiveRole } from "@/lib/auth/getEffectiveRole";
import {
  adjustmentToRow,
  loadCommissionCatalog,
  loadCommissionLines,
  parseCommissionFilters,
  rowToAdjustment,
  validateAdjustment,
  type CommissionReportFilters,
  type StoredCommissionAdjustment,
} from "@/lib/commissionReportData";
import type { ReportLineInput } from "@/lib/commissionReportTypes";
import type { CatalogProduct } from "@/types/merchant";

async function requireAdmin() {
  const effective = await getEffectiveRole();
  if (!effective || effective.role !== "admin") throw new Error("Admin only");
  return effective;
}

async function activeAdjustments(): Promise<StoredCommissionAdjustment[]> {
  const rows = await db.select().from(commissionAdjustments)
    .where(isNull(commissionAdjustments.deletedAt))
    .orderBy(asc(commissionAdjustments.createdAt));
  return rows.map(rowToAdjustment).filter((a): a is StoredCommissionAdjustment => a !== null);
}

export type CommissionReportInputs = {
  lines: ReportLineInput[];
  catalog: CatalogProduct[];
  adjustments: StoredCommissionAdjustment[];
  dealTypes: Array<{ value: string; label: string }>;
  owners: Array<{ id: string; name: string }>;
  refreshedAt: string;
};

export async function getCommissionReportInputs(filters: CommissionReportFilters): Promise<CommissionReportInputs> {
  await requireAdmin();
  const parsed = parseCommissionFilters(filters);
  if (!parsed.ok) throw new Error(parsed.error);
  const [data, adjustments] = await Promise.all([loadCommissionLines(parsed.value), activeAdjustments()]);
  const catalog = await loadCommissionCatalog(data.lines.map(l => l.productId).filter((id): id is string => !!id));
  return { ...data, catalog, adjustments, refreshedAt: new Date().toISOString() };
}

export async function listCommissionAdjustments(): Promise<StoredCommissionAdjustment[]> {
  await requireAdmin();
  return activeAdjustments();
}

export async function addCommissionAdjustment(
  adj: unknown,
): Promise<{ error?: string; adjustment?: StoredCommissionAdjustment }> {
  const admin = await requireAdmin();
  const parsed = validateAdjustment(adj);
  if (!parsed.ok) return { error: parsed.error };
  const [row] = await db.insert(commissionAdjustments)
    .values({ ...adjustmentToRow(parsed.value), createdBy: admin.userId })
    .returning();
  return { adjustment: rowToAdjustment(row) ?? undefined };
}

/** Soft delete: the row stays, with `deleted_at` set. */
export async function removeCommissionAdjustment(id: string): Promise<{ error?: string }> {
  await requireAdmin();
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return { error: "Unknown adjustment." };
  const removed = await db.update(commissionAdjustments)
    .set({ deletedAt: new Date() })
    .where(and(eq(commissionAdjustments.id, id), isNull(commissionAdjustments.deletedAt)))
    .returning({ id: commissionAdjustments.id });
  return removed.length ? {} : { error: "Adjustment not found or already removed." };
}
