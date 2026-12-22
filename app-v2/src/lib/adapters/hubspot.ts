// Phase 3: HubSpot bidirectional sync via Private App Token
// Scopes required: crm.objects.deals.read/write, crm.objects.contacts.read/write

import { paymentProcessingArr } from "@/lib/billing/processingArr";
import { commissionRateToBps, quoteHardwareCommission } from "@/lib/commission";
import { PAYROLL_PRODUCT_ID, carriesWebsite, includesMarketing, isProcessingQuote, quoteTypeOf } from "@/lib/quoting";
import { locationAddress } from "@/types/merchant";
import type {
  BillingFrequency,
  BusinessInfo,
  CatalogProduct,
  DealStage,
  HubspotSubscriptionSnapshot,
  MerchantApplication,
  QuoteLine,
} from "@/types/merchant";

const BASE = "https://api.hubapi.com";

// BEHIND AN ENV FLAG, DEFAULT OFF — same posture as `COMMISSION_WRITEBACK_ENABLED`
// (src/lib/billing/commissionWriteback.ts) and `AIO_DASHBOARD_ENABLED`: must be
// exactly the string "true", not any other truthy value, so a stray "false" or
// "0" can't switch it on. See buildDealProperties' hardware-commission block
// for why it's gated.
export function hardwareCommissionWritebackEnabled(): boolean {
  return process.env.HARDWARE_COMMISSION_WRITEBACK_ENABLED === "true";
}

// `foodbuy_page_opened` (deal single-checkbox) is created by hand in the portal
// by the product owner. v3 PATCH 400s the WHOLE request on one unknown property,
// so until it exists the write is BEHIND AN ENV FLAG, DEFAULT OFF; exactly "true"
// turns it on. `foodbuy_agreement_signed_date` already exists (verified live
// 2026-12-03) and is only written once the agreement is sent, so it is not gated.
export function foodbuyPageOpenedEnabled(): boolean {
  return process.env.HUBSPOT_FOODBUY_PAGE_OPENED_ENABLED === "true";
}

// AIO's real sales pipeline. Its *id* is the literal string "default" but its
// *label* is "Sales " and it carries 17 custom, mostly-numeric stage ids
// (verified live against portal 244508708, 2026-09-21 — do not re-probe). The
// portal's only other deal pipeline is "Onboarding" (2329370331), which EasyOB
// never writes to. Sent explicitly on every write so the stage ids below are
// unambiguously scoped rather than relying on HubSpot's default.
export const HUBSPOT_DEAL_PIPELINE_ID = "default";

export type SalesPipelineStage = {
  id: string;
  label: string;
  closed: boolean; // the deal has left the working pipeline, won or lost
  won: boolean;     // the one closed outcome that counts as revenue
};

// The Sales pipeline's 17 stages, in display (and pipeline) order — the
// index a stage sits at IS its rank, which is what dealStageRank returns.
// Two ids a previous version of this file wrote to are deliberately absent:
// `3262845631` ("Sales Accepted", STAGE_MAP's old target for
// prospect_created/lead_link_sent) and `appointmentscheduled` ("Appointment
// Scheduled") no longer exist on the live pipeline at all — a search for
// either returns 0 deals. Nothing in this module should reference them again.
export const SALES_PIPELINE_STAGES: readonly SalesPipelineStage[] = [
  { id: "2717103849", label: "Discovery Meeting", closed: false, won: false },
  { id: "stage_0", label: "Demo Meeting", closed: false, won: false },
  { id: "3634617027", label: "Quote Sent", closed: false, won: false },
  { id: "3891166952", label: "Signing Delayed", closed: false, won: false },
  { id: "3814929108", label: "Signed Awaiting Features", closed: false, won: false },
  { id: "2767738593", label: "Signed/Awaiting Payment Info", closed: false, won: false },
  { id: "closedwon", label: "Closed Won", closed: true, won: true },
  { id: "2992070353", label: "Onboarding", closed: false, won: false },
  { id: "3888148172", label: "Onboarding Delayed", closed: false, won: false },
  { id: "2986384064", label: "Configuration", closed: false, won: false },
  { id: "2986384063", label: "Deployment/Training", closed: false, won: false },
  { id: "3888148173", label: "Deployment/Training Delayed", closed: false, won: false },
  { id: "3888148174", label: "Non-Start", closed: true, won: false },
  { id: "3452539597", label: "Deal Active", closed: false, won: false },
  { id: "3060460231", label: "Cancelled Before Live", closed: true, won: false },
  { id: "3069369052", label: "Churned", closed: true, won: false },
  { id: "closedlost", label: "Closed Lost", closed: true, won: false },
];

/**
 * Pure: how far along the Sales pipeline a stage id sits — its index in
 * SALES_PIPELINE_STAGES. -1 for null or any id this build doesn't recognize
 * (a brand-new stage, or one of the two dead ids above lingering on an old
 * deal). Treating unknown as "behind everything" is deliberate, not a bug:
 * it's the same convention `shouldAdvance` (adyenWebhook.ts) already uses for
 * STAGE_RANK, and it means an unrecognized CURRENT stage never blocks a
 * forward write — only a recognized one that's genuinely further along does.
 */
export function dealStageRank(stageId: string | null): number {
  if (!stageId) return -1;
  return SALES_PIPELINE_STAGES.findIndex(s => s.id === stageId);
}

/**
 * Pure: is this deal stage at or past Closed Won?
 *
 * NOT the same question as `closed`, and that is the whole point. AIO's Sales
 * pipeline puts Onboarding, Configuration, Deployment/Training and Deal
 * Active AFTER Closed Won, and every one of those carries `closed: false` —
 * so the existing "is it closed" gate waves through a deal that has already
 * been won, implemented and gone live. Starting a quote there means quoting
 * a merchant AIO is already billing.
 *
 * An id this build doesn't recognize ranks -1 and therefore passes, which is
 * `dealStageRank`'s standing convention: a brand-new stage must not lock reps
 * out of quoting until someone redeploys.
 */
export function isAtOrPastClosedWon(stageId: string | null): boolean {
  const rank = dealStageRank(stageId);
  return rank >= 0 && rank >= dealStageRank("closedwon");
}

/** Pure: the label and closed/won flags for a stage id, or nulls/false for one this build doesn't recognize. */
export function classifyDealStage(stageId: string | null): { label: string | null; closed: boolean; won: boolean } {
  const stage = stageId ? SALES_PIPELINE_STAGES.find(s => s.id === stageId) : undefined;
  return stage ? { label: stage.label, closed: stage.closed, won: stage.won } : { label: null, closed: false, won: false };
}

// EasyOB writes a HubSpot stage only at moments it genuinely OBSERVES; every
// other DealStage is left alone. This used to be `satisfies Record<DealStage,
// string>` — one HubSpot target per EasyOB stage, no exceptions — which meant
// five purely-internal stages (prospect_created, lead_analysis_pending,
// analysis, pricing, proposal_ready — none of them anything a merchant or
// HubSpot ever sees) had to be jammed onto "Discovery Meeting" anyway. That's
// exactly the kind of unconditional write that could drag a deal a rep had
// since moved forward back down again — the failure mode the forward-only
// PATCH guard below now exists to prevent. `satisfies
// Partial<Record<DealStage, string>>` still makes a renamed/removed DealStage
// a compile error; it just no longer demands every stage name a target.
//
// `stage_0` (Demo Meeting) is deliberately absent even though it's a real,
// current stage: EasyOB never observes a demo, so nothing here (or anywhere
// else) writes it — it stays listed in SALES_PIPELINE_STAGES only so
// `dealStageRank` can rank a deal a rep parked there by hand (and so
// `shouldMoveToQuoteSentAtSend` below can recognise it).
//
// HubSpot's "Quote Sent" stage. Written at two moments, neither through
// STAGE_MAP: (1) when the rep's lead link goes out with a quote on it, but
// ONLY from Discovery Meeting or Demo Meeting (`moveDealToQuoteSentAtSend`,
// product owner 2026-10-30), and (2) when the quote is published
// (publishBillingQuote.ts), forward-only. It stays out of STAGE_MAP because
// a STAGE_MAP write goes through the looser forward-only guard, which would
// also move a deal sitting at an unknown or blank stage — the send-time rule
// is deliberately narrower than that.
export const QUOTE_SENT_DEAL_STAGE = "3634617027";

export const STAGE_MAP = {
  lead_link_sent: "2717103849",     // Discovery Meeting
  quote_sent: "2717103849",         // Discovery Meeting
  proposal_sent: "2717103849",      // Discovery Meeting
  quote_accepted: "2767738593",     // Signed/Awaiting Payment Info
  merchant_link_sent: "2767738593", // Signed/Awaiting Payment Info
  merchant_filling: "2767738593",   // Signed/Awaiting Payment Info
  adyen_kyc_pending: "2767738593",  // Signed/Awaiting Payment Info
  // Finishing KYC is the merchant's side of the work, not Adyen's verdict on
  // it — a deal isn't won until Adyen actually approves. Only adyen_approved
  // reaches closedwon, so EasyOB never inflates the forecast.
  adyen_kyc_complete: "2767738593", // Signed/Awaiting Payment Info
  adyen_approved: "closedwon",
  closed_lost: "closedlost",
} satisfies Partial<Record<DealStage, string>>;

// Two private apps, two tokens. The general CRM app covers companies — the
// tenant linkage lookups below, and the one company write,
// `updateCompanyMerchantDetails`; the billing app covers deals,
// products, quotes, line items, subscriptions and invoices. The general app
// has no deals scope, so deal sync goes through the billing app's token too —
// pick the right one per call rather than defaulting to either.
function tokenHeaders(token: string | undefined, varName: string) {
  if (!token) throw new Error(`${varName} is not set`);
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function headers() {
  return tokenHeaders(process.env.HUBSPOT_PRIVATE_APP_TOKEN, "HUBSPOT_PRIVATE_APP_TOKEN");
}

function billingHeaders() {
  return tokenHeaders(process.env.HUBSPOT_BILLING_PRIVATE_APP_TOKEN, "HUBSPOT_BILLING_PRIVATE_APP_TOKEN");
}

// NOT every property this adapter reads or writes on a DEAL — just these four,
// confirmed to exist on the portal's DEAL object. `payment_processing_arr`
// (written conditionally, below) and the hardware-commission pair
// `rep_commission`/`rsm_commission` (also conditional — see their own comment)
// are deliberately left off this list: each is independently verified live and
// documented at its own write site, so this stays the original, narrower list
// the "five phantom properties" bug below was fixed against. The five the
// payload used to also carry (`current_processor`,
// `current_monthly_fees`, `projected_annual_savings`, `proposed_effective_rate`,
// `mcc_code`) were never created there, and HubSpot v3 rejects the ENTIRE
// request with 400 PROPERTY_DOESNT_EXIST when any name is unknown, so every
// deal write failed from the day this shipped. Dropped rather than created in
// the portal: the commercial detail a merchant actually signs is the quote's
// line items, and the quoted side of Phase G's comparison is frozen on the
// application itself (quoteConfig / analysis / targetMargin / quoteLines).
// Anything added here MUST exist on DEAL first — verify with
// GET /crm/v3/properties/deals before adding a name.
//
// NOT all four are sent on every write. `dealname`/`amount` are gated in
// buildDealProperties on `app.dealLink?.origin` — only a deal EasyOB created
// itself gets them; an adopted (or origin-unknown/null) deal gets neither.
// `pipeline`/`dealstage` are separately gated on whether the current stage
// maps to something (see STAGE_MAP's own comment) and, on an existing deal,
// on the forward-only guard (guardDealStageProps).
export const DEAL_PROPERTIES = ["dealname", "pipeline", "dealstage", "amount"] as const;

// HUBSPOT_DEFINED deal → company, unlabeled (5 is
// the "Primary" labelled variant of the same pair). HubSpot marks a deal's
// first company association primary on its own, so the unlabeled id is enough
// to put the deal on the Company record where reps work it.
// deal → contact is typeId 3, but no contact id exists on MerchantApplication
// yet — that association belongs with Phase E's ensureQuoteContact.
export const DEAL_TO_COMPANY_ASSOCIATION_TYPE_ID = 341;

export type HubspotAssociation = {
  to: { id: string };
  types: Array<{ associationCategory: "HUBSPOT_DEFINED"; associationTypeId: number }>;
};

// The three places a monthly card volume can live, in order of authority: what
// the merchant typed on the onboarding form, what their statement said, then the
// figure the rep quoted from. The third matters because the deal is now pushed
// on acceptance — a no-statement quote reaches HubSpot with only quoteConfig
// filled in, and reading the first two alone put those deals in the pipeline at
// $0. Marketing-only quotes have no volume at all and still amount to 0.
function annualVolume(app: MerchantApplication): number {
  const monthly =
    parseFloat(app.processing?.monthlyVolume || "0") ||
    app.analysis?.totalVolume ||
    app.quoteConfig?.monthlyVolume ||
    0;
  return monthly * 12;
}

/**
 * Pure: the property bag for a deal write. `pipeline`/`dealstage` are omitted
 * (rather than defaulted to the pipeline's first stage) when the row carries a
 * stage this build doesn't know — leaving a deal where it is beats shoving it
 * backwards through AIO's pipeline.
 *
 * `dealname`/`amount` are gated on whether EasyOB actually owns them — this
 * is the fix for two live bugs deal ADOPTION introduced (a rep can now attach
 * an application to a deal they already owned in HubSpot, rather than EasyOB
 * always minting its own):
 *
 *   - `amount` here is 12x monthly card volume — EasyOB's own annualized
 *     processing estimate, not a deal value a rep set. On an adopted deal
 *     the rep already has their OWN forecast in `amount`; writing this number
 *     over it silently overwrites a rep's work in a production CRM.
 *   - `dealname` is worse: a HubSpot portal workflow renames deals to
 *     `{company} / Deal-{n}` on its own schedule (real deals are named
 *     exactly that, e.g. "Rocharin Thai Bistro / Deal - 1" — see CLAUDE.md).
 *     Writing `dealname` here would fight that automation on every sync.
 *
 * Ownership is `!app.hubspotDealId || app.dealLink?.origin === "created"` —
 * NOT simply `dealLink?.origin === "created"` — because a deal with no id
 * yet doesn't exist to have a rep-owned name/forecast to clobber: this is a
 * genuine CREATE (every legacy creator — `createDeal`, via `resolveDealForCompany`
 * or `linkTenantCompanyAction`'s repair path — still creates its own deal this
 * way, none of them pre-stamp `dealLink`), and it needs a name
 * to be created with. Only a PATCH — `app.hubspotDealId` already set — onto
 * a deal that ISN'T known to be EasyOB's own gets these two omitted. A null
 * `dealLink` on an existing deal id — every row written before adoption
 * existed — is read as "adopted": the conservative default, since we
 * genuinely don't know whether EasyOB created that deal, and omitting is the
 * only safe assumption for a field we might not own.
 */
export function buildDealProperties(app: MerchantApplication): Record<string, string> {
  const props: Record<string, string> = {};
  if (!app.hubspotDealId || app.dealLink?.origin === "created") {
    props.dealname = app.business?.dba || app.business?.legalName || app.analysis?.merchantName || "New Deal";
    props.amount = String(Math.round(annualVolume(app)));
  }
  const dealstage = (STAGE_MAP as Record<string, string | undefined>)[app.stage];
  if (dealstage) {
    props.pipeline = HUBSPOT_DEAL_PIPELINE_ID;
    props.dealstage = dealstage;
  }
  // Only once the quote is published in HubSpot (product owner, 2026-10-30 —
  // was acceptance; every HubSpot write now lands when the quote is
  // generated). This feeds `total_arr`, so total_arr now includes published
  // quotes that never close. Null for a marketing-only quote and for one with
  // no volume behind it — see lib/billing/processingArr.ts — and omitted
  // rather than zeroed, because a 0 here reads as a measured zero.
  if (app.hubspotIds?.publishedAt) {
    const arr = paymentProcessingArr(app);
    if (arr !== null) props.payment_processing_arr = String(arr);
  }
  // "Modules Used" — EasyOB overwrites it on every deal sync (product owner,
  // 2026-10-29), so boxes a rep ticked by hand that the quote doesn't back are
  // cleared. Written only once the quote has a plan: before that there is
  // nothing to say, and an empty value would wipe the rep's ticks for nothing.
  // Partial Ordering counts as POS/Payments — it has no POS but takes payments.
  // All-in-One is marketing + the QSR kit, though `includesMarketing` (which
  // is about the menu boards marketing brings) says no to it.
  if (app.quoteType) {
    const quoteType = quoteTypeOf(app.quoteType);
    const modules: string[] = [];
    if (quoteType === "all_in_one" || includesMarketing(quoteType, app.quoteLines)) modules.push("Marketing");
    if (carriesWebsite(app.quoteLines)) modules.push("Website");
    if (isProcessingQuote(quoteType)) modules.push("POS/Payments");
    if (app.quoteLines?.some(l => l.hubspotProductId === PAYROLL_PRODUCT_ID)) modules.push("Payroll");
    props.modules_used = modules.join(";");
  }
  // Hardware commission — "Calculate both RSM & AE commission and map back to
  // the rep_commission & rsm_commission fields on the [Deal] object
  // respectively" (product owner, verbatim, 2026-10-13). Verified live against
  // portal 244508708: both are DEAL properties, type number, writable — and
  // distinct from the identically-named PRODUCT properties, which store a
  // PERCENTAGE (read into CatalogProduct as repCommissionBps/rsmCommissionBps).
  // These two are dollar amounts.
  //
  // BEHIND `HARDWARE_COMMISSION_WRITEBACK_ENABLED`, DEFAULT OFF (see
  // hardwareCommissionWritebackEnabled above) — these properties land on
  // AIO's real CRM on every deal sync, and the product owner wants to inspect
  // the first computed figures before they start writing, rather than leaving
  // the window between "Elizabeth fills the product cost columns" and
  // "numbers appear on live deals" at zero. When the flag is off neither
  // property is written at all — not zeroed, omitted exactly as happens today
  // when no commission data is on file.
  //
  // Deliberately NOT gated on app.quoteAcceptedAt, unlike payment_processing_arr
  // above — that gate exists because payment_processing_arr feeds HubSpot's
  // calculated total_arr, which the sales org reads as booked revenue, so a
  // pre-acceptance figure there would be a forecast masquerading as a booking.
  // These two feed nothing downstream; they're a standalone payout figure a
  // rep or RSM wants to see while the deal is still open, so every sync writes
  // the current figure.
  //
  // Same "omit rather than zero" rule as everywhere else in this file, but
  // applied per property rather than as one combined gate: `rep` and `rsm` are
  // independently nullable per line (a line can have a cost and a rep rate but
  // no rsm rate, or vice versa — see lineHardwareCommission in commission.ts),
  // so `quoteHardwareCommission`'s summed `rep`/`rsm` are 0 whenever NO line
  // contributed to that side, and a 0 there would read as "this deal earns no
  // commission" when the truth today (0 of 39 active HubSpot products carry a
  // rep_commission/rsm_commission rate) is "nobody has loaded the cost/rate
  // data yet". So each property is written only when at least one line in
  // `perLine` actually produced a non-null figure for that side. Rounded to
  // CENTS, not the dollar — unlike `amount` and `payment_processing_arr`
  // above, which are large derived aggregates where a dollar is noise, these
  // two are a payout: a figure a salesperson reconciles against what they are
  // actually paid, and $134.82 silently becoming $135 is a real discrepancy in
  // someone's compensation. Nothing requires dollar rounding either — the
  // HubSpot property is type `number` and carries decimals happily (the
  // portal's own `AIO Pre Auth` product is priced $0.50), and the portal's
  // existing `signing_commission`/`activation_commission` properties (5% of
  // `total_arr`) carry cents for the same reason. commission.ts itself stays
  // unrounded, since rounding here is a HubSpot-write concern, not a math one.
  // Negative totals are written as-is — never floored at zero. What CAN go
  // negative narrowed on 2026-10-14: hardware AIO comps by policy (in-plan,
  // in-package, comped Install/Training) now earns nothing rather than a
  // negative, and it is a discount the REP chose that eats into their own
  // figure. See `isPolicyComped` in commission.ts.
  if (hardwareCommissionWritebackEnabled() && app.quoteLines) {
    const commission = quoteHardwareCommission(app.quoteLines);
    if (commission.perLine.some(line => line.rep !== null)) {
      props.rep_commission = String(Math.round(commission.rep * 100) / 100);
    }
    if (commission.perLine.some(line => line.rsm !== null)) {
      props.rsm_commission = String(Math.round(commission.rsm * 100) / 100);
    }
  }
  // Foodbuy (2026-12-03). Signing date as ISO (HubSpot datetime accepts ISO or
  // ms epoch); omitted until the agreement has actually been sent.
  const foodbuySigned = app.foodbuyIds?.signedAt || app.foodbuyIds?.sentAt;
  if (foodbuySigned) props.foodbuy_agreement_signed_date = foodbuySigned;
  if (app.foodbuyIds?.openedAt && foodbuyPageOpenedEnabled()) props.foodbuy_page_opened = "true";
  // No warn on the unmapped branch: STAGE_MAP is now a deliberately PARTIAL
  // milestone map (see its own comment), so an app.stage with no HubSpot
  // target is the normal, designed case for five real stages — not an
  // anomaly worth logging on every single write that hits one of them.
  return props;
}

/**
 * The HubSpot Company this account belongs to, or null if a rep/admin hasn't
 * linked one yet. The gate on every HubSpot write that creates something: the
 * v3 properties PATCH `syncDealFromApplication` uses on an existing deal cannot
 * touch associations at all, so this code path never tries. A v4 associations PUT
 * CAN attach a company to an already-created deal (verified live against the
 * portal 2026-09-21 — see `associateDealToCompany`), so an orphaned deal is
 * repairable, not stuck forever. That doesn't relax this gate, though: a deal
 * minted before the link exists is invisible on the Company record from the
 * instant it's created, and nothing here would prompt anyone to notice and
 * repair it. So blocking and waiting for the link stays the only way IN —
 * repair is a deliberate act (`linkTenantCompanyAction`), never a substitute
 * for creating it right the first time.
 */
export function tenantCompanyId(app: Pick<MerchantApplication, "tenantLink">): string | null {
  return clean(app.tenantLink?.hubspotCompanyId);
}

/**
 * Pure: v3 inline associations for a deal CREATE. Not wired to a live call
 * site any more — `createDeal` builds its own association array inline, and
 * `syncDealFromApplication` never creates — but kept as an independently
 * testable primitive: total (empty array for no tenant link) rather than
 * throwing, so a future creator can compose it freely.
 */
export function buildDealAssociations(app: MerchantApplication): HubspotAssociation[] {
  const companyId = tenantCompanyId(app);
  if (!companyId) return [];
  return [{
    to: { id: companyId },
    types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: DEAL_TO_COMPANY_ASSOCIATION_TYPE_ID }],
  }];
}

