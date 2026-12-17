// Pure logic behind the hidden /admin/live-accounts page (2026-11-19). No I/O:
// lib/liveAccountsData.ts fetches, this decides. See docs/claude/live-accounts.md.
//
// "Live" (product owner, 2026-11-19):
//   ORDERING  — the AIO tenant ran card transactions on Adyen in the last 30
//               days. Billing doesn't decide it (product owner, 2026-11-19:
//               "if someone is transacting but not paying that still counts as
//               live"): with an active (active|past_due) platform subscription
//               it's `live_ordering`; without one it's split by what the
//               company's platform subscriptions show (2026-12-11): a
//               scheduled one → `signed_billing_pending` (signed, billing
//               starts later), an unpaid or paused one → `payment_issue`,
//               otherwise `transacting_not_paying` ("Live – not billed").
//               All of them count.
//   MARKETING — an active "AIO Marketing Platform…" subscription AND a
//               completed post-sale marketing session on the company (see
//               marketingDiscovery). "Discovery Meeting" is the SALES discovery
//               (pre-sale) and does not count.
//
// Tenant → company is matched on the AIO tenant id only — the company's
// `tenant_id`, or the Salesforce-migrated `migrated_00nfi00000bnezluan` when
// `tenant_id` is blank (see companyTenantNumber). An Adyen store number is a
// different number space and is never compared.

// ── Subscriptions ───────────────────────────────────────────────────────────

export type SubscriptionKind = "ordering" | "marketing" | "other";

const ORDERING_NAME = /Platform|All.in.One|Order & Pay|Pre Auth|Food Truck|Billing Migration/i;

/** Classify a subscription by its `hs_name`. Order matters: "Marketing Partial
 *  Ordering" is ordering although it says Marketing, and "Payroll … Platform"
 *  is other although it says Platform. */
export function classifySubscription(name: string | null | undefined): SubscriptionKind {
  const n = (name ?? "").trim();
  if (/Marketing Partial Ordering/i.test(n)) return "ordering";
  if (/AIO Marketing Platform/i.test(n)) return "marketing";
  if (/^Payroll/i.test(n)) return "other";
  if (ORDERING_NAME.test(n)) return "ordering";
  return "other";
}

/** $0.50 placeholder lines that ride along on real subscriptions (2026-12-11):
 *  HubSpot names a subscription after its first line item, so a marketing
 *  subscription read "Billing Migration Placeholder + 1 more" or "AIO Pre Auth
 *  + 2 more" and was taken for ordering (Centonove, Laughing Monk, Talk of
 *  Broadway, Vons Chicken). */
const PLACEHOLDER_LINE = /Billing Migration Placeholder|Pre Auth/i;

/** What a subscription sells: ordering and/or marketing, else {"other"}. Read
 *  from its line items, placeholder lines ignored; falls back to `hs_name`
 *  when there are no line items or only placeholders. */
export function subscriptionKinds(s: { name: string | null; lineItemNames?: string[] }): Set<SubscriptionKind> {
  const real = (s.lineItemNames ?? []).filter(n => !PLACEHOLDER_LINE.test(n));
  const kinds = new Set((real.length ? real : [s.name]).map(n => classifySubscription(n)).filter(k => k !== "other"));
  return kinds.size ? kinds : new Set<SubscriptionKind>(["other"]);
}

const sells = (s: { name: string | null; lineItemNames?: string[] }, kind: SubscriptionKind) => subscriptionKinds(s).has(kind);

export function isActiveSubscriptionStatus(status: string | null | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return s === "active" || s === "past_due";
}

const statusOf = (s: { status: string | null }) => (s.status ?? "").trim().toLowerCase();

/** "ACH - 1234" → "ACH"; any card brand → "card"; nothing on file → "no payment method". */
export function paymentMethodKind(method: string | null | undefined): string {
  const m = (method ?? "").trim();
  if (!m) return "no payment method";
  return /^ACH\b/i.test(m) ? "ACH" : "card";
}

// ── Tenant numbers ──────────────────────────────────────────────────────────

export const TENANT_ID_PROP = "tenant_id";
export const COMPANY_STATUS_PROP = "company_status";

/** Churned per HubSpot's Company Status (2026-12-11, product owner: churned
 *  restaurants were showing as live). Company Status, not the lifecycle stage
 *  or a churn date: churn dates are set on many active companies (including
 *  re-signed ones), and the lifecycle stage disagreed with Company Status on
 *  a paying, transacting merchant. */
export function isChurnedCompany(c: CompanyRecord | undefined): boolean {
  const v = (c?.properties[COMPANY_STATUS_PROP] ?? "").trim().toLowerCase();
  return v === "lost merchant" || v === "lost opportunity";
}
export const MIGRATED_TENANT_PROP = "migrated_00nfi00000bnezluan";

/** "prod-1024" | "1024" → "1024". "4 (Stage)" is a staging tenant → null. */
export function extractTenantNumber(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim();
  if (!v || /\(\s*stage\s*\)/i.test(v)) return null;
  const m = v.match(/(\d+)\s*$/);
  if (!m) return null;
  return String(Number(m[1]));
}

/**
 * Manual tenant → HubSpot company pairings, applied before any other match.
 * Exists until the Tenant Id fixes are made in HubSpot (see the page's
 * "Suggested HubSpot fixes"); delete an entry once its company carries the
 * right tenant id. Seeded 2026-11-19, each verified by restaurant address.
 */
