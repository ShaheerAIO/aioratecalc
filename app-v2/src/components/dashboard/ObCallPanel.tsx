"use client";

import { useState } from "react";
import { cancelObCallAction, retryObCallHubspotAction } from "@/lib/actions/obCall";
import SlotPicker, { fullLabel } from "@/components/obCall/SlotPicker";
import type { MerchantApplication, ObCall } from "@/types/merchant";
import { Section } from "./DetailSection";
import dash from "./AccountsDashboard.module.css";

/**
 * "Onboarding call" on the account detail panel: book, move or cancel the OB
 * call with the deal's AiO Buddy. The invite goes from the buddy's Outlook to
 * growth@, the rep and the customer; the meeting is logged on the HubSpot
 * deal. See docs/claude/ob-call.md.
 */
type Props = {
  app: MerchantApplication;
  onUpdated: (app: MerchantApplication) => void;
};

export default function ObCallPanel({ app, onUpdated }: Props) {
  const [picking, setPicking] = useState<null | "book" | "reschedule">(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const call = app.obCall?.status === "booked" ? app.obCall : null;

  const commit = (obCall: ObCall, message: string, warning?: string) => {
    onUpdated({ ...app, obCall });
    setPicking(null);
    setError(warning ?? null);
    setNotice(message);
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const onCancelCall = () => {
    if (!window.confirm("Cancel this onboarding call? Everyone invited gets a cancellation.")) return;
    void run(async () => {
      const r = await cancelObCallAction(app.id);
      if (!r.ok) { setError(r.error); return; }
      commit(r.obCall, "Cancelled.", r.warning);
    });
  };

  const onRetryHubspot = () => run(async () => {
    const r = await retryObCallHubspotAction(app.id);
    if (!r.ok) { setError(r.error); return; }
    commit(r.obCall, "Logged in HubSpot.");
  });

  const action = picking ? null : call ? (
    <button className={dash.btnGhost} onClick={() => setPicking("reschedule")} disabled={busy}>Reschedule</button>
  ) : (
    <button className={dash.btnGhost} onClick={() => setPicking("book")} disabled={busy}>Book call</button>
  );

  return (
    <Section label="Onboarding call" action={action}>
      {call ? (
        <div className={dash.detailMeta}>
          {fullLabel(call.startIso)} with {call.buddy.name ?? call.buddy.email}.
          {" "}Invited: {call.attendees.join(", ")}.
          {call.graph.joinUrl && <> <a href={call.graph.joinUrl} target="_blank" rel="noreferrer">Teams link</a>.</>}
          {call.hubspot ? " Logged on the HubSpot deal." : " Not logged in HubSpot yet."}
        </div>
      ) : (
        <div className={dash.detailMeta}>
          {app.obCall?.status === "cancelled" ? "The last call was cancelled. " : ""}
          No onboarding call booked. The customer can also book it from their portal once the quote is accepted.
        </div>
      )}

      {picking && (
        <SlotPicker
          applicationId={app.id}
          mode={picking}
          invitees="the AiO Buddy, growth@, the rep and the customer"
          onDone={(obCall, warning) => commit(obCall, picking === "book" ? "Booked. Invites sent." : "Moved. Updates sent.", warning)}
          onCancel={() => setPicking(null)}
        />
      )}

      {error && <div className={dash.warningBanner} role="alert">{error}</div>}
      {notice && <div className={dash.detailMeta} role="status">{notice}</div>}

      {call && !picking && (
        <div style={{ display: "flex", gap: "var(--space-xs)", flexWrap: "wrap" }}>
          {!call.hubspot && (
            <button className={dash.btnGhost} onClick={onRetryHubspot} disabled={busy}>Log in HubSpot</button>
          )}
          <button className={dash.btnQuietDanger} onClick={onCancelCall} disabled={busy}>Cancel call</button>
        </div>
      )}
    </Section>
  );
}