// Both call sites are fire-and-log (`src/lib/actions/customer.ts`), so the
// thrown message is the only record of what went wrong — name the stage, the
// properties and the associations that were actually sent.
function describeDealWrite(
  app: MerchantApplication,
  props: Record<string, string>,
  associations: HubspotAssociation[]
): string {
  const parts = [`properties ${Object.keys(props).join(", ")}`];
  parts.push(props.dealstage
    ? `stage '${app.stage}' → dealstage ${props.dealstage} in pipeline ${props.pipeline}`
    : `stage '${app.stage}' unmapped, dealstage/pipeline omitted`);
  parts.push(associations.length
    ? `associations ${associations.map(a => `company ${a.to.id} type ${a.types.map(t => t.associationTypeId).join("/")}`).join("; ")}`
    : "no associations (no tenantLink.hubspotCompanyId)");
  return parts.join("; ");
}

// Reads only `dealstage` — the one property every rank comparison below
// needs, and nothing else, so a caller that's only guarding a write doesn't
// have to pull the rest of DEAL_PROPERTIES along with it.
async function getDealStage(dealId: string): Promise<string | null> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/${dealId}?properties=dealstage`, {
    headers: billingHeaders(),
  });
  if (!res.ok) throw hubspotErr(`HubSpot deal ${dealId} stage read failed`, res.status, await res.text());
  const data = await res.json() as { properties?: { dealstage?: string | null } };
  return data.properties?.dealstage ?? null;
}

/**
 * Pure: the forward-only decision itself, split out from the network read so
 * it's testable without stubbing fetch. Drops `dealstage`/`pipeline` from a
 * deal-write payload when writing them would move the deal BACKWARDS from
 * where it currently sits — the same rule the field comment on `syncDealFromApplication`'s
 * PATCH branch below explains. Equal ranks are left alone (re-affirming the
 * stage a deal is already at is harmless), only a strictly lower rank drops
 * the fields.
 */
export function guardDealStageProps(
  currentStageId: string | null,
  props: Record<string, string>
): Record<string, string> {
  if (!props.dealstage) return props; // buildDealProperties already omitted it — nothing to guard
  if (dealStageRank(props.dealstage) >= dealStageRank(currentStageId)) return props;
  const rest: Record<string, string> = { ...props };
  delete rest.dealstage;
  delete rest.pipeline;
  return rest;
}

/**
 * Pure: the fallback write when the deal's current stage could not be read AT
 * ALL (network error, HubSpot 5xx, deal deleted) — as opposed to a successful
 * read that simply comes back with no dealstage (a deal that genuinely has
 * none, which `guardDealStageProps` already handles via rank -1). A failed
 * READ carries no information, so unlike an unrecognized/absent CURRENT stage
 * — which `guardDealStageProps` treats as "behind everything", letting a real
 * target write through — the only safe move here is to never touch the
 * stage, letting the rest of the write (name, amount) proceed regardless.
 */
export function omitStageOnUnreadableDeal(props: Record<string, string>): Record<string, string> {
  if (!props.dealstage) return props;
  const rest: Record<string, string> = { ...props };
  delete rest.dealstage;
  delete rest.pipeline;
  return rest;
}

/**
 * Pure: should sending the lead link (with a quote on it) move this deal to
 * "Quote Sent"? Product owner, 2026-10-30: "When quote gets sent, move deal
 * stage to 'Quote Sent' (if deal is in sales meeting 1 or 2)" — sales meeting
 * 1 and 2 being Discovery Meeting and Demo Meeting.
 *
 * Deliberately STRICTER than `guardDealStageProps`: that guard lets an
 * unknown or blank current stage move (rank -1, "behind everything"), and
 * this one does not. Only those two exact stages move; anything else — null,
 * an id this build doesn't recognise, Quote Sent itself, or any later stage —
 * is left where the rep put it.
 */
export function shouldMoveToQuoteSentAtSend(currentStageId: string | null): boolean {
  return currentStageId === "2717103849" || currentStageId === "stage_0";
}

/**
 * Move a deal to "Quote Sent" at lead-link send time, if and only if
 * `shouldMoveToQuoteSentAtSend` says so for its LIVE stage. Returns whether it
 * wrote. Throws on a failed read (nothing is written — a read that failed says
 * nothing about where the deal is) or a failed PATCH; every caller is
 * fire-and-log.
 */
export async function moveDealToQuoteSentAtSend(dealId: string): Promise<boolean> {
  const currentStageId = await getDealStage(dealId);
  if (!shouldMoveToQuoteSentAtSend(currentStageId)) return false;
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/${dealId}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: { pipeline: HUBSPOT_DEAL_PIPELINE_ID, dealstage: QUOTE_SENT_DEAL_STAGE } }),
  });
  if (!res.ok) {
    throw hubspotErr(`HubSpot deal ${dealId} move to Quote Sent failed`, res.status, await res.text());
  }
  return true;
}

/**
 * Sets the deal's HubSpot owner (`hubspot_owner_id`) — the admin "change rep"
 * action's mirror. `ownerId` must come from `findOwnerByEmail`. Throws on a
 * failed PATCH; the caller keeps the local reassignment and reports it.
 */
export async function setDealOwner(dealId: string, ownerId: string): Promise<void> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/${dealId}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: { hubspot_owner_id: ownerId } }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot deal ${dealId} owner update failed`, res.status, await res.text());
}

async function dropBackwardStage(dealId: string, props: Record<string, string>): Promise<Record<string, string>> {
  if (!props.dealstage) return props;
  let currentStageId: string | null;
  try {
    currentStageId = await getDealStage(dealId);
  } catch (err) {
    // getDealStage throws on a failed read, and syncDealFromApplication's PATCH
    // branch is a hard error (not fire-and-log) in sendQuoteAction — so a
    // transient HubSpot read failure must not break a retry that would
    // otherwise have succeeded. Degrade instead: never move a deal we
    // couldn't inspect, and let name/amount still go through.
    console.warn(`dropBackwardStage: could not read deal ${dealId}'s current stage — omitting dealstage/pipeline from this write`, err);
    return omitStageOnUnreadableDeal(props);
  }
  return guardDealStageProps(currentStageId, props);
}

/**
 * PATCH-only. Deal *creation* is no longer this function's job: under the
 * mandatory-deal model a deal is adopted or minted through `resolveDealForCompany`
 * at prospect time (`createDeal`, `hubspotDeal.ts`), so every application this
 * function is ever called on already carries a `hubspotDealId` — the sole
 * remaining exception is a legacy row from before deal adoption existed, whose
 * recovery is `adoptDealAction` (attaches an EXISTING deal, never creates one)
 * or, if no deal exists on the company at all, `linkTenantCompanyAction`'s
 * repair path (which goes through `createDeal` directly) — never this
 * function creating one on the fly. Throws rather than creating, so a stale
 * call site can't quietly mint an orphaned duplicate deal.
 */
export async function syncDealFromApplication(
  app: MerchantApplication,
  opts?: { dealstage?: string },
): Promise<string> {
  if (!app.hubspotDealId) {
    throw new Error(
      "Refusing to sync a HubSpot deal: this application has no hubspotDealId. " +
      "A deal is adopted or created at prospect time (or via adoptDealAction for a legacy row) — " +
      "this function only ever PATCHes an existing one, it never mints a new one."
    );
  }

  const props = buildDealProperties(app);
  // An explicit stage (the publish-time "Quote Sent") replaces the mapped one,
  // still subject to the forward-only guard below.
  if (opts?.dealstage) {
    props.pipeline = HUBSPOT_DEAL_PIPELINE_ID;
    props.dealstage = opts.dealstage;
  }

  // Update existing deal. v3 PATCH takes properties only — associations are
  // set on create, or after the fact via the v4 PUT (verified live
  // 2026-09-21; see `associateDealToCompany`) — never here.
  //
  // Forward-only: read the deal's LIVE stage first and drop dealstage/
  // pipeline from the payload if the mapped target would move it backwards.
  // Nothing ever read a deal back before this, so dealstage was written
  // unconditionally — a rep who has since dragged the deal forward in
  // HubSpot (say, to "Onboarding") would get yanked back to whatever
  // milestone EasyOB last observed. This can only ever DROP those two
  // properties from the payload; it never rewrites them to something else,
  // and name/amount still get updated regardless.
  const guardedProps = await dropBackwardStage(app.hubspotDealId, props);
  const res = await fetch(`${BASE}/crm/v3/objects/deals/${app.hubspotDealId}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: guardedProps }),
  });
  if (!res.ok) {
    throw hubspotErr(
      `HubSpot deal ${app.hubspotDealId} update failed (${describeDealWrite(app, guardedProps, [])})`,
      res.status, await res.text()
    );
  }
  return app.hubspotDealId;
}

// ── Deal reads, and adoption of an EXISTING deal ────────────────────────────
// Nothing above this point ever read a deal back except getDealStage's single
// `dealstage` property (for the forward-only guard). `payment_processing_arr`
// is write-only from here: it's written once, at acceptance, by
// `buildDealProperties`/`syncDealFromApplication` above, and nothing reads it
// back — the historical-ARR repair machinery that once did (a one-time
// backfill script and a nightly resync block) was removed 2026-10-13 as dead
// weight (the product owner: there's no need to fix old test-data rows). This
// is the wider read side: what a rep sees while picking a deal to attach an
// application to, instead of EasyOB always minting a new one. All on billingHeaders() — the
// general app has no deals scope at all.
//
// `associations.company` deals/search filter and the `?associations=companies`
// GET are both verified live against portal 244508708 (2026-09-21). The
// company-side association read (`GET /crm/v4/objects/companies/{id}/associations/deals`)
// 403s on the billing token — it has zero company-read scope — so every read
// here goes deal-first, never company-first. See the adjacent probe notes on
// `listDealsForCompany` below for what that costs.

export type HubspotDeal = {
  id: string;
  name: string;
  pipelineId: string | null;
  stageId: string | null;
  stageLabel: string | null;
  amount: number | null;
  createdAt: string | null;
  closed: boolean;
  won: boolean;
  companyIds: string[];
};

// Superset of DEAL_PROPERTIES for reads only: `createdate` is never written
// (buildDealProperties doesn't set it) but is confirmed to exist and be
// correctly typed (verified live 2026-09-21) and is needed to compare a
// candidate deal's age against other signals a caller may hold.
const DEAL_READ_PROPERTIES = ["dealname", "pipeline", "dealstage", "amount", "createdate"] as const;

/**
 * Pure: collapses HubSpot's labeled + unlabeled association rows for the same
 * company (`deal_to_company` / `deal_to_company_unlabeled` — verified live,
 * both point at the one company a deal is actually on) down to one id each.
 */
export function dedupeCompanyIds(results: Array<{ id: string | number }> | undefined): string[] {
  return Array.from(new Set((results ?? []).map(r => String(r.id))));
}

/** Pure: one deal row → HubspotDeal. `closed`/`won`/`stageLabel` are derived from
 * classifyDealStage rather than read off `hs_is_closed`/`hs_is_closed_won` — this
 * adapter is deliberately conservative about which DEAL properties it names (see
 * DEAL_PROPERTIES' own comment), and the local pipeline table already carries
 * that information for every stage id this build recognizes.
 */
function toHubspotDeal(
  row: { id: string; properties: Record<string, string | null> },
  companyIds: string[]
): HubspotDeal {
  const p = row.properties;
  const stageId = clean(p.dealstage);
  const { label, closed, won } = classifyDealStage(stageId);
  return {
    id: row.id,
    name: clean(p.dealname) || "(unnamed deal)",
    pipelineId: clean(p.pipeline),
    stageId,
    stageLabel: label,
    amount: num(p.amount),
    createdAt: clean(p.createdate),
    closed,
    won,
    companyIds,
  };
}

/**
 * Every deal HubSpot has associated to this company. Index-backed (deals/search),
 * so it lags a freshly created deal by seconds to minutes — a rep who just made
 * one in HubSpot may not see it here yet. `getDealById`/the paste-a-link escape
 * hatch below are the answer for that; both read the object directly and carry
 * no lag. Surface that honestly in a picker UI ("just created it? paste the
 * link") rather than presenting an incomplete list as complete.
 */
export async function listDealsForCompany(companyId: string): Promise<HubspotDeal[]> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/search`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({
      filterGroups: [{ filters: [{ propertyName: "associations.company", operator: "EQ", value: companyId }] }],
      properties: DEAL_READ_PROPERTIES,
      limit: 100,
    }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot deal search for company ${companyId} failed`, res.status, await res.text());
  const data = await res.json() as { results?: Array<{ id: string; properties: Record<string, string | null> }> };
  // The filter guarantees every hit is on this company — no per-deal
  // association read needed to fill in companyIds.
  return (data.results ?? []).map(row => toHubspotDeal(row, [companyId]));
}

/**
 * Free-text search over deal names, SCOPED to one company.
 *
 * `companyId` is required, and that is the whole point of this signature. It
 * used to be a portal-wide search, sitting directly under a list of the
 * company's own deals in the same picker — so typing a name there offered
 * deals belonging to other restaurants entirely, and adopting one would hang
 * this merchant's quote off a stranger's deal. The `associations.company`
 * filter is ANDed with the text query, so a hit is always on this company and
 * `companyIds` can be filled in without a second read (same reasoning as
 * `listDealsForCompany`).
 *
 * This is NOT the escape hatch for a deal HubSpot's index hasn't caught up
 * with — it is the same deals/search index `listDealsForCompany` uses and lags
 * identically. `getDealById` (paste a link or id) is that escape hatch: a
 * direct GET, never stale. Same `q.length < 2 → []` guard as
 * `searchTenantCompanies`.
 */
export async function searchDealsByName(query: string, companyId: string, limit = 10): Promise<HubspotDeal[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  if (!companyId.trim()) return [];
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/search`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({
      query: q,
      filterGroups: [{ filters: [{ propertyName: "associations.company", operator: "EQ", value: companyId }] }],
      limit,
      properties: DEAL_READ_PROPERTIES,
    }),
  });
  if (!res.ok) throw hubspotErr("HubSpot deal search failed", res.status, await res.text());
  const data = await res.json() as { results?: Array<{ id: string; properties: Record<string, string | null> }> };
  return (data.results ?? []).map(row => toHubspotDeal(row, [companyId]));
}

/**
 * Pure: extract a deal id from either a bare numeric id or a pasted HubSpot
 * record URL (e.g. `https://app-na2.hubspot.com/contacts/244508708/record/0-3/348349741779`).
 * Returns null for anything that resolves to neither — the caller treats that
 * as "not found" rather than guessing at a malformed paste.
 */
export function parseDealIdInput(input: string): string | null {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) return trimmed;
  try {
    const segments = new URL(trimmed).pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1];
    return last && /^\d+$/.test(last) ? last : null;
  } catch {
    return null;
  }
}

/**
 * A single deal by id (or a pasted HubSpot record URL — see parseDealIdInput),
 * with the companies it's associated to. NOT index-backed (a direct GET, not
 * deals/search), so unlike `listDealsForCompany` this sees a deal the instant
 * it's created — which is what makes it the answer to that function's lag: a
 * rep who just made a deal in HubSpot pastes its link here instead of waiting
 * for the search index to catch up.
 */
export async function getDealById(dealIdOrUrl: string): Promise<HubspotDeal | null> {
  const dealId = parseDealIdInput(dealIdOrUrl);
  if (!dealId) return null;
  const res = await fetchWithRetry(
    `${BASE}/crm/v3/objects/deals/${dealId}?properties=${DEAL_READ_PROPERTIES.join(",")}&associations=companies`,
    { headers: billingHeaders() }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw hubspotErr(`HubSpot deal ${dealId} fetch failed`, res.status, await res.text());
  const data = await res.json() as {
    id: string;
    properties: Record<string, string | null>;
    associations?: { companies?: { results?: Array<{ id: string | number }> } };
  };
  return toHubspotDeal(data, dedupeCompanyIds(data.associations?.companies?.results));
}

/**
 * A deleted deal, read from HubSpot's recycling bin (`archived=true`), so a
 * 404 from `getDealById` can say "deleted on <date>" rather than just "not
 * found". Null when HubSpot has no archived deal by that id either: deleted
 * past the bin's 90 days, merged away, or never a deal at all.
 */
export async function getDeletedDeal(dealId: string): Promise<{ id: string; name: string; archivedAt: string | null } | null> {
  const res = await fetchWithRetry(
    `${BASE}/crm/v3/objects/deals/${encodeURIComponent(dealId)}?archived=true&properties=dealname`,
    { headers: billingHeaders() }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw hubspotErr(`HubSpot deleted-deal ${dealId} fetch failed`, res.status, await res.text());
  const data = await res.json() as { id: string; properties?: { dealname?: string | null }; archivedAt?: string };
  return { id: data.id, name: data.properties?.dealname?.trim() || `deal ${data.id}`, archivedAt: data.archivedAt ?? null };
}

export type CreateDealInput = { name: string; companyId: string; amount?: number; stageId?: string };

/**
 * Create a deal associated to a Company (341) — this is now the ONLY way this
 * module creates one: `syncDealFromApplication` (formerly `pushToHubSpot`) no
 * longer has a CREATE branch at all, since a deal is adopted or minted through
 * `resolveDealForCompany` at prospect time. This primitive backs that
 * resolution's `mode: "create"` path and `linkTenantCompanyAction`'s legacy
 * repair path (a row from before deal adoption existed, whose company link
 * only just arrived).
 *
 * Refuses without a company — not because a v3 CREATE is the only way to set
 * the association (`associateDealToCompany`'s v4 PUT can attach one
 * afterwards, verified live 2026-09-21) but because a deal created without one
 * sits invisible off the Company record with nothing to prompt anyone to go
 * back and fix it.
 */
export async function createDeal(input: CreateDealInput): Promise<string> {
  const companyId = clean(input.companyId);
  if (!companyId) {
    throw new Error(
      "Refusing to create a HubSpot deal with no company: it would go in unassociated, with nothing to " +
      "prompt anyone to attach one afterwards."
    );
  }
  const props: Record<string, string> = { dealname: input.name };
  if (typeof input.amount === "number") props.amount = String(Math.round(input.amount));
  if (input.stageId) {
    props.pipeline = HUBSPOT_DEAL_PIPELINE_ID;
    props.dealstage = input.stageId;
  }
  const associations: HubspotAssociation[] = [{
    to: { id: companyId },
    types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: DEAL_TO_COMPANY_ASSOCIATION_TYPE_ID }],
  }];
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: props, associations }),
  });
  if (!res.ok) {
    throw hubspotErr(`HubSpot deal create failed (name '${input.name}', company ${companyId})`, res.status, await res.text());
  }
  const data = await res.json() as { id: string };
  return data.id;
}

/**
 * Put the rep's quote note on the deal's "Billing Notes" card.
 *
 * `billing_notes` is a plain string property on the DEAL (verified live
 * against portal 244508708, 2026-10-14: type `string`, writable), rendered as
 * its own card on the deal record — which is where the product owner asked
 * for this to live on 2026-10-14, replacing the note ENGAGEMENT that used to
 * carry it.
 *
 * Two things follow from it being a property rather than a note, and both are
 * the point rather than a regression to fix:
 *
 *  - It OVERWRITES. A note engagement is append-only, so the old path had to
 *    guard against burying the deal in copies of one sentence; a property
 *    simply holds the latest text, and the rep's current note wins over
 *    whatever was there.
 *  - It notifies NOBODY. The old path @-mentioned Elizabeth Phillips, which
 *    was the only reason the note was authored by the rep rather than by her
 *    (HubSpot doesn't notify you about your own note). None of that machinery
 *    survives — `createDealNote`, the mention markup and the owner lookup for
 *    it all went with this change. If the alert is wanted back, a HubSpot-side
 *    workflow on "Billing Notes is known / has changed" is the way, and it
 *    needs nothing from EasyOB.
 *
 * Every caller is fire-and-log — a note records a decision, it is never a
 * precondition for one — so the thrown message has to name the deal itself.
 */
