"use client";

import type { MerchantApplication } from "@/types/merchant";
import HandoffSurveyPanel from "./HandoffSurveyPanel";
import dash from "./AccountsDashboard.module.css";
import styles from "./HandoffSurveyPanel.module.css";

/**
 * Shown once, right after a quote's FIRST send (the new-quote page's "Send",
 * or "Send to merchant" on a draft), never on a resend. The product owner
 * wanted the survey in front of the rep at that moment, not buried in the
 * account panel. "Fill in later" just closes it: the survey never blocks
 * anything and stays on the account panel.
 */
export function shouldPromptHandoffSurvey(app: MerchantApplication): boolean {
  return !app.handoffSurvey?.hubspot;
}

type Props = {
  app: MerchantApplication;
  onUpdated: (app: MerchantApplication) => void;
  onClose: () => void;
};

export default function HandoffSurveyPrompt({ app, onUpdated, onClose }: Props) {
  const name = app.business?.dba || app.business?.legalName || app.analysis?.merchantName || "this account";
  return (
    <div className={styles.promptBackdrop} role="dialog" aria-modal="true" aria-label="Sales handoff survey">
      <div className={styles.promptCard}>
        <div className={styles.promptHead}>
          <div>
            <h2 className={styles.promptTitle}>Quote sent. Now the sales handoff for {name}</h2>
            <p className={dash.detailMeta}>
              Fill in what onboarding needs while the call is fresh. Save as you go; you can finish it
              later from the account.
            </p>
          </div>
          <button type="button" className={dash.btnGhost} onClick={onClose}>Fill in later</button>
        </div>
        <HandoffSurveyPanel app={app} onUpdated={onUpdated} defaultOpen />
      </div>
    </div>
  );
}