export const TENANT_COMPANY_OVERRIDES: Record<string, string> = {
  "4": "249636969203",
  "1924": "331507743456",
  "1956": "328817270504",
  "1816": "313722836696",
  "1222": "262073222894",
  "1255": "235045948105",
  "1719": "319162348249",
  "893": "249636970170",
  "398": "326472962808",
  "1921": "329907696374",
  "2105": "343255732971",
};

// ── Name matching (suggestions only) ────────────────────────────────────────

const STOP_WORDS = new Set([
  "the", "inc", "llc", "co", "restaurant", "cafe", "and", "of", "kitchen", "grill",
]);

export function nameTokens(name: string | null | undefined): string[] {
  const cleaned = (name ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ");
  return [...new Set(cleaned.split(" ").filter(t => t && !STOP_WORDS.has(t)))];
}

/** Token overlap (Dice): 2·|A∩B| / (|A|+|B|), 0..1. */
export function nameSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const ta = nameTokens(a);
  const tb = new Set(nameTokens(b));
  if (ta.length === 0 || tb.size === 0) return 0;
  const shared = ta.filter(t => tb.has(t)).length;
  return (2 * shared) / (ta.length + tb.size);
}

export const NAME_MATCH_THRESHOLD = 0.6;

/** Below this, a tenant-id match whose AIO name looks nothing like the HubSpot
 *  company is flagged (2026-12-11: Falafelland held House of Bagels' tenant). */
export const ID_MISMATCH_THRESHOLD = 0.3;