export async function setDealBillingNotes(dealId: string, text: string): Promise<void> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/${dealId}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: { billing_notes: text } }),
  });
  if (!res.ok) {
    throw hubspotErr(`HubSpot billing notes write failed (deal ${dealId})`, res.status, await res.text());
  }
}

/**
 * Sets a deal↔company association on an EXISTING deal via a v4 associations
 * PUT — the repair primitive for a deal that's missing (or, someday, wrong)
 * its company. VERIFIED live against the production portal 2026-09-21: three
 * independent PUT/read-back/company-search confirmations on a throwaway deal
 * (deleted afterwards) all showed HubSpot accepting the write, applying its
 * own auto-primary label (`deal_to_company` + `deal_to_company_unlabeled`),
 * and a company-scoped `deals/search` picking the deal up immediately after.
 * So "a deal's company association can only be set at CREATE" — asserted
 * elsewhere in this file — was a v3-PATCH limitation, not an absolute one:
 * the v3 properties PATCH genuinely cannot touch associations, but this v4
 * surface can. That does NOT license creating a deal without a company —
 * this is `linkTenantCompanyAction`'s repair path for a deal that already
 * exists, never a way around the creation gates elsewhere in this file.
 */
export async function associateDealToCompany(dealId: string, companyId: string): Promise<void> {
  const res = await fetchWithRetry(
    `${BASE}/crm/v4/objects/deals/${dealId}/associations/companies/${companyId}`,
    {
      method: "PUT",
      headers: billingHeaders(),
      body: JSON.stringify([
        { associationCategory: "HUBSPOT_DEFINED", associationTypeId: DEAL_TO_COMPANY_ASSOCIATION_TYPE_ID },
      ]),
    }
  );
  if (!res.ok) {
    throw hubspotErr(`HubSpot deal ${dealId} → company ${companyId} association failed`, res.status, await res.text());
  }
}

// ── Quote approval tickets (2026-11-09) ─────────────────────────────────────
// A rep's over-limit quote opens a ticket on the merchant's company instead of
// emailing every admin; approving it in EasyOB closes the ticket. Needs the
// `tickets` scope on the general private app (HUBSPOT_PRIVATE_APP_TOKEN).
// The pipeline and owner come from approval_ticket_policy (2026-12-22; until
// then every ticket went unowned into the Sales pipeline and nobody saw it).
// New tickets go in the pipeline's first stage, and closing moves a ticket to
// the stage HubSpot marks CLOSED in whatever pipeline it is in NOW, so a
// ticket opened before the setting changed still closes.

type TicketPipeline = {
  pipelineId: string;
  label: string;
  openStageId: string;
  closedStageId: string | null;
};

function toTicketPipeline(p: {
  id: string;
  label?: string;
  stages?: Array<{ id: string; displayOrder: number; metadata?: { ticketState?: string } }>;
}): TicketPipeline | null {
  const stages = [...(p.stages ?? [])].sort((a, b) => a.displayOrder - b.displayOrder);
  if (!stages.length) return null;
  return {
    pipelineId: String(p.id),
    label: p.label ?? String(p.id),
    openStageId: stages[0].id,
    closedStageId: stages.find(s => s.metadata?.ticketState === "CLOSED")?.id ?? null,
  };
}

async function ticketPipeline(pipelineId: string): Promise<TicketPipeline> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/pipelines/tickets/${encodeURIComponent(pipelineId)}`, { headers: headers() });
  if (!res.ok) throw hubspotErr(`HubSpot ticket pipeline ${pipelineId} read failed`, res.status, await res.text());
  const pipeline = toTicketPipeline(await res.json());
  if (!pipeline) throw new Error(`HubSpot ticket pipeline ${pipelineId} has no stages`);
  return pipeline;
}

/** Every unarchived ticket pipeline that has stages, in HubSpot's order. */
export async function listTicketPipelines(): Promise<Array<{ id: string; label: string }>> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/pipelines/tickets`, { headers: headers() });
  if (!res.ok) throw hubspotErr("HubSpot ticket pipeline list failed", res.status, await res.text());
  const data = (await res.json()) as { results?: Array<Parameters<typeof toTicketPipeline>[0] & { archived?: boolean }> };
  return (data.results ?? [])
    .filter(p => !p.archived)
    .map(toTicketPipeline)
    .filter((p): p is TicketPipeline => p !== null)
    .map(p => ({ id: p.pipelineId, label: p.label }));
}

/** Opens a ticket, attached to the company when there is one. Returns its id. */
export async function createApprovalTicket(input: {
  subject: string;
  content: string;
  companyId: string | null;
  pipelineId: string;
  ownerId: string | null;
}): Promise<string> {
  const pipeline = await ticketPipeline(input.pipelineId);
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/tickets`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      properties: {
        subject: input.subject,
        content: input.content,
        hs_pipeline: pipeline.pipelineId,
        hs_pipeline_stage: pipeline.openStageId,
        ...(input.ownerId ? { hubspot_owner_id: input.ownerId } : {}),
      },
    }),
  });
  if (!res.ok) throw hubspotErr("HubSpot approval ticket create failed", res.status, await res.text());
  const ticketId = String(((await res.json()) as { id: string | number }).id);
  if (input.companyId) {
    // The default (unlabeled) association, so no type id has to be pinned.
    const assoc = await fetchWithRetry(
      `${BASE}/crm/v4/objects/tickets/${ticketId}/associations/default/companies/${input.companyId}`,
      { method: "PUT", headers: headers() }
    );
    if (!assoc.ok) {
      console.error("approval ticket → company association failed", ticketId, input.companyId, assoc.status, await assoc.text());
    }
  }
  return ticketId;
}

/** Moves a ticket to the closed stage of the pipeline it is in. */
export async function closeApprovalTicket(ticketId: string): Promise<void> {
  const current = await fetchWithRetry(
    `${BASE}/crm/v3/objects/tickets/${encodeURIComponent(ticketId)}?properties=hs_pipeline`,
    { headers: headers() }
  );
  if (!current.ok) throw hubspotErr(`HubSpot ticket ${ticketId} read failed`, current.status, await current.text());
  const pipelineId = ((await current.json()) as { properties?: { hs_pipeline?: string | null } }).properties?.hs_pipeline;
  if (!pipelineId) throw new Error(`HubSpot ticket ${ticketId} has no pipeline`);
  const { closedStageId } = await ticketPipeline(pipelineId);
  if (!closedStageId) throw new Error(`HubSpot ticket pipeline ${pipelineId} has no closed stage`);
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/tickets/${ticketId}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ properties: { hs_pipeline_stage: closedStageId } }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot ticket ${ticketId} close failed`, res.status, await res.text());
}

// ── Phase 3: tenant linkage (read-only) ─────────────────────────────────────
// HubSpot Companies are the system of record for AIO tenants and their
// AIO-dashboard-created Adyen objects (AIOad). An admin/rep links an easyob
// account (ezacc) to the right Company; we only ever READ here — no writes to
// HubSpot, no Adyen calls. Requires the private app's crm.objects.companies.read
// scope. tenant_id holds the "prod-{n}" store-ref format; adyen_account_holder_id
// is the AIOad account holder (occasionally stored with trailing whitespace).

export type TenantCompany = {
  id: string;
  name: string;
  tenantRef: string | null;            // HubSpot "tenant_id", e.g. "prod-1024"
  adyenAccountHolderId: string | null; // "AH32..."
  mid: string | null;
  phone: string | null;                // Company "phone" — reliably populated, unlike location_email
  email: string | null;                // Company "location_email" — sparsely populated; often null
};

// "phone"/"location_email" added for Phase F prospect prefill (deep link from
// the Company record). Verified live 2026-08-18: `name`/`phone` are reliably
// populated on real Company records; `location_email` is usually null (there
// is no standard "contact email" property on a HubSpot Company — that lives
// on an associated Contact, which this companies-read-only token can't read).
const TENANT_COMPANY_PROPS = ["name", "tenant_id", "adyen_account_holder_id", "mid", "phone", "location_email"];

function clean(v: string | null | undefined): string | null {
  const t = (v ?? "").trim();
  return t === "" ? null : t;
}

function toTenantCompany(obj: { id: string; properties: Record<string, string | null> }): TenantCompany {
  const p = obj.properties;
  return {
    id: obj.id,
    name: clean(p.name) || "(unnamed company)",
    tenantRef: clean(p.tenant_id),
    adyenAccountHolderId: clean(p.adyen_account_holder_id),
    mid: clean(p.mid),
    phone: clean(p.phone),
    email: clean(p.location_email),
  };
}

// A 403 means the private app is missing a scope. Don't name one here — this
// helper is shared across company, product and quote calls, and HubSpot's body
// already carries the specific `requiredGranularScopes` for the failing call.
function hubspotErr(prefix: string, status: number, body: string): Error {
  const hint = status === 403 ? " — the private app is missing a required scope" : "";
  return new Error(`${prefix}: ${status}${hint} ${body}`.trim());
}

// Free-text search over Companies (name/domain/etc.) for the tenant picker.
// Returns the tenant identifiers each candidate carries so the admin can
// confirm they're linking the right one before committing.
export async function searchTenantCompanies(query: string, limit = 10): Promise<TenantCompany[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const res = await fetch(`${BASE}/crm/v3/objects/companies/search`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ query: q, limit, properties: TENANT_COMPANY_PROPS }),
  });
  if (!res.ok) throw hubspotErr("HubSpot company search failed", res.status, await res.text());
  const data = await res.json() as { results?: Array<{ id: string; properties: Record<string, string | null> }> };
  return (data.results ?? []).map(toTenantCompany);
}

// Fetch a single Company by id at link time, so the snapshot we persist comes
// from a fresh read rather than trusting whatever the picker last showed.
export async function getTenantCompany(companyId: string): Promise<TenantCompany | null> {
  const res = await fetch(
    `${BASE}/crm/v3/objects/companies/${companyId}?properties=${TENANT_COMPANY_PROPS.join(",")}`,
    { headers: headers() }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw hubspotErr("HubSpot company fetch failed", res.status, await res.text());
  const data = await res.json() as { id: string; properties: Record<string, string | null> };
  return toTenantCompany(data);
}

// ── Phase F: prospect prefill from the Company record ───────────────────────
// A rep arriving from the HubSpot deep link should get an application filled in
// with everything the Company already knows. That's a WIDER read than the
// tenant-link lookup above, so it's a sibling call rather than a widening of
// TENANT_COMPANY_PROPS: `searchTenantCompanies` is a type-ahead picker that
// doesn't want fourteen extra properties per hit, and the tenant-link snapshot
// must keep reading exactly what it reads today.
//
// Property choice is driven by measured portal-wide fill rates (n=100), not by
// what the schema offers. Deliberately NOT read, because they're empty portal
// wide: full_name, monthly_card_volume, of_locations, the FEIN property,
// annualrevenue, founded_year. Note `moduels` — the typo is the real internal
// name.
//
// Every COMPANY_WRITE_PROPS property IS read despite being near-empty, because
// EasyOB is what fills them: the legal name and address, `previous_processor`
// and `mcc_code` are written back by `updateCompanyMerchantDetails` whenever a
// rep sends a quote link and again when the merchant submits their onboarding
// form, so the next quote on the same company prefills them.
export type HubspotCompanyProfile = TenantCompany & {
  domain: string | null;
  website: string | null;
  address: string | null;
  city: string | null;
  state: string | null;   // free text: "CA", "Ca", "California"
  zip: string | null;
  country: string | null; // free text: "USA", "United States", "US"
  description: string | null;
  industryType: string | null;  // "industrytype", labelled "Restaurant Type": hospitality | Food Truck | TSR | FD | …
  cuisineType: string | null;   // Pizza | Mexican | Thai | …
  ownershipType: string | null; // Inderpendant | Franchisee | Franchisor | Enterprise (sic — HubSpot's own spelling)
  currentPos: string | null;    // Brink | Clover | Square | Toast | …
  modules: string | null;       // "moduels", a checkbox enum: "POS;MPOS;Kiosk"
  /**
   * "processing_volume", labelled "Processing Volume $" — the merchant's
   * MONTHLY card processing volume in dollars. Raw string, as HubSpot returns
   * every property; hubspotPrefill parses it.
   *
   * Sparse but real: 24 companies carried a value on 2026-09-25, which is why
   * it is read at all. Its near-namesake `monthly_card_volume` genuinely is
   * empty portal-wide (0 rows) and is deliberately NOT read — an empty
   * property is worse than no property, because it looks authoritative.
   */
  processingVolume: string | null;
  /** "legal_trading_name_as_registered_with_government" — the registered legal name. */
  legalName: string | null;
  /**
   * "legal_street_address_as_registered_with_government" / "..._city_..." —
   * the registered address, as far as this portal carries one. There is no
   * legal state or ZIP property; `address`/`city`/`state`/`zip` are the
   * OPERATING address (the HubSpot Company is the restaurant).
   */
  legalStreet: string | null;
  legalCity: string | null;
  /** "previous_processor" — free text, the processor the merchant is leaving. */
  previousProcessor: string | null;
  /** "mcc_code" — free text in HubSpot; hubspotPrefill only accepts a 4-digit code. */
  mccCode: string | null;
  /**
   * "average_ticket" — the merchant's average card ticket in dollars. Created
   * by hand in the portal 2026-10-18 (number, companyinformation) because the
   * rate card can't price without it; EasyOB writes it at prospect creation.
   */
  averageTicket: string | null;
};

/**
 * The Company properties EasyOB writes back — from a rep's quote link, and
 * from the merchant's own onboarding submission.
 *
 * The two legal-address properties are what the portal actually has: a legal
 * STREET and a legal CITY, and no legal state or ZIP. EasyOB holds all four
 * (Adyen and Check both want a complete registered address), so the two it
 * can't store are simply not written rather than crammed into a property
 * whose label says something else.
 */
export const COMPANY_WRITE_PROPS = {
  legalName: "legal_trading_name_as_registered_with_government",
  legalStreet: "legal_street_address_as_registered_with_government",
  legalCity: "legal_city_address_as_registered_with_government",
  previousProcessor: "previous_processor",
  mcc: "mcc_code",
  // A NUMBER property: send digits only (syncCompanyDetails does), since one
  // invalid value fails the whole PATCH and takes the legal fields with it.
  averageTicket: "average_ticket",
  // Also a NUMBER property, read as the volume prefill. Written back since
  // 2026-10-18 alongside the ticket, so the pair stays together in the CRM.
  processingVolume: "processing_volume",
} as const;

const COMPANY_PROFILE_PROPS = [
  ...TENANT_COMPANY_PROPS,
  "domain", "website", "address", "city", "state", "zip", "country", "description",
  "industrytype", "cuisine_type", "ownership_type", "current_pos", "moduels",
  ...Object.values(COMPANY_WRITE_PROPS),
];

function toCompanyProfile(obj: { id: string; properties: Record<string, string | null> }): HubspotCompanyProfile {
  const p = obj.properties;
  return {
    ...toTenantCompany(obj),
    domain: clean(p.domain),
    website: clean(p.website),
    address: clean(p.address),
    city: clean(p.city),
    state: clean(p.state),
    zip: clean(p.zip),
    country: clean(p.country),
    description: clean(p.description),
    industryType: clean(p.industrytype),
    cuisineType: clean(p.cuisine_type),
    ownershipType: clean(p.ownership_type),
    currentPos: clean(p.current_pos),
    modules: clean(p.moduels),
    processingVolume: clean(p.processing_volume),
    legalName: clean(p[COMPANY_WRITE_PROPS.legalName]),
    legalStreet: clean(p[COMPANY_WRITE_PROPS.legalStreet]),
    legalCity: clean(p[COMPANY_WRITE_PROPS.legalCity]),
    previousProcessor: clean(p[COMPANY_WRITE_PROPS.previousProcessor]),
    mccCode: clean(p[COMPANY_WRITE_PROPS.mcc]),
    averageTicket: clean(p[COMPANY_WRITE_PROPS.averageTicket]),
  };
}

export type CompanyMerchantDetails = {
  legalName?: string | null;
  legalStreet?: string | null;
  legalCity?: string | null;
  previousProcessor?: string | null;
  mcc?: string | null;
  averageTicket?: string | null;
  processingVolume?: string | null;
};

/**
 * Write the merchant details a rep entered back onto the HubSpot COMPANY —
 * never the deal: a legal name, a processor and an MCC belong to the business,
 * and a company outlives every deal on it.
 *
 * Blank values are LEFT OUT rather than sent as "", so a rep who didn't know
 * the answer never erases one HubSpot already had. A value the rep typed over
 * the prefill does overwrite HubSpot's — they saw it and changed it.
 *
 * The general CRM app's token: it carries companies write (the billing app's
 * does not — verified 2026-10-09, the billing token 403s on a company PATCH).
 * Returns the property names written; an empty object makes no call at all.
 */
export async function updateCompanyMerchantDetails(
  companyId: string,
  details: CompanyMerchantDetails
): Promise<string[]> {
  const properties: Record<string, string> = {};
  for (const key of Object.keys(COMPANY_WRITE_PROPS) as Array<keyof typeof COMPANY_WRITE_PROPS>) {
    const value = clean(details[key]);
    if (value) properties[COMPANY_WRITE_PROPS[key]] = value;
  }
  const written = Object.keys(properties);
  if (!written.length) return [];

  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/companies/${companyId}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ properties }),
  });
  if (!res.ok) throw hubspotErr("HubSpot company update failed", res.status, await res.text());
  return written;
}

/**
 * The HubSpot Company property the merchant's EIN is written to. AIO created
 * it by hand for this (2026-10-15); if it is ever renamed in the portal, this
 * single constant is the change.
 */
const COMPANY_EIN_PROP = "ein";

/**
 * Write the merchant's EIN to their Company — its own PATCH, deliberately,
 * and NOT a sixth entry in COMPANY_WRITE_PROPS.
 *
 * HubSpot v3 rejects the ENTIRE request with 400 PROPERTY_DOESNT_EXIST when
 * any one property name is unknown — the same mechanism as the five phantom
 * DEAL properties documented above, which silently broke every deal write for
 * months. `updateCompanyMerchantDetails` sends the legal name, the legal
 * address, the previous processor and the MCC in one PATCH; folding the EIN in
 * there would mean that a property missing, renamed, or not yet created in the
 * portal takes all four of those down with it, on the one call that runs just
 * before an irreversible publish. Separated, the worst case is that the EIN
 * alone fails to land and the caller logs it.
 *
 * Blank is a no-op rather than a write: EIN is optional on the confirmation
 * form, and sending "" would erase whatever the portal already holds.
 */
export async function updateCompanyEin(companyId: string, ein: string | null | undefined): Promise<boolean> {
  const value = clean(ein);
  if (!value) return false;

  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/companies/${companyId}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ properties: { [COMPANY_EIN_PROP]: value } }),
  });
  if (!res.ok) throw hubspotErr("HubSpot company EIN update failed", res.status, await res.text());
  return true;
}

/**
 * The portal's "Business Type" select (`migrated_00nfi00000pf0i3ual`), keyed by
 * EasyOB's `bizType`. Non-profit has no option there and is left out: an
 * unknown enum value fails the whole PATCH.
 */
const BUSINESS_TYPE_PROP = "migrated_00nfi00000pf0i3ual";
const BUSINESS_TYPE_OPTIONS: Partial<Record<BusinessInfo["bizType"], string>> = {
  "sole-prop": "Sole Proprietorship",
  "partnership": "Partnership",
  "corp": "C Corp",
  "s-corp": "S Corp",
  "llc": "LLC",
};

export type ConfirmedCompanyDetails = {
  business: Partial<BusinessInfo>;
  mcc?: string | null;
  previousProcessor?: string | null;
};

/**
 * Pure: the Company properties for what the merchant confirmed on
 * `/lead/[token]/confirm`. The merchant's answer OVERRULES what HubSpot holds
 * (product owner, 2026-10-28: "everything that the customer confirms at the
 * end of their journey must overrule whats already in hubspot"), including
 * the Company `name` (their DBA) and the operating address. Blanks are still
 * left out: a box left empty is not an answer to erase with.
 *
 * The operating address goes through `locationAddress`, so a merchant who
 * left the DBA address blank ("same as legal") writes the legal one there.
 * Every name here was checked against portal 244508708 on 2026-10-28.
 */
