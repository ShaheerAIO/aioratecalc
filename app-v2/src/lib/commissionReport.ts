// The admin "Hardware Commissions" report: HubSpot line items in, per-line
// AE/RSM hardware commission out, grouped by company and by rep.
//
// Pure, like commission.ts and quoting.ts: no DB, no HubSpot. The caller reads
// the line items and the product catalog and passes them in.
//
// It reproduces the November 2026 report (hardware-commissions-by-company-
// 2026-11-v2.xlsx, reviewed by finance), which a one-off script built by
// running the line items through EasyOB's own quote code. The rules, by
// number as that workbook's Notes sheet gives them:
//
//   1. Basis is the line's NET price. Commission = (net − Cost to Rep × qty) ×
//      rate, via `lineHardwareCommission`. A rep's own discount on hardware no
//      kit or plan includes goes NEGATIVE, as intended.
//   2. One plan per COMPANY, read from its platform line (`inferPlan`), unless
//      a `plan_override` adjustment says otherwise.
//   3. What the plan includes earns nothing ("included"): the QSR Kit (All-in-
//      One, Order & Pay) or the Partial Ordering Kit (MPO) via
//      `decomposePackages`, applied ONCE per company across all its deals; a
//      marketing plan's 3 free Menu Board Computers via
//      `applyPlanIncludedHardware`, counted ACROSS the company's lines (EasyOB
//      has one line per product and applies the 3 per line). Lines are taken in
//      Deal ID then Line item ID order. A partly included line is split into
//      rows, with the net split by quantity.
//   4. The legacy "QSR POS Hardware Bundle" (252941875920) IS the whole QSR Kit:
//      one unit is included and nothing else at that company gets kit
//      coverage. The retired WiFi package counts as today's Unifi one.
//   5. $0 Onsite Installation / Training are "included" (comped).
//   6. The first kiosk (`firstKioskProductId`, plans with a kit only): ONE unit
//      per company at the flat first-kiosk rate, floored at 0.
//   7. Hardware with a cost and no rate earns the default rate.
//   8. DEVIATION from EasyOB, which pays one-time lines only: a recurring line
//      with a cost and a rate earns the same formula on one period's net, no
//      floor. With no rate it earns nothing.
//   9. No Cost to Rep → no figure (null), never 0.
//  10. Pre-auth and the processing-rate line are never commissionable.
//  11. No product id → "unmatched"; product not in the catalog → "not_in_catalog".
//  12. Waivers (`waive_company`): every one-time hardware line that would earn
//      or be no_cost reads 0/0 "waived — <reason>". Included lines stay
//      included; with scope "hardware" recurring lines are untouched, so a
//      discounted platform line can still take a company below zero. Scope
//      "hardware_and_platform" waives the recurring figures too.

import {
  DEFAULT_HARDWARE_REP_BPS, DEFAULT_HARDWARE_RSM_BPS, FIRST_KIOSK_REP_BPS, FIRST_KIOSK_RSM_BPS,
  isNotCommissionable, isPolicyComped, lineHardwareCommission,
} from "@/lib/commission";
import { decomposePackages, KIT_DEFAULT_PRODUCTS, kitFor, PRODUCT_PARTS, type SheetKey } from "@/lib/quotePackages";
import {
  applyPlanIncludedHardware, firstKioskProductId, INCLUDED_SERVICE_PRODUCTS, lineNetAmount,
  MARKETING_ADDON_PRODUCT, MARKETING_INCLUDED_HARDWARE, NON_HARDWARE_PRODUCT_TYPES, ONLINE_ORDERING_PRODUCT,
  partialOrderingPosBlockers, PLATFORM_PRODUCTS, resolvePartialOrderingMarketing,
} from "@/lib/quoting";
import type { BillingFrequency, CatalogProduct, QuoteLine } from "@/types/merchant";
import type {
  CommissionAdjustment, CommissionRates, CommissionReport, CompanyTotal, ExcludedCompany, PlanKey, ProductCategory,
  RepTotal, ReportFilters, ReportLine, ReportLineInput, ReportLineStatus, ReportTotals, ReportWarning,
} from "@/lib/commissionReportTypes";
import { NO_COMPANY_PREFIX } from "@/lib/commissionReportTypes";

/** Today's rates. Any other set makes the report a what-if. */
export const DEFAULT_COMMISSION_RATES: CommissionRates = {
  defaultAeBps: DEFAULT_HARDWARE_REP_BPS,
  defaultRsmBps: DEFAULT_HARDWARE_RSM_BPS,
  firstKioskAeBps: FIRST_KIOSK_REP_BPS,
  firstKioskRsmBps: FIRST_KIOSK_RSM_BPS,
  applyToRatedProducts: false,
};

// ── Products the rules name ─────────────────────────────────────────────────

