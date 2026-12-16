import { PLAN_LABELS, type CommissionAdjustment } from "@/lib/commissionReportTypes";

export type StoredAdj = CommissionAdjustment & { id: string; createdBy: string; createdAt: string };

/** Seeded reasons end with " (<Company name>)"; the chip sits next to the name, so drop it. */
export function stripCompany(text: string, companyName?: string): string {
  if (!companyName) return text;
  const tail = ` (${companyName})`;
  return text.toLowerCase().endsWith(tail.toLowerCase()) ? text.slice(0, -tail.length).trim() : text;
}

const byline = (a: StoredAdj) => {
  const who = a.createdBy === "seed" ? "November import" : a.createdBy;
  const when = new Date(a.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }).replace(",", "");
  return `Added by ${who}, ${when}.`;
};

/** Plain-English explanation of one adjustment, for the "!" chip tooltip. */
export function adjustmentExplanation(a: StoredAdj, companyName?: string): string {
  const end = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);
  switch (a.kind) {
    case "waive_company": {
      const why = end(stripCompany(a.reason, companyName));
      return a.scope === "hardware"
        ? `Hardware waived (hardware only): ${why} Hardware lines are set to $0 AE and $0 RSM; platform lines still count. ${byline(a)}`
        : `Hardware and platform waived: ${why} Hardware and platform lines are set to $0 AE and $0 RSM. ${byline(a)}`;
    }
    case "waive_line":
      return `Line waived: ${end(stripCompany(a.reason, companyName))} This line is set to $0 AE and $0 RSM. ${byline(a)}`;
    case "plan_override":
      return `Plan set to ${PLAN_LABELS[a.plan]} instead of being inferred from the products. ${byline(a)}`;
    case "exclude_company":
      return `Excluded from the report: ${end(stripCompany(a.reason, companyName))} ${byline(a)}`;
    case "flag":
      return `Flagged for review: ${end(stripCompany(a.note, companyName))} ${byline(a)}`;
    case "exclude_rep":
      return `Rep removed from commission: ${end(a.reason)} ${byline(a)}`;
  }
}

/** Short label for the "Remove: ..." menu items. */
export function adjustmentShort(a: StoredAdj): string {
  switch (a.kind) {
    case "waive_company": return a.scope === "hardware" ? "hardware waiver" : "hardware + platform waiver";
    case "waive_line": return "line waiver";
    case "plan_override": return `plan override (${PLAN_LABELS[a.plan]})`;
    case "exclude_company": return "exclusion";
    case "flag": return "flag";
    case "exclude_rep": return `removed rep (${a.ownerName})`;
  }
}
