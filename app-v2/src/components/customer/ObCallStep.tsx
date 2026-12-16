"use client";

import { useState } from "react";
import Link from "next/link";
import SlotPicker, { fullLabel } from "@/components/obCall/SlotPicker";
import type { ObCall } from "@/types/merchant";
import styles from "./CustomerOnboardStep.module.css";

/**
 * The customer's half of the onboarding-call booker: pick a time with their
 * AIO buddy, or move the one they booked. Cancelling is left to AIO staff.
 */
export default function ObCallStep({ applicationId, initial }: { applicationId: string; initial: ObCall | null }) {
  const [call, setCall] = useState<ObCall | null>(initial?.status === "booked" ? initial : null);
  const [picking, setPicking] = useState(!call);
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <div className={styles.page}>
      <h1 className={styles.pageTitle}>Onboarding Call</h1>
      <p className={styles.pageSubtitle}>
        A 60-minute video call with your AIO buddy, who will set up your system with you. Your sales rep and the AIO
        growth team are invited too.
      </p>

      {call && (
        <div className={styles.panel}>
          <h2 className={styles.sectionTitle}>Your call is booked</h2>
          <p className={styles.hint}>
            {fullLabel(call.startIso)} with {call.buddy.name ?? "your AIO buddy"}. The invite with the Teams link has
            been sent to your email.
          </p>
          {call.graph.joinUrl && (
            <a className={styles.btnSecondary} href={call.graph.joinUrl} target="_blank" rel="noreferrer">
              Open Teams link
            </a>
          )}
          {!picking && (
            <button className={styles.btnSecondary} onClick={() => { setPicking(true); setNotice(null); }}>
              Pick a different time
            </button>
          )}
        </div>
      )}

      {notice && <p className={styles.hint} role="status">{notice}</p>}

      {picking && (
        <div className={styles.panel}>
          <h2 className={styles.sectionTitle}>{call ? "Pick a new time" : "Pick a time"}</h2>
          <SlotPicker
            applicationId={applicationId}
            mode={call ? "reschedule" : "book"}
            invitees="you, your AIO buddy and your rep"
            onDone={next => {
              setNotice(call ? "Your call has been moved. Everyone has been sent the new time." : "You're booked. Check your email for the invite.");
              setCall(next);
              setPicking(false);
            }}
            onCancel={call ? () => setPicking(false) : undefined}
          />
        </div>
      )}

      <Link className={styles.btnSecondary} href={`/customer/applications/${applicationId}`}>
        Back to your checklist
      </Link>
    </div>
  );
}
