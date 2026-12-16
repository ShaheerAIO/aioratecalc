import type { ReportLine } from "@/lib/commissionReportTypes";
import { AdjustChip } from "./AdjustChip";
import type { StoredAdj } from "./adjustmentText";
import { money, neg, pct, sortRows, Th, type Sort } from "./tableBits";
import styles from "./hardware-commissions.module.css";

export function LinesTable({ lines, showCompany, sortable, sort, onSort, onWaive, onRemoveWaiver, adjByLine, adjByCompany }: {
  lines: ReportLine[]; showCompany?: boolean; sortable?: boolean; sort: Sort; onSort: (k: string) => void;
  onWaive: (l: ReportLine) => void; onRemoveWaiver: (adjId: string) => void;
  adjByLine: Map<string, StoredAdj[]>; adjByCompany: Map<string, StoredAdj[]>;
}) {
  const rows = sortable ? sortRows(lines, {
    company: l => l.companyName.toLowerCase(), deal: l => (l.dealName ?? "").toLowerCase(), product: l => l.name.toLowerCase(),
    qty: l => l.quantity, net: l => l.netPrice, cost: l => l.costToRep, ae: l => l.ae, rsm: l => l.rsm, status: l => l.status,
  }, sort) : lines;
  const H = ({ k, children, num }: { k: string; children: React.ReactNode; num?: boolean }) =>
    sortable ? <Th k={k} num={num} sort={sort} onSort={onSort}>{children}</Th> : <th className={num ? styles.num : ""}>{children}</th>;
  return (
    <table className={styles.table}>
      <thead><tr>
        {showCompany && <H k="company">Company</H>}<H k="deal">Deal</H><th>Line</th><H k="product">Product</H><H k="qty" num>Qty</H><H k="net" num>Net</H><H k="cost" num>Cost</H>
        <th className={styles.num}>AE %</th><H k="ae" num>AE</H><th className={styles.num}>RSM %</th><H k="rsm" num>RSM</H><H k="status">Status</H><th>Reason</th><th />
      </tr></thead>
      <tbody>
        {rows.map(l => {
          const lineAdjs = adjByLine.get(l.lineItemId) ?? [];
          const waiver = lineAdjs.find(a => a.kind === "waive_line");
          return (
            <tr key={l.key}>
              {showCompany && <td className={styles.name}>{l.companyName}<AdjustChip adjs={adjByCompany.get(l.companyId) ?? []} companyName={l.companyName} /></td>}
              <td>{l.dealName ?? l.dealId}</td><td className={styles.sub}>{l.lineItemId}</td>
              <td>{l.name}<AdjustChip adjs={lineAdjs} companyName={l.companyName} /></td>
              <td className={styles.num}>{l.quantity}</td><td className={`${styles.num} ${neg(l.netPrice)}`}>{money(l.netPrice)}</td><td className={styles.num}>{money(l.costToRep)}</td>
              <td className={styles.num}>{pct(l.aeBps)}</td><td className={`${styles.num} ${neg(l.ae)}`}>{money(l.ae)}</td>
              <td className={styles.num}>{pct(l.rsmBps)}</td><td className={`${styles.num} ${neg(l.rsm)}`}>{money(l.rsm)}</td>
              <td>{l.status}</td><td className={styles.sub}>{l.reason}</td>
              <td>{waiver
                ? <button type="button" className={styles.textButton} onClick={() => onRemoveWaiver(waiver.id)}>Remove waiver</button>
                : <button type="button" className={styles.textButton} onClick={() => onWaive(l)}>Waive line</button>}</td>
            </tr>
          );
        })}
        {rows.length === 0 && <tr><td colSpan={14} className={styles.empty}>No lines.</td></tr>}
      </tbody>
    </table>
  );
}
