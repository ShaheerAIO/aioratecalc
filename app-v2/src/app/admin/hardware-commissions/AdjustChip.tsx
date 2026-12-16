"use client";

import { useEffect, useId, useRef, useState } from "react";
import { adjustmentExplanation, adjustmentShort, type StoredAdj } from "./adjustmentText";
import styles from "./hardware-commissions.module.css";

/** Yellow "!" next to a company or line; hover or focus shows what was adjusted. Tooltip is fixed so table scroll can't clip it. */
export function AdjustChip({ adjs, companyName }: { adjs: StoredAdj[]; companyName?: string }) {
  const id = useId();
  const ref = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const show = () => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 6, left: Math.max(8, Math.min(r.left, window.innerWidth - 340)) });
  };
  const hide = () => setPos(null);
  useEffect(() => {
    if (!pos) return;
    window.addEventListener("scroll", hide, true);
    return () => window.removeEventListener("scroll", hide, true);
  }, [pos]);
  if (adjs.length === 0) return null;
  return (
    <>
      <button ref={ref} type="button" className={styles.adjChip} aria-label={`${adjs.length} adjustment${adjs.length > 1 ? "s" : ""}`}
        aria-describedby={pos ? id : undefined} onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}
        onKeyDown={e => { if (e.key === "Escape") hide(); }}>!</button>
      {pos && (
        <span role="tooltip" id={id} className={styles.tooltip} style={pos}>
          {adjs.map(a => <span key={a.id} className={styles.tooltipItem}>{adjustmentExplanation(a, companyName)}</span>)}
        </span>
      )}
    </>
  );
}

/** "Adjust ▾" menu: add actions plus "Remove: ..." items. Fixed-position so table scroll can't clip it. */
export function AdjustMenu({ actions, adjs, onAction, onRemove }: {
  actions: Array<{ kind: string; label: string }>; adjs: StoredAdj[];
  onAction: (kind: string) => void; onRemove: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  useEffect(() => {
    if (!pos) return;
    const close = (e: Event) => { if (e.type === "scroll" || !ref.current?.contains(e.target as Node)) setPos(null); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setPos(null); };
    document.addEventListener("mousedown", close); window.addEventListener("scroll", close, true); document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("scroll", close, true); document.removeEventListener("keydown", esc); };
  }, [pos]);
  return (
    <div ref={ref} className={styles.menuWrap}>
      <button type="button" className={styles.refresh} aria-haspopup="menu" aria-expanded={!!pos}
        onClick={e => {
          if (pos) { setPos(null); return; }
          const r = e.currentTarget.getBoundingClientRect();
          setPos({ top: r.bottom + 4, right: window.innerWidth - r.right });
        }}>Adjust ▾</button>
      {pos && (
        <div className={styles.menu} role="menu" style={pos}>
          {actions.map(a => <button key={a.kind} type="button" role="menuitem" className={styles.menuItem} onClick={() => { setPos(null); onAction(a.kind); }}>{a.label}</button>)}
          {adjs.map(a => <button key={a.id} type="button" role="menuitem" className={styles.menuItem} onClick={() => { setPos(null); onRemove(a.id); }}>Remove: {adjustmentShort(a)}</button>)}
        </div>
      )}
    </div>
  );
}
