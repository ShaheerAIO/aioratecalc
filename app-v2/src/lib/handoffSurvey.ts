// "Stage 1: Sales handoff" pre-onboarding survey (2026-12-03, product owner):
// "a pre-onboarding survey section accessible during the quote process or
// after quote sent that posts the results as a note on the deal in hubspot".
//
// PURE: no DB, no HubSpot, no "use server". Sanitising what the browser sends,
// the completeness indicator, the products-sold list and the note body all
// live here so they can be unit-tested and shared by the form and the action.
//
// Completeness is INFORMATIONAL. Partial saves are allowed, an incomplete
// survey can still be posted (the note says what is missing), and nothing
// here gates a deal stage move. See docs/claude/handoff-survey.md.

import { isDroppedOnReopen, quoteTypeOf } from "@/lib/quoting";
import type {
  HandoffInstallArea, HandoffPerson, HandoffPhoto, HandoffSurvey, QuoteLine, StoredQuoteType,
} from "@/types/merchant";

export const LONG_TEXT_MAX = 4000;
export const SHORT_TEXT_MAX = 200;
const URL_MAX = 1000;
const MAX_AREAS = 20;
const MAX_PEOPLE = 30;
const MAX_LINKS_PER_AREA = 10;

/**
 * Per photo, after the browser has shrunk it. Server Actions refuse bodies
 * over 1 MB by default (Next's `serverActions.bodySizeLimit`), and the
 * multipart envelope needs some of that.
 */
export const HANDOFF_PHOTO_MAX_BYTES = 900_000;
export const HANDOFF_FILES_FOLDER = "/EasyOB/Handoff Surveys";
/** HubSpot's `hs_note_body` limit is 65,536 characters; keep clear of it. */
export const HUBSPOT_NOTE_MAX_CHARS = 65_000;

export const HANDOFF_EXPECTATIONS: Array<{ key: keyof HandoffSurvey["expectations"]; label: string }> = [
  {
    key: "processExplained",
    label: "The process: onboarding meeting, then marketing expert meeting, then menu review meeting, then in-person training",
  },
  { key: "trainingExplained", label: "Training is one 4-hour session; additional training has a cost" },
  { key: "onSiteExplained", label: "Everyone who needs training must be on site" },
];

export type HandoffSectionKey = "install" | "why" | "people" | "dates" | "expectations";

export const HANDOFF_SECTIONS: Array<{ key: HandoffSectionKey; label: string }> = [
  { key: "install", label: "Installation setup" },
  { key: "why", label: "Why they are switching" },
  { key: "people", label: "People" },
  { key: "dates", label: "Dates" },
  { key: "expectations", label: "Expectations set on the call" },
];

export function emptyHandoffSurvey(): HandoffSurvey {
  return {
    install: { description: "", areas: [] },
    why: { reasons: "", excitedAbout: "", focusFirst: "" },
    people: [],
    dates: { idealInstallDate: "", goLiveDate: "", productTimelines: {} },
    expectations: { processExplained: false, trainingExplained: false, onSiteExplained: false },
    uploads: [],
    updatedAt: null,
    updatedByUserId: null,
    hubspot: null,
  };
}

export type SoldProduct = { hubspotProductId: string; name: string };

/**
 * The products a go-live timeline is asked for: the quote's lines minus the
 * ones `buildQuote` derives (platform fee, install/training services, the
 * processing disclosure, pre-auth, licenses, bundles, network parts). Exactly
 * the filter that decides what comes back as a rep's pick, so "products sold"
 * means what the rep chose. One entry per product.
 */
export function soldProducts(lines: QuoteLine[] | null | undefined, quoteType: StoredQuoteType | null | undefined): SoldProduct[] {
  const type = quoteTypeOf(quoteType);
  const seen = new Map<string, SoldProduct>();
  for (const l of lines ?? []) {
    if (isDroppedOnReopen(l, type) || seen.has(l.hubspotProductId)) continue;
    seen.set(l.hubspotProductId, { hubspotProductId: l.hubspotProductId, name: l.name });
  }
  return [...seen.values()];
}

