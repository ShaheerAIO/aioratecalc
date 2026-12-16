import type { ReactNode } from "react";
import styles from "./hardware-commissions.module.css";

export type Sort = { key: string; dir: 1 | -1 };

export const money = (n: number | null) => n === null ? "" : n.toLocaleString("en-US", { style: "currency", currency: "USD" });
export const pct = (bps: number | null) => bps === null ? "" : `${bps / 100}%`;
export const neg = (n: number | null) => n !== null && n < 0 ? styles.negative : "";

export function sortRows<T>(rows: T[], get: Record<string, (r: T) => string | number | null>, sort: Sort): T[] {
  const g = get[sort.key];
  if (!g) return rows;
  return [...rows].sort((a, b) => {
    const x = g(a), y = g(b);
    if (x === y) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return (x < y ? -1 : 1) * sort.dir;
  });
}

export function Th({ k, children, num, sort, onSort }: { k: string; children: ReactNode; num?: boolean; sort: Sort; onSort: (k: string) => void }) {
  return (
    <th className={`${styles.sortable} ${num ? styles.num : ""}`} onClick={() => onSort(k)}>
      {children}{sort.key === k ? (sort.dir === 1 ? " ▲" : " ▼") : ""}
    </th>
  );
}