/** The $0 "QSR Kit" package SKU: no cost, no rate, never a sale. */
const QSR_KIT_SKU = "333450361558";
/** Rule 4: the legacy bundle is the whole QSR Kit. */
const LEGACY_BUNDLE_ID = "252941875920";
const LEGACY_KIT_LABEL = "QSR Kit — legacy QSR POS Hardware Bundle";
/** Legacy ids → today's, for kit decomposition ONLY (rows keep the original id, cost and rates). */
const DECOMP_ID_MAP: Record<string, string> = {
  "281351401209": "338690209525", // retired AIO WiFi Network Package → Unifi
};
/** "AIO Platform (1 to 5 Order Points)" / "QSR All In One - AIO Platform": the old full-POS plan. */
const LEGACY_PLATFORM_ID = "217526517443";
const SERVICE_IDS: string[] = INCLUDED_SERVICE_PRODUCTS.map(s => s.hubspotProductId);

// ── Categories ──────────────────────────────────────────────────────────────

const PART_CATEGORY: Record<SheetKey, ProductCategory> = {
  pos: "pos", cfd: "cfd", terminal: "terminal", kiosk27: "kiosk", kiosk156: "kiosk", mega: "kiosk",
  tableside: "pos", tablet: "tablet", kds: "kds", printer: "printer", drawer: "drawer", menuboard: "menuboard", wifi: "wifi",
};

/** Products the kit's sheet doesn't map (PRODUCT_PARTS), by id. */
const EXTRA_CATEGORY: Record<string, ProductCategory> = {
  "252941875920": "pos",     // QSR POS Hardware Bundle (legacy)
  "223511653101": "pos",     // mPOS
  "339229355762": "pos",     // POS (Dual Screen) + Payment Terminal
  "281351401209": "wifi",    // AIO WiFi Network Package (retired)
  "338691650250": "wifi",    // AIO Wifi Network Package - Pronto
  "250458906315": "printer", // Epson Sticky Printer
  "276754193118": "tablet",  // Clock in Tablet
  "332617109238": "kiosk",   // Marketing Kit - Mega Kiosk
  "332793212658": "kiosk",   // Marketing Kit - 27" Kiosk
  "343373224660": "kiosk",   // Mega Kiosk Loaner
  [INCLUDED_SERVICE_PRODUCTS[0].hubspotProductId]: "install",
  [INCLUDED_SERVICE_PRODUCTS[1].hubspotProductId]: "training",
};

const PLATFORM_IDS = new Set<string>([...Object.values(PLATFORM_PRODUCTS).map(p => p.hubspotProductId), LEGACY_PLATFORM_ID]);

/** Physical hardware, for the per-deal unit and kiosk counts. */
const HARDWARE_CATEGORIES: ReadonlySet<ProductCategory> = new Set<ProductCategory>([
  "kiosk", "pos", "cfd", "kds", "printer", "drawer", "terminal", "menuboard", "wifi", "tablet",
]);

/**
 * Which kind of product a line is. Hardware by the kit sheet's parts (a POS
 * with a display is a "pos"), then the known extras; the plan lines and any
 * other RECURRING line (licence, website, payroll, online ordering) are
 * "platform"; the rest — pre-auth, the rate line, the QSR Kit SKU — "other".
 */
export function productCategory(productId: string | null, recurring: boolean): ProductCategory {
  if (productId) {
    const parts = PRODUCT_PARTS[productId];
    if (parts?.length) return PART_CATEGORY[parts[0]];
    if (EXTRA_CATEGORY[productId]) return EXTRA_CATEGORY[productId];
    if (PLATFORM_IDS.has(productId)) return "platform";
  }
  return recurring ? "platform" : "other";
}

// ── Small helpers ───────────────────────────────────────────────────────────

const round2 = (x: number) => Math.round(x * 100) / 100 + 0; // + 0 turns -0 into 0
const byNumericId = (a: string | null, b: string | null) => (a ?? "").localeCompare(b ?? "", undefined, { numeric: true });

function sameRates(a: CommissionRates, b: CommissionRates): boolean {
  return a.defaultAeBps === b.defaultAeBps && a.defaultRsmBps === b.defaultRsmBps &&
    a.firstKioskAeBps === b.firstKioskAeBps && a.firstKioskRsmBps === b.firstKioskRsmBps &&
    a.applyToRatedProducts === b.applyToRatedProducts;
}

/** A copy of `l` whose `lineNetAmount` is exactly `net` (a cash discount carries list − net). */
function withNet(l: QuoteLine, net: number): QuoteLine {
  const list = l.unitPrice * l.qty;
  const out: QuoteLine = { ...l, discountPercent: null, discountAmount: null };
  if (net < list - 1e-9) out.discountAmount = round2(list - net);
  else if (net > list + 1e-9) out.unitPrice = net / l.qty;
  return out;
}

