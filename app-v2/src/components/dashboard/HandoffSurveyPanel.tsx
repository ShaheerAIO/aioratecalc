"use client";

import { useMemo, useState, type ChangeEvent } from "react";
import {
  postHandoffSurveyAction, saveHandoffSurveyAction, uploadHandoffPhotoAction,
} from "@/lib/actions/handoffSurvey";
import {
  emptyHandoffSurvey, handoffCompleteness, soldProducts,
  HANDOFF_EXPECTATIONS, HANDOFF_PHOTO_MAX_BYTES, LONG_TEXT_MAX, SHORT_TEXT_MAX,
} from "@/lib/handoffSurvey";
import type { HandoffInstallArea, HandoffPerson, HandoffSurvey, MerchantApplication } from "@/types/merchant";
import { Section } from "./DetailSection";
import dash from "./AccountsDashboard.module.css";
import styles from "./HandoffSurveyPanel.module.css";

/**
 * "Stage 1: Sales handoff" — the salesperson's pre-onboarding survey, on the
 * account detail panel so it is reachable while the quote is being built and
 * after it is sent. Partial saves are fine; the chips say which sections are
 * still incomplete. "Save & post" saves, then posts the SAVED survey as one
 * pinned note on the HubSpot deal (a re-post updates that note).
 *
 * Photos are shrunk in the browser and uploaded one at a time to HubSpot Files;
 * video goes in as a link (see docs/claude/handoff-survey.md).
 */

const MAX_EDGE = 1600;

/** Re-encodes a photo as a JPEG no longer than MAX_EDGE, to fit under the upload cap. */
async function shrinkImage(file: File): Promise<Blob> {
  if (typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    for (const quality of [0.82, 0.6]) {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= HANDOFF_PHOTO_MAX_BYTES) return blob;
    }
  } catch {
    // Not decodable here (e.g. HEIC outside Safari): send it as-is and let the size check decide.
  }
  return file;
}

const newId = () => crypto.randomUUID();

const newArea = (): HandoffInstallArea => ({
  id: newId(), name: "", hardwiresRun: null, wiringBy: "", wiringByDate: "", photos: [], mediaLinks: [],
});

const newPerson = (): HandoffPerson => ({
  id: newId(), name: "", role: "", phone: "", email: "", isContact: false, needsTraining: false,
});

type Props = {
  app: MerchantApplication;
  onUpdated: (app: MerchantApplication) => void;
  /** Start with the form expanded (the post-send popup). */
  defaultOpen?: boolean;
};

