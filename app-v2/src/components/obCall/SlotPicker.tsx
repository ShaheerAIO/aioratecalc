"use client";

import { useEffect, useMemo, useState } from "react";
import { bookObCallAction, getObCallSlotsAction, rescheduleObCallAction } from "@/lib/actions/obCall";
import type { Slot } from "@/lib/obCall";
import type { ObCall } from "@/types/merchant";
import styles from "./SlotPicker.module.css";

/**
 * Pick a time for the onboarding call from the AIO buddy's free slots, then
 * book (or move) it. Used by the rep/admin account panel and the customer
 * portal; the server actions decide who may do what. Times show in the
 * viewer's own time zone.
 */
type Props = {
  applicationId: string;
  mode: "book" | "reschedule";
  /** Who will get the invite, as a sentence fragment ("you, your AIO buddy and your rep"). */
  invitees: string;
  onDone: (obCall: ObCall, warning?: string) => void;
  onCancel?: () => void;
};

const dayKey = (iso: string) => new Date(iso).toLocaleDateString("en-CA"); // YYYY-MM-DD, local
const timeLabel = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
export const fullLabel = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  });

export default function SlotPicker({ applicationId, mode, invitees, onDone, onCancel }: Props) {
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [buddyName, setBuddyName] = useState("");
  const [day, setDay] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getObCallSlotsAction(applicationId).then(
      r => {
        if (!live) return;
        if (!r.ok) { setError(r.error); setSlots([]); return; }
        setSlots(r.slots);
        setBuddyName(r.buddyName);
        setDay(r.slots[0] ? dayKey(r.slots[0].startIso) : null);
      },
      () => { if (live) { setError("Couldn't load available times. Try again."); setSlots([]); } },
    );
    return () => { live = false; };
  }, [applicationId]);

  const byDay = useMemo(() => {
    const m = new Map<string, Slot[]>();
    for (const s of slots ?? []) {
      const k = dayKey(s.startIso);
      m.set(k, [...(m.get(k) ?? []), s]);
    }
    return m;
  }, [slots]);

  const days = [...byDay.keys()];
  const firstDay = days[0];
  const lastDay = days[days.length - 1];
  const dayTimes = day ? byDay.get(day) ?? [] : [];
  const nextDay = day ? days.find(k => k > day) ?? null : null;

  const confirm = async () => {
    if (!picked) return;
    setBusy(true);
    setError(null);
    try {
      const r = mode === "book"
        ? await bookObCallAction(applicationId, picked)
        : await rescheduleObCallAction(applicationId, picked);
      if (!r.ok) { setError(r.error); return; }
      onDone(r.obCall, r.warning);
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  if (slots === null) return <p className={styles.meta}>Loading available times…</p>;

  return (
    <div className={styles.picker}>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {slots.length === 0 && !error && (
        <p className={styles.meta}>No open times in the next few weeks. Contact AIO to schedule.</p>
      )}
      {slots.length > 0 && (
        <>
          <p className={styles.meta}>
            60-minute call with {buddyName}. Times are shown in your time zone.
          </p>
          <div className={styles.fields}>
            <label className={styles.field}>
              <span>Day</span>
              <input
                type="date"
                className={styles.input}
                value={day ?? ""}
                min={firstDay}
                max={lastDay}
                onChange={e => { setDay(e.target.value || null); setPicked(null); }}
              />
            </label>
            <label className={styles.field}>
              <span>Time</span>
              <select
                className={styles.input}
                value={picked ?? ""}
                disabled={dayTimes.length === 0}
                onChange={e => setPicked(e.target.value || null)}
              >
                <option value="">{dayTimes.length ? "Pick a time" : "No open times"}</option>
                {dayTimes.map(s => <option key={s.startIso} value={s.startIso}>{timeLabel(s.startIso)}</option>)}
              </select>
            </label>
          </div>
          {day && dayTimes.length === 0 && (
            <p className={styles.meta}>
              No open times that day.{" "}
              {nextDay && (
                <button type="button" className={styles.link} onClick={() => { setDay(nextDay); setPicked(null); }}>
                  Next open day: {new Date(byDay.get(nextDay)![0].startIso).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}
                </button>
              )}
            </p>
          )}
          {picked && (
            <p className={styles.summary}>
              {fullLabel(picked)}. A calendar invite with a Teams link goes to {invitees}.
            </p>
          )}
        </>
      )}
      <div className={styles.actions}>
        {slots.length > 0 && (
          <button type="button" className={styles.confirm} disabled={!picked || busy} onClick={confirm}>
            {busy ? "Sending invite…" : mode === "book" ? "Book this time" : "Move to this time"}
          </button>
        )}
        {onCancel && (
          <button type="button" className={styles.cancel} onClick={onCancel} disabled={busy}>
            Close
          </button>
        )}
      </div>
    </div>
  );
}
