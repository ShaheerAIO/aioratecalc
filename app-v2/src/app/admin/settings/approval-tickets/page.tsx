"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  getApprovalTicketSettingsAction, updateApprovalTicketPolicyAction, type ApprovalTicketSettings,
} from "@/lib/actions/approvalTickets";
import type { ApprovalTicketPolicy } from "@/lib/approvalTicketPolicy";
import styles from "./approval-tickets.module.css";

/**
 * Where a rep's quote-approval request lands in HubSpot: the ticket pipeline,
 * who owns the ticket, and who EasyOB also emails. The lists come live from
 * HubSpot, so only a real pipeline and an active user can be picked.
 */
export default function ApprovalTicketsSettingsPage() {
  const [settings, setSettings] = useState<ApprovalTicketSettings | null>(null);
  const [policy, setPolicy] = useState<ApprovalTicketPolicy | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    getApprovalTicketSettingsAction()
      .then(s => { setSettings(s); setPolicy(s.policy); })
      .catch(() => setLoadError("Could not load the settings from HubSpot"));
  }, []);

  const save = async () => {
    if (!policy) return;
    setSaving(true);
    setSaveError("");
    try {
      setPolicy(await updateApprovalTicketPolicyAction(policy));
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Could not save");
    } finally {
      setSaving(false);
    }
  };

  if (!settings || !policy) return <div className={styles.loading}>{loadError || "Loading…"}</div>;

  const ownerLabel = (id: string) => {
    const o = settings.owners.find(x => x.id === id);
    return o ? o.name : `Unknown HubSpot user (${id})`;
  };
  const addable = settings.owners.filter(o => !policy.notifyOwnerIds.includes(o.id));

  return (
    <div className={styles.page}>
      <div className={styles.wrap}>
        <Link href="/admin" className={styles.back}>← Back to Admin</Link>

        <div className={styles.header}>
          <h1 className={styles.headerTitle}>Approval Tickets</h1>
          <p className={styles.headerSubtitle}>
            When a rep saves a quote outside AIO&apos;s limits, EasyOB opens a HubSpot ticket on the
            merchant&apos;s company. Approving the quote in EasyOB closes the ticket. Changes apply to
            new requests only.
          </p>
        </div>

        <div className={styles.panel}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="pipeline">Ticket pipeline</label>
            <select
              id="pipeline"
              className={styles.select}
              value={policy.pipelineId}
              onChange={e => setPolicy({ ...policy, pipelineId: e.target.value })}
            >
              {!settings.pipelines.some(p => p.id === policy.pipelineId) && (
                <option value={policy.pipelineId}>Unknown pipeline ({policy.pipelineId})</option>
              )}
              {settings.pipelines.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
            <p className={styles.hint}>New tickets go in the pipeline&apos;s first stage.</p>
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="owner">Ticket owner</label>
            <select
              id="owner"
              className={styles.select}
              value={policy.ownerId ?? ""}
              onChange={e => setPolicy({ ...policy, ownerId: e.target.value || null })}
            >
              <option value="">No owner</option>
              {policy.ownerId && !settings.owners.some(o => o.id === policy.ownerId) && (
                <option value={policy.ownerId}>{ownerLabel(policy.ownerId)}</option>
              )}
              {settings.owners.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            <p className={styles.hint}>
              HubSpot allows one owner per ticket, and notifies them when it is assigned. A ticket
              with no owner shows in nobody&apos;s &ldquo;My tickets&rdquo;.
            </p>
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="notify">Also email</label>
            {policy.notifyOwnerIds.length > 0 && (
              <div className={styles.chips}>
                {policy.notifyOwnerIds.map(id => (
                  <span key={id} className={styles.chip}>
                    {ownerLabel(id)}
                    <button
                      type="button"
                      className={styles.chipRemove}
                      aria-label={`Stop emailing ${ownerLabel(id)}`}
                      onClick={() => setPolicy({ ...policy, notifyOwnerIds: policy.notifyOwnerIds.filter(x => x !== id) })}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
            <select
              id="notify"
              className={styles.select}
              value=""
              onChange={e => e.target.value && setPolicy({ ...policy, notifyOwnerIds: [...policy.notifyOwnerIds, e.target.value] })}
            >
              <option value="">Add a person…</option>
              {addable.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            <p className={styles.hint}>
              Each person here gets an email with the reasons, a link to approve in EasyOB and a link
              to the ticket.
            </p>
          </div>
        </div>

        {saveError && <div className={styles.notice}>{saveError}</div>}

        <div className={styles.actions}>
          <button onClick={save} disabled={saving} data-saved={saved} className={styles.saveButton}>
            {saved ? "✓ Saved" : saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