export function buildConfirmedCompanyProperties(details: ConfirmedCompanyDetails): Record<string, string> {
  const biz = details.business;
  const location = locationAddress({
    address: biz.address ?? "", city: biz.city ?? "", state: biz.state ?? "", zip: biz.zip ?? "",
    dbaAddress: biz.dbaAddress, dbaCity: biz.dbaCity, dbaState: biz.dbaState, dbaZip: biz.dbaZip,
  });
  const candidates: Record<string, string | null | undefined> = {
    name: biz.dba,
    address: location.address,
    city: location.city,
    state: location.state,
    zip: location.zip,
    phone: biz.phone,
    website: biz.website,
    [BUSINESS_TYPE_PROP]: biz.bizType ? BUSINESS_TYPE_OPTIONS[biz.bizType] : null,
    [COMPANY_WRITE_PROPS.legalName]: biz.legalName,
    [COMPANY_WRITE_PROPS.legalStreet]: biz.address,
    [COMPANY_WRITE_PROPS.legalCity]: biz.city,
    [COMPANY_WRITE_PROPS.mcc]: details.mcc,
    [COMPANY_WRITE_PROPS.previousProcessor]: details.previousProcessor,
  };
  const properties: Record<string, string> = {};
  for (const [name, raw] of Object.entries(candidates)) {
    const value = clean(raw);
    if (value) properties[name] = value;
  }
  return properties;
}

/**
 * PATCH the merchant's confirmed details onto their Company, general CRM
 * token. The EIN still travels separately (`updateCompanyEin`). Returns the
 * property names written; nothing to write makes no call.
 */
export async function updateCompanyConfirmedDetails(
  companyId: string,
  details: ConfirmedCompanyDetails,
): Promise<string[]> {
  const properties = buildConfirmedCompanyProperties(details);
  const written = Object.keys(properties);
  if (!written.length) return [];

  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/companies/${companyId}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ properties }),
  });
  if (!res.ok) throw hubspotErr("HubSpot company confirmed-details update failed", res.status, await res.text());
  return written;
}

/** The wide read behind the prospect prefill. A superset of getTenantCompany. */
export async function getCompanyProfile(companyId: string): Promise<HubspotCompanyProfile | null> {
  const res = await fetch(
    `${BASE}/crm/v3/objects/companies/${companyId}?properties=${COMPANY_PROFILE_PROPS.join(",")}`,
    { headers: headers() }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw hubspotErr("HubSpot company fetch failed", res.status, await res.text());
  const data = await res.json() as { id: string; properties: Record<string, string | null> };
  return toCompanyProfile(data);
}

// ── Owner contact (associated Contact) ──────────────────────────────────────
// There is no contact-person property on a HubSpot Company; the owner lives on
// an associated Contact. Two quirks drive the shape below:
//   1. TOKEN SPLIT. /crm/v4 associations read fine on the general app's token,
//      but reading contact PROPERTIES 403s on it and needs the billing app's
//      token (verified live 2026-08-19). So this is two calls on two tokens.
//   2. A company can have several contacts with different association labels.
//      This portal defines "Business Owner" and "Location Liason" as
//      USER_DEFINED labels alongside HubSpot's "Billing Contact" and "Contact
//      with Primary Company". Labels only ORDER the list (best first) — they
//      can't say which person a given quote is for, so the rep picks.

export type HubspotContact = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  jobTitle: string | null;
  email: string | null;
  phone: string | null;
  /** Which association label this contact was chosen on. Null when unlabelled. */
  associationLabel: string | null;
  /** Where the contact was found. The dropdown groups on it: deal first, company underneath. */
  source?: "deal" | "company";
};

// Best first. Anything not listed still qualifies (it's a real association),
// it just sorts last — an unrecognised custom label beats no contact at all.
const CONTACT_LABEL_PRIORITY = [
  "Business Owner",
  "Billing Contact",
  "Contact with Primary Company",
  "Location Liason", // sic — the portal's own spelling
];

export type CompanyAssociation = {
  toObjectId: number | string;
  associationTypes?: Array<{ label?: string | null }>;
};

/**
 * Pure: EVERY associated contact, best label first. Each contact is ranked on
 * its BEST label, so one that is both "Business Owner" and "Contact with
 * Primary Company" sorts as the owner. Ties keep HubSpot's own order, and a
 * contact id that appears twice (one row per association label is normal)
 * is collapsed to one entry. Kept separate from the fetch so the preference
 * order is unit-testable without HubSpot.
 */
export function rankContactAssociations(
  results: CompanyAssociation[]
): Array<{ contactId: string; label: string | null }> {
  const ranked: Array<{ contactId: string; label: string | null; rank: number }> = [];

  for (const result of results) {
    if (result?.toObjectId === undefined || result.toObjectId === null) continue;
    const contactId = String(result.toObjectId);
    const labels = (result.associationTypes ?? []).map(t => clean(t?.label)).filter((l): l is string => !!l);
    let rank = CONTACT_LABEL_PRIORITY.length;
    let label: string | null = labels[0] ?? null;
    for (const l of labels) {
      const i = CONTACT_LABEL_PRIORITY.indexOf(l);
      if (i !== -1 && i < rank) { rank = i; label = l; }
    }
    const seen = ranked.find(r => r.contactId === contactId);
    if (seen) {
      if (rank < seen.rank) { seen.rank = rank; seen.label = label; }
      continue;
    }
    ranked.push({ contactId, label, rank });
  }

  // Array.prototype.sort is stable, so equal ranks keep HubSpot's order.
  return ranked.sort((a, b) => a.rank - b.rank).map(({ contactId, label }) => ({ contactId, label }));
}

/** The single best associated contact — the head of `rankContactAssociations`. */
export function pickOwnerAssociation(
  results: CompanyAssociation[]
): { contactId: string; label: string | null } | null {
  return rankContactAssociations(results)[0] ?? null;
}

const CONTACT_PROPS = ["firstname", "lastname", "jobtitle", "email", "phone", "mobilephone"];

// HubSpot's batch-read ceiling. A company with more contacts than this shows
// its best-ranked 100 — more than a dropdown can sensibly offer anyway.
const CONTACT_BATCH_LIMIT = 100;

/**
 * Every contact associated with a company, best association label first — the
 * rep picks which one this quote is for, rather than us guessing (a company
 * with several contacts has no single "owner contact" we can honestly
 * prefill). NEVER throws: this is enrichment on a page that must still render
 * without it, and both calls have their own failure modes (missing billing
 * token, 403, no contacts at all). Contacts whose properties can't be read
 * are still returned with their id and label — partial data beats none.
 */
export async function listCompanyContacts(companyId: string): Promise<HubspotContact[]> {
  const contacts = await listAssociatedContacts("companies", companyId, () => headers());
  return contacts.map(c => ({ ...c, source: "company" as const }));
}

/**
 * Every contact associated with a DEAL, best association label first. These are
 * the people the rep actually attached to THIS deal, so they lead the contact
 * dropdown ahead of the company's wider roster. Same never-throws contract as
 * `listCompanyContacts`. The association read goes out on the billing token
 * because the general app has no deals scope at all.
 */
export async function listDealContacts(dealId: string): Promise<HubspotContact[]> {
  const contacts = await listAssociatedContacts("deals", dealId, () => billingHeaders());
  return contacts.map(c => ({ ...c, source: "deal" as const }));
}

/**
 * Pure: the deal's contacts first, then the company's that aren't already
 * there. A person on both is listed once, under the deal — that is the more
 * specific of the two, and a duplicate row would offer the rep the same human
 * twice. Deduped on the contact id.
 */
export function mergeDealAndCompanyContacts(
  dealContacts: HubspotContact[],
  companyContacts: HubspotContact[]
): HubspotContact[] {
  const onDeal = new Set(dealContacts.map(c => c.id));
  return [...dealContacts, ...companyContacts.filter(c => !onDeal.has(c.id))];
}

async function listAssociatedContacts(
  objectType: "companies" | "deals",
  objectId: string,
  authHeaders: () => Record<string, string>
): Promise<HubspotContact[]> {
  const tag = `list${objectType === "deals" ? "Deal" : "Company"}Contacts`;
  let ranked: Array<{ contactId: string; label: string | null }>;
  try {
    const res = await fetch(`${BASE}/crm/v4/objects/${objectType}/${objectId}/associations/contacts`, {
      headers: authHeaders(),
    });
    if (!res.ok) {
      console.warn(`${tag}: association read failed`, objectId, res.status);
      return [];
    }
    const data = await res.json() as { results?: CompanyAssociation[] };
    ranked = rankContactAssociations(data.results ?? []).slice(0, CONTACT_BATCH_LIMIT);
  } catch (err) {
    console.warn(`${tag}: association read errored`, objectId, err);
    return [];
  }
  if (ranked.length === 0) return [];

  const unread = (c: { contactId: string; label: string | null }): HubspotContact => ({
    id: c.contactId, firstName: null, lastName: null, jobTitle: null,
    email: null, phone: null, associationLabel: c.label,
  });

  let props = new Map<string, Record<string, string | null>>();
  try {
    const res = await fetch(`${BASE}/crm/v3/objects/contacts/batch/read`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({
        properties: CONTACT_PROPS,
        inputs: ranked.map(c => ({ id: c.contactId })),
      }),
    });
    if (!res.ok) {
      console.warn(`${tag}: contact read failed`, objectId, res.status);
    } else {
      const data = await res.json() as { results?: Array<{ id: string; properties: Record<string, string | null> }> };
      props = new Map((data.results ?? []).map(r => [String(r.id), r.properties ?? {}]));
    }
  } catch (err) {
    console.warn(`${tag}: contact read errored`, objectId, err);
  }

  return ranked.map(c => {
    const p = props.get(c.contactId);
    if (!p) return unread(c);
    return {
      ...unread(c),
      firstName: clean(p.firstname),
      lastName: clean(p.lastname),
      jobTitle: clean(p.jobtitle),
      email: clean(p.email),
      phone: clean(p.phone) ?? clean(p.mobilephone),
    };
  });
}

// ── Product catalog ─────────────────────────────────────────────────────────
// AIO's sellable catalog lives in HubSpot and is maintained there, so we read it
// rather than keeping a copy that would drift. Requires the `e-commerce` scope —
// the crm.objects.line_items scopes do NOT cover the Products API.

// Products with no recurringbillingfrequency are one-time (hardware, install).
// cost_to_rep/rep_commission/rsm_commission are the 2026-10-13 hardware-
// commission inputs — see CatalogProduct in types/merchant.ts for the
// product-vs-deal name-collision note and the percent→bps assumption.
const PRODUCT_PROPS = [
  "name", "price", "hs_product_type", "recurringbillingfrequency", "hs_status",
  "cost_to_rep", "rep_commission", "rsm_commission",
];

// Scratch/placeholder entries a rep should never be able to put on a quote.
const EXCLUDED_PRODUCT_NAMES = ["AIO Platform fee TEST - do not use"];

type CatalogProductRow = CatalogProduct & { status: string };

function toCatalogProduct(obj: { id: string; properties: Record<string, string | null> }): CatalogProductRow {
  const p = obj.properties;
  return {
    hubspotProductId: obj.id,
    name: (p.name ?? "").trim(),
    price: parseFloat(p.price ?? "0") || 0,
    billingFrequency: (p.recurringbillingfrequency as BillingFrequency) || "one_time",
    productType: (p.hs_product_type ?? "").trim(),
    status: (p.hs_status ?? "").trim(),
    // `num()` (below) is absent/empty/non-numeric -> null, never 0 — a missing
    // cost or rate means "unset", not "zero". `cost_to_rep` is a dollar
    // figure; the two commission rates stay in HubSpot's own unit here (a
    // DECIMAL FRACTION: 0.6 is 60%) and are converted to bps in
    // commission.ts's `commissionRateToBps`, the one place that conversion
    // happens and the one place to change if that reading is ever wrong.
    costToRep: num(p.cost_to_rep),
    repCommissionBps: commissionRateToBps(num(p.rep_commission)),
    rsmCommissionBps: commissionRateToBps(num(p.rsm_commission)),
  };
}

export async function listProducts(): Promise<CatalogProduct[]> {
  const products: CatalogProductRow[] = [];
  let after: string | undefined;

  do {
    const params = new URLSearchParams({ limit: "100", properties: PRODUCT_PROPS.join(",") });
    if (after) params.set("after", after);
    const res = await fetch(`${BASE}/crm/v3/objects/products?${params}`, { headers: billingHeaders() });
    if (!res.ok) throw hubspotErr("HubSpot product list failed", res.status, await res.text());
    const data = await res.json() as {
      results?: Array<{ id: string; properties: Record<string, string | null> }>;
      paging?: { next?: { after?: string } };
    };
    products.push(...(data.results ?? []).map(toCatalogProduct));
    after = data.paging?.next?.after;
  } while (after);

  return products
    .filter(p => p.status !== "inactive" && p.name !== "" && !EXCLUDED_PRODUCT_NAMES.includes(p.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ status: _status, ...product }) => product);
}

// ── Phase F: "Push to EasyOB" from HubSpot ──────────────────────────────────
// HubSpot deprecated classic CRM cards, so the deep link lives on a DEAL URL
// property (`easyob_link`, created manually in the HubSpot UI) and shows on the
// Deals card of the Company record. Every deal carries
// `{base}/rep/prospects/new?hubspotCompanyId={company}&hubspotDealId={deal}`,
// which opens a new EasyOB application for that company, in THAT deal.
//
// The link used to live on the COMPANY (same property name), which opened the
// form with no deal chosen. That was moved to the deal (2026-09-30), and the
// company values are cleared — see clearCompanyEasyobLinks.

export function buildEasyobDealLink(companyId: string, dealId: string, baseUrl: string): string {
  const params = new URLSearchParams({ hubspotCompanyId: companyId, hubspotDealId: dealId });
  return `${baseUrl}/rep/prospects/new?${params}`;
}

export type EasyobLinkUpdate = { id: string; properties: { easyob_link: string } };

type AssociationResult = { id: string | number; type?: string };

/**
 * Pure: which company a deal's link should name. The primary association
 * (`deal_to_company`, typeId 5) when there is one, otherwise the first — a
 * deal EasyOB created carries only the unlabeled 341, and HubSpot marks the
 * first company primary on its own. Null for a deal on no company: the
 * prospect form needs a company, so that deal gets no link.
 */
export function dealLinkCompanyId(results: AssociationResult[] | undefined): string | null {
  const all = results ?? [];
  const primary = all.find(r => r.type === "deal_to_company");
  const chosen = primary ?? all[0];
  return chosen ? String(chosen.id) : null;
}

export type EasyobLinkDeal = { id: string; companyId: string | null; easyobLink?: string | null };

// Pure: given a page of deals and the base URL, return only the deals whose
// easyob_link is missing or stale. A deal that has lost its company gets its
// old link emptied rather than left pointing at a company it's no longer on.
// Kept separate from the network I/O below so it can be unit-tested without
// hitting HubSpot.
export function planEasyobDealLinkUpdates(deals: EasyobLinkDeal[], baseUrl: string): EasyobLinkUpdate[] {
  const updates: EasyobLinkUpdate[] = [];
  for (const deal of deals) {
    const expected = deal.companyId ? buildEasyobDealLink(deal.companyId, deal.id, baseUrl) : "";
    const current = (deal.easyobLink ?? "").trim();
    if (current !== expected) {
      updates.push({ id: deal.id, properties: { easyob_link: expected } });
    }
  }
  return updates;
}

export type EasyobLinkCompany = { id: string; properties: { easyob_link?: string | null } };

// Pure: the companies still carrying the old company-level link. Empty
// string is how HubSpot clears a property value.
export function planCompanyLinkClears(companies: EasyobLinkCompany[]): EasyobLinkUpdate[] {
  return companies
    .filter(c => (c.properties.easyob_link ?? "").trim() !== "")
    .map(c => ({ id: c.id, properties: { easyob_link: "" } }));
}

export type EasyobLinkBackfillSummary = { checked: number; updated: number; failed: number; error?: string };

// HubSpot's batch/update returns 200 when every record in the chunk succeeded,
// or 207 MULTI_STATUS when some failed — `results` holds only the records that
// actually updated, `errors[].context.ids` holds the ids that didn't (with
// `numErrors` as the failed count). Fetch's Response.ok is true for BOTH 200
// and 207 (both are in the 200-299 range), so the HTTP status alone can't tell
// success from partial failure — the body must be read either way.
export type HubspotBatchUpdateResponse = {
  status?: string;
  results?: Array<{ id: string }>;
  numErrors?: number;
  errors?: Array<{ status?: string; category?: string; message?: string; context?: { ids?: string[] } }>;
};

/**
 * Pure: turns one batch/update response body into per-record success/failure
 * counts. `requestedCount` is the chunk size sent, used as the fallback for
 * "failed" so a response with neither `results` nor error info still adds up
 * rather than silently under-counting. Kept separate from the fetch so it's
 * unit-testable without HubSpot.
 */
export function countBatchUpdateOutcome(
  body: HubspotBatchUpdateResponse,
  requestedCount: number
): { updated: number; failed: number } {
  const updated = body.results?.length ?? 0;
  const failed = typeof body.numErrors === "number" ? body.numErrors : Math.max(requestedCount - updated, 0);
  return { updated, failed };
}

// Companies API and platform-wide "secondly" limits are both far above these
// counts in steady state, but a 429 does happen under load — retry a few
// times (honoring Retry-After when HubSpot sends one) rather than just
// counting the chunk/page as failed, and pace requests so we don't keep
// tripping the same limit right back.
const RETRY_AFTER_DEFAULT_MS = 1100;
const REQUEST_SPACING_MS = 150;
const MAX_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    res = await fetch(url, init);
    if (res.status !== 429 || attempt === MAX_ATTEMPTS) return res;
    const retryAfterSec = Number(res.headers.get("Retry-After"));
    const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : RETRY_AFTER_DEFAULT_MS;
    await sleep(waitMs);
  }
  return res!;
}

// Pure guard for Fix 1: a base URL that resolves to localhost/127.0.0.1, has
// no dot in its hostname, or doesn't parse at all is unusable for links other
// people will click — HubSpot's URL-property validation happens to reject
// localhost values, but we shouldn't rely on that as the only backstop.
export function isPublicBaseUrl(url: string | undefined): url is string {
  if (!url) return false;
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }
  if (hostname === "localhost" || hostname === "127.0.0.1") return false;
  if (!hostname.includes(".")) return false;
  return true;
}

function baseUrlErrorMessage(raw: string | undefined): string {
  const shown = raw ? `'${raw}'` : "unset";
  return `NEXT_PUBLIC_BASE_URL is ${shown} — refusing to write non-public links; set a public https URL`;
}

// Pages through every record of an object type with easyob_link (and, when
// asked, its company associations).
async function listForEasyobLinks(
  objectType: "deals" | "companies",
  hdrs: Record<string, string>,
  withCompanies: boolean
): Promise<Array<{ id: string; properties: Record<string, string | null>; companies?: AssociationResult[] }>> {
  const rows: Array<{ id: string; properties: Record<string, string | null>; companies?: AssociationResult[] }> = [];
  let after: string | undefined;
  do {
    const params = new URLSearchParams({ limit: "100", properties: "easyob_link" });
    if (withCompanies) params.set("associations", "companies");
    if (after) params.set("after", after);
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/${objectType}?${params}`, { headers: hdrs });
    if (!res.ok) throw hubspotErr(`HubSpot ${objectType} list failed`, res.status, await res.text());
    const data = await res.json() as {
      results?: Array<{
        id: string;
        properties: Record<string, string | null>;
        associations?: { companies?: { results?: AssociationResult[] } };
      }>;
      paging?: { next?: { after?: string } };
    };
    rows.push(...(data.results ?? []).map(r => ({
      id: r.id,
      properties: r.properties,
      companies: r.associations?.companies?.results,
    })));
    after = data.paging?.next?.after;
    if (after) await sleep(REQUEST_SPACING_MS);
  } while (after);
  return rows;
}

// Batch-PATCHes easyob_link in chunks of 100. A 403 means the token lacks
// the write scope — surfaced as one clear error rather than a per-record
// failure count, since nothing after the first chunk would succeed either.
async function batchUpdateEasyobLinks(
  objectType: "deals" | "companies",
  hdrs: Record<string, string>,
  updates: EasyobLinkUpdate[],
  missingScopeMessage: string
): Promise<{ updated: number; failed: number }> {
  let updated = 0;
  let failed = 0;
  for (let i = 0; i < updates.length; i += 100) {
    const chunk = updates.slice(i, i + 100);
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/${objectType}/batch/update`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ inputs: chunk }),
    });
    if (res.status === 403) {
      throw new Error(missingScopeMessage);
    } else if (res.ok) {
      // 200 (all succeeded) or 207 MULTI_STATUS (partial failure) — both are
      // res.ok, so the body is the only way to tell them apart.
      const body = await res.json() as HubspotBatchUpdateResponse;
      const outcome = countBatchUpdateOutcome(body, chunk.length);
      updated += outcome.updated;
      failed += outcome.failed;
      if (outcome.failed > 0) {
        console.error(`easyob_link ${objectType}: batch update partial failure`, outcome.failed, "of", chunk.length, body.errors);
      }
    } else {
      failed += chunk.length;
      console.error(`easyob_link ${objectType}: batch update failed`, res.status, await res.text());
    }
    if (i + 100 < updates.length) await sleep(REQUEST_SPACING_MS);
  }
  return { updated, failed };
}

