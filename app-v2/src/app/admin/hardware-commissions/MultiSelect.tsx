"use client";

import type { ReactNode } from "react";
import styles from "./hardware-commissions.module.css";

/** A labelled checklist section (lives inside the Filters popover). Long lists scroll inside. */
export function MultiSelect({ label, options, value, onChange, rowExtra, rowBelow }: {
  label: string;
  options: Array<{ value: string; label: string }>;
  value: string[];
  onChange: (v: string[]) => void;
  rowExtra?: (value: string) => ReactNode;
  rowBelow?: (value: string) => ReactNode;
}) {
  return (
    <section className={styles.filterSection} aria-label={label}>
      <h3 className={styles.filterTitle}>{label}{value.length > 0 && <span className={styles.badge}>{value.length}</span>}</h3>
      <div className={styles.optionList}>
        {options.length === 0 && <div className={styles.sub}>No options.</div>}
        {options.map(o => {
          const on = value.includes(o.value);
          return (
            <div key={o.value}>
              <div className={`${styles.option} ${on ? styles.optionOn : ""}`}>
                <label className={styles.check}>
                  <input type="checkbox" checked={on} onChange={e => onChange(e.target.checked ? [...value, o.value] : value.filter(v => v !== o.value))} />
                  {o.label}
                </label>
                {rowExtra?.(o.value)}
              </div>
              {rowBelow?.(o.value)}
            </div>
          );
        })}
      </div>
    </section>
  );
}
