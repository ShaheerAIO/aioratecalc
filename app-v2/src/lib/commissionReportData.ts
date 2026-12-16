// Loader for the admin-only Hardware Commissions report (2026-12-16).
// READ-ONLY against HubSpot: every call goes through the adapter's
// GET / search / batch-read functions. The admin check lives in
// actions/commissionReport.ts, which is the only caller.
//
// Also holds the pure pieces the action and its tests share: filter parsing,
// HubSpot properties → ReportLineInput, and commission_adjustments rows ↔
// CommissionAdjustment (with validation).

import {
  SALES_PIPELINE_STAGES,
  batchReadCompanies,
  batchReadDeals,
  batchReadLineItems,
  batchReadProductsById,
  classifyDealStage,
  isAtOrPastClosedWon,
  listAllOwners,
  listProducts,
  parseDealIdInput,
  readDealLineItemIds,
  readDealPrimaryCompanies,
  readDealPropertyOptions,
  searchDealsInDateRange,
  type HubspotOwner,
  type HubspotRecord,
} from "@/lib/adapters/hubspot";
import type { commissionAdjustments } from "@/lib/db/schema";
import type { CatalogProduct } from "@/types/merchant";
import { NO_COMPANY_PREFIX, type CommissionAdjustment, type PlanKey, type ReportLineInput } from "@/lib/commissionReportTypes";

// ── Filters ─────────────────────────────────────────────────────────────────

// HubSpot's own portal timezone (account-info, read 2026-12-16).
const PORTAL_TIME_ZONE = "America/Los_Angeles";

/**
 * Deal date properties the report can filter on, all verified on the portal
 * 2026-12-16 (GET /crm/v3/properties/deals). `zone` says which calendar day a
 * value belongs to: "portal" for a real timestamp (the day in the portal's
 * timezone), "utc" for HubSpot `date` properties (stored as UTC midnight) and
 * for `install_date_new`, a datetime that holds a day set at local midnight
 * (04:00Z/05:00Z seen), so its UTC date is the intended day.
 */
export const COMMISSION_DATE_FIELDS = {
  closedate: { label: "Close Date", zone: "portal" },
  signed_date: { label: "Signed Date", zone: "utc" },
  install_date_new: { label: "Scheduled Install Date", zone: "utc" },
  activation_date: { label: "Activation Date", zone: "utc" },
} as const;

export type CommissionDateField = keyof typeof COMMISSION_DATE_FIELDS;
type Zone = (typeof COMMISSION_DATE_FIELDS)[CommissionDateField]["zone"];

export type CommissionReportFilters = {
  from: string;            // YYYY-MM-DD, inclusive
  to: string;              // YYYY-MM-DD, inclusive
  dateField: CommissionDateField;
  includeOpenDeals: boolean;
  /**
   * An explicit deal list (ids or HubSpot deal URLs, parsed to ids). When
   * non-empty it replaces the search: from/to, the date filter and the stage
   * filter are ignored and exactly these deals load. `dateField` still picks
   * which date fills `closeDate`.
   */
  dealIds?: string[];
};

export const MAX_DEAL_IDS = 500;

