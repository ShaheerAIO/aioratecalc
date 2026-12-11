"use server";

import { eq } from "drizzle-orm";
import { revalidatePath, revalidateTag } from "next/cache";
import { db } from "@/lib/db/client";
import { liveAccountLinks } from "@/lib/db/schema";
import { getEffectiveRole } from "@/lib/auth/getEffectiveRole";
import { getTenantCompany, searchTenantCompanies } from "@/lib/adapters/hubspot";
import { LIVE_ACCOUNTS_CACHE_TAG } from "@/lib/liveAccountsData";

async function requireAdmin() {
  const effective = await getEffectiveRole();
  if (!effective || effective.role !== "admin") throw new Error("Admin only");
  return effective;
}

function reload() {
  revalidateTag(LIVE_ACCOUNTS_CACHE_TAG);
  revalidatePath("/admin/live-accounts");
}

export async function refreshLiveAccountsAction() {
  await requireAdmin();
  reload();
}

export type CompanyOption = { id: string; name: string };

export async function searchLiveAccountCompaniesAction(query: string): Promise<CompanyOption[]> {
  await requireAdmin();
  const hits = await searchTenantCompanies(query, 10);
  return hits.map(c => ({ id: c.id, name: c.name }));
}

/**
 * Link an AIO tenant to a HubSpot company, for this page only (2026-12-11).
 * Nothing is written to HubSpot. Re-reads the company by id rather than
 * trusting the name the picker showed.
 */
export async function linkTenantToCompanyAction(tenantId: string, companyId: string): Promise<{ error?: string }> {
  const admin = await requireAdmin();
  const tenant = tenantId.trim();
  if (!/^\d+$/.test(tenant)) return { error: `"${tenantId}" is not an AIO tenant number.` };
  const company = await getTenantCompany(companyId);
  if (!company) return { error: `HubSpot company ${companyId} not found.` };
  const values = { hubspotCompanyId: company.id, hubspotCompanyName: company.name, linkedBy: admin.userId, linkedAt: new Date() };
  await db.insert(liveAccountLinks)
    .values({ tenantId: tenant, ...values })
    .onConflictDoUpdate({ target: liveAccountLinks.tenantId, set: values });
  reload();
  return {};
}

/** Drop an admin-set link; the tenant goes back to the shipped overrides and automatic matching. */
export async function removeTenantLinkAction(tenantId: string): Promise<{ error?: string }> {
  await requireAdmin();
  await db.delete(liveAccountLinks).where(eq(liveAccountLinks.tenantId, tenantId.trim()));
  reload();
  return {};
}