/** `payment_processing_arr` as HubSpot holds it, per deal id, 100 per call. */
export async function readDealsProcessingArr(dealIds: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let i = 0; i < dealIds.length; i += 100) {
    const chunk = dealIds.slice(i, i + 100);
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/batch/read`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({ properties: ["payment_processing_arr"], inputs: chunk.map(id => ({ id })) }),
    });
    if (!res.ok) throw hubspotErr("HubSpot deal ARR read failed", res.status, await res.text());
    const body = await res.json() as { results?: Array<{ id: string; properties: Record<string, string | null> }> };
    for (const d of body.results ?? []) out.set(d.id, d.properties.payment_processing_arr ?? null);
    if (i + 100 < dealIds.length) await sleep(REQUEST_SPACING_MS);
  }
  return out;
}

/** Batch-PATCHes deal properties, 100 per call. Partial failures are counted, not thrown. */
export async function batchUpdateDeals(
  updates: Array<{ id: string; properties: Record<string, string> }>,
): Promise<{ updated: number; failed: number }> {
  let updated = 0;
  let failed = 0;
  for (let i = 0; i < updates.length; i += 100) {
    const chunk = updates.slice(i, i + 100);
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/batch/update`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({ inputs: chunk }),
    });
    if (res.ok) {
      const outcome = countBatchUpdateOutcome(await res.json() as HubspotBatchUpdateResponse, chunk.length);
      updated += outcome.updated;
      failed += outcome.failed;
    } else {
      failed += chunk.length;
      console.error("deal batch update failed", res.status, await res.text());
    }
    if (i + 100 < updates.length) await sleep(REQUEST_SPACING_MS);
  }
  return { updated, failed };
}

// Deals are read and written on the billing app's token, like every other
// deal call in this adapter (getDealById, createDeal, pushToHubSpot).
export async function backfillEasyobDealLinks(): Promise<EasyobLinkBackfillSummary> {
  const rawBase = process.env.NEXT_PUBLIC_BASE_URL;
  if (!isPublicBaseUrl(rawBase)) {
    return { checked: 0, updated: 0, failed: 0, error: baseUrlErrorMessage(rawBase) };
  }
  const rows = await listForEasyobLinks("deals", billingHeaders(), true);
  const deals: EasyobLinkDeal[] = rows.map(r => ({
    id: r.id,
    companyId: dealLinkCompanyId(r.companies),
    easyobLink: r.properties.easyob_link,
  }));
  const outcome = await batchUpdateEasyobLinks(
    "deals", billingHeaders(), planEasyobDealLinkUpdates(deals, rawBase),
    "deals write scope missing on the billing app — grant crm.objects.deals.write and retry"
  );
  return { checked: deals.length, ...outcome };
}

// Empties the old company-level easyob_link. Idempotent — once every company
// is clear this only reads. Delete it (and its cron call) once the COMPANY
// property itself has been deleted in HubSpot.
export async function clearCompanyEasyobLinks(): Promise<EasyobLinkBackfillSummary> {
  const rows = await listForEasyobLinks("companies", headers(), false);
  const outcome = await batchUpdateEasyobLinks(
    "companies", headers(), planCompanyLinkClears(rows),
    "companies.write scope missing on the general app — grant crm.objects.companies.write and retry"
  );
  return { checked: rows.length, ...outcome };
}

// ── Phase E: the billing quote ──────────────────────────────────────────────
// Everything below is on billingHeaders() — quotes, quote templates, line
// items, contacts and subscriptions all live on the billing app's token, which
// probed 200 for every one of these calls with zero 403s. The general token
// stays companies-read-only.
//
// Publishing a quote is a ONE-WAY DOOR: a published quote cannot be edited
// (400 LOCKED), deleted (400 PUBLISHED_QUOTE_CANNOT_BE_DELETED) or voided via
// the API. Everything here is shaped around that — see publishQuote.

// ── Line items ──────────────────────────────────────────────────────────────

// ⚠️ `hs_recurring_billing_period` IS DELIBERATELY NEVER WRITTEN. This is a
// decision by the product owner (2026-08-21), not an unfinished mapping — do
// not "complete" it by adding one.
//
// The original billing spec asked for `P7D` on weekly lines, on the strength of the
// spike. That is wrong, and the property is misnamed for what it does. Read
// live from the portal 2026-08-21: `label: "Term"`, `type: string/text`,
// `description: "Product recurring billing duration"`. It is a CONTRACT TERM
// LENGTH, not the billing cycle — the cycle is `recurringbillingfrequency`,
// which we do send. HubSpot derives
// `hs_recurring_billing_number_of_payments` from the term, so `P7D` on a
// weekly line means a ONE-PAYMENT subscription: it takes a single $99 charge
// and then silently stops collecting. `P1M` on a monthly line is the same
// defect. The spike saw exactly that derivation and filed it as O-2 with the
// default "accept it, the line publishes either way" — it publishes, and then
// stops billing.
//
// The live evidence, all read-only 2026-08-21:
//   - of 1,200 weekly line items, 935 leave the term NULL; 258 carry
//     P7D/1-payment, 4 P546D/78, 2 P21D/3
//   - of 50 monthly line items, 44 are NULL, 5 are P3M/3-payments, and
//     exactly 1 is P1M/1-payment
//   - a real AIO account shows 17 consecutive weekly $99 invoices, i.e. the
//     open-ended behaviour that a NULL term produces
//
// Omission is also the recoverable direction, which is what settles it on a
// document that cannot be amended after publish: an open-ended subscription
// can be cancelled the moment anyone notices, whereas a term that quietly
// stopped billing is discovered weeks of lost revenue later.
//
// Omitting cannot reintroduce the spike's `BILLING_PERIOD_TO_FREQUENCY_FORM_MISMATCH`
// 400 either — that came from sending a period that CONTRADICTED the frequency
// (`P12M` on a weekly line). There is no mismatch to have when nothing is sent.
//
// The frequency allowlist below stays, though: a frequency nobody has seen in
// AIO's catalog must not reach a customer-facing quote silently.

// The only three frequencies in AIO's live quotable catalog (O-9). Total on
// purpose: `satisfies Record<BillingFrequency, boolean>` makes a newly added
// BillingFrequency a COMPILE error here, forcing someone to confirm against the
// portal how it should be quoted rather than letting it through unexamined.
const QUOTABLE_FREQUENCY = {
  one_time: true,
  weekly: true,
  monthly: true,
  biweekly: false,
  quarterly: false,
  per_six_months: false,
  annually: false,
  per_two_years: false,
  per_three_years: false,
  per_four_years: false,
  per_five_years: false,
} satisfies Record<BillingFrequency, boolean>;

/**
 * Pure: the customer-facing reason a covered line is free, or null. Needs both
 * the tag and the 100% — a tagged line with no discount (it can't happen
 * today, `applyPackageComp` forces it) must not claim to be included.
 */
export function coveredLineDescription(line: QuoteLine): string | null {
  if (!line.coveredByPackage || line.discountPercent !== 100) return null;
  return `Included with ${line.coveredByPackage}`;
}

/**
 * Pure: one QuoteLine → the line-item property bag. Throws on any frequency
 * outside AIO's quotable catalog — an unexamined frequency on a quote that
 * cannot be edited after publish is worse than refusing to build the quote.
 *
 * Never emits `hs_recurring_billing_period`; see the note above for why that
 * is deliberate.
 */
export function toLineItemProperties(line: QuoteLine, description?: string | null): Record<string, string> {
  if (!QUOTABLE_FREQUENCY[line.billingFrequency]) {
    throw new Error(
      `Unsupported billing frequency '${line.billingFrequency}' on line '${line.name}'. ` +
      `Only one_time, weekly and monthly appear in AIO's quotable catalog — confirm against ` +
      `the portal how this frequency should be quoted before putting it on a quote.`
    );
  }

  const props: Record<string, string> = {
    hs_product_id: line.hubspotProductId,
    quantity: String(line.qty),
    // PER BILLING CYCLE, never a monthly conversion — the platform products
    // bill weekly, so $99 here means $99/week.
    price: String(line.unitPrice),
  };
  if (line.billingFrequency !== "one_time") {
    props.recurringbillingfrequency = line.billingFrequency;
  }

  // The LIST price stays in `price` and the discount rides alongside it, which
  // is how the portal's own 4,997 discounted lines are shaped. `amount`,
  // `hs_total_discount` and `hs_pre_discount_amount` are CALCULATED by HubSpot
  // from these — writing them is both rejected and pointless.
  //
  // EXACTLY ONE of the two levers is ever emitted. A line carrying both is a
  // document where nobody can say what was given away; `applyLineAdjustment`
  // guarantees the QuoteLine only has one, and this is the boundary backstop.
  //
  // `discount` IS PER UNIT. Proven live 2026-10-14 by
  // `scripts/probe-cash-discount.ts`, because the portal could not answer it
  // — all 166 live line items carrying a `discount` have `quantity: 1`, where
  // per-unit and per-line agree. The probe sent price 100 × qty 3 with
  // `discount: 10` and read back `amount 270.00` / `hs_total_discount 30.00`.
  // So `QuoteLine.discountAmount` (a LINE total, which is what a rep says) is
  // divided by quantity here.
  //
  // Six decimals, and the division is EXACT at the cents anybody is charged:
  // HubSpot keeps all six and rounds the TOTAL rather than the per-unit
  // figure. Same probe: $1,000 off 7 × $999.99 → `hs_total_discount 1000.00`,
  // not a cent either side. Don't "simplify" this to 2dp — $100 off 3 units
  // would become $99.99.
  if (line.discountAmount) {
    props.discount = String(Math.round((line.discountAmount / line.qty) * 1e6) / 1e6);
  } else if (line.discountPercent) {
    props.hs_discount_percentage = String(line.discountPercent);
  }

  // WHY a covered line is free. A bare "100% off" on a $949 POS reads as a
  // promo code; "Included with QSR Kit" reads as what it is. The name can't
  // carry it (HubSpot takes the line's name from the product), so it rides in
  // the line item's own `description`. Only covered lines — a rep-typed
  // discount has no reason we know of, and inventing one would be wrong.
  //
  // A caller-supplied `description` wins. Today that is the rate-disclosure
  // line, whose text has to be THIS merchant's rates: the product's own
  // description in the portal is static and currently states 2.49%/3.50% and
  // an AMEX split that was retired on 2026-10-13, to every merchant alike.
  // The two can't collide — a disclosure line is never package-covered.
  const label = description ?? coveredLineDescription(line);
  if (label) props.description = label;

  // Delayed billing start. `hs_billing_start_delay_type` is the DISCRIMINATOR —
  // it names which of the sibling properties HubSpot reads, so the value and
  // the type must be written together or the delay is silently ignored.
  //
  // Guarded on frequency as well as presence, and this backstop MATTERS: a
  // dated one-time line makes the quote unpublishable, `400
  // NON_RECURRING_FUTURE_BILLED_LI_NOT_ALLOWED` (proven live 2026-10-12 — see
  // the CLAUDE.md entry). HubSpot's own draft `hs_quote_amount` happily defers
  // such a line, so nothing before the publish call reveals the problem.
  // `applyLineAdjustment` strips the field; this is the last guard on the side
  // of the boundary that talks to HubSpot.
  if (line.billingStart && line.billingFrequency !== "one_time") {
    if (line.billingStart.mode === "date") {
      props.hs_billing_start_delay_type = "hs_recurring_billing_start_date";
      props.hs_recurring_billing_start_date = line.billingStart.date;
    } else {
      props.hs_billing_start_delay_type = "hs_billing_start_delay_days";
      props.hs_billing_start_delay_days = String(line.billingStart.days);
    }
  }

  return props;
}

// ── Quote property bags ─────────────────────────────────────────────────────

export type DraftQuoteInput = {
  title: string;
  /** yyyy-MM-dd. hs_expiration_date is a date-typed property (verified live). */
  expirationDate: string;
  /**
   * The Order Form terms, as HTML (`quoteTermsFor`). Written at create because
   * the API, unlike HubSpot's own editor, copies no template terms onto a quote.
   */
  terms: string;
};

/**
 * Pure: the create-time property bag for a DRAFT quote.
 *
 * `hs_sender_email` and `hs_status` are deliberately ABSENT — both belong to
 * the publish PATCH, and hs_sender_email is a publish-time requirement, not a
 * create-time one. `hs_esign_enabled` is never written at all: it is derived
 * from hs_acceptance_method and silently ignores writes. `hs_quote_auth_method`
 * is left at the portal default `public_access`, which is how AIO shares quotes
 * today (confirmed on every live quote read).
 */
export function draftQuoteProperties(input: DraftQuoteInput): Record<string, string | boolean> {
  return {
    hs_template_type: "CPQ_QUOTE",
    hs_title: input.title,
    hs_expiration_date: input.expirationDate,
    hs_terms: input.terms,
    // The three that turn the quote into a checkout. hs_billing_enabled is what
    // makes HubSpot create the subscription; hs_store_payment_method_at_checkout
    // is what makes the stored ACH method reusable for the recurring charges.
    hs_billing_enabled: true,
    hs_payment_enabled: true,
    hs_store_payment_method_at_checkout: true,
    // Enum AUTO_PAYMENTS|MANUAL_PAYMENTS. NOT the subscription object's
    // `automatic_payments` spelling, which 400s here.
    hs_collection_process: "AUTO_PAYMENTS",
    // print_and_sign (the default) is incompatible with hs_payment_enabled, and
    // forcing esignature is what makes the signer association (702) mandatory.
    hs_acceptance_method: "esignature",
    // enumeration/checkbox: ACH|CREDIT_OR_DEBIT_CARD|SEPA|BACS|PADS. ACH was the
    // only value until 2026-11-02, when the product owner allowed cards too
    // (HubSpot's 4% "Credit Card Surcharge" checkout fee applies to card
    // payments only). Never write the sibling hs_allowed_commerce_payment_methods
    // — it is derived.
    hs_allowed_payment_methods: "ACH;CREDIT_OR_DEBIT_CARD",
  };
}

/**
 * Pure: the publish PATCH bag, and nothing else. `hs_sender_email` is the
 * OWNING REP's address, per quote — the live portal shows a different rep on
 * every quote, never a shared mailbox. The publish 400s without it.
 */
export function publishQuoteProperties(
  senderEmail: string,
  senderFirstName?: string,
  senderLastName?: string
): Record<string, string> {
  const props: Record<string, string> = {
    hs_sender_email: senderEmail,
    hs_status: "APPROVAL_NOT_NEEDED",
  };
  if (senderFirstName) props.hs_sender_firstname = senderFirstName;
  if (senderLastName) props.hs_sender_lastname = senderLastName;
  return props;
}

// ── Line-item reconciliation ────────────────────────────────────────────────

export type LineItemReconciliation = {
  /** Existing line items to leave alone, each paired with the `nextLines` index it covers. */
  keep: Array<{ lineItemId: string; nextIndex: number }>;
  /** `nextLines` entries needing a fresh line item, in order. */
  create: Array<{ nextIndex: number; line: QuoteLine }>;
  /** Existing line-item ids no longer on the quote. Delete these. */
  delete: string[];
};

// A line item's identity for reconciliation purposes. Quantity and price are
// part of it deliberately: there is no line-item PATCH in this adapter, so a
// qty or price change is a delete-and-recreate rather than an in-place edit.
// That is only ever done while the quote is a DRAFT.
//
// The discount and the billing start are part of it for the same reason, and
// leaving them out would be worse than leaving out the price: both are
// invisible in the line's name and quantity, so a rep who comped an install on
// a re-save would see the right preview while the DRAFT quietly kept the
// original full-price line item.
function lineItemKey(line: QuoteLine): string {
  const start = line.billingStart
    ? line.billingStart.mode === "date" ? `d:${line.billingStart.date}` : `n:${line.billingStart.days}`
    : "";
  return [
    line.hubspotProductId, line.qty, line.unitPrice, line.billingFrequency,
    line.discountPercent ?? 0, start,
    // The label is a property of the line item too, and a draft saved before
    // labels existed would otherwise keep its unlabeled line items on re-save.
    coveredLineDescription(line) ?? "",
  ].join("|");
}

/**
 * Pure: what a DRAFT re-save should do to the quote's line items. Without this
 * a second save duplicates every line — which on a quote carrying a $999
 * install and a weekly platform fee is a real, invoiceable error.
 *
 * `existingIds` are the ids created from `previousLines`, in that order. A
 * SHORTER id list is the partial-create case: the
 * unpaired previous lines simply have nothing to keep. A LONGER one means
 * stale ids we can no longer attribute — those go straight to `delete`.
 */
export function planLineItemReconciliation(
  existingIds: string[] | null | undefined,
  previousLines: QuoteLine[] | null | undefined,
  nextLines: QuoteLine[]
): LineItemReconciliation {
  const ids = existingIds ?? [];
  const previous = previousLines ?? [];

  // key → the ids still available to be reused, oldest first. A multimap, not a
  // map: two identical lines (same product, qty and price) are legitimate and
  // must each keep their own line item.
  const available = new Map<string, string[]>();
  for (let i = 0; i < previous.length && i < ids.length; i++) {
    const key = lineItemKey(previous[i]);
    const pool = available.get(key);
    if (pool) pool.push(ids[i]);
    else available.set(key, [ids[i]]);
  }

  const keep: LineItemReconciliation["keep"] = [];
  const create: LineItemReconciliation["create"] = [];
  nextLines.forEach((line, nextIndex) => {
    const reused = available.get(lineItemKey(line))?.shift();
    if (reused) keep.push({ lineItemId: reused, nextIndex });
    else create.push({ nextIndex, line });
  });

  const kept = new Set(keep.map(k => k.lineItemId));
  return { keep, create, delete: ids.filter(id => !kept.has(id)) };
}

// ── Quote templates ─────────────────────────────────────────────────────────
// Attached by v4 association typeId 286 to object type `quote_template`
// (0-14 → 0-64, HUBSPOT_DEFINED, verified live). Which template a quote uses is
// admin-configurable rather than hardcoded: the portal carries several active
// ones ("AIO Quote v3", "Marketing Only Quote", "Hardware Addition Quote"),
// inactive predecessors, and at least one named "DON'T USE …" — so the choice
// has to be a human's, made against current names.

export type QuoteTemplate = { id: string; name: string; active: boolean; templateType: string | null };

const QUOTE_TEMPLATE_PROPS = ["hs_name", "hs_active", "hs_template_type"];

/**
 * Every quote template in the portal, INCLUDING inactive ones — the caller
 * filters. An admin whose configured template was deactivated needs to see it
 * in the list to understand why quotes stopped looking right, rather than have
 * it silently vanish.
 *
 * Note `hs_template_type` here is the template object's own enum
 * (INITIAL|CHANGE|RENEWAL) and is unrelated to the QUOTE property of the same
 * name, which is CPQ_QUOTE.
 */
export async function listQuoteTemplates(): Promise<QuoteTemplate[]> {
  const templates: QuoteTemplate[] = [];
  let after: string | undefined;

  do {
    const params = new URLSearchParams({ limit: "100", properties: QUOTE_TEMPLATE_PROPS.join(",") });
    if (after) params.set("after", after);
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/quote_template?${params}`, {
      headers: billingHeaders(),
    });
    if (!res.ok) throw hubspotErr("HubSpot quote template list failed", res.status, await res.text());
    const data = await res.json() as {
      results?: Array<{ id: string; properties: Record<string, string | null> }>;
      paging?: { next?: { after?: string } };
    };
    for (const row of data.results ?? []) {
      templates.push({
        id: row.id,
        name: clean(row.properties.hs_name) || "(unnamed template)",
        active: row.properties.hs_active === "true",
        templateType: clean(row.properties.hs_template_type),
      });
    }
    after = data.paging?.next?.after;
    if (after) await sleep(REQUEST_SPACING_MS);
  } while (after);

  return templates.sort((a, b) => a.name.localeCompare(b.name));
}

// ── Owners ──────────────────────────────────────────────────────────────────
//
// `hs_sender_email` is the only reason this exists.
//
// HubSpot does not validate that property. The 2026-08-24 gate run published a
// live quote with `rep@aioapp.com` — a seeded dev row that is not a portal
// user, not a mailbox, not anything — and HubSpot accepted it in silence: no
// 400, no warning, nothing to find afterwards. Which means a typo, a personal
// address, or a fake seed row sends a real merchant their quote "from" an
// address nobody owns and nobody can reply to, on a document that cannot be
// edited, voided or re-sent. Checking the address against the portal's own
// user list before the door opens is the only thing that can catch it.

export type HubspotOwner = {
  id: string;
  /** HubSpot's own spelling of the address — this is what goes on the quote. */
  email: string;
  firstName: string | null;
  lastName: string | null;
};

/**
 * The ACTIVE portal owner with this email, or null if the portal has none.
 *
 * Archived owners are excluded, which is HubSpot's own default for this
 * endpoint and the behaviour we want: a deactivated user is exactly the wrong
 * sender, because their address may no longer receive the merchant's reply.
 *
 * THROWS on any non-2xx, including the 403 a private app without
 * `crm.objects.owners.read` gets. "We could not check" is not "it is fine" —
 * the caller turns the throw into a refusal that names the missing scope,
 * rather than opening the one-way door on an unverified sender.
 */
export async function findOwnerByEmail(email: string): Promise<HubspotOwner | null> {
  const address = email.trim().toLowerCase();
  if (!address) return null;

  // The `email` query param is an exact-match filter, not a search — no
  // fuzzy matching to second-guess, which is what makes this a real check.
  const params = new URLSearchParams({ email: address, limit: "1" });
  const res = await fetchWithRetry(`${BASE}/crm/v3/owners/?${params}`, { headers: billingHeaders() });
  if (!res.ok) throw hubspotErr(`HubSpot owner lookup for ${address} failed`, res.status, await res.text());

  const data = await res.json() as {
    results?: Array<{ id: string; email?: string | null; firstName?: string | null; lastName?: string | null }>;
  };
  const owner = data.results?.[0];
  if (!owner) return null;
  return {
    id: owner.id,
    email: clean(owner.email) ?? address,
    firstName: clean(owner.firstName),
    lastName: clean(owner.lastName),
  };
}

// ── Contact ─────────────────────────────────────────────────────────────────

export type QuoteContactInput = { firstName: string; lastName: string; email: string; phone?: string };

export async function findContactIdByEmail(email: string): Promise<string | null> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/contacts/search`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({
      filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: email }] }],
      properties: ["email"],
      limit: 1,
    }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot contact search for ${email} failed`, res.status, await res.text());
  const data = await res.json() as { results?: Array<{ id: string }> };
  return data.results?.[0]?.id ?? null;
}

/**
 * The Contact the quote associates (69) and takes as signer (702). Searched by
 * email FIRST so a merchant already in AIO's CRM is not duplicated — this
 * contact receives the e-signature request and the payment receipt, so a
 * duplicate is a real-world "why did I get two of these" problem, not just
 * untidy data.
 *
 * Also the reason the create path is retry-safe: a rerun of a failed quote
 * build finds the contact it already made instead of making a second one.
 */
export async function ensureQuoteContact(input: QuoteContactInput): Promise<string> {
  const email = input.email.trim().toLowerCase();
  if (!email) {
    throw new Error(
      "ensureQuoteContact: an email is required — it is both the dedupe key and where HubSpot sends the e-signature request"
    );
  }

  const existing = await findContactIdByEmail(email);
  if (existing) return existing;

  const props: Record<string, string> = { email };
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  if (firstName) props.firstname = firstName;
  if (lastName) props.lastname = lastName;
  const phone = input.phone?.trim();
  if (phone) props.phone = phone;

  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/contacts`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: props }),
  });
  // 409 CONFLICT means someone else created this email between our search and
  // our POST. Re-search rather than failing the quote build — the contact we
  // wanted now exists, it just wasn't us who made it.
  if (res.status === 409) {
    const raced = await findContactIdByEmail(email);
    if (raced) return raced;
    throw hubspotErr(`HubSpot contact create for ${email} conflicted but no contact was found`, res.status, await res.text());
  }
  if (!res.ok) throw hubspotErr(`HubSpot contact create for ${email} failed`, res.status, await res.text());
  const data = await res.json() as { id: string };
  return data.id;
}

