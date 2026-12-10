// One-off backfill (2026-12-08): the one-time (invoiced) lines onto every
// published split-billed deal that hasn't recorded them. Same selection and
// same adopt-then-create logic as the nightly cron's syncDealOneTimeLines.
// Dry run by default; pass --apply to write to HubSpot and the DB.
//   npx tsx --env-file=.env.local scripts/backfill-deal-one-time-lines.ts [--apply]
import { neon } from "@neondatabase/serverless";
import { createDealLineItems, getDealById, listDealLineItems } from "@/lib/adapters/hubspot";
import { planDealOneTimeLines } from "@/lib/billing/dealOneTimeLines";
import { splitQuoteLines } from "@/lib/quoting";
import type { QuoteLine } from "@/types/merchant";

const apply = process.argv.includes("--apply");
const sql = neon(process.env.DATABASE_URL!);

async function main() {
  const rows = await sql`select id, hubspot_deal_id, quote_lines from merchant_applications
    where hubspot_ids->>'publishedAt' is not null and hubspot_ids->>'splitBilling' = 'true'
      and hubspot_ids->'dealLineItemIds' is null and hubspot_deal_id is not null
      and coalesce(hubspot_invoice->>'status', '') <> 'voided'`;
  for (const r of rows) {
    const { invoiceLines } = splitQuoteLines((r.quote_lines ?? []) as QuoteLine[]);
    if (invoiceLines.length === 0) continue;
    if (!(await getDealById(r.hubspot_deal_id))) { console.log(`${r.id} deal=${r.hubspot_deal_id}: deal deleted in HubSpot, skipped`); continue; }
    const { adopted, create } = planDealOneTimeLines(invoiceLines, await listDealLineItems(r.hubspot_deal_id));
    console.log(`${r.id} deal=${r.hubspot_deal_id}: ${adopted.length} already on deal, ${create.length} to create${create.length ? ` (${create.map(l => l.name.trim()).join(", ")})` : ""}`);
    if (!apply) continue;
    try {
      const created = create.length ? await createDealLineItems(r.hubspot_deal_id, create) : [];
      const ids = JSON.stringify([...adopted, ...created]);
      await sql`update merchant_applications set hubspot_ids = jsonb_set(hubspot_ids, '{dealLineItemIds}', ${ids}::jsonb), updated_at = now() where id = ${r.id}`;
      console.log(`   done: ${created.length} created`);
    } catch (err) {
      console.error(`   FAILED: ${err instanceof Error ? err.message : err}`);
    }
  }
}
main();