// ── Adjustments ─────────────────────────────────────────────────────────────

type Waiver = { reason: string; scope: "hardware" | "hardware_and_platform" };
type Adjustments = {
  waivers: Map<string, Waiver>;
  lineWaivers: Map<string, string>;
  plans: Map<string, PlanKey>;
  exclusions: Map<string, string>;
  repExclusions: Map<string, { ownerName: string; reason: string }>;
  flags: Map<string, string[]>;
};

function indexAdjustments(adjustments: CommissionAdjustment[]): Adjustments {
  const a: Adjustments = { waivers: new Map(), lineWaivers: new Map(), plans: new Map(), exclusions: new Map(), repExclusions: new Map(), flags: new Map() };
  for (const x of adjustments) {
    if (x.kind === "waive_company") a.waivers.set(x.companyId, { reason: x.reason, scope: x.scope });
    else if (x.kind === "waive_line") a.lineWaivers.set(x.lineItemId, x.reason);
    else if (x.kind === "plan_override") a.plans.set(x.companyId, x.plan);
    else if (x.kind === "exclude_company") a.exclusions.set(x.companyId, x.reason);
    else if (x.kind === "exclude_rep") a.repExclusions.set(x.ownerId, { ownerName: x.ownerName, reason: x.reason });
    else a.flags.set(x.companyId, [...(a.flags.get(x.companyId) ?? []), x.note]);
  }
  return a;
}

// ── Plan per company (rule 2) ───────────────────────────────────────────────

type InferredPlan = { plan: PlanKey; reason: string; ambiguous: string | null };

/**
 * The company's plan from its platform line. Where the lines alone don't
 * settle it, the plan is a best guess and `ambiguous` says why — the admin
 * settles it with a `plan_override`.
 */
export function inferPlan(rows: Array<Pick<ReportLineInput, "productId" | "name" | "quantity">>): InferredPlan {
  const has = (id: string) => rows.some(r => r.productId === id);
  const posLines = rows.filter(r => r.productId).map(r => ({ hubspotProductId: r.productId!, name: r.name, qty: r.quantity }));
  // EasyOB's own "is there a POS" test (POS Unit, POS w/ CFD, Dual Screen, mPOS), plus the legacy bundle.
  const hasPos = partialOrderingPosBlockers("marketing_partial", posLines).length > 0 || has(LEGACY_BUNDLE_ID);
  const marketing = has(PLATFORM_PRODUCTS.marketing_only.hubspotProductId);
  const mpo = has(PLATFORM_PRODUCTS.marketing_partial.hubspotProductId);

  if (has(PLATFORM_PRODUCTS.all_in_one.hubspotProductId)) {
    return {
      plan: "all_in_one", reason: "All-in-One Platform line",
      ambiguous: marketing || mpo ? "All-in-One Platform and a marketing platform line on the same company; treated as All-in-One" : null,
    };
  }
  if (has(PLATFORM_PRODUCTS.order_pay_only.hubspotProductId)) {
    return { plan: "order_pay_only", reason: "All-in-One (Order & Pay only) line", ambiguous: null };
  }
  if (mpo) return { plan: "marketing_partial", reason: "AIO Marketing Partial Ordering line", ambiguous: null };
  if (has(LEGACY_PLATFORM_ID)) {
    return {
      plan: "all_in_one",
      reason: "legacy AIO Platform (1 to 5 Order Points) with POS hardware = the old full-POS plan, which EasyOB maps to All-in-One",
      ambiguous: hasPos ? null : "legacy AIO Platform line with no POS hardware; treated as All-in-One",
    };
  }
  if (marketing) {
    if (hasPos) {
      return { plan: "marketing_only", reason: "AIO Marketing Platform line", ambiguous: "AIO Marketing Platform with POS hardware; treated as Marketing Only" };
    }
    if (has(KIT_DEFAULT_PRODUCTS.tablet!) || has(ONLINE_ORDERING_PRODUCT.hubspotProductId)) {
      return { plan: "marketing_partial", reason: "AIO Marketing Platform + Orders Hub Tablet / Online Ordering, no POS", ambiguous: null };
    }
    return { plan: "marketing_only", reason: "AIO Marketing Platform, no POS, no Orders Hub Tablet / Online Ordering", ambiguous: null };
  }
  // EasyOB's quoteTypeOf maps a quote with no plan to All-in-One too.
  return { plan: "all_in_one", reason: "no platform line", ambiguous: "no platform line on any deal; treated as All-in-One" };
}

// ── One company ─────────────────────────────────────────────────────────────

type CompanyMeta = Pick<CompanyTotal, "companyId" | "companyName" | "plan" | "planSource" | "planReason" | "waiver" | "flags">;
type Item = { input: ReportLineInput; cat: CatalogProduct; line: QuoteLine };
type Seg = { item: Item; line: QuoteLine; note: string | null };