/**
 * A single Contact's current record, by id — the baseline `syncBillingContact`
 * (actions/prospects.ts) diffs the rep's typed values against before deciding
 * what to PATCH. Narrower than `listCompanyContacts`/`listDealContacts` (which
 * read a whole roster off an association): this is one id, read fresh at
 * submit time rather than reused from whatever the dropdown loaded minutes
 * earlier, so a contact edited elsewhere in the meantime doesn't get its
 * changes silently clobbered by a stale comparison.
 */
export async function getContactById(
  contactId: string
): Promise<Pick<HubspotContact, "firstName" | "lastName" | "jobTitle" | "email" | "phone"> | null> {
  const res = await fetchWithRetry(
    `${BASE}/crm/v3/objects/contacts/${contactId}?properties=${CONTACT_PROPS.join(",")}`,
    { headers: billingHeaders() }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw hubspotErr(`HubSpot contact ${contactId} read failed`, res.status, await res.text());
  const data = await res.json() as { properties: Record<string, string | null> };
  const p = data.properties;
  return {
    firstName: clean(p.firstname),
    lastName: clean(p.lastname),
    jobTitle: clean(p.jobtitle),
    email: clean(p.email),
    phone: clean(p.phone) ?? clean(p.mobilephone),
  };
}

/** Only the properties `updateContactDetails` is allowed to touch — see its own comment. */
export type ContactDetailsPatch = Partial<{ firstname: string; lastname: string; jobtitle: string; phone: string }>;

/**
 * A narrow PATCH onto an EXISTING Contact — only the properties the caller
 * actually supplies. Built for the billing contact's "overwrite in HS"
 * (2026-10-13): unlike `ensureQuoteContact`, which only finds-or-creates, a
 * rep picking an existing contact and then editing a field here is expected
 * to push that edit back — but narrowly, never a blanket rewrite of a record
 * EasyOB didn't populate. `email` is deliberately NOT a patchable property:
 * it is the lookup key everywhere else in this file (`findContactIdByEmail`,
 * `ensureQuoteContact`), so "changing" it means addressing a different
 * contact next time, not editing this one. An empty patch makes no call.
 */
export async function updateContactDetails(contactId: string, patch: ContactDetailsPatch): Promise<void> {
  if (Object.keys(patch).length === 0) return;
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/contacts/${contactId}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: patch }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot contact ${contactId} update failed`, res.status, await res.text());
}

// ── Line-item network calls ─────────────────────────────────────────────────

/**
 * One line item per quote line, ids returned in input order.
 *
 * Created one at a time so the returned ids are unambiguously in input order
 * (a batch response's ordering is not contractual, and `lineItemIds` is
 * order-significant — it is what reconciliation pairs against). If a create
 * fails partway, the ones already made are deleted before throwing: a line item
 * with no quote association is invisible in the CRM, so leaving it behind
 * leaves litter nobody can find, and the caller has no id to clean up with.
 */
export async function createQuoteLineItems(
  lines: QuoteLine[],
  /**
   * Line-item descriptions the CALLER wants written, keyed by product id —
   * today just the rate-disclosure line's rates (see `toLineItemProperties`).
   * Everything absent from here keeps whatever the line itself implies.
   */
  descriptions: Record<string, string> = {}
): Promise<string[]> {
  const created: string[] = [];
  for (const line of lines) {
    // Throws before any network call on an unsupported frequency.
    const properties = toLineItemProperties(line, descriptions[line.hubspotProductId]);
    let res: Response;
    try {
      res = await fetchWithRetry(`${BASE}/crm/v3/objects/line_items`, {
        method: "POST",
        headers: billingHeaders(),
        body: JSON.stringify({ properties }),
      });
    } catch (err) {
      await discardLineItems(created);
      throw err;
    }
    if (!res.ok) {
      const body = await res.text();
      await discardLineItems(created);
      throw hubspotErr(`HubSpot line item create failed for '${line.name}'`, res.status, body);
    }
    const data = await res.json() as { id: string };
    created.push(data.id);
  }
  return created;
}

/**
 * Copies of the one-time (invoiced) lines, created straight onto the DEAL
 * (association 20, line item → deal). Under split billing those lines live on
 * the one-time invoice, so HubSpot's quote→deal line copy never carries them
 * and the deal's Hardware Revenue / Total Hardware Discount rollups (sums over
 * the deal's `inventory` line items) stayed empty. Product owner, 2026-10-30.
 * Cleans up after itself on a failed create, like createQuoteLineItems.
 */
export async function createDealLineItems(dealId: string, lines: QuoteLine[]): Promise<string[]> {
  const created: string[] = [];
  for (const line of lines) {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/line_items`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({
        properties: toLineItemProperties(line),
        associations: [{
          to: { id: dealId },
          types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: LINE_ITEM_TO_DEAL }],
        }],
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      await discardLineItems(created);
      throw hubspotErr(`HubSpot deal line item create failed for '${line.name}'`, res.status, body);
    }
    created.push((await res.json() as { id: string }).id);
  }
  return created;
}

// Verified live 2026-10-30 (v4 associations/line_items/deals/labels).
const LINE_ITEM_TO_DEAL = 20;

export type DealLineItem = { id: string; productId: string | null; recurring: boolean };

/**
 * Every line item on a deal, with just enough to tell whether a one-time
 * invoice line is already there (see lib/billing/dealOneTimeLines.ts).
 */
export async function listDealLineItems(dealId: string): Promise<DealLineItem[]> {
  const ids = (await batchAssociationIds("deals", "line_items", [dealId], billingHeaders)).get(dealId) ?? [];
  const out: DealLineItem[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/line_items/batch/read`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({
        properties: ["hs_product_id", "recurringbillingfrequency"],
        inputs: ids.slice(i, i + 100).map(id => ({ id })),
      }),
    });
    if (!res.ok) throw hubspotErr(`HubSpot deal ${dealId} line item read failed`, res.status, await res.text());
    const data = await res.json() as { results?: Array<{ id: string; properties?: Record<string, string | null> }> };
    for (const r of data.results ?? []) {
      out.push({
        id: r.id,
        productId: r.properties?.hs_product_id || null,
        recurring: Boolean(r.properties?.recurringbillingfrequency),
      });
    }
  }
  return out;
}

// Best-effort cleanup of line items we created and are about to forget about.
// Never throws — it runs on a path that is already failing, and the original
// error is the one worth reporting.
async function discardLineItems(ids: string[]): Promise<void> {
  for (const id of ids) {
    try {
      await deleteQuoteLineItem(id);
    } catch (err) {
      console.error("createQuoteLineItems: failed to clean up orphan line item", id, err);
    }
  }
}

/** Deletes one quote-side line item. Only ever called while the quote is a DRAFT. */
export async function deleteQuoteLineItem(lineItemId: string): Promise<void> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/line_items/${lineItemId}`, {
    method: "DELETE",
    headers: billingHeaders(),
  });
  // Already gone is the outcome we wanted — a retry of a partly-completed
  // reconciliation must not fail on the lines it already removed.
  if (res.status === 404) return;
  if (!res.ok) throw hubspotErr(`HubSpot line item ${lineItemId} delete failed`, res.status, await res.text());
}

// ── Quote network calls ─────────────────────────────────────────────────────

// hs_quote_esign_status is the SIGNATURE half, and it moves independently of
// the payment half: a merchant can sign the hosted quote and then abandon the
// checkout, leaving SIGNED + PENDING. Observed live 2026-09-25 on quote
// 330655913691. Without it that merchant is indistinguishable from one who
// never opened the link, and the only thing we could tell them is "finish
// signing" — which they already did.
const QUOTE_SNAPSHOT_PROPS = [
  "hs_status", "hs_quote_link", "hs_payment_status", "hs_payment_date", "hs_quote_esign_status",
];

/**
 * POSTs the DRAFT quote. The slug exists at create (so the public URL is
 * predictable) but `hs_quote_link` does NOT — that only populates at publish.
 * The slug read is best-effort: it is informational, and failing the quote
 * build over it would be absurd.
 */
export async function createDraftQuote(
  props: Record<string, string | boolean>
): Promise<{ quoteId: string; slug: string | null }> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/quotes`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: props }),
  });
  if (!res.ok) throw hubspotErr("HubSpot draft quote create failed", res.status, await res.text());
  const data = await res.json() as { id: string; properties?: Record<string, string | null> };

  let slug = clean(data.properties?.hs_slug);
  if (!slug) {
    try {
      const read = await fetchWithRetry(`${BASE}/crm/v3/objects/quotes/${data.id}?properties=hs_slug`, {
        headers: billingHeaders(),
      });
      if (read.ok) {
        const body = await read.json() as { properties?: Record<string, string | null> };
        slug = clean(body.properties?.hs_slug);
      }
    } catch (err) {
      console.warn("createDraftQuote: slug read-back failed", data.id, err);
    }
  }
  return { quoteId: data.id, slug: slug ?? null };
}

/**
 * PATCHes a DRAFT quote's properties. Enforces nothing itself — the caller owns
 * the "draft only" precondition. A published quote answers 400 LOCKED here, and
 * that is not something to paper over: reaching this call on a published quote
 * is a caller bug, not a recoverable state.
 */
export async function updateDraftQuote(
  quoteId: string,
  props: Record<string, string | boolean>
): Promise<void> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/quotes/${quoteId}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: props }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot quote ${quoteId} update failed`, res.status, await res.text());
}

export type QuoteAssociation = {
  toObjectType: "deals" | "contacts" | "line_items" | "quote_template";
  toObjectId: string;
  associationTypeId: number;
};

/**
 * v4 association PUT, one per pair. Idempotent, which is what makes a
 * half-finished quote build safe to rerun: the retry re-PUTs every association
 * and the ones already present are no-ops.
 *
 * Never create deal↔quote 1393 ("Deal with Primary Quote") — HubSpot adds that
 * itself at publish.
 */
export async function associateQuote(quoteId: string, assocs: QuoteAssociation[]): Promise<void> {
  for (let i = 0; i < assocs.length; i++) {
    const assoc = assocs[i];
    const res = await fetchWithRetry(
      `${BASE}/crm/v4/objects/quotes/${quoteId}/associations/${assoc.toObjectType}/${assoc.toObjectId}`,
      {
        method: "PUT",
        headers: billingHeaders(),
        body: JSON.stringify([
          { associationCategory: "HUBSPOT_DEFINED", associationTypeId: assoc.associationTypeId },
        ]),
      }
    );
    if (!res.ok) {
      throw hubspotErr(
        `HubSpot quote ${quoteId} → ${assoc.toObjectType} ${assoc.toObjectId} (type ${assoc.associationTypeId}) association failed`,
        res.status, await res.text()
      );
    }
    if (i + 1 < assocs.length) await sleep(REQUEST_SPACING_MS);
  }
}

// HUBSPOT_DEFINED deal → contact, unlabeled (verified live: the only pair in
// the label registry for that direction).
export const DEAL_TO_CONTACT_ASSOCIATION_TYPE_ID = 3;

/**
 * Puts the quote's contact on the deal too, so a rep opening the deal sees the
 * person who signed. Best-effort by design: it is CRM tidiness, and failing the
 * quote build over it would trade a working quote for a missing sidebar row.
 */
export async function associateDealToContact(dealId: string, contactId: string): Promise<void> {
  try {
    const res = await fetchWithRetry(
      `${BASE}/crm/v4/objects/deals/${dealId}/associations/contacts/${contactId}`,
      {
        method: "PUT",
        headers: billingHeaders(),
        body: JSON.stringify([
          {
            associationCategory: "HUBSPOT_DEFINED",
            associationTypeId: DEAL_TO_CONTACT_ASSOCIATION_TYPE_ID,
          },
        ]),
      }
    );
    if (!res.ok) {
      console.warn("associateDealToContact: failed", dealId, contactId, res.status, await res.text());
    }
  } catch (err) {
    console.warn("associateDealToContact: errored", dealId, contactId, err);
  }
}

// contact → company labels, read from the portal's label registry 2026-10-28.
// "Business Owner" is USER_DEFINED; "Billing Contact" is HubSpot's own.
export const CONTACT_TO_COMPANY_LABELS = {
  owner: { associationCategory: "USER_DEFINED", associationTypeId: 3 },
  billing: { associationCategory: "HUBSPOT_DEFINED", associationTypeId: 931 },
} as const;

/**
 * Put a Contact on the Company with the given labels. A v4 PUT adds labels
 * and keeps any the pair already had, so re-running it is harmless.
 */
export async function associateContactToCompany(
  contactId: string,
  companyId: string,
  roles: Array<keyof typeof CONTACT_TO_COMPANY_LABELS>,
): Promise<void> {
  if (!roles.length) return;
  const res = await fetchWithRetry(
    `${BASE}/crm/v4/objects/contacts/${contactId}/associations/companies/${companyId}`,
    {
      method: "PUT",
      headers: billingHeaders(),
      body: JSON.stringify(roles.map(role => CONTACT_TO_COMPANY_LABELS[role])),
    }
  );
  if (!res.ok) throw hubspotErr(`HubSpot contact ${contactId} → company ${companyId} association failed`, res.status, await res.text());
}

export type QuoteSnapshot = {
  quoteId: string;
  status: string | null;
  quoteLink: string | null;
  paymentStatus: string | null;
  paymentDate: string | null;
  /** hs_quote_esign_status: NO_ESIGN_STATUS | PENDING_SIGNATURE | SIGNED. */
  esignStatus: string | null;
};

function toQuoteSnapshot(quoteId: string, props: Record<string, string | null> | undefined): QuoteSnapshot {
  return {
    quoteId,
    status: clean(props?.hs_status),
    quoteLink: clean(props?.hs_quote_link),
    paymentStatus: clean(props?.hs_payment_status),
    paymentDate: clean(props?.hs_payment_date),
    esignStatus: clean(props?.hs_quote_esign_status),
  };
}

export async function getQuoteSnapshot(quoteId: string): Promise<QuoteSnapshot | null> {
  const res = await fetchWithRetry(
    `${BASE}/crm/v3/objects/quotes/${quoteId}?properties=${QUOTE_SNAPSHOT_PROPS.join(",")}`,
    { headers: billingHeaders() }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw hubspotErr(`HubSpot quote ${quoteId} read failed`, res.status, await res.text());
  const data = await res.json() as { properties?: Record<string, string | null> };
  return toQuoteSnapshot(quoteId, data.properties);
}

// hs_quote_link populates ~3s after the publish PATCH lands. One wait, one
// re-read, no poll loop — a loop here would turn a 3-second lag into a request
// that hangs for as long as HubSpot is slow, on the click a rep is watching.
const QUOTE_LINK_SETTLE_MS = 3000;

export type PublishedQuote = {
  quoteId: string;
  status: string;
  quoteLink: string | null;
  paymentStatus: string | null;
  /** True when HubSpot answered LOCKED, i.e. this quote was already published. */
  alreadyPublished: boolean;
};

/**
 * THE ONE-WAY DOOR. Sets hs_sender_email + hs_status: APPROVAL_NOT_NEEDED, then
 * reads hs_quote_link back once, waits ~3s and reads once more if it is still
 * empty. After this returns, the quote cannot be edited, deleted or voided
 * through the API.
 *
 * Deliberately NOT wrapped in fetchWithRetry: a retried publish is a second
 * irreversible act, and the only thing a retry could fix is a 429 — which
 * would have to be answered by re-reading state, not by pushing again.
 *
 * 400 LOCKED means ALREADY PUBLISHED, and is treated as success. That is what
 * makes a crashed publish recoverable: if HubSpot accepted the publish but the
 * DB write never landed, the rerun's PATCH gets LOCKED, falls through to the
 * read, and persists the state that was true all along. Without this rule the
 * application would be permanently stuck holding a published quote it believes
 * is a draft.
 */
export async function publishQuote(
  quoteId: string,
  sender: { email: string; firstName?: string; lastName?: string }
): Promise<PublishedQuote> {
  const props = publishQuoteProperties(sender.email, sender.firstName, sender.lastName);

  const res = await fetch(`${BASE}/crm/v3/objects/quotes/${quoteId}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: props }),
  });

  let alreadyPublished = false;
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 400 && body.includes("LOCKED")) {
      alreadyPublished = true;
    } else {
      throw hubspotErr(`HubSpot quote ${quoteId} publish failed`, res.status, body);
    }
  }

  let snapshot = await getQuoteSnapshot(quoteId);
  if (!snapshot?.quoteLink) {
    await sleep(QUOTE_LINK_SETTLE_MS);
    snapshot = (await getQuoteSnapshot(quoteId)) ?? snapshot;
  }
  if (!snapshot) {
    // The PATCH succeeded (or was LOCKED) but the quote can't be read. Say so
    // plainly rather than returning a fabricated snapshot — the caller must
    // report an UNKNOWN outcome and offer a re-check, never a failure, because
    // HubSpot may well have published it.
    throw new Error(
      `HubSpot quote ${quoteId} was published but could not be read back — its state is UNKNOWN. Re-check status; do NOT publish again.`
    );
  }

  return {
    quoteId,
    // Non-null by the type. An unreadable hs_status on a quote that just
    // published is not something to silently render as an empty string.
    status: snapshot.status ?? "UNKNOWN",
    quoteLink: snapshot.quoteLink,
    paymentStatus: snapshot.paymentStatus,
    alreadyPublished,
  };
}

// ── One-time invoices ───────────────────────────────────────────────────────
// Hardware, install and training are billed on an invoice EasyOB builds and
// opens when the quote is published; staff charge it in HubSpot (2026-10-23). Association type ids read from
// /crm/v4/associations/invoices/{to}/labels on 2026-10-22 (HUBSPOT_DEFINED,
// unlabeled) — see scripts/probe-invoice.ts.
export const INVOICE_TO_CONTACT = 177;
export const INVOICE_TO_COMPANY = 179;
export const INVOICE_TO_DEAL = 175;
export const INVOICE_TO_LINE_ITEM = 409;

/**
 * A new invoice's properties. Created as a draft, then opened by
 * `openInvoice`; staff charge it in HubSpot when AIO chooses (product owner,
 * 2026-10-23). ACH only, like the quote — HubSpot's default is ACH + card, and
 * the probe on 878578016996 confirmed both properties take these values.
 * Dated today and due on receipt.
 *
 * `installments` (payment plan, 2026-10-27): HubSpot has no installment API
 * scope, so those merchants get "Send invoice to request payment" with every
 * online method on, Affirm included (`hs_allowed_commerce_payment_methods`,
 * the "Accept online payments" boxes). Klarna is off (product owner, 2026-10-29:
 * "turn off klarna keep affirm"). HubSpot rejects buy-now-pay-later together
 * with `hs_allow_partial_payments`, so partial payments stays off.
 */
export function draftInvoiceProperties(invoiceDate: string, opts: { installments?: boolean } = {}): Record<string, string> {
  const base = {
    hs_currency: "USD",
    hs_invoice_date: invoiceDate,
    hs_due_date: invoiceDate,
  };
  if (opts.installments) {
    return {
      ...base,
      hs_allowed_payment_methods: "ach;credit_or_debit_card",
      hs_allowed_commerce_payment_methods: "CARD;ACH;AFFIRM",
      hs_payment_collection_option: "request_payment",
    };
  }
  return { ...base, hs_allowed_payment_methods: "ach", hs_allowed_commerce_payment_methods: "ACH" };
}

export async function createDraftInvoice(props: Record<string, string>): Promise<string> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/invoices`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: props }),
  });
  if (!res.ok) throw hubspotErr("HubSpot draft invoice create failed", res.status, await res.text());
  const data = await res.json() as { id: string };
  return data.id;
}