const YMD = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(ymd: string): boolean {
  if (!YMD.test(ymd)) return false;
  const d = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

/**
 * Pure: validates filters arriving from the browser. Default: closed-won only,
 * by Activation Date. Why Activation (2026-12-16): it reproduces the November
 * 2026 list finance paid (45 of its 46 companies, nothing extra). Signed Date
 * missed 22 of them (signed Sept or earlier, activated in November) and Close
 * Date pulled in ~14 long-live migrated accounts bulk-edited on 2026-11-17.
 */
export function parseCommissionFilters(input: unknown):
  { ok: true; value: CommissionReportFilters } | { ok: false; error: string } {
  const f = (input ?? {}) as Record<string, unknown>;
  const from = typeof f.from === "string" ? f.from.trim() : "";
  const to = typeof f.to === "string" ? f.to.trim() : "";
  const dateField = f.dateField ?? "activation_date";
  if (typeof dateField !== "string" || !Object.hasOwn(COMMISSION_DATE_FIELDS, dateField)) {
    return { ok: false, error: `Unknown date field "${String(dateField)}".` };
  }
  const includeOpenDeals = f.includeOpenDeals === true;

  if (f.dealIds !== undefined && !Array.isArray(f.dealIds)) return { ok: false, error: "Deal ids must be a list." };
  const raw = ((f.dealIds as unknown[] | undefined) ?? [])
    .map(v => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean);
  if (raw.length > 0) {
    const dealIds: string[] = [];
    for (const r of raw) {
      const id = parseDealIdInput(r);
      if (!id) return { ok: false, error: `"${r}" is not a HubSpot deal id or deal URL.` };
      if (!dealIds.includes(id)) dealIds.push(id);
    }
    if (dealIds.length > MAX_DEAL_IDS) return { ok: false, error: `At most ${MAX_DEAL_IDS} deals at a time (got ${dealIds.length}).` };
    return { ok: true, value: { from, to, dateField: dateField as CommissionDateField, includeOpenDeals, dealIds } };
  }

  if (!isRealDate(from) || !isRealDate(to)) return { ok: false, error: "Dates must be YYYY-MM-DD." };
  if (from > to) return { ok: false, error: "The start date is after the end date." };
  return { ok: true, value: { from, to, dateField: dateField as CommissionDateField, includeOpenDeals } };
}

/** Wall-clock offset of `zone` at instant `ms`, in ms (LA in November: -8h). */
function zoneOffsetMs(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const n = (t: string) => Number(parts.find(p => p.type === t)!.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) - Math.floor(ms / 1000) * 1000;
}

/** Pure: epoch ms at the start of calendar day `ymd` in `zone`. */
export function dayStartMs(ymd: string, zone: Zone): number {
  const utcMidnight = Date.parse(`${ymd}T00:00:00Z`);
  if (zone === "utc") return utcMidnight;
  const guess = utcMidnight - zoneOffsetMs(utcMidnight, PORTAL_TIME_ZONE);
  return utcMidnight - zoneOffsetMs(guess, PORTAL_TIME_ZONE);
}

/** Pure: [from 00:00, to 23:59:59.999] of the filter's days, as epoch ms. */
export function dateRangeMs(filters: Pick<CommissionReportFilters, "from" | "to" | "dateField">): { fromMs: number; toMs: number } {
  const zone = COMMISSION_DATE_FIELDS[filters.dateField].zone;
  const next = new Date(Date.parse(`${filters.to}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return { fromMs: dayStartMs(filters.from, zone), toMs: dayStartMs(next, zone) - 1 };
}

/** Pure: a HubSpot date/datetime value ("2026-11-30", ISO, or epoch ms) → its calendar day in `zone`. */
export function toIsoDay(value: string | null | undefined, zone: Zone): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  if (YMD.test(v)) return v;
  const ms = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(ms)) return null;
  if (zone === "utc") return new Date(ms).toISOString().slice(0, 10);
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: PORTAL_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(ms));
}

// ── Deal stages ─────────────────────────────────────────────────────────────

/**
 * Pure: a won deal for commission purposes. Closed Won AND every later stage
 * the deal moves on to once won (Onboarding … Deal Active), which HubSpot marks
 * not-closed; NOT the closed-without-winning ones that sit after Closed Won in
 * the pipeline (Non-Start, Cancelled Before Live, Churned, Closed Lost).
 */
export function isWonDealStage(stageId: string | null): boolean {
  const c = classifyDealStage(stageId);
  return isAtOrPastClosedWon(stageId) && !(c.closed && !c.won);
}

function isLostDealStage(stageId: string | null): boolean {
  const c = classifyDealStage(stageId);
  return c.closed && !c.won;
}

export const WON_DEAL_STAGE_IDS = SALES_PIPELINE_STAGES.filter(s => isWonDealStage(s.id)).map(s => s.id);

// ── HubSpot properties → ReportLineInput ────────────────────────────────────

export const DEAL_PROPS = ["dealname", "dealstage", "pipeline", "dealtype", "hubspot_owner_id"];

export const LINE_ITEM_PROPS = [
  "name", "hs_product_id", "price", "quantity", "amount", "hs_discount_percentage",
  "recurringbillingfrequency", "hs_recurring_billing_period",
];

function str(v: string | null | undefined): string | null {
  const t = (v ?? "").trim();
  return t === "" ? null : t;
}

function num(v: string | null | undefined): number | null {
  const t = str(v);
  if (t === null) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function ownerName(o: Pick<HubspotOwner, "firstName" | "lastName" | "email">): string | null {
  return [o.firstName, o.lastName].filter(Boolean).join(" ") || str(o.email);
}

type DealContext = Omit<ReportLineInput, "lineItemId" | "name" | "productId" | "unitPrice" | "quantity" | "netPrice" | "discountPct" | "recurring">;

/** Pure: a deal row (+ its company and owner) → the deal half of every ReportLineInput on it. */
export function toDealContext(
  deal: HubspotRecord,
  dateField: CommissionDateField,
  company: { id: string; name: string } | null,
  owners: Map<string, string | null>,
): DealContext {
  const p = deal.properties;
  const stageId = str(p.dealstage);
  const ownerId = str(p.hubspot_owner_id);
  return {
    // No company → its own key per deal, so unrelated company-less deals never
    // pool into one "company" (sharing one kit, one first kiosk, one plan).
    companyId: company?.id ?? `${NO_COMPANY_PREFIX}${deal.id}`,
    companyName: company?.name ?? "(no company on deal)",
    dealId: deal.id,
    dealName: str(p.dealname),
    dealType: str(p.dealtype),
    dealStage: classifyDealStage(stageId).label ?? stageId,
    dealClosedWon: isWonDealStage(stageId),
    closeDate: toIsoDay(p[dateField], COMMISSION_DATE_FIELDS[dateField].zone),
    ownerId,
    ownerName: ownerId ? owners.get(ownerId) ?? null : null,
  };
}

/**
 * Pure: one line item → ReportLineInput. `netPrice` is HubSpot's own `amount`
 * (after discount); only when that is blank is it rebuilt from price × qty ×
 * (1 − discount%). `recurring` follows listDealLineItems: a billing frequency
 * (or term) on the line means recurring.
 */
export function toReportLine(deal: DealContext, item: HubspotRecord): ReportLineInput {
  const p = item.properties;
  const unitPrice = num(p.price) ?? 0;
  const quantity = num(p.quantity) ?? 0;
  const discountPct = num(p.hs_discount_percentage);
  return {
    ...deal,
    lineItemId: item.id,
    name: str(p.name) ?? "(unnamed line item)",
    productId: str(p.hs_product_id),
    unitPrice,
    quantity,
    netPrice: num(p.amount) ?? unitPrice * quantity * (1 - (discountPct ?? 0) / 100),
    discountPct,
    recurring: Boolean(str(p.recurringbillingfrequency) || str(p.hs_recurring_billing_period)),
  };
}

// ── Loaders ─────────────────────────────────────────────────────────────────

export type CommissionLinesResult = {
  lines: ReportLineInput[];
  dealTypes: Array<{ value: string; label: string }>;
  /** Owners of the deals loaded, by name. */
  owners: Array<{ id: string; name: string }>;
};

/** The report looks only at New Business deals (HubSpot dealtype internal value). */
export const COMMISSION_DEAL_TYPES = ["newbusiness"];

async function findDeals(filters: CommissionReportFilters): Promise<HubspotRecord[]> {
  const properties = [...DEAL_PROPS, filters.dateField];
  // An explicit list loads exactly those deals, in the order given, whatever their stage.
  if (filters.dealIds?.length) {
    const byId = new Map((await batchReadDeals(filters.dealIds, properties)).map(d => [d.id, d]));
    return filters.dealIds.map(id => byId.get(id)).filter((d): d is HubspotRecord => !!d);
  }
  const { fromMs, toMs } = dateRangeMs(filters);
  const found = await searchDealsInDateRange({
    property: filters.dateField,
    fromMs,
    toMs,
    dealTypes: COMMISSION_DEAL_TYPES,
    stageIds: filters.includeOpenDeals ? undefined : WON_DEAL_STAGE_IDS,
    properties,
  });
  // Open deals on request; lost/cancelled/churned never.
  return found.filter(d => !isLostDealStage(str(d.properties.dealstage)));
}

export async function loadCommissionLines(filters: CommissionReportFilters): Promise<CommissionLinesResult> {
  const deals = await findDeals(filters);
  const dealIds = deals.map(d => d.id);

  const [companyByDeal, lineIdsByDeal, allOwners, dealTypes] = await Promise.all([
    readDealPrimaryCompanies(dealIds),
    readDealLineItemIds(dealIds),
    listAllOwners(),
    readDealPropertyOptions("dealtype"),
  ]);
  const companyIds = [...new Set([...companyByDeal.values()].filter((id): id is string => !!id))];
  const [companies, items] = await Promise.all([
    batchReadCompanies(companyIds, ["name"]),
    batchReadLineItems([...lineIdsByDeal.values()].flat(), LINE_ITEM_PROPS),
  ]);

  const companyName = new Map(companies.map(c => [c.id, str(c.properties.name) ?? "(unnamed company)"]));
  const ownerNames = new Map(allOwners.map(o => [o.id, ownerName(o)]));
  const itemById = new Map(items.map(i => [i.id, i]));

  const lines: ReportLineInput[] = [];
  const usedOwners = new Map<string, string>();
  for (const deal of deals) {
    const companyId = companyByDeal.get(deal.id) ?? null;
    const company = companyId ? { id: companyId, name: companyName.get(companyId) ?? `Company ${companyId}` } : null;
    const ctx = toDealContext(deal, filters.dateField, company, ownerNames);
    if (ctx.ownerId) usedOwners.set(ctx.ownerId, ctx.ownerName ?? `Owner ${ctx.ownerId}`);
    for (const id of lineIdsByDeal.get(deal.id) ?? []) {
      const item = itemById.get(id);
      if (item) lines.push(toReportLine(ctx, item));
    }
  }

  return {
    lines,
    dealTypes,
    owners: [...usedOwners].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/**
 * The active catalog (listProducts), plus any product a line references that
 * listProducts leaves out (inactive, archived, or filtered), read by id.
 */
export async function loadCommissionCatalog(referencedProductIds: string[]): Promise<CatalogProduct[]> {
  const active = await listProducts();
  const known = new Set(active.map(p => p.hubspotProductId));
  const missing = [...new Set(referencedProductIds)].filter(id => id && !known.has(id));
  return missing.length ? [...active, ...(await batchReadProductsById(missing))] : active;
}

// ── commission_adjustments rows ↔ CommissionAdjustment ──────────────────────

type AdjustmentRow = typeof commissionAdjustments.$inferSelect;
export type AdjustmentRowValues = Pick<AdjustmentRow, "kind" | "companyId" | "lineItemId" | "plan" | "scope" | "reason" | "ownerId" | "ownerName">;

export type StoredCommissionAdjustment = CommissionAdjustment & { id: string; createdBy: string; createdAt: string };

const PLANS: Record<PlanKey, true> = { order_pay_only: true, all_in_one: true, marketing_only: true, marketing_partial: true };
export const PLAN_KEYS = Object.keys(PLANS) as PlanKey[];

const HUBSPOT_ID = /^\d+$/;

/** Pure: validates an adjustment from the browser (or a stored row) and trims its text. */
export function validateAdjustment(input: unknown):
  { ok: true; value: CommissionAdjustment } | { ok: false; error: string } {
  const a = (input ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const companyId = text(a.companyId);
  const reason = text(a.reason);
  const needCompany = () => (HUBSPOT_ID.test(companyId) ? null : "A HubSpot company id is required.");

  switch (a.kind) {
    case "waive_company": {
      const err = needCompany() ?? (reason ? null : "A reason is required to waive commission.");
      if (err) return { ok: false, error: err };
      if (a.scope !== "hardware" && a.scope !== "hardware_and_platform") {
        return { ok: false, error: "Scope must be hardware or hardware_and_platform." };
      }
      return { ok: true, value: { kind: "waive_company", companyId, reason, scope: a.scope } };
    }
    case "waive_line": {
      const lineItemId = text(a.lineItemId);
      if (!HUBSPOT_ID.test(lineItemId)) return { ok: false, error: "A HubSpot line item id is required." };
      if (!reason) return { ok: false, error: "A reason is required to waive commission." };
      return { ok: true, value: { kind: "waive_line", lineItemId, reason } };
    }
    case "plan_override": {
      const err = needCompany();
      if (err) return { ok: false, error: err };
      if (typeof a.plan !== "string" || !Object.hasOwn(PLANS, a.plan)) {
        return { ok: false, error: `Plan must be one of ${PLAN_KEYS.join(", ")}.` };
      }
      return { ok: true, value: { kind: "plan_override", companyId, plan: a.plan as PlanKey } };
    }
    case "exclude_company": {
      const err = needCompany() ?? (reason ? null : "A reason is required to exclude a company.");
      if (err) return { ok: false, error: err };
      return { ok: true, value: { kind: "exclude_company", companyId, reason } };
    }
    case "exclude_rep": {
      const ownerId = text(a.ownerId);
      const ownerName = text(a.ownerName);
      if (!HUBSPOT_ID.test(ownerId)) return { ok: false, error: "A HubSpot owner id is required." };
      if (!ownerName) return { ok: false, error: "An owner name is required." };
      if (!reason) return { ok: false, error: "A reason is required to exclude a rep." };
      return { ok: true, value: { kind: "exclude_rep", ownerId, ownerName, reason } };
    }
    case "flag": {
      const note = text(a.note);
      const err = needCompany() ?? (note ? null : "A note is required on a flag.");
      if (err) return { ok: false, error: err };
      return { ok: true, value: { kind: "flag", companyId, note } };
    }
    default:
      return { ok: false, error: `Unknown adjustment kind "${String(a.kind)}".` };
  }
}

/** Pure: a validated adjustment → the columns it sets. Unused columns are null. */
export function adjustmentToRow(adj: CommissionAdjustment): AdjustmentRowValues {
  const row: AdjustmentRowValues = { kind: adj.kind, companyId: null, lineItemId: null, plan: null, scope: null, reason: null, ownerId: null, ownerName: null };
  switch (adj.kind) {
    case "waive_company": return { ...row, companyId: adj.companyId, scope: adj.scope, reason: adj.reason };
    case "waive_line": return { ...row, lineItemId: adj.lineItemId, reason: adj.reason };
    case "plan_override": return { ...row, companyId: adj.companyId, plan: adj.plan };
    case "exclude_company": return { ...row, companyId: adj.companyId, reason: adj.reason };
    case "exclude_rep": return { ...row, ownerId: adj.ownerId, ownerName: adj.ownerName, reason: adj.reason };
    case "flag": return { ...row, companyId: adj.companyId, reason: adj.note };
  }
}

/** Pure: a stored row → adjustment, or null when the row no longer validates (it is then ignored). */
export function rowToAdjustment(row: AdjustmentRow): StoredCommissionAdjustment | null {
  const parsed = validateAdjustment({
    kind: row.kind,
    companyId: row.companyId,
    lineItemId: row.lineItemId,
    plan: row.plan,
    scope: row.scope,
    ownerId: row.ownerId,
    ownerName: row.ownerName,
    reason: row.reason,
    note: row.reason,
  });
  if (!parsed.ok) return null;
  return { ...parsed.value, id: row.id, createdBy: row.createdBy, createdAt: row.createdAt.toISOString() };
}