function buildCompany(
  companyId: string,
  rows: ReportLineInput[],
  ctx: { catalog: CatalogProduct[]; catalogById: Map<string, CatalogProduct>; adj: Adjustments; rates: CommissionRates; warnings: ReportWarning[] },
): { lines: ReportLine[]; meta: CompanyMeta } {
  const { catalog, catalogById, adj, rates, warnings } = ctx;
  if (companyId.startsWith(NO_COMPANY_PREFIX)) {
    warnings.push({ code: "no_company", companyId, message: `deal ${rows[0].dealId} has no company; calculated on its own` });
  }
  const override = adj.plans.get(companyId);
  const inferred = inferPlan(rows);
  if (!override && inferred.ambiguous) {
    warnings.push({ code: "plan_ambiguous", companyId, message: `${inferred.ambiguous} — set a plan override to change it` });
  }
  const plan = override ?? inferred.plan;
  const waiver = adj.waivers.get(companyId) ?? null;
  const meta: CompanyMeta = {
    companyId, companyName: rows[0].companyName, plan,
    planSource: override ? "override" : "inferred",
    planReason: override ? "set by an admin" : inferred.reason,
    waiver, flags: adj.flags.get(companyId) ?? [],
  };

  const out: ReportLine[] = [];
  const keyCount = new Map<string, number>();
  const row = (r: ReportLineInput, recurring: boolean, fields: Partial<ReportLine> & Pick<ReportLine, "status" | "reason">): ReportLine => {
    const n = (keyCount.get(r.lineItemId) ?? 0) + 1;
    keyCount.set(r.lineItemId, n);
    return {
      key: n === 1 ? r.lineItemId : `${r.lineItemId}#${n}`,
      companyId: r.companyId, companyName: r.companyName,
      dealId: r.dealId, dealName: r.dealName, dealType: r.dealType, dealStage: r.dealStage, dealClosedWon: r.dealClosedWon,
      closeDate: r.closeDate, ownerId: r.ownerId, ownerName: r.ownerName,
      lineItemId: r.lineItemId, name: r.name, productId: r.productId,
      unitPrice: r.unitPrice, quantity: r.quantity, netPrice: r.netPrice, discountPct: r.discountPct,
      recurring, plan, category: productCategory(r.productId, recurring),
      includedBy: null, costToRep: null, aeBps: null, rsmBps: null, ae: null, rsm: null, splitNote: null, firstKiosk: false,
      ...fields,
    };
  };

  // ── Rows that can become QuoteLines (rule 11 for the rest) ──
  const items: Item[] = [];
  for (const r of rows) {
    if (!r.productId) {
      warnings.push({ code: "no_product", companyId, lineItemId: r.lineItemId, message: `"${r.name}" has no product` });
      out.push(row(r, r.recurring === true, { status: "unmatched", reason: "unmatched / no product" }));
      continue;
    }
    const cat = catalogById.get(r.productId);
    if (!cat) {
      warnings.push({ code: "not_in_catalog", companyId, lineItemId: r.lineItemId, message: `product ${r.productId} ("${r.name}") is not in the catalog` });
      out.push(row(r, r.recurring === true, { status: "not_in_catalog", reason: "product not in catalog" }));
      continue;
    }
    const billingFrequency: BillingFrequency = r.recurring === null
      ? cat.billingFrequency
      : r.recurring ? (cat.billingFrequency !== "one_time" ? cat.billingFrequency : "monthly") : "one_time";
    if (!Number.isInteger(r.quantity) || r.quantity <= 0 || !Number.isFinite(r.unitPrice) || !Number.isFinite(r.netPrice)) {
      warnings.push({ code: "bad_quantity", companyId, lineItemId: r.lineItemId, message: `"${r.name}": unusable qty/price/net (${r.quantity}/${r.unitPrice}/${r.netPrice})` });
      out.push(row(r, billingFrequency !== "one_time", { status: "unmatched", reason: "unusable quantity/price/net", costToRep: cat.costToRep ?? null }));
      continue;
    }
    const line: QuoteLine = {
      hubspotProductId: r.productId, name: r.name || cat.name, qty: r.quantity, unitPrice: r.unitPrice,
      billingFrequency, productType: cat.productType,
      costToRep: cat.costToRep ?? null, repCommissionBps: cat.repCommissionBps ?? null, rsmCommissionBps: cat.rsmCommissionBps ?? null,
    };
    // The HubSpot net is the basis; this only reports where it disagrees with price × qty × discount.
    const computedNet = lineNetAmount({ ...line, discountPercent: r.discountPct });
    if (Math.abs(computedNet - r.netPrice) > 0.005) {
      warnings.push({ code: "net_mismatch", companyId, lineItemId: r.lineItemId, message: `"${r.name}": net ${r.netPrice} where price × qty × discount gives ${computedNet}; the net was used` });
    }
    items.push({ input: r, cat, line });
  }

  // Covered qty per item, by label (kit or plan name), in the order applied.
  const cov: Map<string, number>[] = items.map(() => new Map());
  const covTotal = (i: number) => [...cov[i].values()].reduce((a, b) => a + b, 0);

  // ── Plan-included hardware: a marketing plan's 3 Menu Board Computers (rule 3) ──
  // buildQuote forces the $0 marketing line onto every MPO quote; do the same so
  // `includesMarketing` agrees. Not in the catalog given → the same line, built here.
  const forced = resolvePartialOrderingMarketing(plan, items.map(it => it.line), catalog);
  const forcedLines: QuoteLine[] = forced.missing.length
    ? [{ ...MARKETING_ADDON_PRODUCT, qty: 1, unitPrice: 0, billingFrequency: "monthly", productType: "" }]
    : forced.lines;
  let freeLeft: number = MARKETING_INCLUDED_HARDWARE[0].qty; // one entry today: the Menu Board Computer
  items.forEach((it, i) => {
    if (freeLeft <= 0) return;
    const probe: QuoteLine = { ...it.line, qty: Math.min(freeLeft, it.line.qty) };
    const others = items.filter((_, j) => j !== i).map(o => o.line);
    const [res] = applyPlanIncludedHardware(plan, [probe, ...others, ...forcedLines]);
    if (res.coveredByPackage) {
      cov[i].set(res.coveredByPackage, res.qty);
      freeLeft -= res.qty;
    }
  });

  // ── The kit, once per company over all its deals (rules 3 and 4) ──
  const bundleIdx = items.findIndex(it => it.line.hubspotProductId === LEGACY_BUNDLE_ID);
  if (bundleIdx >= 0 && kitFor(plan)?.id === "qsr_kit") {
    cov[bundleIdx].set(LEGACY_KIT_LABEL, 1);
  } else {
    if (bundleIdx >= 0) {
      warnings.push({ code: "legacy_bundle_without_kit", companyId, lineItemId: items[bundleIdx].input.lineItemId, message: `legacy QSR POS Hardware Bundle on a ${plan} company, which has no QSR Kit; not treated as the kit` });
    }
    type Tagged = QuoteLine & { __item: number };
    const decompInput: Tagged[] = [];
    items.forEach((it, i) => {
      const left = it.line.qty - covTotal(i);
      if (left > 0) decompInput.push({ ...it.line, qty: left, hubspotProductId: DECOMP_ID_MAP[it.line.hubspotProductId] ?? it.line.hubspotProductId, __item: i });
    });
    const decomp = decomposePackages({ lines: decompInput, quoteType: plan });
    for (const l of decomp.lines as Tagged[]) {
      if (!l.coveredByPackage) continue;
      const m = cov[l.__item];
      m.set(l.coveredByPackage, (m.get(l.coveredByPackage) ?? 0) + l.qty);
    }
  }

  // ── Segments: each item → its covered part(s), then the remainder ──
  const segs: Seg[] = [];
  items.forEach((it, i) => {
    const q = it.line.qty, net = it.input.netPrice, c = covTotal(i);
    const share = (k: number) => round2((net * k) / q);
    const parts = [...cov[i]];
    const nseg = parts.length + (q - c > 0 ? 1 : 0);
    let used = 0;
    parts.forEach(([label, k], j) => {
      const sh = share(k);
      used += sh;
      segs.push({
        item: it, line: { ...withNet({ ...it.line, qty: k }, sh), coveredByPackage: label },
        note: nseg > 1 ? `split ${j + 1} of ${nseg} (covered qty)` : null,
      });
    });
    if (q - c > 0) {
      segs.push({
        item: it, line: withNet({ ...it.line, qty: q - c }, c > 0 ? round2(net - used) : net),
        note: nseg > 1 ? `split ${nseg} of ${nseg} (remainder qty)` : null,
      });
    }
  });

  // ── The first kiosk, as buildQuote stamps it (rule 6) ──
  const fk = firstKioskProductId(plan, segs.map(s => s.line));
  if (fk) {
    // buildQuote's pick: the cheapest per unit, first among equals.
    const best = segs
      .filter(s => s.line.hubspotProductId === fk && !s.line.coveredByPackage)
      .reduce<Seg | null>((b, s) => (!b || lineNetAmount(s.line) / s.line.qty < lineNetAmount(b.line) / b.line.qty ? s : b), null);
    if (best) {
      const at = segs.indexOf(best);
      if (best.line.qty === 1) segs[at] = { ...best, line: { ...best.line, firstKiosk: true } };
      else {
        const net = lineNetAmount(best.line), q = best.line.qty, unitNet = round2(net / q);
        segs.splice(at, 1,
          { ...best, line: { ...withNet({ ...best.line, qty: 1 }, unitNet), firstKiosk: true }, note: "first-kiosk unit" },
          { ...best, line: withNet({ ...best.line, qty: q - 1 }, round2(net - unitNet)), note: "other kiosk units on the same line" },
        );
      }
    }
  }

  // ── Commission per segment ──
  const toRates = {
    defaultRepBps: rates.defaultAeBps, defaultRsmBps: rates.defaultRsmBps,
    firstKioskRepBps: rates.firstKioskAeBps, firstKioskRsmBps: rates.firstKioskRsmBps,
  };
  const lineWaivable: ReadonlySet<ReportLineStatus> = new Set<ReportLineStatus>(["computed", "computed_first_kiosk", "computed_recurring", "no_cost", "no_rate"]);
  for (const s of segs) {
    const { input: r, cat } = s.item;
    let l = s.line;
    const net = lineNetAmount(l);
    const recurring = l.billingFrequency !== "one_time";
    const svc = SERVICE_IDS.includes(l.hubspotProductId);
    const productType = (l.productType || "").trim();
    const isHardware = !recurring && !svc && !NON_HARDWARE_PRODUCT_TYPES.includes(productType)
      && !isNotCommissionable(l) && l.hubspotProductId !== QSR_KIT_SKU;
    // What-if: the default rates replace the product's own on every hardware line.
    if (rates.applyToRatedProducts && isHardware) {
      l = { ...l, repCommissionBps: rates.defaultAeBps, rsmCommissionBps: rates.defaultRsmBps };
    }
    const o = row(r, recurring, {
      status: "no_cost", reason: "", quantity: l.qty, netPrice: net, costToRep: cat.costToRep ?? null, splitNote: s.note,
    });
    const res = lineHardwareCommission(l, toRates);

    if (res.status === "recurring") {
      // Rule 8 (DEVIATION): one period's net, same formula, no floor.
      const repBps = l.repCommissionBps ?? null, rsmBps = l.rsmCommissionBps ?? null;
      if (isNotCommissionable(l)) Object.assign(o, { status: "not_commissionable", reason: "not_commissionable" });
      else if (repBps === null && rsmBps === null) Object.assign(o, { status: "recurring_no_rate", reason: "recurring (no rate on product)" });
      else if (l.costToRep == null) Object.assign(o, { status: "no_cost", reason: "no_cost" });
      else {
        const margin = net - l.costToRep * l.qty;
        Object.assign(o, {
          status: "computed_recurring", reason: "computed (recurring — outside EasyOB's one-time rule)",
          aeBps: repBps, rsmBps,
          ae: repBps === null ? null : round2((margin * repBps) / 10000),
          rsm: rsmBps === null ? null : round2((margin * rsmBps) / 10000),
        });
      }
    } else if (res.status === "included") {
      Object.assign(o, l.coveredByPackage
        ? { status: "included", reason: `included (${l.coveredByPackage})`, includedBy: l.coveredByPackage }
        : { status: "included", reason: "included (comped service at $0)" });
    } else if (svc && net === 0 && !isPolicyComped(l)) {
      // Rule 5. EasyOB stopped auto-comping these 2026-11-11, so lineHardwareCommission
      // floors them at $0.00 "computed". Same dollars either way: nothing.
      Object.assign(o, { status: "included", reason: "included (comped service at $0)" });
    } else if (l.hubspotProductId === QSR_KIT_SKU && res.status !== "computed") {
      Object.assign(o, { status: "not_commissionable", reason: "not_commissionable ($0 QSR Kit package SKU, no cost/rate)" });
    } else if (res.status === "computed") {
      if (l.firstKiosk) {
        Object.assign(o, {
          status: "computed_first_kiosk",
          reason: `computed (first kiosk ${rates.firstKioskAeBps / 100}/${rates.firstKioskRsmBps / 100}, floored at 0)`,
          aeBps: rates.firstKioskAeBps, rsmBps: rates.firstKioskRsmBps, firstKiosk: true,
        });
      } else {
        const unrated = l.repCommissionBps == null && l.rsmCommissionBps == null;
        const hardware = !NON_HARDWARE_PRODUCT_TYPES.includes(productType);
        Object.assign(o, {
          status: "computed", reason: "computed",
          aeBps: unrated && hardware ? rates.defaultAeBps : l.repCommissionBps ?? null,
          rsmBps: unrated && hardware ? rates.defaultRsmBps : l.rsmCommissionBps ?? null,
        });
      }
      o.ae = res.rep === null ? null : round2(res.rep);
      o.rsm = res.rsm === null ? null : round2(res.rsm);
    } else {
      // not_commissionable | no_cost | no_rate ("excluded" can't happen: the flag is never set here)
      Object.assign(o, { status: res.status, reason: res.status });
    }

    // ── Rule 12: waivers ──
    const lineWaiver = adj.lineWaivers.get(r.lineItemId);
    if (waiver && isHardware && o.status !== "included") {
      Object.assign(o, { status: "waived", reason: `waived — ${waiver.reason}`, ae: 0, rsm: 0 });
    } else if (waiver?.scope === "hardware_and_platform" && o.status === "computed_recurring") {
      Object.assign(o, { status: "waived", reason: `waived — ${waiver.reason}`, ae: 0, rsm: 0 });
    } else if (lineWaiver !== undefined && lineWaivable.has(o.status)) {
      Object.assign(o, { status: "waived", reason: `waived — ${lineWaiver}`, ae: 0, rsm: 0 });
    }
    out.push(o);
  }

  out.sort((a, b) => byNumericId(a.dealId, b.dealId) || byNumericId(a.lineItemId, b.lineItemId));
  return { lines: out, meta };
}

