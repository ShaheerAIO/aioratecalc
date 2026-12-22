// Where a rep's quote-approval request lands in HubSpot, read on the server
// only. Not a "use server" file, for the same reason as foodbuyPolicy.ts: the
// rep's save path reads it, and nothing here should be callable from a
// browser. The admin-facing actions are in actions/approvalTickets.ts.
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { approvalTicketPolicy } from "@/lib/db/schema";

/** HubSpot's "Billing" ticket pipeline (product owner, 2026-12-22). */
export const DEFAULT_APPROVAL_TICKET_PIPELINE_ID = "2261013189";

export type ApprovalTicketPolicy = {
  pipelineId: string;
  /** The ticket's HubSpot owner; null opens it unowned. */
  ownerId: string | null;
  /** HubSpot owners EasyOB also emails when a request opens. */
  notifyOwnerIds: string[];
};

export const DEFAULT_APPROVAL_TICKET_POLICY: ApprovalTicketPolicy = {
  pipelineId: DEFAULT_APPROVAL_TICKET_PIPELINE_ID,
  ownerId: null,
  notifyOwnerIds: [],
};

/**
 * The saved policy, or the default when none is saved. Fails to the default,
 * not to a throw: opening the ticket is best-effort, and a database that
 * hasn't run migration 0040 must still open one.
 */
export async function getApprovalTicketPolicy(): Promise<ApprovalTicketPolicy> {
  try {
    const [row] = await db.select().from(approvalTicketPolicy).where(eq(approvalTicketPolicy.isActive, true)).limit(1);
    if (!row) return DEFAULT_APPROVAL_TICKET_POLICY;
    return {
      pipelineId: row.pipelineId?.trim() || DEFAULT_APPROVAL_TICKET_PIPELINE_ID,
      ownerId: row.ownerId?.trim() || null,
      notifyOwnerIds: Array.isArray(row.notifyOwnerIds) ? row.notifyOwnerIds.filter(Boolean) : [],
    };
  } catch (err) {
    console.error("[approval tickets] could not read approval_ticket_policy; using the default", err);
    return DEFAULT_APPROVAL_TICKET_POLICY;
  }
}
