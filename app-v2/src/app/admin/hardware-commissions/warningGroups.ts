import type { CommissionAdjustment, ReportLineInput, ReportWarning, ReportWarningCode } from "@/lib/commissionReportTypes";

export type WarningItem = { companyId: string | null; label: string; details: string[] };
export type WarningGroup = { code: ReportWarningCode; title: string; what: string; todo: string; fyi: boolean; items: WarningItem[] };

const META: Record<ReportWarningCode, { title: string; what: string; todo: string; fyi: boolean }> = {
  no_company: {
    title: "Deal has no company",
    what: "These deals aren't linked to a company in HubSpot, so each was calculated on its own: no kit or first kiosk shared with the company's other deals.",
    todo: "Link the deal to its company in HubSpot, then refresh. Company adjustments can't be saved until then.", fyi: false,
  },
  plan_ambiguous: {
    title: "Plan guessed",
    what: "We couldn't tell which plan these companies are on, so they were calculated as {plan}. The plan decides which hardware is free.",
    todo: "If it's wrong, use Adjust → Override plan on the company.", fyi: false,
  },
  not_in_catalog: {
    title: "Product missing from HubSpot's product library",
    what: "These lines point to a product that no longer exists in HubSpot, so there's no cost and they earn nothing.",
    todo: "Check the line in HubSpot and re-pick the product, or waive the line if it is intentional.", fyi: false,
  },
  no_product: {
    title: "Line not linked to a product",
    what: "These lines were typed in by hand, not picked from the product library, so there's no cost and they earn nothing.",
    todo: "Re-add the line from the product library in HubSpot if it should earn commission.", fyi: false,
  },
  bad_quantity: {
    title: "Unreadable quantity or price",
    what: "The quantity, price or total on these lines is missing or not a usable number, so they were skipped and earn nothing.",
    todo: "Fix the line in HubSpot, then refresh the report.", fyi: false,
  },
  legacy_bundle_without_kit: {
    title: "Old hardware bundle on a plan with no kit",
    what: "These companies have the legacy QSR POS Hardware Bundle but their plan has no QSR Kit, so the bundle was not treated as the kit.",
    todo: "Check the plan is right (Adjust → Override plan) or waive the line if needed.", fyi: false,
  },
  net_mismatch: {
    title: "Price doesn't add up",
    what: "The line's total in HubSpot differs from price × quantity × discount, usually a discount typed in dollars. We used the line's actual total.",
    todo: "Usually nothing to do.", fyi: true,
  },
  adjustment_unmatched: {
    title: "Adjustments not used in this date range",
    what: "Saved adjustments for companies or lines that have no deals in the range you loaded.",
    todo: "Nothing to do.", fyi: true,
  },
};

const ORDER: ReportWarningCode[] = [
  "no_company", "plan_ambiguous", "not_in_catalog", "no_product", "bad_quantity", "legacy_bundle_without_kit", "net_mismatch", "adjustment_unmatched",
];

const money = (s: string) => { const n = Number(s); return Number.isFinite(n) ? `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : s; };

function planReason(msg: string): string {
  if (/no platform line/i.test(msg)) return "No platform line on any deal";
  if (/legacy AIO Platform/i.test(msg)) return "Legacy platform line without POS hardware";
  if (/Marketing Platform with POS/i.test(msg)) return "Marketing Platform with POS hardware";
  if (/All-in-One Platform and a marketing/i.test(msg)) return "Both an All-in-One and a marketing platform line";
  return msg.replace(/\s*—\s*set a plan override.*$/, "");
}

export function groupWarnings(
  warnings: ReportWarning[], lines: ReportLineInput[], adjustments: CommissionAdjustment[],
): WarningGroup[] {
  const company = new Map<string, string>(); const line = new Map<string, string>();
  for (const l of lines) { company.set(l.companyId, l.companyName); line.set(l.lineItemId, l.name); }
  const quoted = (m: string) => m.match(/"([^"]*)"/)?.[1];

  const groups = new Map<ReportWarningCode, { items: Map<string, WarningItem>; plans: Set<string> }>();
  for (const w of warnings) {
    const g = groups.get(w.code) ?? { items: new Map(), plans: new Set() };
    groups.set(w.code, g);
    let companyId = w.companyId ?? null;
    let label = companyId ? company.get(companyId) ?? companyId : "";
    let detail: string | null = null;
    const lineName = w.lineItemId ? line.get(w.lineItemId) ?? quoted(w.message) ?? w.lineItemId : null;
    switch (w.code) {
      case "no_company": {
        const dealId = w.message.match(/^deal (\S+)/)?.[1];
        const deal = lines.find(l => l.dealId === dealId);
        label = deal?.dealName ?? `Deal ${dealId ?? ""}`;
        detail = `Deal ${dealId}`;
        break;
      }
      case "plan_ambiguous": {
        const plan = w.message.match(/treated as ([^;—]+?)(?:\s*—|$)/)?.[1]?.trim();
        if (plan) g.plans.add(plan);
        detail = planReason(w.message);
        break;
      }
      case "net_mismatch": {
        const m = w.message.match(/net ([\d.-]+) where .* gives ([\d.-]+)/);
        detail = m ? `${lineName}: should be ${money(m[2])}, charged ${money(m[1])}` : lineName;
        break;
      }
      case "bad_quantity": {
        const m = w.message.match(/\((.*)\)\s*$/);
        detail = `${lineName}${m ? ` (qty/price/total: ${m[1]})` : ""}`;
        break;
      }
      case "adjustment_unmatched": {
        const id = w.message.match(/(?:company|line item) (\S+):/)?.[1];
        const adj = adjustments.find(a => ("companyId" in a && a.companyId === id) || (a.kind === "waive_line" && a.lineItemId === id));
        const reason = adj && "reason" in adj ? adj.reason : adj && "note" in adj ? adj.note : "";
        const named = reason.match(/\(([^()]+)\)\s*$/)?.[1];
        companyId = null;
        label = (id && company.get(id)) || named || (w.message.includes("line item") ? `Line item ${id ?? ""}` : id ?? w.message);
        detail = reason || null;
        break;
      }
      default: detail = lineName;
    }
    if (!label) label = "Unknown company";
    const key = companyId ?? label;
    const item = g.items.get(key) ?? { companyId, label, details: [] };
    if (detail && !item.details.includes(detail)) item.details.push(detail);
    g.items.set(key, item);
  }

  return ORDER.filter(c => groups.has(c)).map(code => {
    const g = groups.get(code)!; const m = META[code];
    const plans = [...g.plans];
    return {
      code, title: m.title, todo: m.todo, fyi: m.fyi,
      what: m.what.replace("{plan}", plans.length ? plans.join(" or ") : "a default plan"),
      items: [...g.items.values()].sort((a, b) => a.label.localeCompare(b.label)),
    };
  });
}

export const needsLookCount = (groups: WarningGroup[]) => groups.filter(g => !g.fyi).reduce((n, g) => n + g.items.length, 0);

/** Plain-text rows for the xlsx Notes sheet. */
export function warningGroupsText(groups: WarningGroup[]): string[] {
  const out: string[] = [];
  for (const g of groups) {
    out.push(`${g.title}${g.fyi ? " (FYI)" : ""}: ${g.what} ${g.todo}`);
    for (const i of g.items) out.push(`    ${i.label}${i.details.length ? ` — ${i.details.join("; ")}` : ""}`);
  }
  return out;
}
