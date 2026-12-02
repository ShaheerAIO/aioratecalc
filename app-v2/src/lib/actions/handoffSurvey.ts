"use server";

// The "Stage 1: Sales handoff" survey (2026-12-03, product owner). Three
// actions: save (partial saves allowed), upload one photo, and post the saved
// survey to HubSpot as ONE pinned note on the deal. No stage gate: nothing
// here reads or moves a deal stage. See docs/claude/handoff-survey.md.
//
// Ownership: every action resolves the caller with getEffectiveRole (the role
// comes from the users row, never the browser) and loads the row through
// postgresStorage.getApplication, which returns null to a rep for anyone
// else's application. The same rule EditQuotePanel's save action relies on.
//
// Each action answers { ok: false, error } rather than throwing, so the form
// can show the reason (Next masks thrown messages in production).

import { getEffectiveRole } from "@/lib/auth/getEffectiveRole";
import { postgresStorage } from "@/lib/storage/postgresAdapter";
import { uploadHubspotFile } from "@/lib/adapters/hubspot";
import { createDealNote, pinNoteOnDeal, updateNote } from "@/lib/adapters/hubspotFiles";
import {
  emptyHandoffSurvey, handoffAttachmentIds, handoffNoteHtml, handoffPhotoFileName, imageTypeOf,
  sanitizeHandoffSurvey, soldProducts, HANDOFF_FILES_FOLDER, HANDOFF_PHOTO_MAX_BYTES, HUBSPOT_NOTE_MAX_CHARS,
} from "@/lib/handoffSurvey";
import type { HandoffPhoto, HandoffSurvey, MerchantApplication } from "@/types/merchant";
import type { StorageScope } from "@/lib/storage/storageInterface";

export type HandoffSaveResult = { ok: true; survey: HandoffSurvey } | { ok: false; error: string };
export type HandoffUploadResult = { ok: true; photo: HandoffPhoto } | { ok: false; error: string };
export type HandoffPostResult =
  | { ok: true; survey: HandoffSurvey; warning?: string }
  | { ok: false; error: string };

type Loaded =
  | { ok: true; scope: StorageScope; name: string; app: MerchantApplication }
  | { ok: false; error: string };

async function loadOwnApplication(applicationId: string): Promise<Loaded> {
  const effective = await getEffectiveRole();
  if (!effective) return { ok: false, error: "Not authenticated" };
  const scope: StorageScope = { userId: effective.userId, role: effective.role === "admin" ? "admin" : "rep" };
  const app = await postgresStorage.getApplication(scope, applicationId);
  if (!app) return { ok: false, error: "Application not found" };
  return { ok: true, scope, name: effective.name, app };
}

function merchantName(app: MerchantApplication): string {
  return app.business?.dba || app.business?.legalName || app.analysis?.merchantName || "";
}

async function write(scope: StorageScope, id: string, survey: HandoffSurvey): Promise<string | null> {
  try {
    return (await postgresStorage.saveHandoffSurvey(scope, id, survey)) ? null : "Application not found";
  } catch (err) {
    // dbWrite has already stripped the statement and its parameters.
    return err instanceof Error ? err.message : "Couldn't save the handoff survey.";
  }
}

/** Saves the survey as it stands. Nothing is required: partial saves are the point. */
export async function saveHandoffSurveyAction(applicationId: string, input: unknown): Promise<HandoffSaveResult> {
  const loaded = await loadOwnApplication(applicationId);
  if (!loaded.ok) return loaded;
  const clean = sanitizeHandoffSurvey(input, loaded.app.handoffSurvey);
  if (!clean.ok) return clean;
  const survey: HandoffSurvey = {
    ...clean.survey,
    updatedAt: new Date().toISOString(),
    updatedByUserId: loaded.scope.userId,
  };
  const error = await write(loaded.scope, applicationId, survey);
  return error ? { ok: false, error } : { ok: true, survey };
}

/**
 * Uploads ONE photo (already shrunk by the browser) to HubSpot Files,
 * PRIVATE, and records its id on the survey's upload list. The photo reaches
 * the deal only when the survey is posted (`hs_attachment_ids`).
 *
 * Videos never come through here: a Vercel function body caps at 4.5 MB and a
 * Server Action at 1 MB, so video goes in as a link.
 */
