# Stage 1: Sales handoff survey

Product owner, 2026-12-03: "Make a pre-onboarding survey section accessible during the quote process
or after quote sent that posts the results as a note on the deal in hubspot (if you can pin the note
that'd be awesome)." Decided scope: a form plus one pinned deal note. **There is NO stage gate.**
Nothing here reads or moves a deal stage, and an incomplete survey blocks nothing.

## Where it lives

- **UI:** `components/dashboard/HandoffSurveyPanel.tsx`, a "Sales handoff" section on the account
  detail panel of `AccountsDashboard` (`/rep` and the admin view), shown to the owning rep or any
  admin (the same gate as "Edit Quote"). Available at every stage: while the quote is a draft, after
  it is sent, after acceptance. Keyed by application id, so a draft never carries across accounts.
- **Popup after the first send** (product owner, 2026-12-15: the survey should pop up for the rep
  once the quote is sent): `components/dashboard/HandoffSurveyPrompt.tsx` wraps the same panel,
  expanded, in a modal with "Fill in later". It opens after `createProspectAction` sends (the
  `/rep/prospects/new` success screen) and after "Send to merchant" on a draft (`sendDraftAction`
  in `AccountsDashboard`). **Never on a resend**, never on a save-as-draft or a quote held for
  approval, and not when the survey is already posted (`shouldPromptHandoffSurvey`). Client-only:
  both actions already return the saved application. On the dashboard the inline panel is hidden
  while the popup is up and remounted when it closes, so it never holds a stale copy to save over.
- **Actions:** `lib/actions/handoffSurvey.ts`: `saveHandoffSurveyAction`, `uploadHandoffPhotoAction`,
  `postHandoffSurveyAction`. Each resolves the caller with `getEffectiveRole` (role from the users
  row, never the browser) and loads through `postgresStorage.getApplication`, which returns null to a
  rep for someone else's row. Each answers `{ ok: false, error }` instead of throwing, because Next
  masks thrown Server Action messages in production.
- **Pure module:** `lib/handoffSurvey.ts`: sanitising, completeness, products sold, note HTML.
- **HubSpot calls:** `lib/adapters/hubspotFiles.ts`: `createDealNote`, `updateNote`, `pinNoteOnDeal`;
  photo upload reuses `uploadHubspotFile` (`lib/adapters/hubspot.ts`).

## Storage

`merchant_applications.handoff_survey` jsonb (migration `0034_handoff_survey.sql`, additive,
nullable, `ADD COLUMN IF NOT EXISTS`), typed `HandoffSurvey` in `types/merchant.ts`. Mapped by
`rowToApp` and **deliberately absent from `appToRow`** (same rule as `hubspotInvoice`): only
`PostgresAdapter.saveHandoffSurvey` writes it, a column-only UPDATE scoped by owner for reps and
wrapped in `dbWrite`, so a quote save from a stale copy can't erase a survey and vice versa. It does
not bump `lastEditedAt` (that column means quote/details edits).

Server-owned fields are never taken from the browser on save: `uploads` (every photo the upload
action stored), `hubspot` (the posted note), `updatedAt`/`updatedByUserId`. A photo on an area
survives a save only if its file id is in `uploads`, so the browser can remove a photo but can't
attach an arbitrary HubSpot file to the note.

Partial saves are allowed. Completeness (`handoffCompleteness`) is computed, never stored, and is
informational: chips per section, a "What's missing" list, and an "Incomplete: ..." line in the note.
The per-product go-live list comes from `soldProducts()`, which is `isDroppedOnReopen` from
`quoting.ts` (exported for this): the rep's picks, minus platform, install/training services, the
processing disclosure, pre-auth, licenses, bundles and network parts.

## Media: photos upload, video is a link

- **Photos** are shrunk in the browser (canvas, JPEG, long edge 1600px) and uploaded **one per
  request** through `uploadHandoffPhotoAction` to HubSpot Files, PRIVATE, folder
  `/EasyOB/Handoff Surveys`. Server Actions refuse bodies over **1 MB** by default (Next's
  `serverActions.bodySizeLimit`, not raised), so the cap is `HANDOFF_PHOTO_MAX_BYTES` (900 KB). The
  type is read from the bytes (JPEG/PNG/GIF/WebP), never the browser's claim. The file reaches the
  deal only when the survey is posted, via the note's `hs_attachment_ids`. A photo removed from the
  survey (or never saved) stays in the file manager as an orphan.
- **Video is links only** (Drive, Google Photos, Dropbox, any http(s) URL; other schemes are refused
  on save). Vercel caps a function body at 4.5 MB, so video can't go through a function, and direct
  browser-to-storage upload would need new infrastructure (Vercel Blob or similar, a paid service
  not added). Trade-off: the video lives wherever the rep shared it, and AIO depends on that share
  staying open.
- **Scope risk:** `uploadHubspotFile` uses the GENERAL token and needs the **`files`** scope, NOT
  granted on either app as of 2026-10-21 (see the quote-summary section in `hubspot-billing.md`).
  Until it is, every photo upload refuses with "missing the files scope ... add a link instead", and
  links are the working path.

## The HubSpot note

- **Explicit button only** ("Save & post to HubSpot" / "Save & update HubSpot note"). It saves first,
  then `postHandoffSurveyAction` posts the **saved** survey, not the browser's copy.
- **No deal → refused** with a clear message, nothing sent. No deal is created here.
- **Billing token** (`HUBSPOT_BILLING_PRIVATE_APP_TOKEN`) for the note and the pin: it is the app with
  deal write and `crm.objects.notes.write` (the general app has no deals scope).
- **Association:** note → deal, `HUBSPOT_DEFINED` **214** only, the existing convention for deal notes
  (`attachFileToDealNote`). Not associated to the company.
- **Body:** HTML, every rep-typed value escaped; headings are bold paragraphs, lists are `ul`. Refused
  above 65,000 characters (HubSpot's limit is 65,536).
- **Create / update:** the first post creates the note and stores `{ noteId, dealId, postedAt,
  postedByUserId }` on `survey.hubspot`. A re-post PATCHes that note (body + attachments; the
  association is untouched), so the deal never collects duplicates. A new note is created only when
  the PATCH 404s (deleted in HubSpot) or the application now points at a different deal.
- **Pin:** PATCH the deal's `hs_pinned_engagement_id` to the note id, on every post, so it stays
  pinned (this overrides whatever a human pinned on that deal in the meantime). A pin failure is a
  warning, not a failure: the note id is still recorded, and the next post retries the pin.
- Order: note → pin → one DB write. If that write fails, the error says the note was posted and names
  its id; a retry would then create a second note.

## Status

Built and unit-tested with mocked fetch (`lib/__tests__/handoffSurvey.test.ts`,
`handoffSurveyActions.test.ts`, `components/dashboard/__tests__/HandoffSurveyPanel.test.tsx`).
**Not live-verified:** no call has been made to HubSpot, `hs_pinned_engagement_id` being writable with
the billing token is unconfirmed, and migration 0034 has not been applied.