/**
 * hs_invoice_status: open. Gives the invoice a working hs_invoice_link and
 * sends nothing — HubSpot emails only from its own UI. Probe 2026-10-23: open
 * is accepted, and an open invoice is still editable through the API, so this
 * is not a one-way door. Re-opening an open invoice is a harmless repeat.
 */
export async function openInvoice(invoiceId: string): Promise<void> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/invoices/${invoiceId}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: { hs_invoice_status: "open" } }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot invoice ${invoiceId} open failed`, res.status, await res.text());
}

export type InvoiceAssociation = {
  toObjectType: "contacts" | "companies" | "deals" | "line_items";
  toObjectId: string;
  associationTypeId: number;
};

/** v4 association PUT, one per pair — idempotent, like `associateQuote`. */
export async function associateInvoice(invoiceId: string, assocs: InvoiceAssociation[]): Promise<void> {
  for (let i = 0; i < assocs.length; i++) {
    const assoc = assocs[i];
    const res = await fetchWithRetry(
      `${BASE}/crm/v4/objects/invoices/${invoiceId}/associations/${assoc.toObjectType}/${assoc.toObjectId}`,
      {
        method: "PUT",
        headers: billingHeaders(),
        body: JSON.stringify([
          { associationCategory: "HUBSPOT_DEFINED", associationTypeId: assoc.associationTypeId },
        ]),
      }
    );
    if (!res.ok) {
      throw hubspotErr(
        `HubSpot invoice ${invoiceId} → ${assoc.toObjectType} ${assoc.toObjectId} (type ${assoc.associationTypeId}) association failed`,
        res.status, await res.text()
      );
    }
    if (i + 1 < assocs.length) await sleep(REQUEST_SPACING_MS);
  }
}

export type InvoiceSnapshot = {
  invoiceId: string;
  /** hs_invoice_status: draft | open | paid | voided. */
  status: string | null;
  paymentStatus: string | null;
  balanceDue: number | null;
  invoiceLink: string | null;
};

const INVOICE_SNAPSHOT_PROPS = ["hs_invoice_status", "hs_payment_status", "hs_balance_due", "hs_invoice_link"];

export async function getInvoiceSnapshot(invoiceId: string): Promise<InvoiceSnapshot | null> {
  const res = await fetchWithRetry(
    `${BASE}/crm/v3/objects/invoices/${invoiceId}?properties=${INVOICE_SNAPSHOT_PROPS.join(",")}`,
    { headers: billingHeaders() }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw hubspotErr(`HubSpot invoice ${invoiceId} read failed`, res.status, await res.text());
  const data = await res.json() as { properties?: Record<string, string | null> };
  const props = data.properties;
  return {
    invoiceId,
    status: clean(props?.hs_invoice_status),
    paymentStatus: clean(props?.hs_payment_status),
    balanceDue: num(props?.hs_balance_due),
    invoiceLink: clean(props?.hs_invoice_link),
  };
}

// ── Subscriptions ───────────────────────────────────────────────────────────
// Quote → subscription is v4 association typeId 304 (reverse 303), verified
// against 45 of the 46 paid quotes in the live portal. Keyed on the QUOTE, not
// the deal: a reused deal can carry subscriptions from earlier quotes, and
// "deal-associated, newest wins" would attach the wrong one.
const QUOTE_TO_SUBSCRIPTION_ASSOCIATION_TYPE_ID = 304;

const SUBSCRIPTION_PROPS = [
  "hs_status",
  "hs_payment_method",
  "hs_recurring_billing_frequency",
  "hs_recurring_billing_start_date",
  "hs_mrr",
  "hs_next_payment_due_date",
  "hs_last_payment_status",
  "hs_number_of_completed_payments",
  "hs_total_collected_amount",
];

function num(v: string | null | undefined): number | null {
  const t = clean(v);
  if (t === null) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function toSubscriptionSnapshot(
  subscriptionId: string,
  props: Record<string, string | null> | undefined
): HubspotSubscriptionSnapshot {
  return {
    subscriptionId,
    status: clean(props?.hs_status),
    paymentMethod: clean(props?.hs_payment_method),
    billingFrequency: clean(props?.hs_recurring_billing_frequency),
    billingStartDate: clean(props?.hs_recurring_billing_start_date),
    mrr: num(props?.hs_mrr),
    nextPaymentDueDate: clean(props?.hs_next_payment_due_date),
    lastPaymentStatus: clean(props?.hs_last_payment_status),
    completedPayments: num(props?.hs_number_of_completed_payments),
    totalCollected: num(props?.hs_total_collected_amount),
  };
}

/**
 * Every subscription HubSpot created from this quote's checkout. PLURAL: one
 * per distinct recurringbillingfrequency on the quote, so AIO's usual
 * weekly-platform-plus-monthly-add-on quote yields two.
 *
 * Empty is a normal, meaningful answer — the customer hasn't checked out yet,
 * or the quote carried only one-time charges and there was nothing to make a
 * subscription from.
 */
export async function findSubscriptionsForQuote(quoteId: string): Promise<HubspotSubscriptionSnapshot[]> {
  const assocRes = await fetchWithRetry(
    `${BASE}/crm/v4/objects/quotes/${quoteId}/associations/subscriptions`,
    { headers: billingHeaders() }
  );
  if (assocRes.status === 404) return [];
  if (!assocRes.ok) {
    throw hubspotErr(`HubSpot quote ${quoteId} subscription associations read failed`, assocRes.status, await assocRes.text());
  }
  const assocData = await assocRes.json() as {
    results?: Array<{ toObjectId?: number | string; associationTypes?: Array<{ typeId?: number }> }>;
  };

  // Filter on 304 rather than taking every association: it is the checkout-born
  // pair specifically, and a subscription reaching the quote by some other
  // route is not this quote's billing outcome.
  const ids = (assocData.results ?? [])
    .filter(r => (r.associationTypes ?? []).some(t => t?.typeId === QUOTE_TO_SUBSCRIPTION_ASSOCIATION_TYPE_ID))
    .map(r => clean(r.toObjectId === undefined || r.toObjectId === null ? null : String(r.toObjectId)))
    .filter((id): id is string => id !== null);
  if (ids.length === 0) return [];

  const readRes = await fetchWithRetry(`${BASE}/crm/v3/objects/subscriptions/batch/read`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: SUBSCRIPTION_PROPS, inputs: ids.map(id => ({ id })) }),
  });
  if (!readRes.ok) {
    throw hubspotErr(`HubSpot subscription batch read failed for quote ${quoteId}`, readRes.status, await readRes.text());
  }
  const readData = await readRes.json() as {
    results?: Array<{ id: string; properties?: Record<string, string | null> }>;
  };

  // Mapped back by id, not by position — a batch read's ordering isn't
  // contractual and the ids are the join key we already hold.
  const byId = new Map((readData.results ?? []).map(r => [r.id, r.properties]));
  return ids.map(id => toSubscriptionSnapshot(id, byId.get(id)));
}

// ── Nightly reconciliation read ─────────────────────────────────────────────

/**
 * Quotes touched since `sinceIso`, for the cron to reconcile. Search-API
 * filtered so the cron pulls only what changed rather than one GET per
 * application.
 *
 * The lookback the caller passes must be generous: a quote's flip to PAID is a
 * daily ACH settlement batch landing a median 5.7 days after the customer
 * checked out, so a short window silently misses it.
 */
export async function listQuotesModifiedSince(sinceIso: string): Promise<QuoteSnapshot[]> {
  const snapshots: QuoteSnapshot[] = [];
  let after: string | undefined;

  do {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/quotes/search`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({
        filterGroups: [{ filters: [{ propertyName: "hs_lastmodifieddate", operator: "GTE", value: sinceIso }] }],
        // Sorted so paging is stable across pages.
        sorts: [{ propertyName: "hs_lastmodifieddate", direction: "ASCENDING" }],
        properties: QUOTE_SNAPSHOT_PROPS,
        limit: 100,
        ...(after ? { after } : {}),
      }),
    });
    if (!res.ok) throw hubspotErr("HubSpot quote search failed", res.status, await res.text());
    const data = await res.json() as {
      results?: Array<{ id: string; properties?: Record<string, string | null> }>;
      paging?: { next?: { after?: string } };
    };
    snapshots.push(...(data.results ?? []).map(r => toQuoteSnapshot(r.id, r.properties)));
    after = data.paging?.next?.after;
    if (after) await sleep(REQUEST_SPACING_MS);
  } while (after);

  return snapshots;
}

// ── Company file attachments (Foodbuy form) ─────────────────────────────────
// A file shows on a Company record's attachments only when a NOTE carries it in
// `hs_attachment_ids` and is associated to the company — a bare Files API upload
// is just an orphan in the file manager. So filing a document is TWO calls, and
// they are exported separately so a caller can persist the file id before the
// note is attempted (a failed note then retries WITHOUT re-uploading).
//
// Uses the general CRM token. NEEDS the `files` scope (upload) and
// `crm.objects.notes.write` on that private app; as of 2026-10-21 neither
// private app held `files` (files/v3 answered 403 on a read).
// Note → Company default association type id is 190 (read from
// /crm/v4/associations/notes/companies/labels, 2026-10-21).
const NOTE_TO_COMPANY_ASSOCIATION_TYPE_ID = 190;
const COMPANY_FILES_FOLDER = "/EasyOB/Foodbuy";

export async function uploadHubspotFile(input: {
  fileName: string;
  bytes: Uint8Array;
  contentType: string;
  folderPath?: string;
}): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([input.bytes as BlobPart], { type: input.contentType }), input.fileName);
  form.append("fileName", input.fileName);
  form.append("folderPath", input.folderPath ?? COMPANY_FILES_FOLDER);
  form.append("options", JSON.stringify({ access: "PRIVATE", overwrite: false, duplicateValidationStrategy: "NONE", duplicateValidationScope: "EXACT_FOLDER" }));

  // Not fetchWithRetry: a multipart body is not safely replayable. And no
  // Content-Type header: fetch must set the multipart boundary itself.
  const res = await fetch(`${BASE}/files/v3/files`, {
    method: "POST",
    headers: { Authorization: headers().Authorization },
    body: form,
  });
  if (!res.ok) throw hubspotErr("HubSpot file upload failed", res.status, await res.text());
  const json = (await res.json()) as { id?: string };
  if (!json.id) throw new Error("HubSpot file upload returned no id");
  return String(json.id);
}

export async function attachFileToCompanyNote(input: {
  companyId: string;
  fileId: string;
  body: string;
}): Promise<string> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/notes`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      properties: {
        hs_timestamp: new Date().toISOString(),
        hs_note_body: input.body,
        hs_attachment_ids: input.fileId,
      },
      associations: [{
        to: { id: input.companyId },
        types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: NOTE_TO_COMPANY_ASSOCIATION_TYPE_ID }],
      }],
    }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot attachment note failed (company ${input.companyId})`, res.status, await res.text());
  const json = (await res.json()) as { id?: string };
  if (!json.id) throw new Error("HubSpot note create returned no id");
  return String(json.id);
}

// ── Check payroll billing ───────────────────────────────────────────────────
// The hidden /admin/payroll-billing page (2026-10-23). Token split verified
// live that day: company → deals reads 403 on the billing token and works on
// the general one; deal → subscriptions and subscription → contacts need the
// billing token.

async function batchAssociationIds(
  from: string, to: string, ids: string[], authHeaders: () => Record<string, string>
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const res = await fetchWithRetry(`${BASE}/crm/v4/associations/${from}/${to}/batch/read`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ inputs: ids.map(id => ({ id })) }),
  });
  // 207 is HubSpot's "some inputs had no associations" — the results are still good.
  if (!res.ok) throw hubspotErr(`HubSpot ${from} → ${to} association read failed`, res.status, await res.text());
  const data = await res.json() as {
    results?: Array<{ from?: { id?: string | number }; to?: Array<{ toObjectId?: string | number }> }>;
  };
  for (const r of data.results ?? []) {
    if (r.from?.id === undefined) continue;
    out.set(String(r.from.id), (r.to ?? []).map(t => String(t.toObjectId)));
  }
  return out;
}

/** Every deal on a company. */
export async function listCompanyDealIds(companyId: string): Promise<string[]> {
  const map = await batchAssociationIds("companies", "deals", [companyId], () => headers());
  return map.get(companyId) ?? [];
}

export type PayrollBillingSubscription = {
  subscriptionId: string;
  dealId: string;
  contactId: string | null;
  status: string | null;
  createdAt: string | null;
};

/** Every subscription on these deals, with the contact each one bills. */
export async function listBillingSubscriptions(dealIds: string[]): Promise<PayrollBillingSubscription[]> {
  const subsByDeal = await batchAssociationIds("deals", "subscriptions", dealIds, () => billingHeaders());
  const dealOf = new Map<string, string>();
  for (const [dealId, subIds] of subsByDeal) for (const s of subIds) dealOf.set(s, dealId);
  const subIds = [...dealOf.keys()];
  if (subIds.length === 0) return [];

  const readRes = await fetchWithRetry(`${BASE}/crm/v3/objects/subscriptions/batch/read`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: ["hs_status", "hs_createdate"], inputs: subIds.map(id => ({ id })) }),
  });
  if (!readRes.ok) throw hubspotErr("HubSpot subscription batch read failed", readRes.status, await readRes.text());
  const readData = await readRes.json() as { results?: Array<{ id: string; properties?: Record<string, string | null> }> };
  const props = new Map((readData.results ?? []).map(r => [r.id, r.properties]));

  const contactsBySub = await batchAssociationIds("subscriptions", "contacts", subIds, () => billingHeaders());
  return subIds.map(id => ({
    subscriptionId: id,
    dealId: dealOf.get(id)!,
    contactId: contactsBySub.get(id)?.[0] ?? null,
    status: clean(props.get(id)?.hs_status),
    createdAt: clean(props.get(id)?.hs_createdate),
  }));
}

export type HubspotContactSummary = { id: string; name: string; email: string | null };

/** Names and emails for display, keyed by contact id. */
export async function getContactSummaries(contactIds: string[]): Promise<Map<string, HubspotContactSummary>> {
  const out = new Map<string, HubspotContactSummary>();
  if (contactIds.length === 0) return out;
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/contacts/batch/read`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: ["firstname", "lastname", "email"], inputs: contactIds.map(id => ({ id })) }),
  });
  if (!res.ok) throw hubspotErr("HubSpot contact batch read failed", res.status, await res.text());
  const data = await res.json() as { results?: Array<{ id: string; properties: Record<string, string | null> }> };
  for (const r of data.results ?? []) {
    const p = r.properties ?? {};
    const name = [clean(p.firstname), clean(p.lastname)].filter(Boolean).join(" ");
    out.set(String(r.id), { id: String(r.id), name: name || clean(p.email) || `Contact ${r.id}`, email: clean(p.email) });
  }
  return out;
}

/** A product's current list price, so a price change in HubSpot needs no deploy. */
export async function getProductPrice(productId: string): Promise<number> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/products/${productId}?properties=price`, { headers: billingHeaders() });
  if (!res.ok) throw hubspotErr(`HubSpot product ${productId} read failed`, res.status, await res.text());
  const data = await res.json() as { properties?: Record<string, string | null> };
  const price = num(data.properties?.price);
  if (price === null || price <= 0) throw new Error(`HubSpot product ${productId} has no price`);
  return price;
}

/**
 * A line item created from a recurring product inherits its
 * `recurringbillingfrequency` (the payroll product is monthly), which has no
 * place on a one-off invoice. Blanking it is accepted (verified 2026-10-23 on
 * line item 353349468888); the amount is unchanged.
 */
export async function clearLineItemRecurrence(lineItemId: string): Promise<void> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/line_items/${lineItemId}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: { recurringbillingfrequency: "" } }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot line item ${lineItemId} update failed`, res.status, await res.text());
}

/**
 * The Company property holding Check's company id (`com_…`), filled in by
 * hand in HubSpot (requested 2026-10-23). Internal name, not label.
 */
export const CHECK_COMPANY_ID_PROPERTY = "checkhq_company_id";

/**
 * HubSpot companies carrying any of these Check company ids, grouped by id.
 * More than one company per id is possible (a typo, a duplicate record) and is
 * returned as-is for the caller to refuse. Throws if the property doesn't
 * exist yet — HubSpot answers 400 on a search over an unknown property.
 */
export async function findCompaniesByCheckId(checkCompanyIds: string[]): Promise<Map<string, Array<{ id: string; name: string }>>> {
  const out = new Map<string, Array<{ id: string; name: string }>>();
  for (let i = 0; i < checkCompanyIds.length; i += 100) {
    let after: string | undefined;
    do {
      const res = await fetchWithRetry(`${BASE}/crm/v3/objects/companies/search`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          filterGroups: [{ filters: [{ propertyName: CHECK_COMPANY_ID_PROPERTY, operator: "IN", values: checkCompanyIds.slice(i, i + 100) }] }],
          properties: ["name", CHECK_COMPANY_ID_PROPERTY],
          limit: 100,
          ...(after ? { after } : {}),
        }),
      });
      if (!res.ok) throw hubspotErr("HubSpot company search by Check id failed", res.status, await res.text());
      const data = await res.json() as {
        results?: Array<{ id: string; properties: Record<string, string | null> }>;
        paging?: { next?: { after?: string } };
      };
      for (const r of data.results ?? []) {
        const checkId = clean(r.properties[CHECK_COMPANY_ID_PROPERTY]);
        if (!checkId) continue;
        out.set(checkId, [...(out.get(checkId) ?? []), { id: r.id, name: clean(r.properties.name) || "(unnamed company)" }]);
      }
      after = data.paging?.next?.after;
    } while (after);
  }
  return out;
}

// ── Live accounts (/admin/live-accounts) — READ-ONLY ────────────────────────
// Token split as everywhere else: subscriptions on the billing token;
// companies, company search and meetings on the general one.

type HubspotObject = { id: string; properties?: Record<string, string | null> };

export type HubspotSubscriptionSummary = {
  id: string;
  name: string | null;
  status: string | null;
  frequency: string | null;
  lastPaymentDate: string | null;
  lastPaymentStatus: string | null;
  paymentMethod: string | null;   // "ACH - 1234" | "VISA - 5498" | null (none on file)
  startDate: string | null;       // hs_recurring_billing_start_date
  lineItemNames: string[];        // what it actually sells (hs_name is only "<first item> + N more")
  companyIds: string[];
  dealIds: string[];
};

/** Every subscription in the portal (≈298 on 2026-12-11), with its companies:
 *  its own company links PLUS its deals' companies. Reps sometimes leave the
 *  subscription on the deal only (8 on 2026-12-11), or on a different company
 *  than the deal's (2: Oceanna's Deli Hayward's on Oceanna's Cafe Palo Alto,
 *  Filo Dessert Orange's on Filo Anaheim); the deal's company is the real one,
 *  and keeping the subscription's own link too loses nothing. */
export async function listAllSubscriptions(): Promise<HubspotSubscriptionSummary[]> {
  const out: HubspotSubscriptionSummary[] = [];
  const dealsBySub = new Map<string, string[]>();
  let after: string | undefined;
  do {
    const params = new URLSearchParams({
      limit: "100",
      properties: "hs_status,hs_name,hs_recurring_billing_frequency,hs_last_payment_date,hs_last_payment_status,hs_payment_method,hs_recurring_billing_start_date",
      associations: "companies,deals",
      ...(after ? { after } : {}),
    });
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/subscriptions?${params}`, { headers: billingHeaders() });
    if (!res.ok) throw hubspotErr("HubSpot subscription list failed", res.status, await res.text());
    const data = await res.json() as {
      results?: Array<HubspotObject & { associations?: Record<string, { results?: Array<{ id: string | number }> }> }>;
      paging?: { next?: { after?: string } };
    };
    for (const r of data.results ?? []) {
      const p = r.properties ?? {};
      out.push({
        id: String(r.id),
        name: clean(p.hs_name),
        status: clean(p.hs_status),
        frequency: clean(p.hs_recurring_billing_frequency),
        lastPaymentDate: clean(p.hs_last_payment_date),
        lastPaymentStatus: clean(p.hs_last_payment_status),
        paymentMethod: clean(p.hs_payment_method),
        startDate: clean(p.hs_recurring_billing_start_date),
        lineItemNames: [],
        companyIds: dedupeCompanyIds(r.associations?.companies?.results),
        dealIds: dedupeCompanyIds(r.associations?.deals?.results),
      });
      dealsBySub.set(String(r.id), out[out.length - 1].dealIds);
    }
    after = data.paging?.next?.after;
  } while (after);

  const dealIds = [...new Set([...dealsBySub.values()].flat())];
  const companiesByDeal = new Map<string, string[]>();
  for (let i = 0; i < dealIds.length; i += 100) {
    const chunk = await batchAssociationIds("deals", "companies", dealIds.slice(i, i + 100), () => billingHeaders());
    for (const [k, v] of chunk) companiesByDeal.set(k, v);
  }
  for (const s of out) {
    const deals = dealsBySub.get(s.id);
    if (deals) s.companyIds = [...new Set([...s.companyIds, ...deals.flatMap(d => companiesByDeal.get(d) ?? [])])];
  }

  // Line item names (2026-12-11): a marketing subscription can be named after a
  // $0.50 placeholder line ("Billing Migration Placeholder + 1 more").
  const lineIdsBySub = new Map<string, string[]>();
  for (let i = 0; i < out.length; i += 100) {
    const chunk = await batchAssociationIds("subscriptions", "line_items", out.slice(i, i + 100).map(s => s.id), () => billingHeaders());
    for (const [k, v] of chunk) lineIdsBySub.set(k, v);
  }
  const lineIds = [...new Set([...lineIdsBySub.values()].flat())];
  const lineName = new Map<string, string>();
  for (let i = 0; i < lineIds.length; i += 100) {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/line_items/batch/read`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({ properties: ["name"], inputs: lineIds.slice(i, i + 100).map(id => ({ id })) }),
    });
    if (!res.ok) throw hubspotErr("HubSpot line item batch read failed", res.status, await res.text());
    const data = await res.json() as { results?: HubspotObject[] };
    for (const r of data.results ?? []) {
      const name = clean(r.properties?.name);
      if (name) lineName.set(String(r.id), name);
    }
  }
  for (const s of out) s.lineItemNames = (lineIdsBySub.get(s.id) ?? []).map(id => lineName.get(id)).filter((n): n is string => !!n);
  return out;
}

/** The deal's `billing_notes` (the rep's "Billing Notes" card), per deal id, 100 per call. Blank notes are absent. */
export async function readDealsBillingNotes(dealIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < dealIds.length; i += 100) {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/batch/read`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({ properties: ["billing_notes"], inputs: dealIds.slice(i, i + 100).map(id => ({ id })) }),
    });
    if (!res.ok) throw hubspotErr("HubSpot deal billing notes read failed", res.status, await res.text());
    const data = await res.json() as { results?: HubspotObject[] };
    for (const d of data.results ?? []) {
      const note = clean(d.properties?.billing_notes);
      if (note) out.set(String(d.id), note);
    }
  }
  return out;
}