// ── Totals ──────────────────────────────────────────────────────────────────

function summarize(lines: ReportLine[], meta: Map<string, CompanyMeta>): Pick<CommissionReport, "byCompany" | "byRep" | "totals"> {
  type Acc = { ae: number; rsm: number; lines: number; noCost: number; deals: Set<string>; companies: Set<string> };
  const acc = (): Acc => ({ ae: 0, rsm: 0, lines: 0, noCost: 0, deals: new Set(), companies: new Set() });
  const add = (a: Acc, l: ReportLine) => {
    a.ae += l.ae ?? 0; a.rsm += l.rsm ?? 0; a.lines += 1;
    if (l.status === "no_cost") a.noCost += 1;
    a.deals.add(l.dealId); a.companies.add(l.companyId);
  };

  const companies = new Map<string, Acc>();
  const reps = new Map<string | null, Acc & { ownerName: string | null }>();
  const all = acc();
  for (const l of lines) {
    if (!companies.has(l.companyId)) companies.set(l.companyId, acc());
    add(companies.get(l.companyId)!, l);
    if (!reps.has(l.ownerId)) reps.set(l.ownerId, { ...acc(), ownerName: null });
    const rep = reps.get(l.ownerId)!;
    add(rep, l);
    rep.ownerName ??= l.ownerName;
    add(all, l);
  }

  const byCompany: CompanyTotal[] = [...companies].map(([companyId, a]) => ({
    ...meta.get(companyId)!,
    dealCount: a.deals.size, lineCount: a.lines, ae: round2(a.ae), rsm: round2(a.rsm), noCostLines: a.noCost,
  }));
  const byRep: RepTotal[] = [...reps]
    .map(([ownerId, a]) => ({
      ownerId, ownerName: a.ownerName, companyCount: a.companies.size, dealCount: a.deals.size, lineCount: a.lines,
      ae: round2(a.ae), rsm: round2(a.rsm), noCostLines: a.noCost,
    }))
    .sort((a, b) => (a.ownerName === null ? 1 : 0) - (b.ownerName === null ? 1 : 0) || (a.ownerName ?? "").localeCompare(b.ownerName ?? ""));
  const totals: ReportTotals = {
    ae: round2(all.ae), rsm: round2(all.rsm), companyCount: all.companies.size, dealCount: all.deals.size,
    lineCount: all.lines, noCostLines: all.noCost,
  };
  return { byCompany, byRep, totals };
}