export async function uploadHandoffPhotoAction(applicationId: string, form: FormData): Promise<HandoffUploadResult> {
  const loaded = await loadOwnApplication(applicationId);
  if (!loaded.ok) return loaded;

  const file = form.get("file");
  if (!(file instanceof Blob) || file.size === 0) return { ok: false, error: "No photo was received." };
  if (file.size > HANDOFF_PHOTO_MAX_BYTES) {
    return { ok: false, error: "That photo is too large to upload. Add a link to it instead." };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = imageTypeOf(bytes);
  if (!type) return { ok: false, error: "That file isn't a JPEG, PNG, GIF or WebP image." };

  const display = (file instanceof File ? file.name : "").replace(/[\\/]/g, "").trim().slice(0, 100) || `photo.${type.ext}`;
  let fileId: string;
  try {
    fileId = await uploadHubspotFile({
      fileName: handoffPhotoFileName(merchantName(loaded.app), type.ext),
      bytes,
      contentType: type.contentType,
      folderPath: HANDOFF_FILES_FOLDER,
    });
  } catch (err) {
    console.error(`[handoff-survey] ${applicationId}: photo upload failed`, err);
    const scope = err instanceof Error && /: 403/.test(err.message)
      ? " The HubSpot private app is missing the files scope."
      : "";
    return { ok: false, error: `HubSpot didn't accept the photo.${scope} Add a link to the photos instead.` };
  }

  const photo: HandoffPhoto = { fileId, name: display };
  const stored = loaded.app.handoffSurvey ?? emptyHandoffSurvey();
  const error = await write(loaded.scope, applicationId, { ...stored, uploads: [...stored.uploads, photo] });
  return error ? { ok: false, error } : { ok: true, photo };
}

/**
 * Posts the SAVED survey (not the browser's copy) as a note on the deal and
 * pins it. A re-post updates the same note, so the deal never collects
 * duplicates; a new note is made only if the first one was deleted in HubSpot
 * or the application now points at a different deal.
 */
export async function postHandoffSurveyAction(applicationId: string): Promise<HandoffPostResult> {
  const loaded = await loadOwnApplication(applicationId);
  if (!loaded.ok) return loaded;
  const { app, scope } = loaded;

  const survey = app.handoffSurvey;
  if (!survey) return { ok: false, error: "Save the survey before posting it." };
  const dealId = app.hubspotDealId;
  if (!dealId) {
    return {
      ok: false,
      error: "This account has no HubSpot deal yet, so there is nowhere to post the survey. Link its deal first, then post again.",
    };
  }

  const now = new Date();
  const body = handoffNoteHtml(survey, {
    merchantName: merchantName(app),
    products: soldProducts(app.quoteLines, app.quoteType),
    postedByName: loaded.name,
    postedAt: now,
  });
  if (body.length > HUBSPOT_NOTE_MAX_CHARS) {
    return { ok: false, error: "The survey is too long for one HubSpot note. Shorten the longest answers and try again." };
  }
  const attachmentIds = handoffAttachmentIds(survey);

  let noteId: string | null = null;
  try {
    const previous = survey.hubspot;
    if (previous && previous.dealId === dealId && (await updateNote(previous.noteId, { body, attachmentIds }))) {
      noteId = previous.noteId;
    }
    if (!noteId) noteId = await createDealNote({ dealId, body, attachmentIds });
  } catch (err) {
    console.error(`[handoff-survey] ${applicationId}: note post failed`, err);
    const message = err instanceof Error ? err.message.slice(0, 300) : "unknown error";
    return { ok: false, error: `Couldn't post the survey to HubSpot: ${message}` };
  }

  // Pinning is the nice-to-have; a failure is reported, and the next post retries it.
  let warning: string | undefined;
  try {
    await pinNoteOnDeal(dealId, noteId);
  } catch (err) {
    console.error(`[handoff-survey] ${applicationId}: pin failed`, err);
    warning = "Posted to the deal, but HubSpot wouldn't pin the note. Post again to retry the pin.";
  }

  const next: HandoffSurvey = {
    ...survey,
    hubspot: { noteId, dealId, postedAt: now.toISOString(), postedByUserId: scope.userId },
  };
  const error = await write(scope, applicationId, next);
  if (error) {
    // The note exists but its id wasn't kept, so the next post would make a second one.
    return { ok: false, error: `Posted to HubSpot (note ${noteId}), but couldn't record it here: ${error}` };
  }
  return { ok: true, survey: next, ...(warning ? { warning } : {}) };
}