export type HubspotCompanyRecord = { id: string; properties: Record<string, string | null> };

/** Companies by id, 100 per call. Unknown ids are simply absent. */
export async function batchReadCompanies(ids: string[], properties: string[]): Promise<HubspotCompanyRecord[]> {
  const out: HubspotCompanyRecord[] = [];
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 100) {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/companies/batch/read`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ properties, inputs: unique.slice(i, i + 100).map(id => ({ id })) }),
    });
    // 207: some ids didn't resolve — the rest are still good.
    if (!res.ok) throw hubspotErr("HubSpot company batch read failed", res.status, await res.text());
    const data = await res.json() as { results?: HubspotObject[] };
    for (const r of data.results ?? []) out.push({ id: String(r.id), properties: r.properties ?? {} });
  }
  return out;
}

/** Every company with `property` set (HAS_PROPERTY), paginated. */
export async function searchCompaniesWithProperty(property: string, properties: string[]): Promise<HubspotCompanyRecord[]> {
  const out: HubspotCompanyRecord[] = [];
  let after: string | undefined;
  do {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/companies/search`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        filterGroups: [{ filters: [{ propertyName: property, operator: "HAS_PROPERTY" }] }],
        properties,
        limit: 100,
        ...(after ? { after } : {}),
      }),
    });
    if (!res.ok) throw hubspotErr(`HubSpot company search on ${property} failed`, res.status, await res.text());
    const data = await res.json() as { results?: HubspotObject[]; paging?: { next?: { after?: string } } };
    for (const r of data.results ?? []) out.push({ id: String(r.id), properties: r.properties ?? {} });
    after = data.paging?.next?.after;
  } while (after);
  return out;
}

/** Free-text company search returning the requested properties. */
export async function searchCompaniesByText(query: string, properties: string[], limit = 10): Promise<HubspotCompanyRecord[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/companies/search`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ query: q, limit, properties }),
  });
  if (!res.ok) throw hubspotErr("HubSpot company search failed", res.status, await res.text());
  const data = await res.json() as { results?: HubspotObject[] };
  return (data.results ?? []).map(r => ({ id: String(r.id), properties: r.properties ?? {} }));
}

export type HubspotMeetingSummary = {
  id: string;
  title: string | null;
  activityType: string | null;
  outcome: string | null;
  startTime: string | null;
};

/** Meetings on each company, keyed by company id. */
export async function listCompanyMeetings(companyIds: string[]): Promise<Map<string, HubspotMeetingSummary[]>> {
  const out = new Map<string, HubspotMeetingSummary[]>();
  const assoc = async (from: string, to: string, ids: string[]) => {
    const all = new Map<string, string[]>();
    for (let i = 0; i < ids.length; i += 100) {
      for (const [k, v] of await batchAssociationIds(from, to, ids.slice(i, i + 100), () => headers())) all.set(k, v);
    }
    return all;
  };
  // Meetings on the company, and on its deals and contacts (2026-12-11): reps
  // often log a marketing call on the deal or contact only.
  const direct = await assoc("companies", "meetings", companyIds);
  const dealsBy = await assoc("companies", "deals", companyIds);
  const contactsBy = await assoc("companies", "contacts", companyIds);
  const byDeal = await assoc("deals", "meetings", [...new Set([...dealsBy.values()].flat())]);
  const byContact = await assoc("contacts", "meetings", [...new Set([...contactsBy.values()].flat())]);
  const meetingIdsByCompany = new Map<string, string[]>();
  for (const cid of companyIds) {
    meetingIdsByCompany.set(cid, [...new Set([
      ...(direct.get(cid) ?? []),
      ...(dealsBy.get(cid) ?? []).flatMap(d => byDeal.get(d) ?? []),
      ...(contactsBy.get(cid) ?? []).flatMap(c => byContact.get(c) ?? []),
    ])]);
  }
  const meetingIds = [...new Set([...meetingIdsByCompany.values()].flat())];
  const meetings = new Map<string, HubspotMeetingSummary>();
  for (let i = 0; i < meetingIds.length; i += 100) {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/meetings/batch/read`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        properties: ["hs_meeting_title", "hs_activity_type", "hs_meeting_outcome", "hs_meeting_start_time"],
        inputs: meetingIds.slice(i, i + 100).map(id => ({ id })),
      }),
    });
    if (!res.ok) throw hubspotErr("HubSpot meeting batch read failed", res.status, await res.text());
    const data = await res.json() as { results?: HubspotObject[] };
    for (const r of data.results ?? []) {
      const p = r.properties ?? {};
      meetings.set(String(r.id), {
        id: String(r.id),
        title: clean(p.hs_meeting_title),
        activityType: clean(p.hs_activity_type),
        outcome: clean(p.hs_meeting_outcome),
        startTime: clean(p.hs_meeting_start_time),
      });
    }
  }
  for (const cid of companyIds) {
    out.set(cid, (meetingIdsByCompany.get(cid) ?? []).map(id => meetings.get(id)).filter((m): m is HubspotMeetingSummary => !!m));
  }
  return out;
}

// ── Onboarding call (2026-12-15) ───────────────────────────────────────────
// See docs/claude/ob-call.md. The Outlook invite is sent through Graph
// (adapters/graphCalendar.ts); HubSpot only LOGS the meeting, because the CRM
// Meetings API sends no invites. Billing token: it is the app with deal access.

/** The deal's `aio_buddy`, an OWNER-referencing enumeration: the owner id, or null. */
export async function getDealAioBuddyOwnerId(dealId: string): Promise<string | null> {
  const res = await fetchWithRetry(
    `${BASE}/crm/v3/objects/deals/${encodeURIComponent(dealId)}?properties=aio_buddy`,
    { headers: billingHeaders() },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw hubspotErr(`HubSpot deal ${dealId} fetch failed`, res.status, await res.text());
  const data = await res.json() as { properties?: Record<string, string | null> };
  return clean(data.properties?.aio_buddy);
}

/** One owner by id, or null when it doesn't exist. */
export async function getOwnerById(ownerId: string): Promise<HubspotOwner | null> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/owners/${encodeURIComponent(ownerId)}`, { headers: billingHeaders() });
  if (res.status === 404) return null;
  if (!res.ok) throw hubspotErr(`HubSpot owner ${ownerId} lookup failed`, res.status, await res.text());
  const o = await res.json() as { id: string; email?: string | null; firstName?: string | null; lastName?: string | null };
  const email = clean(o.email);
  if (!email) return null;
  return { id: String(o.id), email: email.toLowerCase(), firstName: clean(o.firstName), lastName: clean(o.lastName) };
}

// HUBSPOT_DEFINED association types, meeting → object.
const MEETING_TO_CONTACT = 200;
const MEETING_TO_COMPANY = 188;
const MEETING_TO_DEAL = 212;

/** The meeting type the portal already uses for OB calls (hs_activity_type option, verified 2026-12-15). */
export const OB_CALL_ACTIVITY_TYPE = "Onboarding Call";

export type DealMeetingInput = {
  dealId: string;
  contactId?: string | null;
  companyId?: string | null;
  ownerId: string; // the buddy
  title: string;
  bodyHtml: string;
  startIso: string;
  endIso: string;
  location?: string | null; // the Teams join URL
};

export function dealMeetingProperties(input: Omit<DealMeetingInput, "dealId" | "contactId" | "companyId">): Record<string, string> {
  const props: Record<string, string> = {
    hs_timestamp: input.startIso,
    hs_meeting_title: input.title,
    hs_meeting_body: input.bodyHtml,
    hs_meeting_start_time: input.startIso,
    hs_meeting_end_time: input.endIso,
    hs_meeting_outcome: "SCHEDULED",
    hs_activity_type: OB_CALL_ACTIVITY_TYPE,
    hubspot_owner_id: input.ownerId,
  };
  if (input.location) {
    props.hs_meeting_location = input.location;
    props.hs_meeting_external_url = input.location;
  }
  return props;
}

/** Logs a scheduled meeting on the deal (and its contact and company, when known). Sends nothing. */
export async function createDealMeeting(input: DealMeetingInput): Promise<string> {
  const assoc = (id: string, typeId: number) => ({
    to: { id },
    types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: typeId }],
  });
  const associations = [assoc(input.dealId, MEETING_TO_DEAL)];
  if (input.contactId) associations.push(assoc(input.contactId, MEETING_TO_CONTACT));
  if (input.companyId) associations.push(assoc(input.companyId, MEETING_TO_COMPANY));

  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/meetings`, {
    method: "POST",
    headers: billingHeaders(),
    body: JSON.stringify({ properties: dealMeetingProperties(input), associations }),
  });
  if (!res.ok) throw hubspotErr("HubSpot meeting create failed", res.status, await res.text());
  const data = await res.json() as { id: string };
  return String(data.id);
}

/** Updates a logged meeting (a reschedule, or `hs_meeting_outcome: CANCELED`). */
export async function updateMeeting(meetingId: string, properties: Record<string, string>): Promise<void> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/objects/meetings/${encodeURIComponent(meetingId)}`, {
    method: "PATCH",
    headers: billingHeaders(),
    body: JSON.stringify({ properties }),
  });
  if (!res.ok) throw hubspotErr(`HubSpot meeting ${meetingId} update failed`, res.status, await res.text());
}

// ── Hardware commissions report (2026-12-16) ────────────────────────────────
// The admin-only /admin/hardware-commissions page. READ-ONLY: every call here
// is a GET, a /search POST or a batch /read POST. Billing token throughout (the
// app with deal, line item, product and owner access). Companies are read with
// `batchReadCompanies` above (general token).

export type HubspotRecord = { id: string; properties: Record<string, string | null> };

// HubSpot's search index stops paging at 10,000 results per query.
const SEARCH_RESULT_CAP = 10_000;

/**
 * Every deal whose `property` falls in [fromMs, toMs] (epoch ms, inclusive),
 * optionally only in these stages. 200 per page. Throws, rather than returning
 * a silently short list, when the range holds more than HubSpot will page.
 */
export async function searchDealsInDateRange(input: {
  property: string; fromMs: number; toMs: number; stageIds?: string[]; dealTypes?: string[]; properties: string[];
}): Promise<HubspotRecord[]> {
  const filters: Array<Record<string, unknown>> = [
    { propertyName: input.property, operator: "BETWEEN", value: String(input.fromMs), highValue: String(input.toMs) },
  ];
  if (input.stageIds?.length) filters.push({ propertyName: "dealstage", operator: "IN", values: input.stageIds });
  if (input.dealTypes?.length) filters.push({ propertyName: "dealtype", operator: "IN", values: input.dealTypes });
  const out: HubspotRecord[] = [];
  let after: string | undefined;
  do {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/search`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({
        filterGroups: [{ filters }],
        sorts: [{ propertyName: input.property, direction: "ASCENDING" }],
        properties: input.properties,
        limit: 200,
        ...(after ? { after } : {}),
      }),
    });
    if (!res.ok) throw hubspotErr(`HubSpot deal search on ${input.property} failed`, res.status, await res.text());
    const data = await res.json() as { total?: number; results?: HubspotObject[]; paging?: { next?: { after?: string } } };
    if ((data.total ?? 0) > SEARCH_RESULT_CAP) {
      throw new Error(`${data.total} deals match this date range; HubSpot returns at most ${SEARCH_RESULT_CAP}. Narrow the range.`);
    }
    for (const r of data.results ?? []) out.push({ id: String(r.id), properties: r.properties ?? {} });
    after = data.paging?.next?.after;
  } while (after);
  return out;
}

// HUBSPOT_DEFINED deal → company "Primary" (341 is the unlabeled pair).
const DEAL_TO_COMPANY_PRIMARY_TYPE_ID = 5;

/** Each deal's primary company (else its first company), or null when it has none. */
export async function readDealPrimaryCompanies(dealIds: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let i = 0; i < dealIds.length; i += 100) {
    const res = await fetchWithRetry(`${BASE}/crm/v4/associations/deals/companies/batch/read`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({ inputs: dealIds.slice(i, i + 100).map(id => ({ id })) }),
    });
    // 207: some deals have no company; the rest are still good.
    if (!res.ok) throw hubspotErr("HubSpot deal → company association read failed", res.status, await res.text());
    const data = await res.json() as {
      results?: Array<{
        from?: { id?: string | number };
        to?: Array<{ toObjectId?: string | number; associationTypes?: Array<{ typeId?: number }> }>;
      }>;
    };
    for (const r of data.results ?? []) {
      if (r.from?.id === undefined) continue;
      const to = r.to ?? [];
      const primary = to.find(t => t.associationTypes?.some(a => a.typeId === DEAL_TO_COMPANY_PRIMARY_TYPE_ID)) ?? to[0];
      out.set(String(r.from.id), primary?.toObjectId !== undefined ? String(primary.toObjectId) : null);
    }
  }
  return out;
}

/** Line item ids on each deal. */
export async function readDealLineItemIds(dealIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < dealIds.length; i += 100) {
    const chunk = await batchAssociationIds("deals", "line_items", dealIds.slice(i, i + 100), billingHeaders);
    for (const [k, v] of chunk) out.set(k, v);
  }
  return out;
}

/** Deals by id, 100 per call. Unknown ids are simply absent. */
export async function batchReadDeals(ids: string[], properties: string[]): Promise<HubspotRecord[]> {
  const out: HubspotRecord[] = [];
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 100) {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/deals/batch/read`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({ properties, inputs: unique.slice(i, i + 100).map(id => ({ id })) }),
    });
    // 207: some ids didn't resolve. 404: none did.
    if (res.status === 404) continue;
    if (!res.ok) throw hubspotErr("HubSpot deal batch read failed", res.status, await res.text());
    const data = await res.json() as { results?: HubspotObject[] };
    for (const r of data.results ?? []) out.push({ id: String(r.id), properties: r.properties ?? {} });
  }
  return out;
}

/** Line items by id, 100 per call. */
export async function batchReadLineItems(ids: string[], properties: string[]): Promise<HubspotRecord[]> {
  const out: HubspotRecord[] = [];
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 100) {
    const res = await fetchWithRetry(`${BASE}/crm/v3/objects/line_items/batch/read`, {
      method: "POST",
      headers: billingHeaders(),
      body: JSON.stringify({ properties, inputs: unique.slice(i, i + 100).map(id => ({ id })) }),
    });
    if (!res.ok) throw hubspotErr("HubSpot line item batch read failed", res.status, await res.text());
    const data = await res.json() as { results?: HubspotObject[] };
    for (const r of data.results ?? []) out.push({ id: String(r.id), properties: r.properties ?? {} });
  }
  return out;
}

/** The portal's active owners: the people a ticket can be assigned to now. */
export async function listActiveOwners(): Promise<HubspotOwner[]> {
  const out: HubspotOwner[] = [];
  let after: string | undefined;
  do {
    const params = new URLSearchParams({ limit: "500", ...(after ? { after } : {}) });
    const res = await fetchWithRetry(`${BASE}/crm/v3/owners/?${params}`, { headers: billingHeaders() });
    if (!res.ok) throw hubspotErr("HubSpot owner list failed", res.status, await res.text());
    const data = await res.json() as {
      results?: Array<{ id: string | number; email?: string | null; firstName?: string | null; lastName?: string | null }>;
      paging?: { next?: { after?: string } };
    };
    for (const o of data.results ?? []) {
      out.push({ id: String(o.id), email: clean(o.email) ?? "", firstName: clean(o.firstName), lastName: clean(o.lastName) });
    }
    after = data.paging?.next?.after;
  } while (after);
  return out;
}

/** Every portal owner, active and archived (a deal can still name a rep who has left). */
export async function listAllOwners(): Promise<HubspotOwner[]> {
  const out: HubspotOwner[] = [];
  for (const archived of [false, true]) {
    let after: string | undefined;
    do {
      const params = new URLSearchParams({ limit: "500", archived: String(archived), ...(after ? { after } : {}) });
      const res = await fetchWithRetry(`${BASE}/crm/v3/owners/?${params}`, { headers: billingHeaders() });
      if (!res.ok) throw hubspotErr("HubSpot owner list failed", res.status, await res.text());
      const data = await res.json() as {
        results?: Array<{ id: string | number; email?: string | null; firstName?: string | null; lastName?: string | null }>;
        paging?: { next?: { after?: string } };
      };
      for (const o of data.results ?? []) {
        out.push({ id: String(o.id), email: clean(o.email) ?? "", firstName: clean(o.firstName), lastName: clean(o.lastName) });
      }
      after = data.paging?.next?.after;
    } while (after);
  }
  return out;
}

/** The value/label options of an enumeration DEAL property (e.g. `dealtype`). */
export async function readDealPropertyOptions(name: string): Promise<Array<{ value: string; label: string }>> {
  const res = await fetchWithRetry(`${BASE}/crm/v3/properties/deals/${encodeURIComponent(name)}`, { headers: billingHeaders() });
  if (!res.ok) throw hubspotErr(`HubSpot deal property ${name} read failed`, res.status, await res.text());
  const data = await res.json() as { options?: Array<{ value?: string; label?: string; hidden?: boolean }> };
  return (data.options ?? [])
    .filter(o => o.value && !o.hidden)
    .map(o => ({ value: o.value!, label: o.label || o.value! }));
}

/**
 * Products by id INCLUDING inactive and archived ones, for line items that
 * reference a product `listProducts` no longer returns. Ids HubSpot doesn't
 * return even archived are simply absent.
 */
export async function batchReadProductsById(ids: string[]): Promise<CatalogProduct[]> {
  const found = new Map<string, CatalogProduct>();
  const read = async (wanted: string[], archived: boolean) => {
    for (let i = 0; i < wanted.length; i += 100) {
      const res = await fetchWithRetry(`${BASE}/crm/v3/objects/products/batch/read?archived=${archived}`, {
        method: "POST",
        headers: billingHeaders(),
        body: JSON.stringify({ properties: PRODUCT_PROPS, inputs: wanted.slice(i, i + 100).map(id => ({ id })) }),
      });
      // 207: some ids didn't resolve. 404: none did.
      if (res.status === 404) continue;
      if (!res.ok) throw hubspotErr("HubSpot product batch read failed", res.status, await res.text());
      const data = await res.json() as { results?: Array<{ id: string; properties: Record<string, string | null> }> };
      for (const r of data.results ?? []) {
        const { status: _status, ...product } = toCatalogProduct({ id: String(r.id), properties: r.properties ?? {} });
        found.set(product.hubspotProductId, product);
      }
    }
  };
  const unique = [...new Set(ids)];
  await read(unique, false);
  const missing = unique.filter(id => !found.has(id));
  if (missing.length) await read(missing, true);
  return [...found.values()];
}