// ── Public ──────────────────────────────────────────────────────────────────

export function buildHardwareCommissionReport({
  lines,
  catalog,
  adjustments = [],
  rates = DEFAULT_COMMISSION_RATES,
}: {
  lines: ReportLineInput[];
  catalog: CatalogProduct[];
  adjustments?: CommissionAdjustment[];
  rates?: CommissionRates;
}): CommissionReport {
  const warnings: ReportWarning[] = [];
  const adj = indexAdjustments(adjustments);
  const catalogById = new Map(catalog.map(p => [p.hubspotProductId, p]));

  const companyIds = new Set(lines.map(l => l.companyId));
  const lineIds = new Set(lines.map(l => l.lineItemId));
  for (const a of adjustments) {
    if (a.kind === "exclude_rep") continue; // reps are global, not per-period: no match is fine
    const missing = a.kind === "waive_line" ? !lineIds.has(a.lineItemId) : !companyIds.has(a.companyId);
    if (missing) {
      const what = a.kind === "waive_line" ? `line item ${a.lineItemId}` : `company ${a.companyId}`;
      warnings.push({ code: "adjustment_unmatched", message: `${a.kind} for ${what}: not in these line items` });
    }
  }

  const byCompanyRows = new Map<string, ReportLineInput[]>();
  for (const l of lines) {
    if (!byCompanyRows.has(l.companyId)) byCompanyRows.set(l.companyId, []);
    byCompanyRows.get(l.companyId)!.push(l);
  }

  const out: ReportLine[] = [];
  const meta = new Map<string, CompanyMeta>();
  const excluded: ExcludedCompany[] = [];
  const repAcc = new Map<string, CommissionReport["excludedReps"][number]>();
  for (const [companyId, rows] of [...byCompanyRows].sort((a, b) => byNumericId(a[0], b[0]))) {
    const exclusion = adj.exclusions.get(companyId);
    if (exclusion !== undefined) {
      excluded.push({ companyId, companyName: rows[0].companyName, reason: exclusion, lineCount: rows.length });
      continue;
    }
    rows.sort((a, b) => byNumericId(a.dealId, b.dealId) || byNumericId(a.lineItemId, b.lineItemId));
    const built = buildCompany(companyId, rows, { catalog, catalogById, adj, rates, warnings });
    // Built over every row (plan inference sees the whole company), then the excluded reps' lines are dropped.
    const kept = built.lines.filter(l => {
      const rep = l.ownerId === null ? undefined : adj.repExclusions.get(l.ownerId);
      if (!rep) return true;
      const e = repAcc.get(l.ownerId!) ?? { ownerId: l.ownerId!, ownerName: rep.ownerName, reason: rep.reason, lineCount: 0, ae: 0, rsm: 0 };
      e.lineCount += 1; e.ae += l.ae ?? 0; e.rsm += l.rsm ?? 0;
      repAcc.set(l.ownerId!, e);
      return false;
    });
    if (kept.length === 0) continue;
    out.push(...kept);
    meta.set(companyId, built.meta);
  }
  const excludedReps = [...repAcc.values()].map(e => ({ ...e, ae: round2(e.ae), rsm: round2(e.rsm) }));

  return {
    lines: out,
    ...summarize(out, meta),
    warnings,
    excluded,
    excludedReps,
    rates,
    isWhatIf: !sameRates(rates, DEFAULT_COMMISSION_RATES),
  };
}