// ── Sanitising what the browser sends ────────────────────────────────────────

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function date(v: unknown): string {
  const s = str(v, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

function list(v: unknown, max: number): unknown[] {
  return Array.isArray(v) ? v.slice(0, max) : [];
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function isWebUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

export type SanitizeResult = { ok: true; survey: HandoffSurvey } | { ok: false; error: string };

/**
 * Coerces the browser's copy into a HandoffSurvey. Missing answers are fine
 * (partial saves); malformed links are refused so the rep sees why.
 *
 * Server-owned fields come from `stored`, never from `input`: the upload
 * list, the posted-note record and the audit stamps. A photo survives only if
 * its file id is one the upload action stored, so the browser can remove a
 * photo but never attach an arbitrary HubSpot file to the note.
 */
export function sanitizeHandoffSurvey(input: unknown, stored: HandoffSurvey | null | undefined): SanitizeResult {
  const base = stored ?? emptyHandoffSurvey();
  const uploaded = new Map(base.uploads.map(p => [p.fileId, p]));
  const raw = obj(input);
  const install = obj(raw.install);
  const why = obj(raw.why);
  const dates = obj(raw.dates);
  const exp = obj(raw.expectations);

  const areas: HandoffInstallArea[] = [];
  for (const [i, a] of list(install.areas, MAX_AREAS).entries()) {
    const area = obj(a);
    const mediaLinks: string[] = [];
    for (const l of list(area.mediaLinks, MAX_LINKS_PER_AREA)) {
      const link = str(l, URL_MAX);
      if (!link) continue;
      if (!isWebUrl(link)) return { ok: false, error: `"${link.slice(0, 80)}" isn't a web link. Paste the full address, starting with https://.` };
      mediaLinks.push(link);
    }
    const photos: HandoffPhoto[] = [];
    for (const p of list(area.photos, 100)) {
      const known = uploaded.get(str(obj(p).fileId, 64));
      if (known && !photos.some(x => x.fileId === known.fileId)) photos.push(known);
    }
    const hardwiresRun = area.hardwiresRun === "yes" || area.hardwiresRun === "no" ? area.hardwiresRun : null;
    areas.push({
      id: str(area.id, 64) || `area-${i + 1}`,
      name: str(area.name, SHORT_TEXT_MAX),
      hardwiresRun,
      wiringBy: hardwiresRun === "no" ? str(area.wiringBy, SHORT_TEXT_MAX) : "",
      wiringByDate: hardwiresRun === "no" ? date(area.wiringByDate) : "",
      photos,
      mediaLinks,
    });
  }

  const people: HandoffPerson[] = list(raw.people, MAX_PEOPLE).map((p, i) => {
    const person = obj(p);
    return {
      id: str(person.id, 64) || `person-${i + 1}`,
      name: str(person.name, SHORT_TEXT_MAX),
      role: str(person.role, SHORT_TEXT_MAX),
      phone: str(person.phone, 40),
      email: str(person.email, SHORT_TEXT_MAX),
      isContact: person.isContact === true,
      needsTraining: person.needsTraining === true,
    };
  });

  const productTimelines: Record<string, string> = {};
  for (const [id, value] of Object.entries(obj(dates.productTimelines)).slice(0, 100)) {
    const v = str(value, SHORT_TEXT_MAX);
    if (/^[\w-]{1,40}$/.test(id) && v) productTimelines[id] = v;
  }

  return {
    ok: true,
    survey: {
      install: { description: str(install.description, LONG_TEXT_MAX), areas },
      why: {
        reasons: str(why.reasons, LONG_TEXT_MAX),
        excitedAbout: str(why.excitedAbout, LONG_TEXT_MAX),
        focusFirst: str(why.focusFirst, LONG_TEXT_MAX),
      },
      people,
      dates: { idealInstallDate: date(dates.idealInstallDate), goLiveDate: date(dates.goLiveDate), productTimelines },
      expectations: {
        processExplained: exp.processExplained === true,
        trainingExplained: exp.trainingExplained === true,
        onSiteExplained: exp.onSiteExplained === true,
      },
      uploads: base.uploads,
      updatedAt: base.updatedAt,
      updatedByUserId: base.updatedByUserId,
      hubspot: base.hubspot,
    },
  };
}

// ── Completeness ─────────────────────────────────────────────────────────────

export type SectionCompleteness = { key: HandoffSectionKey; label: string; complete: boolean; missing: string[] };

const looksLikeEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

/** Which sections are incomplete, and what each is missing. Informational only. */
export function handoffCompleteness(survey: HandoffSurvey, products: SoldProduct[]): SectionCompleteness[] {
  const missing: Record<HandoffSectionKey, string[]> = { install: [], why: [], people: [], dates: [], expectations: [] };

  const { install, why, people, dates, expectations } = survey;
  if (!install.description) missing.install.push("A written description of the setup");
  if (install.areas.length === 0) missing.install.push("At least one install area");
  install.areas.forEach((a, i) => {
    const label = a.name || `Area ${i + 1}`;
    if (!a.name) missing.install.push(`${label}: a name`);
    if (a.photos.length === 0 && a.mediaLinks.length === 0) missing.install.push(`${label}: photos or video`);
    if (a.hardwiresRun === null) missing.install.push(`${label}: are hardwires already run?`);
    if (a.hardwiresRun === "no" && !a.wiringBy) missing.install.push(`${label}: who will run the hardwires`);
    if (a.hardwiresRun === "no" && !a.wiringByDate) missing.install.push(`${label}: the date they'll be run by`);
  });

  if (!why.reasons) missing.why.push("Key reasons for switching and the problems we solve");
  if (!why.excitedAbout) missing.why.push("What they're most excited about");
  if (!why.focusFirst) missing.why.push("Where they want to focus first");

  if (people.length === 0) missing.people.push("At least one person");
  else {
    if (!people.some(p => p.isContact)) missing.people.push("A contact person");
    if (!people.some(p => p.needsTraining)) missing.people.push("Who needs to be trained");
  }
  people.forEach((p, i) => {
    const label = p.name || `Person ${i + 1}`;
    if (!p.name) missing.people.push(`${label}: a name`);
    if (!p.phone) missing.people.push(`${label}: a phone number`);
    if (!looksLikeEmail(p.email)) missing.people.push(`${label}: ${p.email ? "a valid" : "an"} email`);
  });

  if (!dates.idealInstallDate) missing.dates.push("The ideal install day");
  if (!dates.goLiveDate) missing.dates.push("When they want to go live");
  for (const p of products) {
    if (!dates.productTimelines[p.hubspotProductId]) missing.dates.push(`Go-live timeline for ${p.name}`);
  }

  for (const e of HANDOFF_EXPECTATIONS) {
    if (!expectations[e.key]) missing.expectations.push(e.label);
  }

  return HANDOFF_SECTIONS.map(s => ({ ...s, complete: missing[s.key].length === 0, missing: missing[s.key] }));
}

// ── Photos ───────────────────────────────────────────────────────────────────

/** The image type from the file's own bytes (never the browser's claim), or null. */
export function imageTypeOf(bytes: Uint8Array): { contentType: string; ext: string } | null {
  const at = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
  if (at([0xff, 0xd8, 0xff])) return { contentType: "image/jpeg", ext: "jpg" };
  if (at([0x89, 0x50, 0x4e, 0x47])) return { contentType: "image/png", ext: "png" };
  if (at([0x47, 0x49, 0x46, 0x38])) return { contentType: "image/gif", ext: "gif" };
  if (at([0x52, 0x49, 0x46, 0x46]) && at([0x57, 0x45, 0x42, 0x50], 8)) return { contentType: "image/webp", ext: "webp" };
  return null;
}

/** A HubSpot file name with nothing path-like in it. */
export function handoffPhotoFileName(merchant: string, ext: string, now = new Date()): string {
  const slug = merchant.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "Business";
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `AIO-Handoff-${slug}-${stamp}.${ext}`;
}

// ── The HubSpot note ─────────────────────────────────────────────────────────

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const NOT_ANSWERED = "<em>Not answered</em>";

function text(s: string): string {
  return s ? escapeHtml(s).replace(/\r?\n/g, "<br>") : NOT_ANSWERED;
}

function day(ymd: string): string {
  if (!ymd) return NOT_ANSWERED;
  const [y, m, d] = ymd.split("-").map(Number);
  return escapeHtml(
    new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", {
      weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
    })
  );
}

const heading = (s: string) => `<p><strong>${escapeHtml(s)}</strong></p>`;
const ul = (items: string[]) => `<ul>${items.map(i => `<li>${i}</li>`).join("")}</ul>`;
const field = (label: string, value: string) => `<strong>${escapeHtml(label)}:</strong> ${value}`;

export type HandoffNoteContext = {
  merchantName: string;
  products: SoldProduct[];
  postedByName: string;
  postedAt: Date;
};

/**
 * The note's HTML. Every rep-typed value is escaped; links were checked to be
 * http(s) on save, and are escaped again as attributes here. Headings are bold
 * paragraphs and lists are plain `ul`, which HubSpot's note renderer keeps.
 */
export function handoffNoteHtml(survey: HandoffSurvey, ctx: HandoffNoteContext): string {
  const completeness = handoffCompleteness(survey, ctx.products);
  const incomplete = completeness.filter(s => !s.complete).map(s => s.label);
  const posted = ctx.postedAt.toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric", timeZone: "America/Los_Angeles",
  });

  const parts: string[] = [
    heading(`Sales handoff survey: ${ctx.merchantName || "this account"}`),
    `<p>Posted from EasyOB by ${escapeHtml(ctx.postedByName || "AIO staff")} on ${escapeHtml(posted)}. ` +
      (incomplete.length ? `<strong>Incomplete:</strong> ${escapeHtml(incomplete.join(", "))}.` : "All sections complete.") +
      `</p>`,
  ];

  const { install, why, people, dates, expectations } = survey;
  parts.push(heading("Installation setup"), `<p>${text(install.description)}</p>`);
  if (install.areas.length) {
    parts.push(ul(install.areas.map((a, i) => {
      const wiring = a.hardwiresRun === "yes"
        ? "Yes, already run"
        : a.hardwiresRun === "no"
          ? `No. To be run by ${text(a.wiringBy)} by ${day(a.wiringByDate)}`
          : NOT_ANSWERED;
      const lines = [`<strong>${escapeHtml(a.name || `Area ${i + 1}`)}</strong>`, field("Hardwires run", wiring)];
      if (a.photos.length) lines.push(field("Photos attached", escapeHtml(a.photos.map(p => p.name).join(", "))));
      if (a.mediaLinks.length) {
        lines.push(field("Video / photo links", a.mediaLinks
          .map(l => `<a href="${escapeHtml(l)}">${escapeHtml(l)}</a>`).join(", ")));
      }
      if (!a.photos.length && !a.mediaLinks.length) lines.push(field("Photos / video", NOT_ANSWERED));
      return lines.join("<br>");
    })));
  }

  parts.push(heading("Why they are switching"), ul([
    field("Key reasons and the problems we're solving", text(why.reasons)),
    field("Most excited about", text(why.excitedAbout)),
    field("Want to focus on first", text(why.focusFirst)),
  ]));

  parts.push(heading("People"));
  parts.push(people.length
    ? ul(people.map(p => {
      const tags = [p.isContact ? "Contact person" : "", p.needsTraining ? "Needs training" : ""].filter(Boolean);
      return [
        `<strong>${escapeHtml(p.name || "Unnamed")}</strong>${p.role ? ` (${escapeHtml(p.role)})` : ""}`,
        `${field("Phone", text(p.phone))} · ${field("Email", text(p.email))}`,
        tags.length ? escapeHtml(tags.join(" · ")) : "",
      ].filter(Boolean).join("<br>");
    }))
    : `<p>${NOT_ANSWERED}</p>`);

  const productItems = ctx.products.map(p => field(p.name, text(dates.productTimelines[p.hubspotProductId] ?? "")));
  parts.push(heading("Dates"), ul([
    field("Ideal install day", day(dates.idealInstallDate)),
    field("Go-live", day(dates.goLiveDate)),
    ...(productItems.length ? [`<strong>Go-live by product:</strong>${ul(productItems)}`] : []),
  ]));

  parts.push(heading("Expectations set on the call"), ul(HANDOFF_EXPECTATIONS.map(e =>
    `${expectations[e.key] ? "Confirmed" : "<strong>NOT confirmed</strong>"}: ${escapeHtml(e.label)}`
  )));

  return parts.join("");
}

/** The note's attachments: every photo still on an area, as HubSpot wants them. */
export function handoffAttachmentIds(survey: HandoffSurvey): string {
  return [...new Set(survey.install.areas.flatMap(a => a.photos.map(p => p.fileId)))].join(";");
}