const normAddress = (a: string | null | undefined) =>
  (a ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** True when an AIO restaurant's address starts with the HubSpot company's
 *  street address ("2798 el camino real santa clara…" vs "2798 El Camino Real"). */
export function addressesAgree(business: AioBusiness | undefined, hubspotAddress: string | null | undefined): boolean {
  const hs = normAddress(hubspotAddress);
  if (!business || !/^\d+ \S+/.test(hs)) return false;
  return business.restaurants.some(r => normAddress(r.address).startsWith(hs));
}

/** True when none of AIO's names for a tenant resembles the HubSpot company's
 *  name. "MomsBiriyani" vs "Mom's Biriyani" agrees: spaces are ignored too. */
export function namesDisagree(business: AioBusiness | undefined, hubspotName: string | null | undefined): boolean {
  if (!business || !hubspotName) return false;
  const squash = (n: string) => nameTokens(n).join("");
  const hs = squash(hubspotName);
  return [business.businessName, ...business.restaurants.map(r => r.name)].every(n => {
    const a = squash(n);
    if (a && hs && (a.includes(hs) || hs.includes(a))) return false;
    return nameSimilarity(n, hubspotName) < ID_MISMATCH_THRESHOLD;
  });
}

// ── Inputs ──────────────────────────────────────────────────────────────────

/** A HubSpot company as read — the raw property bag. Only the two tenant
 *  properties are ever used for matching. */
export type CompanyRecord = { id: string; properties: Record<string, string | null | undefined> };

export type SubscriptionRecord = {
  id: string;
  name: string | null;
  status: string | null;
  frequency: string | null;
  lastPaymentDate: string | null;
  lastPaymentStatus: string | null;
  paymentMethod?: string | null;
  startDate?: string | null;
  /** Names of the subscription's line items; decides ordering vs marketing (see subscriptionKinds). */
  lineItemNames?: string[];
  companyIds: string[];
  /** `billing_notes` of the subscription's deals (the rep's reason for a delay etc.), when read. */
  dealBillingNotes?: string[];
};

export type TenantActivity = { tenantId: string; txCount: number; volume: number; lastTxDate: string | null };

export type AioBusiness = {
  id: string;
  businessName: string;
  restaurants: { name: string; address: string | null; city: string | null }[];
};

export type MeetingRecord = {
  id: string;
  title: string | null;
  activityType: string | null;
  outcome: string | null;
  startTime: string | null;
};

export type LiveAccountsInput = {
  activity: TenantActivity[];
  companies: CompanyRecord[];
  subscriptions: SubscriptionRecord[];
  aioBusinesses: AioBusiness[];
  /** Company search hits per tenant (by AIO business/restaurant name). Every
   *  company in `companies` is also considered. */
  nameCandidates: Map<string, CompanyRecord[]>;
  meetingsByCompany: Map<string, MeetingRecord[]>;
  overrides?: Record<string, string>;
};

// ── Company helpers ─────────────────────────────────────────────────────────

const prop = (c: CompanyRecord, key: string) => {
  const v = (c.properties[key] ?? "").trim();
  return v === "" ? null : v;
};

export const companyName = (c: CompanyRecord) => prop(c, "name") ?? "(unnamed company)";

/** The raw value shown as "Tenant Id": `tenant_id`, else the migrated one. */
export function storedTenantRaw(c: CompanyRecord): string | null {
  return prop(c, TENANT_ID_PROP) ?? prop(c, MIGRATED_TENANT_PROP);
}

/**
 * The company's AIO tenant number: `tenant_id` when it holds one, else the
 * migrated property. NOT both: on 2026-11-19, 43 companies had both set and 20
 * disagreed — and in those the `tenant_id` value was the one AIO's business
 * list knows by the company's name, while the migrated value mostly matched no
 * AIO business at all (an old Salesforce-era number, often a store number).
 * Treating them as equals produced fixes like "prod-1297 → should be 1252" for
 * a company whose 1297 was right.
 */
export function companyTenantNumber(c: CompanyRecord): string | null {
  return extractTenantNumber(prop(c, TENANT_ID_PROP)) ?? extractTenantNumber(prop(c, MIGRATED_TENANT_PROP));
}

// ── Matching ────────────────────────────────────────────────────────────────

export type MatchKind = "override" | "id" | "ambiguous" | "name" | "none";

export type TenantMatch = {
  kind: MatchKind;
  companyId: string | null;          // set for override / id / name
  candidates: { id: string; name: string }[]; // ambiguous: all id matches; name: the runner-ups
  score?: number;                    // name match only
  cityMatch?: boolean;               // name match only
};

/** Pass 0 (override) and pass 1 (tenant id). `none` means try names. */
export function matchTenantById(
  tenantId: string,
  companies: CompanyRecord[],
  overrides: Record<string, string> = TENANT_COMPANY_OVERRIDES,
): TenantMatch {
  const override = overrides[tenantId];
  if (override) return { kind: "override", companyId: override, candidates: [] };
  const hits = companies.filter(c => companyTenantNumber(c) === tenantId);
  const unique = [...new Map(hits.map(c => [c.id, c])).values()];
  if (unique.length === 1) return { kind: "id", companyId: unique[0].id, candidates: [] };
  if (unique.length > 1) {
    return { kind: "ambiguous", companyId: null, candidates: unique.map(c => ({ id: c.id, name: companyName(c) })) };
  }
  return { kind: "none", companyId: null, candidates: [] };
}

/** Pass 2: best company by name, preferring one in the restaurant's city. */
export function matchTenantByName(business: AioBusiness | undefined, candidates: CompanyRecord[]): TenantMatch {
  if (!business) return { kind: "none", companyId: null, candidates: [] };
  const names = [business.businessName, ...business.restaurants.map(r => r.name)].filter(Boolean);
  const cities = new Set(business.restaurants.map(r => (r.city ?? "").trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const scored: { c: CompanyRecord; score: number; cityMatch: boolean }[] = [];
  for (const c of candidates) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    const score = Math.max(0, ...names.map(n => nameSimilarity(n, prop(c, "name"))));
    if (score < NAME_MATCH_THRESHOLD) continue;
    const cityMatch = cities.has((prop(c, "city") ?? "").toLowerCase());
    scored.push({ c, score, cityMatch });
  }
  if (scored.length === 0) return { kind: "none", companyId: null, candidates: [] };
  scored.sort((a, b) => Number(b.cityMatch) - Number(a.cityMatch) || b.score - a.score);
  const [best, ...rest] = scored;
  return {
    kind: "name",
    companyId: best.c.id,
    candidates: rest.slice(0, 3).map(s => ({ id: s.c.id, name: companyName(s.c) })),
    score: best.score,
    cityMatch: best.cityMatch,
  };
}

/** Tenants that transacted but neither an override nor a tenant id claims —
 *  the loader runs HubSpot name searches for exactly these. */
export function tenantsNeedingNameSearch(
  activity: TenantActivity[],
  companies: CompanyRecord[],
  overrides: Record<string, string> = TENANT_COMPANY_OVERRIDES,
): string[] {
  return activity.filter(a => matchTenantById(a.tenantId, companies, overrides).kind === "none").map(a => a.tenantId);
}

// ── Marketing discovery ─────────────────────────────────────────────────────

const isCompleted = (m: MeetingRecord) => (m.outcome ?? "").trim().toUpperCase() === "COMPLETED";
const activityIs = (m: MeetingRecord, type: string) => (m.activityType ?? "").trim().toLowerCase() === type.toLowerCase();

// The team rarely uses the "Marketing Discovery" type (2026-11-19 review of
// all 26 marketing subscribers): the post-sale work is logged as untyped
// "AIO Marketing Onboarding", "Brandbook Review" or "Marketing Meeting"
// meetings, then recurring "Marketing Catchup" calls, which only start after
// discovery. Widened 2026-12-11 after the product owner found missed calls:
// - the "Marketing OB Call" type and any completed meeting with "marketing" in
//   the title ("Marketing OB Call with …", "… X Marketing Expert", "… X AIO
//   Marketing"), except the pre-sale "Marketing Suite" pitch;
// - a "Discovery Meeting"-typed meeting counts only with a post-sale title
//   ("Marketing OB Call with Roast & Toast Cafe"); the sales discovery
//   ("… AIO Marketing Discovery Meeting") still doesn't;
// - recurring calendar catchups never get an outcome, so a past "Marketing
//   Catchup" with no outcome counts (Centonove's weekly LGCRC catchups).
// A generic "Onboarding Call" and "Declined: …" calendar copies never count.
const MARKETING_SESSION_TYPES = ["Marketing Discovery", "Marketing Catchup", "Marketing OB Call"];
const POST_SALE_TITLE = /marketing (ob\b|onboarding|meeting|catch ?up|expert)|brand ?book/i;
const MARKETING_TITLE = /marketing|brand ?book/i;
const PRE_SALE_TITLE = /marketing suite/i;
const CATCHUP = /marketing catch ?up/i;

function isMarketingSession(m: MeetingRecord, now: Date): boolean {
  const title = (m.title ?? "").trim();
  if (/^declined:/i.test(title) || PRE_SALE_TITLE.test(title)) return false;
  if (!isCompleted(m)) {
    // Recurring catchups: no outcome is ever set. Only past ones count.
    const past = !!m.startTime && new Date(m.startTime) <= now;
    return !(m.outcome ?? "").trim() && past && (activityIs(m, "Marketing Catchup") || CATCHUP.test(title));
  }
  if (MARKETING_SESSION_TYPES.some(t => activityIs(m, t))) return true;
  if (activityIs(m, "Discovery Meeting")) return POST_SALE_TITLE.test(title);
  return MARKETING_TITLE.test(title);
}

/** The marketing session that makes a marketing account live, if any (the latest). */
export function marketingDiscovery(meetings: MeetingRecord[], now: Date = new Date()): MeetingRecord | null {
  return latest(meetings.filter(m => isMarketingSession(m, now)));
}

function latest(ms: MeetingRecord[]): MeetingRecord | null {
  return [...ms].sort((a, b) => (b.startTime ?? "").localeCompare(a.startTime ?? ""))[0] ?? null;
}

export function describeMeeting(m: MeetingRecord): string {
  const date = m.startTime ? m.startTime.slice(0, 10) : "no date";
  return `${m.activityType ?? "(no type)"} · ${m.outcome ?? "(no outcome)"} · ${date} · ${m.title ?? "(untitled)"}`;
}

// ── Output ──────────────────────────────────────────────────────────────────

export type BucketId =
  | "live_ordering"
  | "live_marketing"
  | "signed_billing_pending"
  | "payment_issue"
  | "transacting_not_paying"
  | "paying_no_transactions"
  | "paying_no_tenant"
  | "marketing_no_discovery"
  | "other_only"
  | "churned";

export const BUCKETS: { id: BucketId; title: string; description: string }[] = [
  { id: "live_ordering", title: "Live – ordering, billed", description: "Adyen card transactions in the last 30 days and an active platform subscription." },
  { id: "live_marketing", title: "Live – marketing", description: "Active AIO Marketing Platform subscription and a completed marketing session (discovery, onboarding, brandbook, marketing meeting or catchup)." },
  { id: "signed_billing_pending", title: "Live – signed, billing starts later", description: "Counts as live: a tenant ran card transactions and its company has a scheduled platform subscription whose billing hasn't started yet." },
  { id: "payment_issue", title: "Live – payment issue", description: "Counts as live: a tenant ran card transactions, but its company's platform subscription is unpaid or paused (failed card or ACH payment, or ACH still processing)." },
  { id: "transacting_not_paying", title: "Live – not billed", description: "Counts as live: a tenant ran card transactions, but no company with an active platform subscription is confirmed for it (includes ambiguous and name-only matches)." },
  { id: "paying_no_transactions", title: "Paying, no transactions in 30 days", description: "Active platform subscription and a known tenant, but no card transactions in the window." },
  { id: "paying_no_tenant", title: "Paying, no tenant ID in HubSpot", description: "Active platform subscription, but neither the company nor an override names its AIO tenant." },
  { id: "marketing_no_discovery", title: "Marketing paid, discovery not done", description: "Active marketing subscription without a completed marketing session." },
  { id: "churned", title: "Churned in HubSpot", description: "Company Status is Lost Merchant or Lost Opportunity. Never counted as live, whatever it transacts or pays." },
  { id: "other_only", title: "Other subscription only", description: "Only payroll, hardware payments or other non-platform subscriptions." },
];

export type MatchLabel = "override" | "tenant id" | "ambiguous" | "name match — suggested" | "unmatched";

export type AccountRow = {
  key: string;
  /** "tenant": one transacting AIO tenant (pick its company). "company": a paying HubSpot company (pick its tenant). */
  rowKind: "tenant" | "company";
  companyId: string | null;
  companyName: string | null;
  tenantIds: string[];
  aioBusinessName: string | null;
  txCount: number;
  volume: number;
  lastTxDate: string | null;
  match: MatchLabel;
  candidates: { id: string; name: string }[];
  subscriptions: string;
  /** Delayed start or payment trouble on the row's subscriptions (billingNote), or null. */
  billingNote: string | null;
  discovery: string | null;
  notes: string[];
};

export type SuggestedFix = {
  companyId: string;
  companyName: string;
  tenantId: string;
  source: "override" | "id" | "name" | "mismatch";
  text: string;
};

// ── Customers (2026-12-11, product owner) ───────────────────────────────────
// One automatic customer count. "Customer", "live" and "billing" are separate
// questions, so a live restaurant on a free first month (billing delayed, the
// subscription `scheduled`) is a live customer.
//
// CUSTOMER: one per HubSpot company, not churned (Company Status not Lost
//   Merchant / Lost Opportunity), that is LIVE: a confirmed AIO tenant ran card
//   transactions in the window (ordering), or it has a marketing subscription
//   (active, past_due, scheduled or unpaid) and a completed marketing session.
//   A transacting tenant with no confirmed company is its own customer row.
//   Marketing means marketing-only: a transacting restaurant is an ordering
//   customer even if it pays for marketing too (flagged marketingAddOn).
//   Signed but not live yet is NOT counted (product owner, 2026-12-11: "adds
//   confusion"). Paused-only is NOT a customer (listed separately);
//   canceled/expired and payroll/investor/hardware-only subscriptions don't count.
// BILLING: billed (active/past_due) → billing starts <date> (scheduled) →
//   payment issue (unpaid) → not billed.

export const CUSTOMER_SUB_STATUSES = ["active", "past_due", "scheduled", "unpaid"];

export type CustomerBilling = "billed" | "billing_starts" | "payment_issue" | "not_billed";

export type CustomerRow = {
  key: string;
  companyId: string | null;
  companyName: string | null;
  tenantIds: string[];
  aioBusinessName: string | null;
  products: ("ordering" | "marketing")[];
  billing: CustomerBilling;
  /** Earliest start date of a scheduled subscription, when billing is "billing_starts". */
  billingStarts: string | null;
  /** The completed marketing session that makes marketing live, or null. Drives the "Live – marketing" count. */
  marketingSession: string | null;
  /** Billing of the marketing subscriptions alone (the Marketing drawer groups by it). */
  marketingBilling: CustomerBilling;
  marketingBillingStarts: string | null;
  /** Transacting (so an ordering customer) and also signed for marketing. Not counted as marketing. */
  marketingAddOn: boolean;
  txCount: number;
  volume: number;
  lastTxDate: string | null;
  subscriptions: string;
  billingNote: string | null;
  /** billingNote of the marketing subscriptions alone (the Marketing drawer shows it). */
  marketingBillingNote: string | null;
  notes: string[];
};

export type LiveAccountsResult = {
  buckets: Record<BucketId, AccountRow[]>;
  fixes: SuggestedFix[];
  customers: CustomerRow[];
  /** Not churned, only paused ordering/marketing subscriptions, not transacting. Not counted. */
  paused: CustomerRow[];
};

/** "Tenant Id is 2071 → should be 2033" / "Set Tenant Id = 1987". */
export function suggestedFixText(storedRaw: string | null, tenantId: string): string {
  return storedRaw ? `Tenant Id is ${storedRaw} → should be ${tenantId}` : `Set Tenant Id = ${tenantId}`;
}

function summarizeSubscriptions(subs: SubscriptionRecord[]): string {
  if (subs.length === 0) return "—";
  return subs
    .map(s => {
      const status = statusOf(s);
      const bits = [
        s.status,
        status === "scheduled" && s.startDate ? `starts ${s.startDate.slice(0, 10)}` : null,
        s.frequency,
        s.paymentMethod !== undefined && status !== "canceled" ? paymentMethodKind(s.paymentMethod) : null,
        s.lastPaymentDate ? `last paid ${s.lastPaymentDate.slice(0, 10)}` : null,
        s.lastPaymentStatus && s.lastPaymentStatus !== "succeeded" ? `last payment ${s.lastPaymentStatus}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      // The real products, not HubSpot's "<first line item> + N more".
      const real = (s.lineItemNames ?? []).filter(n => !PLACEHOLDER_LINE.test(n));
      const label = real.length ? real.join(" + ") : s.name ?? "(unnamed)";
      return `${label}${bits ? ` (${bits})` : ""}`;
    })
    .join("; ");
}

/** Subscription statuses whose deal's Billing Notes the page shows: a delayed start or a payment problem. */
export const BILLING_NOTE_STATUSES = ["scheduled", "unpaid", "past_due", "paused"];

/**
 * The rep's Billing Notes (deal `billing_notes`) behind any delayed or troubled
 * subscription, de-duplicated, one per line. Null when there are none.
 */
export function billingNote(subs: SubscriptionRecord[]): string | null {
  const notes = subs
    .filter(s => BILLING_NOTE_STATUSES.includes(statusOf(s)))
    .flatMap(s => s.dealBillingNotes ?? []);
  return notes.length ? [...new Set(notes)].join("\n") : null;
}

function churnNotes(company: CompanyRecord, txCount: number, activeSub: boolean): string[] {
  const notes = [`HubSpot Company Status: ${company.properties[COMPANY_STATUS_PROP]}`];
  if (txCount > 0) notes.push("Still ran card transactions in the last 30 days");
  if (activeSub) notes.push("Still has an active subscription");
  return notes;
}

const MATCH_LABEL: Record<MatchKind, MatchLabel> = {
  override: "override",
  id: "tenant id",
  ambiguous: "ambiguous",
  name: "name match — suggested",
  none: "unmatched",
};

export function buildLiveAccounts(input: LiveAccountsInput): LiveAccountsResult {
  const overrides = input.overrides ?? TENANT_COMPANY_OVERRIDES;
  const companies = new Map(input.companies.map(c => [c.id, c]));
  const companyList = [...companies.values()];
  const businesses = new Map(input.aioBusinesses.map(b => [b.id, b]));
  const activity = new Map(input.activity.map(a => [a.tenantId, a]));

  // Active subscriptions per company.
  const subsByCompany = new Map<string, SubscriptionRecord[]>();
  for (const s of input.subscriptions) {
    if (!isActiveSubscriptionStatus(s.status)) continue;
    for (const cid of new Set(s.companyIds)) subsByCompany.set(cid, [...(subsByCompany.get(cid) ?? []), s]);
  }
  const kindsOf = (cid: string) => new Set((subsByCompany.get(cid) ?? []).flatMap(s => [...subscriptionKinds(s)]));
  // Every platform subscription per company, any status: decides why a
  // transacting tenant isn't billed.
  const platformSubsByCompany = new Map<string, SubscriptionRecord[]>();
  for (const s of input.subscriptions) {
    if (!sells(s, "ordering")) continue;
    for (const cid of new Set(s.companyIds)) platformSubsByCompany.set(cid, [...(platformSubsByCompany.get(cid) ?? []), s]);
  }

  // Match every transacting tenant.
  const matches = new Map<string, TenantMatch>();
  for (const a of input.activity) {
    let m = matchTenantById(a.tenantId, companyList, overrides);
    if (m.kind === "none") {
      const pool = [...(input.nameCandidates.get(a.tenantId) ?? []), ...companyList];
      m = matchTenantByName(businesses.get(a.tenantId), pool);
      for (const c of pool) if (!companies.has(c.id)) companies.set(c.id, c);
    }
    matches.set(a.tenantId, m);
  }

  // Confirmed (override / id) tenants per company.
  const confirmedTenants = new Map<string, string[]>();
  for (const [tenantId, m] of matches) {
    if ((m.kind === "override" || m.kind === "id") && m.companyId) {
      confirmedTenants.set(m.companyId, [...(confirmedTenants.get(m.companyId) ?? []), tenantId]);
    }
  }
  // Overrides also confirm a company's tenant when that tenant didn't transact.
  for (const [tenantId, cid] of Object.entries(overrides)) {
    if (!activity.has(tenantId)) confirmedTenants.set(cid, [...(confirmedTenants.get(cid) ?? []), tenantId]);
  }

  const buckets = Object.fromEntries(BUCKETS.map(b => [b.id, [] as AccountRow[]])) as Record<BucketId, AccountRow[]>;
  const fixes: SuggestedFix[] = [];

  // A tenant-id match (not an override) whose AIO name doesn't resemble the
  // company: probably the wrong Tenant Id on the company. Flagged, not undone.
  const mismatches = new Map<string, { tenantId: string; companyId: string; text: string }>();
  const mismatchNote = (tenantId: string, cid: string): string | null => {
    if (matches.get(tenantId)?.kind !== "id") return null;
    const b = businesses.get(tenantId);
    const company = companies.get(cid);
    if (!company || !namesDisagree(b, companyName(company))) return null;
    // Same street address: a renamed or rebranded restaurant (Brundavan = Pista House), not a wrong id.
    if (addressesAgree(b, company.properties.address)) return null;
    const where = b!.restaurants[0]?.address ? ` (${b!.restaurants[0].address})` : "";
    const text = `AIO calls tenant ${tenantId} "${b!.businessName}"${where}: check this company's Tenant Id`;
    mismatches.set(`${cid}:${tenantId}`, { tenantId, companyId: cid, text });
    return text;
  };

  const sumActivity = (tenantIds: string[]) => {
    let txCount = 0, volume = 0, lastTxDate: string | null = null;
    for (const t of tenantIds) {
      const a = activity.get(t);
      if (!a) continue;
      txCount += a.txCount;
      volume += a.volume;
      if (a.lastTxDate && (!lastTxDate || a.lastTxDate > lastTxDate)) lastTxDate = a.lastTxDate;
    }
    return { txCount, volume, lastTxDate };
  };
  const businessNameFor = (tenantIds: string[]) =>
    tenantIds.map(t => businesses.get(t)?.businessName).filter(Boolean).join(", ") || null;

  // ── Company rows (every company with an active subscription) ──
  for (const [cid, subs] of subsByCompany) {
    const company = companies.get(cid);
    const kinds = kindsOf(cid);
    const confirmed = confirmedTenants.get(cid) ?? [];
    const storedNumber = company ? companyTenantNumber(company) : null;
    const stored = storedNumber ? [storedNumber] : [];
    // Stored ids not taken by an override pointing elsewhere.
    const storedOwn = stored.filter(t => !overrides[t] || overrides[t] === cid);
    const tenantIds = [...new Set([...confirmed, ...storedOwn])];
    const transacting = confirmed.filter(t => (activity.get(t)?.txCount ?? 0) > 0);
    const act = sumActivity(transacting);
    const notes: string[] = [];
    for (const t of stored) {
      if (overrides[t] && overrides[t] !== cid) notes.push(`Tenant ${t} is assigned to company ${overrides[t]} by override`);
      const m = matches.get(t);
      if (m?.kind === "ambiguous") notes.push(`Tenant ${t} is also claimed by ${m.candidates.filter(c => c.id !== cid).map(c => c.name).join(", ")}`);
    }
    for (const [t, m] of matches) {
      if (m.kind === "name" && m.companyId === cid) notes.push(`Possible tenant ${t} (name match — suggested)`);
    }
    for (const t of confirmed) {
      const note = mismatchNote(t, cid);
      if (note) notes.push(note);
    }
    const base: Omit<AccountRow, "key" | "discovery"> = {
      rowKind: "company",
      companyId: cid,
      companyName: company ? companyName(company) : `Company ${cid}`,
      tenantIds,
      aioBusinessName: businessNameFor(tenantIds),
      ...act,
      match: confirmed.some(t => overrides[t] === cid) ? "override" : tenantIds.length ? "tenant id" : "unmatched",
      candidates: [],
      subscriptions: summarizeSubscriptions(subs),
      billingNote: billingNote(subs),
      notes,
    };

    if (isChurnedCompany(company)) {
      notes.unshift(...churnNotes(company!, act.txCount, true));
      buckets.churned.push({ ...base, key: `churned:${cid}`, discovery: null });
      continue;
    }
    if (kinds.has("ordering")) {
      const bucket: BucketId = transacting.length
        ? "live_ordering"
        : tenantIds.length
          ? "paying_no_transactions"
          : "paying_no_tenant";
      buckets[bucket].push({ ...base, key: `${bucket}:${cid}`, discovery: null });
    }
    // A transacting restaurant is an ordering customer, even if it also pays
    // for marketing (product owner, 2026-12-11), so it isn't a marketing row.
    if (kinds.has("marketing") && transacting.length === 0) {
      const meetings = input.meetingsByCompany.get(cid) ?? [];
      const evidence = marketingDiscovery(meetings);
      const bucket: BucketId = evidence ? "live_marketing" : "marketing_no_discovery";
      buckets[bucket].push({
        ...base,
        key: `${bucket}:${cid}`,
        discovery: evidence ? describeMeeting(evidence) : meetings.length ? `${meetings.length} meeting(s), none a completed marketing session` : "No meetings",
      });
    }
    if (!kinds.has("ordering") && !kinds.has("marketing")) {
      buckets.other_only.push({ ...base, key: `other_only:${cid}`, discovery: null });
    }
  }

  // ── Transacting tenants with no paying platform company ──
  for (const a of input.activity) {
    if (a.txCount <= 0) continue;
    const m = matches.get(a.tenantId)!;
    const confirmedCompany = (m.kind === "override" || m.kind === "id") ? m.companyId : null;
    if (confirmedCompany && kindsOf(confirmedCompany).has("ordering")) continue;
    const company = m.companyId ? companies.get(m.companyId) : undefined;
    // A churned company with an active subscription already has its row.
    const churned = confirmedCompany !== null && isChurnedCompany(company);
    if (churned && subsByCompany.has(confirmedCompany)) continue;
    // Only a confirmed company decides the bucket; a name match only informs.
    const platformSubs = m.companyId ? platformSubsByCompany.get(m.companyId) ?? [] : [];
    const confirmedSubs = confirmedCompany ? platformSubs : [];
    const bucket: BucketId = churned
      ? "churned"
      : confirmedSubs.some(s => statusOf(s) === "scheduled")
      ? "signed_billing_pending"
      : confirmedSubs.some(s => statusOf(s) === "unpaid" || statusOf(s) === "paused")
        ? "payment_issue"
        : "transacting_not_paying";
    const notes: string[] = churned ? churnNotes(company!, a.txCount, false) : [];
    if (confirmedCompany && bucket === "transacting_not_paying") {
      const kinds = [...kindsOf(confirmedCompany)];
      notes.push(kinds.length ? `Company has no active platform subscription (has: ${kinds.join(", ")})` : "Company has no active subscription");
    }
    const mismatch = confirmedCompany ? mismatchNote(a.tenantId, confirmedCompany) : null;
    if (mismatch) notes.push(mismatch);
    if (m.kind === "name") notes.push(`Name score ${m.score!.toFixed(2)}${m.cityMatch ? ", same city" : ""} — verify before using`);
    buckets[bucket].push({
      key: `${bucket}:${a.tenantId}`,
      rowKind: "tenant",
      companyId: m.companyId,
      companyName: m.companyId ? (company ? companyName(company) : `Company ${m.companyId}`) : null,
      tenantIds: [a.tenantId],
      aioBusinessName: businesses.get(a.tenantId)?.businessName ?? null,
      txCount: a.txCount,
      volume: a.volume,
      lastTxDate: a.lastTxDate,
      match: MATCH_LABEL[m.kind],
      candidates: m.candidates,
      subscriptions: m.companyId ? summarizeSubscriptions(platformSubs.length ? platformSubs : subsByCompany.get(m.companyId) ?? []) : "—",
      billingNote: billingNote(confirmedSubs),
      discovery: null,
      notes,
    });
  }

  // ── Suggested HubSpot fixes ──
  for (const { tenantId, companyId, text } of mismatches.values()) {
    fixes.push({ companyId, companyName: companyName(companies.get(companyId)!), tenantId, source: "mismatch", text });
  }
  for (const [cid, tenantIds] of confirmedTenants) {
    const company = companies.get(cid);
    if (!company) continue;
    const primary = companyTenantNumber(company);
    if (primary && tenantIds.includes(primary)) continue;
    const tenantId = [...tenantIds].sort((x, y) => (activity.get(y)?.txCount ?? 0) - (activity.get(x)?.txCount ?? 0))[0];
    const source = tenantIds.some(t => overrides[t] === cid) ? "override" : "id";
    fixes.push({ companyId: cid, companyName: companyName(company), tenantId, source, text: suggestedFixText(storedTenantRaw(company), tenantId) });
  }
  for (const [tenantId, m] of matches) {
    if (m.kind !== "name" || !m.companyId || confirmedTenants.has(m.companyId)) continue;
    const company = companies.get(m.companyId);
    if (!company) continue;
    fixes.push({
      companyId: m.companyId,
      companyName: companyName(company),
      tenantId,
      source: "name",
      text: `${suggestedFixText(storedTenantRaw(company), tenantId)} (name match — verify first)`,
    });
  }

  for (const rows of Object.values(buckets)) rows.sort((a, b) => b.volume - a.volume || (a.companyName ?? "").localeCompare(b.companyName ?? ""));

  // ── Customers ──
  const customers: CustomerRow[] = [];
  const paused: CustomerRow[] = [];
  const productSubs = new Map<string, SubscriptionRecord[]>();
  for (const s of input.subscriptions) {
    if (!sells(s, "ordering") && !sells(s, "marketing")) continue;
    for (const cid of new Set(s.companyIds)) productSubs.set(cid, [...(productSubs.get(cid) ?? []), s]);
  }
  const transactingByCompany = new Map<string, string[]>();
  for (const [cid, tenantIds] of confirmedTenants) {
    const t = tenantIds.filter(id => (activity.get(id)?.txCount ?? 0) > 0);
    if (t.length) transactingByCompany.set(cid, t);
  }
  const customerCompanies = new Set([...productSubs.keys(), ...transactingByCompany.keys()]);
  for (const cid of customerCompanies) {
    const company = companies.get(cid);
    if (isChurnedCompany(company)) continue;
    const subs = productSubs.get(cid) ?? [];
    const statuses = new Set(subs.map(statusOf));
    const transacting = transactingByCompany.get(cid) ?? [];
    const signed = CUSTOMER_SUB_STATUSES.some(x => statuses.has(x));
    const current = subs.filter(s => statusOf(s) !== "canceled" && statusOf(s) !== "expired");
    const products = new Set(current.flatMap(s => [...subscriptionKinds(s)].filter((k): k is "ordering" | "marketing" => k !== "other")));
    if (transacting.length) products.add("ordering");
    // The MARKETING subscription itself must be signed (not just any product subscription).
    const marketingSigned = subs.some(x => sells(x, "marketing") && CUSTOMER_SUB_STATUSES.includes(statusOf(x)));
    // Marketing counts marketing-only customers: a transacting restaurant is an
    // ordering customer even if it also pays for marketing (product owner,
    // 2026-12-11); it's flagged as marketingAddOn instead.
    const session = marketingSigned && transacting.length === 0 ? marketingDiscovery(input.meetingsByCompany.get(cid) ?? []) : null;
    const marketingLive = session !== null;
    const marketingAddOn = marketingSigned && transacting.length > 0;
    const live = transacting.length > 0 || marketingLive;
    const isPaused = !live && !signed && statuses.has("paused");
    if (!live && !isPaused) continue;
    const billingOf = (list: SubscriptionRecord[]) => {
      const st = new Set(list.map(statusOf));
      const starts = list.filter(s => statusOf(s) === "scheduled").map(s => s.startDate?.slice(0, 10)).filter(Boolean).sort() as string[];
      const b: CustomerBilling = st.has("active") || st.has("past_due")
        ? "billed"
        : st.has("scheduled") ? "billing_starts"
          : st.has("unpaid") ? "payment_issue"
            : "not_billed";
      return { billing: b, starts: b === "billing_starts" ? starts[0] ?? null : null };
    };
    const overall = billingOf(current);
    const mkt = billingOf(current.filter(s => sells(s, "marketing")));
    const billing = overall.billing;
    const tenantIds = [...new Set([...(confirmedTenants.get(cid) ?? [])])];
    const row: CustomerRow = {
      key: `customer:${cid}`,
      companyId: cid,
      companyName: company ? companyName(company) : `Company ${cid}`,
      tenantIds,
      aioBusinessName: businessNameFor(tenantIds),
      products: (["ordering", "marketing"] as const).filter(p => products.has(p)),
      billing,
      billingStarts: overall.starts,
      marketingSession: session ? describeMeeting(session) : null,
      marketingBilling: mkt.billing,
      marketingBillingStarts: mkt.starts,
      marketingAddOn,
      ...sumActivity(transacting),
      subscriptions: summarizeSubscriptions(current),
      billingNote: billingNote(current),
      marketingBillingNote: billingNote(current.filter(s => sells(s, "marketing"))),
      notes: [],
    };
    (isPaused ? paused : customers).push(row);
  }
  // Transacting tenants no confirmed company claims: a customer on their own.
  for (const a of input.activity) {
    if (a.txCount <= 0) continue;
    const m = matches.get(a.tenantId)!;
    if ((m.kind === "override" || m.kind === "id") && m.companyId) continue;
    const notes: string[] = [];
    if (m.kind === "name" && m.companyId) notes.push(`Possibly ${companyName(companies.get(m.companyId)!)} (name match): link it so it isn't counted twice`);
    if (m.kind === "ambiguous") notes.push(`Tenant ${a.tenantId} is on several companies: ${m.candidates.map(c => c.name).join(", ")}`);
    customers.push({
      key: `customer:tenant:${a.tenantId}`,
      companyId: null,
      companyName: null,
      tenantIds: [a.tenantId],
      aioBusinessName: businesses.get(a.tenantId)?.businessName ?? null,
      products: ["ordering"],
      billing: "not_billed",
      billingStarts: null,
      marketingSession: null,
      marketingBilling: "not_billed",
      marketingBillingStarts: null,
      marketingAddOn: false,
      txCount: a.txCount,
      volume: a.volume,
      lastTxDate: a.lastTxDate,
      subscriptions: "—",
      billingNote: null,
      marketingBillingNote: null,
      notes,
    });
  }
  const byVolume = (a: CustomerRow, b: CustomerRow) =>
    b.volume - a.volume || (a.companyName ?? a.aioBusinessName ?? "").localeCompare(b.companyName ?? b.aioBusinessName ?? "");
  customers.sort(byVolume);
  paused.sort(byVolume);

  return { buckets, fixes, customers, paused };
}