/** One-time hardware units and kiosks per deal, over every row of the deal. */
function dealCounts(lines: ReportLine[]): Map<string, { units: number; kiosks: number }> {
  const m = new Map<string, { units: number; kiosks: number }>();
  for (const l of lines) {
    if (!m.has(l.dealId)) m.set(l.dealId, { units: 0, kiosks: 0 });
    if (l.recurring || !HARDWARE_CATEGORIES.has(l.category)) continue;
    const d = m.get(l.dealId)!;
    d.units += l.quantity;
    if (l.category === "kiosk") d.kiosks += l.quantity;
  }
  return m;
}

/**
 * The report narrowed to the rows that pass every filter, with byCompany,
 * byRep and the totals recomputed over what is left. Hardware-unit and kiosk
 * counts are DEAL properties, counted over the whole deal before any other
 * filter, so "deals with 2+ kiosks" keeps those deals' other rows too.
 */
export function filterHardwareCommissionReport(report: CommissionReport, filters: ReportFilters): CommissionReport {
  const on = <T>(xs: T[] | undefined): xs is T[] => !!xs && xs.length > 0;
  const counts = dealCounts(report.lines);
  const dealPasses = (dealId: string) => {
    const c = counts.get(dealId) ?? { units: 0, kiosks: 0 };
    if (filters.minHardwareUnits != null && c.units < filters.minHardwareUnits) return false;
    if (filters.maxHardwareUnits != null && c.units > filters.maxHardwareUnits) return false;
    if (filters.kioskCount === "0" && c.kiosks !== 0) return false;
    if (filters.kioskCount === "1" && c.kiosks !== 1) return false;
    if (filters.kioskCount === "2+" && c.kiosks < 2) return false;
    return true;
  };

  const lines = report.lines.filter(l =>
    (!on(filters.dealTypes) || (l.dealType !== null && filters.dealTypes.includes(l.dealType))) &&
    (!on(filters.plans) || filters.plans.includes(l.plan)) &&
    (!on(filters.stages) || (l.dealStage !== null && filters.stages.includes(l.dealStage))) &&
    (!on(filters.ownerIds) || (l.ownerId !== null && filters.ownerIds.includes(l.ownerId))) &&
    (!on(filters.categories) || filters.categories.includes(l.category)) &&
    (!on(filters.productIds) || (l.productId !== null && filters.productIds.includes(l.productId))) &&
    dealPasses(l.dealId)
  );

  const meta = new Map<string, CompanyMeta>(report.byCompany.map(c => [c.companyId, {
    companyId: c.companyId, companyName: c.companyName, plan: c.plan, planSource: c.planSource,
    planReason: c.planReason, waiver: c.waiver, flags: c.flags,
  }]));
  return { ...report, lines, ...summarize(lines, meta) };
}
