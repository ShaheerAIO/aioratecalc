import Link from "next/link";
import { HardwareCommissions } from "./HardwareCommissions";
import styles from "./hardware-commissions.module.css";

// Admin page (2026-12-16), linked from the admin account dropdown.
// admin/layout.tsx keeps non-admins out; every server action re-checks.
// HubSpot is read-only. See docs/claude/hardware-commissions.md.
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export default function HardwareCommissionsPage() {
  return (
    <div className={styles.page}>
      <div className={styles.wrap}>
        <Link href="/admin" className={styles.back}>← Back to Admin</Link>
        <div className={styles.header}>
          <h1 className={styles.headerTitle}>Hardware Commissions</h1>
        </div>
        <HardwareCommissions />
      </div>
    </div>
  );
}
