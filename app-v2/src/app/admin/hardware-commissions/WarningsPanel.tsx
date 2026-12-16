"use client";

import type { WarningGroup } from "./warningGroups";
import styles from "./hardware-commissions.module.css";

function Group({ g, onCompany }: { g: WarningGroup; onCompany: (id: string) => void }) {
  const body = (
    <>
      <p className={styles.warnText}>{g.what} <em>{g.todo}</em></p>
      <ul className={styles.warnItems}>
        {g.items.map(i => (
          <li key={i.companyId ?? i.label}>
            {i.companyId
              ? <button type="button" className={styles.warnLink} onClick={() => onCompany(i.companyId!)}>{i.label}</button>
              : <strong>{i.label}</strong>}
            {i.details.length > 0 && <ul>{i.details.map(d => <li key={d} className={styles.sub}>{d}</li>)}</ul>}
          </li>
        ))}
      </ul>
    </>
  );
  return g.fyi
    ? <details className={styles.warnGroup}><summary>{g.title} <span className={styles.sub}>FYI · {g.items.length}</span></summary>{body}</details>
    : <section className={styles.warnGroup}><h3 className={styles.warnTitle}>{g.title} <span className={styles.badge}>{g.items.length}</span></h3>{body}</section>;
}

export function WarningsPanel({ groups, actionCount, onCompany }: { groups: WarningGroup[]; actionCount: number; onCompany: (id: string) => void }) {
  if (groups.length === 0) return null;
  return (
    <details className={styles.details} open={actionCount > 0}>
      <summary>Needs a look ({actionCount}){actionCount === 0 && " · FYI only"}</summary>
      <div className={styles.warnGroups}>{groups.map(g => <Group key={g.code} g={g} onCompany={onCompany} />)}</div>
    </details>
  );
}
