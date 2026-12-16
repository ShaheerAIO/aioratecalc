"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import styles from "./hardware-commissions.module.css";

/** Button + popover. Closes on outside click or Escape. */
export function Dropdown({ label, count, active, wide, children }: { wide?: boolean; label: string; count?: number; active?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", down); document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", esc); };
  }, [open]);
  // Shift a wide panel left so it never overflows the viewport.
  const place = (el: HTMLDivElement | null) => {
    if (!el || !wide) return;
    el.style.left = "0px";
    const r = el.getBoundingClientRect();
    const over = r.right - (document.documentElement.clientWidth - 16);
    if (over > 0) el.style.left = `${-Math.min(over, r.left - 16)}px`;
  };
  const on = active ?? (count ?? 0) > 0;
  return (
    <div ref={ref} className={styles.dropdown}>
      <button type="button" className={`${styles.pill} ${on ? styles.pillActive : ""}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        {label}{!!count && <span className={styles.badge}>{count}</span>} ▾
      </button>
      {open && <div className={`${styles.popover} ${wide ? styles.popoverWide : ""}`} role="dialog" aria-label={label} ref={place}>{children}</div>}
    </div>
  );
}
