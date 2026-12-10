import { createDealLineItems, getDealById, listDealLineItems, type DealLineItem } from "@/lib/adapters/hubspot";
import { splitQuoteLines } from "@/lib/quoting";
import type { MerchantApplication, QuoteLine } from "@/types/merchant";

// The one-time (invoiced) lines, copied onto the DEAL so its Hardware Revenue /
// Total Hardware Discount rollups fill (product owner, 2026-10-30). Publish
// does it once; when that fails (it did on several deals, silently), the
// nightly billing cron finishes the job here (2026-12-08).
//
// The retry first ADOPTS one-time line items already on the deal with the same
// product, one for one, so it never doubles a line: a deal that succeeded
// before the ids were recorded, or a publish that created the copies but died
// before saving them, gets its existing ids recorded and nothing created.

/** Which invoice lines already have a one-time copy on the deal, and which still need one. */
export function planDealOneTimeLines(
  invoiceLines: QuoteLine[],
  existing: DealLineItem[]
): { adopted: string[]; create: QuoteLine[] } {
  const pool = existing.filter(li => !li.recurring && li.productId);
  const adopted: string[] = [];
  const create: QuoteLine[] = [];
  for (const line of invoiceLines) {
    const i = pool.findIndex(li => li.productId === line.hubspotProductId);
    if (i >= 0) adopted.push(pool.splice(i, 1)[0].id);
    else create.push(line);
  }
  return { adopted, create };
}

/**
 * Makes sure the deal carries a copy of every invoiced line. Returns the deal
 * line item ids to record, or null when there's nothing to put on the deal —
 * including a deal since deleted in HubSpot (two test deals were, 2026-11),
 * which is skipped rather than failing the nightly run forever.
 * Throws on a HubSpot failure (createDealLineItems cleans up its own partial creates).
 */
export async function ensureDealOneTimeLines(
  app: Pick<MerchantApplication, "hubspotDealId" | "quoteLines">
): Promise<string[] | null> {
  const { invoiceLines } = splitQuoteLines(app.quoteLines ?? []);
  if (!app.hubspotDealId || invoiceLines.length === 0) return null;
  if (!(await getDealById(app.hubspotDealId))) return null;
  const { adopted, create } = planDealOneTimeLines(invoiceLines, await listDealLineItems(app.hubspotDealId));
  const created = create.length > 0 ? await createDealLineItems(app.hubspotDealId, create) : [];
  return [...adopted, ...created];
}
