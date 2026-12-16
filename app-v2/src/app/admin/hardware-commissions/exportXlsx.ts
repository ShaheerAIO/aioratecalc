import type { CommissionAdjustment, CommissionReport, ReportFilters } from "@/lib/commissionReportTypes";
import { PLAN_LABELS } from "@/lib/commissionReportTypes";

export type ExportMeta = {
  source: string;
  filtersText: string[];
  ratesText: string[];
  adjustments: CommissionAdjustment[];
  warningsText: string[];
  filename: string;
};

export function describeAdjustment(a: CommissionAdjustment): string {
  switch (a.kind) {
    case "waive_company": return `Waive company ${a.companyId} (${a.scope === "hardware" ? "hardware" : "hardware + platform"}): ${a.reason}`;
    case "waive_line": return `Waive line ${a.lineItemId}: ${a.reason}`;
    case "plan_override": return `Override plan for company ${a.companyId}: ${PLAN_LABELS[a.plan]}`;
    case "exclude_company": return `Exclude company ${a.companyId}: ${a.reason}`;
    case "flag": return `Flag company ${a.companyId}: ${a.note}`;
    case "exclude_rep": return `Remove rep ${a.ownerName} (${a.ownerId}): ${a.reason}`;
  }
}

export type { ReportFilters };

export async function exportReportXlsx(report: CommissionReport, meta: ExportMeta): Promise<void> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  const money = '#,##0.00;[Red]-#,##0.00';

  const co = wb.addWorksheet("By Company");
  co.columns = [
    { header: "Company", key: "name", width: 34 }, { header: "Plan", key: "plan", width: 26 },
    { header: "Deals", key: "deals", width: 8 }, { header: "Lines", key: "lines", width: 8 },
    { header: "AE", key: "ae", width: 12, style: { numFmt: money } }, { header: "RSM", key: "rsm", width: 12, style: { numFmt: money } },
    { header: "No-cost lines", key: "nc", width: 13 }, { header: "Waiver", key: "w", width: 36 }, { header: "Flags", key: "f", width: 40 },
  ];
  for (const c of report.byCompany) {
    co.addRow({
      name: c.companyName, plan: PLAN_LABELS[c.plan] + (c.planSource === "override" ? " (override)" : ""),
      deals: c.dealCount, lines: c.lineCount, ae: c.ae, rsm: c.rsm, nc: c.noCostLines,
      w: c.waiver ? `${c.waiver.scope === "hardware" ? "hardware" : "hardware + platform"}: ${c.waiver.reason}` : "",
      f: c.flags.join("; "),
    });
  }
  co.addRow({ name: "Total", deals: report.totals.dealCount, lines: report.totals.lineCount, ae: report.totals.ae, rsm: report.totals.rsm }).font = { bold: true };
  co.views = [{ state: "frozen", ySplit: 1 }];

  const ln = wb.addWorksheet("Lines");
  ln.columns = [
    { header: "Company", key: "company", width: 30 }, { header: "Deal", key: "deal", width: 30 }, { header: "Rep", key: "rep", width: 20 },
    { header: "Line", key: "line", width: 36 }, { header: "Product ID", key: "pid", width: 14 }, { header: "Category", key: "cat", width: 11 },
    { header: "Qty", key: "qty", width: 6 }, { header: "Net", key: "net", width: 12, style: { numFmt: money } },
    { header: "Cost to rep", key: "cost", width: 12, style: { numFmt: money } },
    { header: "AE %", key: "aeRate", width: 8 }, { header: "AE $", key: "ae", width: 12, style: { numFmt: money } },
    { header: "RSM %", key: "rsmRate", width: 8 }, { header: "RSM $", key: "rsm", width: 12, style: { numFmt: money } },
    { header: "Status", key: "status", width: 20 }, { header: "Reason", key: "reason", width: 50 },
  ];
  for (const l of report.lines) {
    ln.addRow({
      company: l.companyName, deal: l.dealName ?? l.dealId, rep: l.ownerName ?? "", line: l.name, pid: l.productId ?? "", cat: l.category,
      qty: l.quantity, net: l.netPrice, cost: l.costToRep ?? null,
      aeRate: l.aeBps === null ? null : l.aeBps / 100, ae: l.ae, rsmRate: l.rsmBps === null ? null : l.rsmBps / 100, rsm: l.rsm,
      status: l.status, reason: l.reason,
    });
  }
  ln.views = [{ state: "frozen", ySplit: 1 }];

  const notes = wb.addWorksheet("Notes");
  notes.getColumn(1).width = 120;
  const add = (s: string, bold = false) => { const r = notes.addRow([s]); if (bold) r.font = { bold: true }; };
  add("Hardware Commissions", true);
  add(`Source: ${meta.source}`);
  add(`Exported: ${new Date().toISOString()}`);
  if (report.isWhatIf) add("WHAT-IF: rates differ from the defaults. These are NOT the payable figures.", true);
  add("");
  add("Rates", true); meta.ratesText.forEach(s => add(s));
  add("");
  add("Filters", true); (meta.filtersText.length ? meta.filtersText : ["None"]).forEach(s => add(s));
  add("");
  add("Adjustments", true); (meta.adjustments.length ? meta.adjustments.map(describeAdjustment) : ["None"]).forEach(s => add(s));
  add("");
  add("Needs a look", true); (meta.warningsText.length ? meta.warningsText : ["None"]).forEach(s => add(s));
  if (report.excluded.length) {
    add(""); add("Excluded companies", true);
    report.excluded.forEach(e => add(`${e.companyName}: ${e.reason} (${e.lineCount} lines)`));
  }

  const removed = meta.adjustments.filter((a): a is CommissionAdjustment & { kind: "exclude_rep" } => a.kind === "exclude_rep");
  if (removed.length) {
    add(""); add("Removed reps", true);
    removed.forEach(a => {
      const ex = report.excludedReps?.find(r => r.ownerId === a.ownerId);
      add(`${a.ownerName}: ${a.reason} (${ex ? `would have earned AE ${ex.ae.toFixed(2)}, RSM ${ex.rsm.toFixed(2)} over ${ex.lineCount} lines` : "no lines in this range"})`);
    });
  }

  const buf = await wb.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a");
  a.href = url; a.download = meta.filename; a.click();
  URL.revokeObjectURL(url);
}
