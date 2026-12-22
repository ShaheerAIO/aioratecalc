"use server";

import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { approvalTicketPolicy } from "@/lib/db/schema";
import { getEffectiveRole } from "@/lib/auth/getEffectiveRole";
import { listActiveOwners, listTicketPipelines } from "@/lib/adapters/hubspot";
import { getApprovalTicketPolicy, type ApprovalTicketPolicy } from "@/lib/approvalTicketPolicy";

async function requireAdmin(): Promise<string> {
  const effective = await getEffectiveRole();
  if (!effective || effective.role !== "admin") throw new Error("Admin only");
  return effective.userId;
}

export type ApprovalTicketSettings = {
  policy: ApprovalTicketPolicy;
  pipelines: Array<{ id: string; label: string }>;
  owners: Array<{ id: string; name: string; email: string }>;
};

function ownerName(o: { firstName: string | null; lastName: string | null; email: string }): string {
  return [o.firstName, o.lastName].filter(Boolean).join(" ") || o.email;
}

export async function getApprovalTicketSettingsAction(): Promise<ApprovalTicketSettings> {
  await requireAdmin();
  const [policy, pipelines, owners] = await Promise.all([
    getApprovalTicketPolicy(), listTicketPipelines(), listActiveOwners(),
  ]);
  return {
    policy,
    pipelines,
    owners: owners
      .map(o => ({ id: o.id, name: ownerName(o), email: o.email }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** Checks every id against HubSpot, so a typo or a deactivated user can't be saved. */
export async function updateApprovalTicketPolicyAction(input: ApprovalTicketPolicy): Promise<ApprovalTicketPolicy> {
  const userId = await requireAdmin();
  const [pipelines, owners] = await Promise.all([listTicketPipelines(), listActiveOwners()]);
  if (!pipelines.some(p => p.id === input.pipelineId)) throw new Error("Pick a HubSpot ticket pipeline.");
  const ownerIds = new Set(owners.map(o => o.id));
  const ownerId = input.ownerId || null;
  if (ownerId && !ownerIds.has(ownerId)) throw new Error("The ticket owner isn't an active HubSpot user.");
  const notifyOwnerIds = [...new Set(input.notifyOwnerIds)];
  if (notifyOwnerIds.some(id => !ownerIds.has(id))) throw new Error("Everyone to notify must be an active HubSpot user.");

  const [existing] = await db.select({ id: approvalTicketPolicy.id }).from(approvalTicketPolicy)
    .where(eq(approvalTicketPolicy.isActive, true)).limit(1);
  const values = { pipelineId: input.pipelineId, ownerId, notifyOwnerIds, updatedByUserId: userId, updatedAt: new Date() };
  if (existing) await db.update(approvalTicketPolicy).set(values).where(eq(approvalTicketPolicy.id, existing.id));
  else await db.insert(approvalTicketPolicy).values(values);
  return { pipelineId: input.pipelineId, ownerId, notifyOwnerIds };
}