export default function HandoffSurveyPanel({ app, onUpdated, defaultOpen = false }: Props) {
  const [open, setOpen] = useState(defaultOpen);
  const [survey, setSurvey] = useState<HandoffSurvey>(app.handoffSurvey ?? emptyHandoffSurvey());
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<null | "save" | "post" | "upload">(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const products = useMemo(() => soldProducts(app.quoteLines, app.quoteType), [app.quoteLines, app.quoteType]);
  const sections = handoffCompleteness(survey, products);
  const incomplete = sections.filter(s => !s.complete);
  const posted = app.handoffSurvey?.hubspot ?? null;

  const edit = (fn: (s: HandoffSurvey) => HandoffSurvey) => {
    setSurvey(fn);
    setDirty(true);
    setNotice(null);
  };
  const editArea = (id: string, fn: (a: HandoffInstallArea) => HandoffInstallArea) =>
    edit(s => ({ ...s, install: { ...s.install, areas: s.install.areas.map(a => (a.id === id ? fn(a) : a)) } }));
  const editPerson = (id: string, patch: Partial<HandoffPerson>) =>
    edit(s => ({ ...s, people: s.people.map(p => (p.id === id ? { ...p, ...patch } : p)) }));

  const commit = (saved: HandoffSurvey) => {
    setSurvey(saved);
    setDirty(false);
    onUpdated({ ...app, handoffSurvey: saved });
  };

  const run = async (kind: "save" | "post" | "upload", work: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    const r = await saveHandoffSurveyAction(app.id, survey);
    if (!r.ok) throw new Error(r.error);
    commit(r.survey);
  };

  const onSave = () => run("save", async () => {
    await save();
    setNotice("Saved.");
  });

  const onPost = () => run("post", async () => {
    if (dirty || !app.handoffSurvey) await save();
    const r = await postHandoffSurveyAction(app.id);
    if (!r.ok) throw new Error(r.error);
    commit(r.survey);
    setNotice(r.warning ?? "Posted and pinned on the HubSpot deal.");
  });

  const onPhotos = (areaId: string) => (e: ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])];
    e.target.value = "";
    if (!files.length) return;
    void run("upload", async () => {
      for (const file of files) {
        const blob = await shrinkImage(file);
        if (blob.size > HANDOFF_PHOTO_MAX_BYTES) {
          throw new Error(`${file.name} is too large to upload. Add a link to it instead.`);
        }
        const name = blob === file ? file.name : file.name.replace(/\.[^.]*$/, "") + ".jpg";
        const form = new FormData();
        form.append("file", blob, name);
        const r = await uploadHandoffPhotoAction(app.id, form);
        if (!r.ok) throw new Error(r.error);
        editArea(areaId, a => ({ ...a, photos: [...a.photos, r.photo] }));
      }
    });
  };

  const completeCount = sections.length - incomplete.length;
  const summary = (
    <div className={dash.detailMeta}>
      {completeCount} of {sections.length} sections complete
      {incomplete.length > 0 && <>. Incomplete: {incomplete.map(s => s.label).join(", ")}</>}
      {". "}
      {posted
        ? `Posted to the HubSpot deal ${new Date(posted.postedAt).toLocaleDateString()}.`
        : "Not posted to HubSpot yet."}
    </div>
  );

  return (
    <Section
      label="Sales handoff"
      action={
        <button className={dash.btnGhost} onClick={() => setOpen(o => !o)}>
          {open ? "Close" : app.handoffSurvey ? "Edit survey" : "Start survey"}
        </button>
      }
    >
      {summary}
      {open && (
        <div className={styles.form}>
          <ul className={styles.chips} aria-label="Survey completeness">
            {sections.map(s => (
              <li key={s.key} className={styles.chip} data-complete={s.complete}>
                {s.label}: {s.complete ? "complete" : "incomplete"}
              </li>
            ))}
          </ul>

          <fieldset className={styles.group}>
            <legend className={styles.legend}>Installation setup</legend>
            <label className={styles.label}>
              Describe the setup
              <textarea
                className={styles.input}
                rows={3}
                maxLength={LONG_TEXT_MAX}
                value={survey.install.description}
                onChange={e => edit(s => ({ ...s, install: { ...s.install, description: e.target.value } }))}
              />
            </label>
            {survey.install.areas.map((a, i) => (
              <div key={a.id} className={styles.card}>
                <div className={styles.row}>
                  <label className={styles.label}>
                    Area {i + 1}
                    <input
                      className={styles.input}
                      placeholder="e.g. Front counter"
                      maxLength={SHORT_TEXT_MAX}
                      value={a.name}
                      onChange={e => editArea(a.id, x => ({ ...x, name: e.target.value }))}
                    />
                  </label>
                  <button
                    type="button"
                    className={dash.btnQuietDanger}
                    onClick={() => edit(s => ({ ...s, install: { ...s.install, areas: s.install.areas.filter(x => x.id !== a.id) } }))}
                  >
                    Remove area
                  </button>
                </div>
                <div className={styles.radioRow} role="radiogroup" aria-label={`Hardwires already run to area ${i + 1}?`}>
                  <span>Hardwires already run?</span>
                  {(["yes", "no"] as const).map(v => (
                    <label key={v} className={styles.inline}>
                      <input
                        type="radio"
                        name={`wires-${a.id}`}
                        checked={a.hardwiresRun === v}
                        onChange={() => editArea(a.id, x => ({ ...x, hardwiresRun: v }))}
                      />
                      {v === "yes" ? "Yes" : "No"}
                    </label>
                  ))}
                </div>
                {a.hardwiresRun === "no" && (
                  <div className={styles.grid2}>
                    <label className={styles.label}>
                      Who will run them
                      <input
                        className={styles.input}
                        maxLength={SHORT_TEXT_MAX}
                        value={a.wiringBy}
                        onChange={e => editArea(a.id, x => ({ ...x, wiringBy: e.target.value }))}
                      />
                    </label>
                    <label className={styles.label}>
                      By what date
                      <input
                        type="date"
                        className={styles.input}
                        value={a.wiringByDate}
                        onChange={e => editArea(a.id, x => ({ ...x, wiringByDate: e.target.value }))}
                      />
                    </label>
                  </div>
                )}
                {a.photos.length > 0 && (
                  <ul className={styles.photoList}>
                    {a.photos.map(p => (
                      <li key={p.fileId}>
                        {p.name}{" "}
                        <button
                          type="button"
                          className={styles.linkBtn}
                          onClick={() => editArea(a.id, x => ({ ...x, photos: x.photos.filter(y => y.fileId !== p.fileId) }))}
                        >
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <label className={styles.label}>
                  Add photos
                  <input type="file" accept="image/*" multiple disabled={busy !== null} onChange={onPhotos(a.id)} />
                </label>
                <label className={styles.label}>
                  Video and photo links, one per line (Google Drive, Google Photos, Dropbox...)
                  <textarea
                    className={styles.input}
                    rows={2}
                    value={a.mediaLinks.join("\n")}
                    onChange={e => editArea(a.id, x => ({ ...x, mediaLinks: e.target.value.split("\n") }))}
                  />
                </label>
              </div>
            ))}
            <button
              type="button"
              className={dash.btnGhost}
              onClick={() => edit(s => ({ ...s, install: { ...s.install, areas: [...s.install.areas, newArea()] } }))}
            >
              Add install area
            </button>
          </fieldset>

          <fieldset className={styles.group}>
            <legend className={styles.legend}>Why they are switching</legend>
            {([
              ["reasons", "Key reasons for the switch, and the problems we are solving"],
              ["excitedAbout", "What they are most excited about"],
              ["focusFirst", "Where they want to focus first"],
            ] as const).map(([key, label]) => (
              <label key={key} className={styles.label}>
                {label}
                <textarea
                  className={styles.input}
                  rows={2}
                  maxLength={LONG_TEXT_MAX}
                  value={survey.why[key]}
                  onChange={e => edit(s => ({ ...s, why: { ...s.why, [key]: e.target.value } }))}
                />
              </label>
            ))}
          </fieldset>

          <fieldset className={styles.group}>
            <legend className={styles.legend}>People</legend>
            {survey.people.map((p, i) => (
              <div key={p.id} className={styles.card}>
                <div className={styles.grid2}>
                  {([
                    ["name", "Name", "text"],
                    ["role", "Role", "text"],
                    ["phone", "Phone", "tel"],
                    ["email", "Email", "email"],
                  ] as const).map(([key, label, type]) => (
                    <label key={key} className={styles.label}>
                      {label} (person {i + 1})
                      <input
                        type={type}
                        className={styles.input}
                        maxLength={SHORT_TEXT_MAX}
                        value={p[key]}
                        onChange={e => editPerson(p.id, { [key]: e.target.value })}
                      />
                    </label>
                  ))}
                </div>
                <div className={styles.row}>
                  <label className={styles.inline}>
                    <input type="checkbox" checked={p.isContact} onChange={e => editPerson(p.id, { isContact: e.target.checked })} />
                    Contact person
                  </label>
                  <label className={styles.inline}>
                    <input type="checkbox" checked={p.needsTraining} onChange={e => editPerson(p.id, { needsTraining: e.target.checked })} />
                    Needs training
                  </label>
                  <button
                    type="button"
                    className={dash.btnQuietDanger}
                    onClick={() => edit(s => ({ ...s, people: s.people.filter(x => x.id !== p.id) }))}
                  >
                    Remove person
                  </button>
                </div>
              </div>
            ))}
            <button type="button" className={dash.btnGhost} onClick={() => edit(s => ({ ...s, people: [...s.people, newPerson()] }))}>
              Add person
            </button>
          </fieldset>

          <fieldset className={styles.group}>
            <legend className={styles.legend}>Dates</legend>
            <div className={styles.grid2}>
              <label className={styles.label}>
                Ideal install day
                <input
                  type="date"
                  className={styles.input}
                  value={survey.dates.idealInstallDate}
                  onChange={e => edit(s => ({ ...s, dates: { ...s.dates, idealInstallDate: e.target.value } }))}
                />
              </label>
              <label className={styles.label}>
                Go-live date
                <input
                  type="date"
                  className={styles.input}
                  value={survey.dates.goLiveDate}
                  onChange={e => edit(s => ({ ...s, dates: { ...s.dates, goLiveDate: e.target.value } }))}
                />
              </label>
            </div>
            {products.length === 0 ? (
              <div className={dash.sectionNote}>No products on the quote yet, so there is no per-product timeline to give.</div>
            ) : (
              products.map(p => (
                <label key={p.hubspotProductId} className={styles.label}>
                  Go-live timeline: {p.name}
                  <input
                    className={styles.input}
                    placeholder="e.g. at install, or 2 weeks after go-live"
                    maxLength={SHORT_TEXT_MAX}
                    value={survey.dates.productTimelines[p.hubspotProductId] ?? ""}
                    onChange={e => edit(s => ({
                      ...s,
                      dates: { ...s.dates, productTimelines: { ...s.dates.productTimelines, [p.hubspotProductId]: e.target.value } },
                    }))}
                  />
                </label>
              ))
            )}
          </fieldset>

          <fieldset className={styles.group}>
            <legend className={styles.legend}>Expectations set on the call</legend>
            {HANDOFF_EXPECTATIONS.map(x => (
              <label key={x.key} className={styles.inline}>
                <input
                  type="checkbox"
                  checked={survey.expectations[x.key]}
                  onChange={e => edit(s => ({ ...s, expectations: { ...s.expectations, [x.key]: e.target.checked } }))}
                />
                {x.label}
              </label>
            ))}
          </fieldset>

          {incomplete.length > 0 && (
            <details className={styles.missing}>
              <summary>What&rsquo;s missing ({incomplete.reduce((n, s) => n + s.missing.length, 0)})</summary>
              <ul>
                {incomplete.flatMap(s => s.missing.map(m => <li key={`${s.key}-${m}`}>{s.label}: {m}</li>))}
              </ul>
            </details>
          )}

          {error && <div className={dash.warningBanner} role="alert">{error}</div>}
          {notice && <div className={dash.detailMeta} role="status">{notice}</div>}
          {!app.hubspotDealId && (
            <div className={dash.sectionNote}>
              This account has no HubSpot deal yet. Save now, and post once a deal is linked.
            </div>
          )}

          <div className={styles.row}>
            <button type="button" className={dash.btnGhost} disabled={busy !== null || !dirty} onClick={onSave}>
              {busy === "save" ? "Saving..." : dirty ? "Save" : "Saved"}
            </button>
            <button type="button" className={dash.btnPrimary} disabled={busy !== null || !app.hubspotDealId} onClick={onPost}>
              {busy === "post" ? "Posting..." : posted ? "Save & update HubSpot note" : "Save & post to HubSpot"}
            </button>
            {busy === "upload" && <span className={dash.detailMeta}>Uploading photos...</span>}
          </div>
        </div>
      )}
    </Section>
  );
}
