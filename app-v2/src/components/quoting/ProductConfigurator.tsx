"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { listQuotableProductsAction } from "@/lib/actions/catalog";
import { getMaxDiscountPercent, getQuoteLimits } from "@/lib/actions/pricing";
import {
  AMS1_PRODUCT,
  CHANNEL_LABELS,
  DEFAULT_MAX_DISCOUNT_PERCENT,
  DEFAULT_QUOTE_LIMITS,
  INCLUDED_SCREEN_COUNT,
  INCLUDED_SERVICE_PRODUCTS,
  KIOSK_PRODUCT_IDS,
  MARKETING_ADDON_PRODUCT,
  MARKETING_INCLUDED_HARDWARE,
  ONLINE_ORDERING_PRODUCT,
  POS_COMPANIONS,
  MAX_BILLING_DELAY_DAYS,
  PAYROLL_PRODUCT_ID,
  PLAN_DEFAULT_BILLING_DELAY_DAYS,
  FIRST_MEGA_PRICE,
  PLATFORM_PRODUCTS,
  PROCESSING_DISCLOSURE_PRODUCT,
  PRODUCT_GROUP_LABELS,
  QUOTE_TYPES,
  SOFTWARE_LICENSE_PRODUCT,
  amountDueAtCheckout,
  amountInvoiced,
  buildQuote,
  describeBillingStart,
  groupProducts,
  isAllowedForQuoteType,
  isBilledSeparately,
  isCompedService,
  isPosRequiringTerminal,
  isPreAuthProduct,
  includesMarketing,
  isMarketingQuote,
  isNamedProduct,
  isPartialOrderingQuote,
  isProcessingQuote,
  isHiddenPick,
  isTabletProduct,
  longestBillingDelayDays,
  quoteNoteBlockers,
  planDefaultBillingDelayDays,
  QUOTE_NOTE_WATCHER,
  lineDiscountAmount,
  lineListAmount,
  lineNetAmount,
  companionsFor,
  FIRST_KIOSK_PRODUCT_IDS,
  minimumTerminalsFor,
  NEVER_DISCOUNTED_PRODUCT_IDS,
  planDefaultBillingStart,
  planIncludesWebsite,
  toQuoteLine,
  unitsFromQuoteLines,
  WEBSITE_PRODUCT_ID,
  type BuiltQuote,
  type QuoteLimits,
} from "@/lib/quoting";
import {
  coverageLabel, kitFor, kitPicks, kitProductIds,
} from "@/lib/quotePackages";
import QuoteReceipt, { type QuoteMarginPreview } from "@/components/quoting/QuoteReceipt";
import {
  commissionSummary,
  hasLineCommissionNote,
  LineCommissionNote,
  UnpricedNote,
} from "@/components/quoting/HardwareCommission";
import { fmt$, fmtCycle, fmtPct2, fmtRecurring, monthlyEquivalent } from "@/lib/utils";
import type {
  BillingStart, CatalogProduct, LineAdjustment, QuoteAdjustments, QuoteLine, QuoteType, UnitAdjustment,
} from "@/types/merchant";
import styles from "./ProductConfigurator.module.css";

/** What the rep picked. Prices and the derived lines are the server's business. */
/** Sanity bound on a typed quantity; the unit caps are overrides, not limits. */
const MAX_PICK_QTY = 99;

export type ProductPick = { hubspotProductId: string; qty: number };

// Frozen and module-level on purpose. It is the default for the `adjustments`
// prop and therefore a dependency of the buildQuote memo — an inline `= {}`
// would be a new reference every render, rebuilding the quote and pushing
// fresh derived state up to the parent on each one.
const NO_ADJUSTMENTS: QuoteAdjustments = Object.freeze({});

/** A unit's edits with the blanks removed, so an untouched unit is `{}`. */
function cleanUnit(unit: UnitAdjustment): UnitAdjustment {
  const out: UnitAdjustment = {};
  if (unit.discountPercent) out.discountPercent = unit.discountPercent;
  if (unit.billingStart) out.billingStart = unit.billingStart;
  return out;
}

/**
 * Everything downstream of the picks, recomputed here for the live preview.
 * DISPLAY ONLY — the same derivation (`buildQuote`) runs again server-side
 * against the live catalog, and that result is what gets persisted. The parent
 * gets it so it can gate its own submit on `blockers`.
 */
export type ConfiguredQuote = BuiltQuote;

type Props = {
  /**
   * The plan this quote is being built on, or NULL for a quote whose rep
   * hasn't chosen one yet — a new quote opens that way, with no card
   * highlighted and nothing below the plan row (product owner, 2026-10-12).
   * Hosts that REOPEN a saved quote always have a plan and never pass null.
   */
  quoteType: QuoteType | null;
  picks: ProductPick[];
  channels: string[];
  onQuoteTypeChange: (quoteType: QuoteType) => void;
  onPicksChange: (picks: ProductPick[]) => void;
  onChannelsChange: (channels: string[]) => void;
  onDerivedChange: (quote: ConfiguredQuote) => void;
  /**
   * Per-line discounts and delayed billing starts, keyed by product id. Held by
   * the caller like the picks are, and sent to the server as-is — the server
   * re-derives the lines and re-applies these against its own copy of the cap.
   */
  adjustments?: QuoteAdjustments;
  onAdjustmentsChange?: (adjustments: QuoteAdjustments) => void;
  /**
   * The rep's note on this quote, held by the caller like the picks are and
   * sent to the server with them. Hosts that don't offer it (none today) get
   * no note box and no note rule — which is why the box renders only when
   * `onNoteChange` is given.
   */
  note?: string;
  onNoteChange?: (note: string) => void;
  /**
   * Which types this caller offers. Defaults to all of them; the proposal
   * wizard passes only the rated ones because it starts from a statement, and a
   * marketing-only quote has no statement behind it.
   */
  selectableTypes?: QuoteType[];
  /**
   * Where the totals sit once there is a quote. `gutter` (default) hangs them
   * outside the page measure, in the leftover viewport space to the right, so
   * the catalog keeps its full width. `inline` keeps them under the catalog —
   * for hosts whose column already fills the viewport and have no gutter to
   * hang into (the statement wizard, EditQuotePanel).
   */
  rail?: "gutter" | "inline";
  /**
   * `document` splits the configurator into the decisions (plan, hardware,
   * channels) and a live copy of the quote the merchant will open, where every
   * derived line — platform fee, included services, licenses, packages — sits
   * as a tagged line with its adjust control, instead of a panel of its own.
   * The slots below are the host's own pieces, placed inside that split.
   */
  layout?: "panels" | "document";
  /** document layout: rendered in the build column, under the plan cards. */
  buildSlot?: ReactNode;
  /** document layout: the quote document's heading. */
  documentHeader?: ReactNode;
  /** document layout: the card-rate line, above the charges. */
  documentRate?: ReactNode;
  /** document layout: under the totals — the host's send controls. */
  documentFooter?: ReactNode;
  /**
   * The rep's role-scoped margin preview for this quote. In the default
   * "panels" layout it's forwarded to `QuoteReceipt` as-is (see its doc
   * comment) — this component never reads or derives from it itself. In the
   * "document" layout (`/rep/prospects/new`) `QuoteReceipt` isn't rendered at
   * all, so `MarginNote` below renders the same figure, in the same format,
   * inside `.docTotals` — the product owner's call (2026-10-13) was to put it
   * in the customer-document mirror's totals block anyway, so it carries its
   * own "Internal" label rather than living in `.buildCol` where it used to.
   * Renders even on a RATE-ONLY quote (no quote lines at all) — see
   * `MarginNote`'s doc comment for why `.docTotals`'s own guard can't gate it.
   */
  pricingPreview?: QuoteMarginPreview | null;
};

// Recurring prices read monthly (see fmtRecurring): everything AIO sells bills
// monthly now. A line still on another cycle shows its monthly equivalent AND
// the cycle it really bills on — "$99/mo" for a weekly $99 would be wrong by
// 4.33x, so the true cycle is never dropped.
function priceLabel(unitPrice: number, frequency: QuoteLine["billingFrequency"]) {
  if (frequency === "one_time") return `${fmt$(unitPrice)} one-time`;
  return fmtRecurring(unitPrice, frequency);
}

/** The default a rep is offered for a custom billing start — what the portal's own delayed lines use. */
function firstOfNextMonth(): string {
  const d = new Date();
  return new Date(Date.UTC(d.getFullYear(), d.getMonth() + 1, 1)).toISOString().slice(0, 10);
}

/** Comparable identity for a billing start, so "do these lines agree?" is one `===`. */
function startKey(start: BillingStart | null | undefined): string {
  if (!start) return "now";
  return start.mode === "date" ? `date:${start.date}` : `days:${start.days}`;
}

/**
 * The margin row for the "document" layout's totals block (`.docTotals`,
 * `/rep/prospects/new`) — same fields and the same format as the
 * `QuoteReceipt` row ("2.10% (est. $2,142.80/yr)"), so the two surfaces never
 * disagree. This used to live in `.buildCol`, the rep-only build column,
 * specifically to keep it out of the customer-document mirror (`.docCol`/
 * `.doc`, captioned "Live quote · what {name} will see"). The product owner
 * chose (2026-10-13) to put it in that mirror's totals anyway, so it renders
 * its own "Internal" label immediately above the row, set off from the
 * customer-facing rows above it by a hairline rule — the row itself is never
 * sent to HubSpot or shown to the merchant, only this component renders it
 * here, same as before. Renders nothing at all when there's no preview
 * (marketing-only quote, no volume on file, or the preview hasn't loaded),
 * never a `0.00%` placeholder.
 *
 * Rendered from TWO call sites in the document layout, never duplicated: a
 * rate-only quote (no picks, no declared channels) carries no quote lines at
 * all, so `.docTotals` — guarded on `quoteLines.length > 0` because it also
 * holds "Due at checkout"/"Per month", which have nothing to total on an
 * empty quote — never mounts. But processing margin is the ENTIRE economics
 * of a rate-only quote, so it renders standalone, outside that guard, in the
 * same spot `.docTotals` would otherwise occupy. Both call sites share this
 * one function rather than inlining the markup twice.
 */
function MarginNote({
  pricingPreview,
  lines = [],
}: {
  pricingPreview?: QuoteMarginPreview | null;
  /**
   * The built quote, for the AE's own hardware commission (2026-10-14). Lives
   * in this block rather than in a section of its own so the one "Internal"
   * header covers both figures: they are the two numbers on this page the
   * merchant must never read, and a second header would halve the weight of
   * each. Defaults to none for the rate-only call site, which has no lines.
   */
  lines?: QuoteLine[];
}) {
  const margin = pricingPreview?.appliedTargetMargin;
  const projectedCommission = pricingPreview?.projectedCommission?.total;
  const hardware = commissionSummary(lines);
  if (margin == null && !hardware.hasFigure && hardware.unpriced.length === 0) return null;
  return (
    <>
      <div className={styles.internalNote}>Internal · not shown to merchant</div>
      {margin != null && (
        <div className={styles.totalRow}>
          <span className={styles.totalLabel}>Processing margin</span>
          <span className={styles.totalValue}>
            {fmtPct2(margin)}
            {projectedCommission != null && ` (est. ${fmt$(projectedCommission)}/yr)`}
          </span>
        </div>
      )}
      {hardware.hasFigure && (
        <div className={styles.totalRow}>
          <span className={styles.totalLabel}>Your hardware commission (est.)</span>
          <span
            className={styles.totalValue}
            data-tone="commission"
            data-sign={hardware.total < 0 ? "negative" : undefined}
          >
            {fmt$(hardware.total)}
          </span>
        </div>
      )}
      <UnpricedNote unpriced={hardware.unpriced} />
    </>
  );
}

export default function ProductConfigurator({
  quoteType, picks, channels,
  onQuoteTypeChange, onPicksChange, onChannelsChange, onDerivedChange,
  note = "", onNoteChange,
  adjustments = NO_ADJUSTMENTS, onAdjustmentsChange,
  selectableTypes,
  rail = "gutter",
  layout = "panels",
  buildSlot, documentHeader, documentRate, documentFooter,
  pricingPreview,
}: Props) {
  // The catalog is read from HubSpot server-side and cached there, so this is
  // one call per mount, not one per keystroke. It lives in here rather than in
  // the page because every caller needs exactly the same call, and the derived
  // platform and service lines need the unfiltered `all` list that only this
  // fetch returns.
  const [catalog, setCatalog]         = useState<CatalogProduct[]>([]);
  const [fullCatalog, setFullCatalog] = useState<CatalogProduct[]>([]);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  // The discount cap, for the live preview only. The server reads its own copy
  // on every save and publish, so a stale or tampered value here can widen
  // nothing — the worst it does is show a blocker a beat late.
  const [maxDiscountPercent, setMaxDiscountPercent] = useState(DEFAULT_MAX_DISCOUNT_PERCENT);
  // Quantity caps and the billing-delay ceiling, same posture as the cap above:
  // display only. The server reads its own copy on every save and publish.
  const [limits, setLimits] = useState<QuoteLimits>(DEFAULT_QUOTE_LIMITS);

  useEffect(() => {
    listQuotableProductsAction()
      .then(res => { setCatalog(res.products); setFullCatalog(res.all); setCatalogError(res.error); })
      .catch(e => setCatalogError(e instanceof Error ? e.message : "Could not load the product catalog"))
      .finally(() => setCatalogLoading(false));
    getMaxDiscountPercent().then(setMaxDiscountPercent).catch(() => {});
    getQuoteLimits().then(setLimits).catch(() => {});
  }, []);

  const types = QUOTE_TYPES.filter(t => !selectableTypes || selectableTypes.includes(t.id));

  // Every derivation below this line needs A plan to derive from, and hooks
  // can't be called conditionally — so until the rep picks one this stands in
  // for it. Nothing computed from it is ever rendered or emitted: the
  // component returns the plan row and nothing else while `quoteType` is null
  // (see "Nothing chosen yet"). The two places that must tell "no plan" from
  // "this plan" — which card is highlighted, and whether a click is a switch
  // — read `quoteType` itself.
  const planned: QuoteType = quoteType ?? "all_in_one";
  const rated = isProcessingQuote(planned);

  // The picker only ever shows what this quote type may carry — minus the
  // tablets, unless an admin has switched them back on at
  // /admin/settings/quote-limits (TABLET_PRODUCT_IDS), and minus the products
  // retired from new quotes or hidden on this plan (RETIRED_PICK_PRODUCT_IDS,
  // PLAN_HIDDEN_PICK_PRODUCT_IDS).
  //
  // One already on the quote stays listed either way. Hiding a picked line
  // would leave a rep looking at a price with no row to change it on, and
  // both are a view of the catalog, not a rule about what may be sold —
  // nothing downstream refuses one. A product the plan's kit holds stays
  // listed too: the partial-ordering kit's order tablet is a tablet.
  const planKitIds = useMemo(() => {
    const k = kitFor(planned);
    return k ? kitProductIds(k) : [];
  }, [planned]);
  const selectable = useMemo(
    () => catalog.filter(p => {
      if (!isAllowedForQuoteType(p, planned)) return false;
      const onQuote = picks.some(pick => pick.hubspotProductId === p.hubspotProductId && pick.qty > 0);
      if (onQuote || planKitIds.includes(p.hubspotProductId)) return true;
      if (isHiddenPick(p.hubspotProductId, planned)) return false;
      return limits.showTablets || !isTabletProduct(p.hubspotProductId);
    }),
    [catalog, planned, limits.showTablets, picks, planKitIds]
  );
  // The kit's products sit together at the top of the ordinary Hardware group,
  // in the kit's own order, with no label of their own. Static on purpose: the
  // order comes from the kit definition, never from what is picked, so a row
  // doesn't jump when its stepper moves and a rep always finds the kit in the
  // same place. A product at zero stays listed — that is how a removed item
  // gets added back.
  const kit = kitFor(planned);
  const groups = useMemo(() => {
    // "Marketing (Partial Ordering)" has no row (2026-10-28, product owner:
    // "Hide the Marketing (Partial Ordering) line item, it will confuse
    // people"), and since 2026-10-30 no control at all: every MPO quote
    // carries it (`resolvePartialOrderingMarketing`). It stays in
    // `selectable` — the picks are resolved against that, and the line still
    // goes on the quote and brings the three free menu boards.
    //
    // Payroll has no row in its group either (2026-10-30, product owner:
    // "move payroll line item to the top, as a toggle"): it is the toggle
    // above the groups (`payrollToggle`), and stays in `selectable` for the
    // same reason.
    //
    // Online Ordering has no row on MPO either (2026-10-30, product owner:
    // "remove the online ordering from the picker since the chip at the top
    // already selects it"). It stays in `selectable` so the chip's pick isn't
    // dropped.
    const listed = selectable.filter(
      p =>
        !isNamedProduct(MARKETING_ADDON_PRODUCT, p) &&
        p.hubspotProductId !== PAYROLL_PRODUCT_ID &&
        !(planned === "marketing_partial" && isNamedProduct(ONLINE_ORDERING_PRODUCT, p))
    );
    if (!kit) return groupProducts(listed);

    // Pulled from WHEREVER they are, not just the Hardware group: HubSpot
    // carries no product type on the Customer Facing Display, so it would
    // otherwise sit under "Uncategorized", nowhere near the POS it goes with.
    const byId = new Map(listed.map(p => [p.hubspotProductId, p]));
    // Every product the kit lists — the printer beside the partial kit's KDS
    // included — not just the preselected ones. The kiosk is no longer one of
    // them (2026-10-29): its first one is an ordinary line, not a kit slot.
    const ordered = kitProductIds(kit).flatMap(id => byId.get(id) ?? []);

    // Each POS's companions sit directly UNDER it — "CFD + cash drawer +
    // adyen should automatically add when adding in a POS and show below them
    // for clarity" (2026-10-09). A row whose quantity moves on its own has to
    // be where the rep can see it move.
    //
    // Done HERE, in the listing, rather than by naming them in the kit: the
    // kit's terminal slots are already filled by the POS's AMS1 and the one
    // inside the kiosk SKU, so adding the terminal to KIT_DEFAULT_PRODUCTS
    // would preselect a second one nobody needs.
    const placed = new Set(ordered.map(p => p.hubspotProductId));
    for (const pos of [...ordered]) {
      for (const companion of companionsFor(pos.hubspotProductId)) {
        const product = byId.get(companion.hubspotProductId);
        if (!product || placed.has(product.hubspotProductId)) continue;
        placed.add(product.hubspotProductId);
        ordered.splice(ordered.indexOf(pos) + 1, 0, product);
      }
    }

    const inKit = ordered;
    const kitIds = placed;

    const rest = groupProducts(listed.filter(p => !kitIds.has(p.hubspotProductId)));
    if (inKit.length === 0) return rest;

    const hardware = rest.find(g => g.type === "inventory");
    if (hardware) {
      return rest.map(g => (g === hardware ? { ...g, products: [...inKit, ...g.products] } : g));
    }
    // No other hardware at all: the kit still gets its Hardware group, first.
    return [
      { type: "inventory", label: PRODUCT_GROUP_LABELS.inventory, products: inKit },
      ...rest,
    ];
  }, [selectable, kit]);

  // Everything downstream of the picker is derived, never separately stored:
  // the order-point count comes from the lines, the platform tier comes from the
  // count, and the mandatory install lines come from the quote type. The rep
  // changes quantities; the rest follows.
  //
  // This is a PREVIEW. `buildQuote` runs again server-side, against the live
  // catalog, and that result is what gets persisted — the browser only ever
  // sends the picks.
  const pickedLines = useMemo(() => {
    const byId = new Map(selectable.map(p => [p.hubspotProductId, p]));
    return picks.flatMap(pick => {
      const product = byId.get(pick.hubspotProductId);
      return product && pick.qty > 0 ? [toQuoteLine(product, pick.qty)] : [];
    });
  }, [selectable, picks]);

  const built = useMemo(
    () => {
      const quote = buildQuote(planned, pickedLines, channels, fullCatalog, adjustments, maxDiscountPercent, limits);
      // Folded in here rather than inside `buildQuote` because the note isn't
      // part of the derivation — it changes nothing on the quote, it is a
      // condition on sending one. The server re-runs the same check against
      // its own copy of the note (`deriveQuoteLines`), so this is the
      // courtesy and that is the authority.
      const noteBlockers = quoteNoteBlockers(quote.quoteLines, note, planned);
      return noteBlockers.length ? { ...quote, blockers: [...quote.blockers, ...noteBlockers] } : quote;
    },
    [planned, pickedLines, channels, fullCatalog, adjustments, maxDiscountPercent, limits, note]
  );
  const {
    orderPoints, breakdown, platform, includedServices,
    processingDisclosure, packages, totals, quoteLines,
  } = built;

  // Whether this quote carries AIO's marketing — and with it the free menu boards.
  // Read off the BUILT lines, not the picks: on Marketing Partial Ordering the
  // marketing line is forced in by `buildQuote` (2026-10-30), so a quote
  // reopened from before then carries it without its pick.
  const withMarketing = includesMarketing(planned, quoteLines);

  // Each plan's monthly price, read off the live catalog entry for its
  // platform product rather than written into QUOTE_TYPES. The four notes used
  // to carry the figure in prose, where a HubSpot price change would leave it
  // quietly wrong on the one screen a rep quotes from.
  const planPrice = (id: QuoteType): string | null => {
    const want = PLATFORM_PRODUCTS[id];
    const product =
      fullCatalog.find(c => c.hubspotProductId === want.hubspotProductId) ??
      fullCatalog.find(c => c.name.trim() === want.name);
    return product ? `${fmt$(monthlyEquivalent(product.price, product.billingFrequency))}/mo` : null;
  };

  // What the PLAN hands over at no charge, as opposed to what a package
  // absorbed. Both are expressed the same way — a line at MSRP, 100% off,
  // carrying the name of whatever paid for it — so the covering name is what
  // tells them apart, and the rep needs them worded differently: one is a
  // package they built by picking hardware, the other is what the subscription
  // they chose includes.
  const planName = PLATFORM_PRODUCTS[planned].name;
  const planCoveredQty = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of quoteLines) {
      if (l.coveredByPackage === planName) map.set(l.hubspotProductId, (map.get(l.hubspotProductId) ?? 0) + l.qty);
    }
    return map;
  }, [quoteLines, planName]);

  // productId → how many of it a package is already paying for. Lets the
  // picker row and the always-included row say so, instead of the rep having
  // to reconcile the package panel against the list themselves.
  const coveredQty = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of packages.lines) {
      // What the plan includes is counted in planCoveredQty, not here.
      if (l.coveredByPackage && l.coveredByPackage !== planName) {
        map.set(l.hubspotProductId, (map.get(l.hubspotProductId) ?? 0) + l.qty);
      }
    }
    return map;
  }, [packages.lines, planName]);

  // What each package absorbed, for its one-line summary. Built off the
  // covered lines rather than the slot definitions so it describes what the
  // merchant actually got — an order-point slot could have been filled by
  // either a POS or a kiosk.
  const coveredSummary = useMemo(
    () =>
      packages.lines
        .filter(l => l.coveredByPackage && l.coveredByPackage !== planName)
        .map(l => `${l.qty} × ${l.name.trim()}`)
        .join(", "),
    [packages.lines, planName]
  );

  // Summed across billing cycles ON PURPOSE, unlike the totals themselves: this
  // is "what was given away on this quote", a single headline for the rep, not
  // a figure that bills. It is never shown to the customer.
  //
  // Package-covered lines are left out. Their 100% isn't a discount anyone
  // gave — it is how a package is expressed — and counting it here would
  // report the same money twice, once as "package savings" and again, gross,
  // as a discount. Payroll is left out too (2026-11-11): its 100% means it is
  // billed outside the quote, not given away.
  const totalDiscount = quoteLines.reduce(
    (sum, l) => sum + (l.coveredByPackage || isBilledSeparately(l) ? 0 : lineDiscountAmount(l)),
    0
  );

  // The derived line behind a product id, or undefined when that product isn't
  // on the quote. This is what lets the adjust control live on the row the rep
  // is already looking at: the picker is keyed by CATALOG product, the
  // adjustments are keyed by QUOTE LINE, and this is the join.
  //
  // One entry per PRODUCT, not per line. A product can now be on the quote as
  // two lines — a scoped discount splits it, and so does a package — and the
  // rep edits one row, so the halves are merged back: quantity summed,
  // discount taken from whichever half carries it. A naive Map would keep only
  // the last line, so a rep who discounted 1 of 3 would come back to a row
  // reading "2, no discount".
  //
  // Package-covered lines are left out entirely. They can't be adjusted, and a
  // product that is ONLY covered therefore has no entry, which is exactly how
  // `lineAdjust` knows not to offer a control for it.
  const lineFor = useMemo(() => {
    // `discountGiven` is the money actually taken off, SUMMED across a
    // product's split lines — a display figure. It is deliberately NOT called
    // `discountAmount` any more: QuoteLine gained a field of that name on
    // 2026-10-14 (the rep's cash discount LEVER), and the collision silently
    // fed the summed give-away back into the dollar input, so a 20% discount
    // on a $749 line made the cash box read $149.80.
    const map = new Map<string, QuoteLine & { discountGiven: number; mixedDiscount?: boolean }>();
    for (const l of quoteLines) {
      if (l.coveredByPackage) continue;
      // The first Mega's $1,500 is held by buildQuote; no control for it.
      if (l.firstMega) continue;
      // The pre-authorization is not the rep's to adjust, so it gets no entry
      // — which is also what keeps the quote-wide discount and billing-start
      // sweeps from ever naming it.
      if (isPreAuthProduct(l.hubspotProductId, l.name)) continue;
      // Nor is the rate disclosure, for the same reason: it is derived, it is
      // $0, and there is nothing on it to discount or delay. It still RENDERS
      // on the document — it's tagged "Card rates" below — it just carries no
      // adjust control.
      if (l.hubspotProductId === PROCESSING_DISCLOSURE_PRODUCT.hubspotProductId) continue;
      const prev = map.get(l.hubspotProductId);
      const amount = lineDiscountAmount(l);
      if (!prev) {
        map.set(l.hubspotProductId, { ...l, discountGiven: amount });
        continue;
      }
      map.set(l.hubspotProductId, {
        ...prev,
        qty: prev.qty + l.qty,
        discountPercent: prev.discountPercent ?? l.discountPercent,
        discountAmount: prev.discountAmount ?? l.discountAmount,
        billingStart: prev.billingStart ?? l.billingStart,
        // Summed off the real lines, so the button states what was actually
        // given away rather than the discount as if it hit every unit.
        discountGiven: prev.discountGiven + amount,
        // The halves of a split line disagree about the discount. The quote-
        // wide field reads this to say "Mixed" instead of the first half's figure.
        mixedDiscount: prev.mixedDiscount
          || (prev.discountPercent ?? 0) !== (l.discountPercent ?? 0)
          || (prev.discountAmount ?? 0) !== (l.discountAmount ?? 0),
      });
    }
    return map;
  }, [quoteLines]);

  // Which rows have their adjust drawer open. Local and deliberately not
  // persisted — it is a disclosure, not quote data.
  const [openAdjust, setOpenAdjust] = useState<Set<string>>(new Set());
  // The "clear the cart?" confirmation. Same kind of local disclosure state,
  // declared here with the others because `changeType` resets it.
  const [confirmClear, setConfirmClear] = useState(false);
  // Same idea for taking a unit the kit is giving away off the quote: the
  // product id whose removal is awaiting a yes. One at a time.
  const [confirmKitRemove, setConfirmKitRemove] = useState<string | null>(null);
  const toggleAdjust = (id: string) =>
    setOpenAdjust(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  // Held in a ref so a caller passing an inline arrow can't turn the push of
  // derived state back up into a render loop.
  const emit = useRef(onDerivedChange);
  useEffect(() => { emit.current = onDerivedChange; });
  // Nothing is emitted while there is no plan: `built` is then a quote derived
  // from the `planned` stand-in, which belongs to nobody. The host keeps its
  // null and gates its own send on that.
  useEffect(() => { if (quoteType) emit.current(built); }, [built, quoteType]);

  // ── What a plan opens with ────────────────────────────────────────────────
  // A billing start waiting to be swept across the recurring lines, once there
  // ARE recurring lines. `changeType` can't do it itself: the plan's fee and
  // the kit it just seeded only become lines after `buildQuote` has run again,
  // so there is nothing to apply it to until the next render.
  //
  // Strictly one-shot — cleared the moment it is applied — which is what makes
  // the 45 days an ordinary rep edit from then on. Re-deriving it instead
  // would put it straight back every time a rep set a line to bill at
  // checkout, since clearing an adjustment deletes it.
  const [pendingStart, setPendingStart] = useState<BillingStart | null>(null);
  // Recurring product ids this quote has already had a billing start decided
  // for; null until the first render that has any (see the effect below).
  const seenRecurring = useRef<Set<string> | null>(null);

  // A plan clicked BEFORE the catalog arrived has nothing to seed from, and
  // the cart it opens with is most of what choosing it means — so the choice
  // is remembered and re-applied the moment the products land. Without this a
  // rep who clicks inside the first few hundred milliseconds gets a
  // highlighted plan sitting over an empty cart, which is exactly the
  // complaint this screen has now had twice.
  //
  // Only ever set from `changeType`, so it can't seed a quote nobody started.
  const awaitingCatalog = useRef<QuoteType | null>(null);
  useEffect(() => {
    const pending = awaitingCatalog.current;
    if (!pending || catalog.length === 0) return;
    awaitingCatalog.current = null;
    changeType(pending);
    // Keyed on the catalog arriving. Everything else is read when it fires.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog]);

  /**
   * What a plan opens with: its cart, and the billing start it bills from.
   *
   * SWITCHING PLANS CLEARS THE CART, then re-seeds it from the new plan
   * (product owner, 2026-10-09). It used to carry across whatever the new plan
   * also allowed, which meant the kit only appeared on an empty quote and a
   * rep who had touched anything got a half-converted cart — some of the old
   * plan's hardware, none of the new plan's. A plan IS the offer, so changing
   * it starts the offer again.
   *
   * Re-clicking the plan already selected does NOT clear. It re-seeds only an
   * empty cart, which is what makes "Clear cart, then click the plan" the way
   * to get the kit back — and what stops a stray click on the highlighted card
   * throwing away a configured quote.
   *
   * On a NEW quote there is no plan yet, so the first click counts as a switch
   * — off nothing, onto something. That is this screen's only seeding path
   * now: the plan a rep clicked is the only plan this quote has ever had.
   */
  const changeType = (next: QuoteType) => {
    const switching = next !== quoteType;
    onQuoteTypeChange(next);
    setConfirmKitRemove(null);
    setConfirmClear(false);

    // The adjustments go with the cart. They are keyed by product id, so a
    // discount left behind would re-attach itself to whatever the new plan
    // seeds — a comp meant for one quote silently applying to another.
    if (switching) onAdjustmentsChange?.({});
    // Wiped adjustments + `pendingStart` re-seed the new plan's lines, so the
    // lines-seen record starts over with them.
    if (switching) seenRecurring.current = null;

    // The 45-day start the two POS plans bill from. Applied a render later
    // (see `pendingStart`) because the lines it applies to don't exist until
    // `buildQuote` has run against the new plan and its freshly seeded picks.
    if (onAdjustmentsChange) setPendingStart(planDefaultBillingStart(next));

    if (catalog.length) {
      const allowed = new Set(
        catalog.filter(p => isAllowedForQuoteType(p, next)).map(p => p.hubspotProductId)
      );
      // A switch starts from nothing; a re-click keeps what is there.
      const kept = switching ? [] : picks.filter(p => allowed.has(p.hubspotProductId));

      // The hardware kit the two POS plans come with, onto an empty cart —
      // which after a switch is always.
      const kit = kitFor(next);
      const fromKit: ProductPick[] = [];
      if (kit && kept.length === 0) {
        const inKit = new Map(kitPicks(kit).map(k => [k.hubspotProductId, k.qty]));
        // The POS's AMS1, the same as the stepper adds by hand.
        const terminals = minimumTerminalsFor(next, kitPicks(kit));
        if (terminals > 0) inKit.set(AMS1_PRODUCT.hubspotProductId, terminals);
        fromKit.push(
          ...catalog
            .filter(p => allowed.has(p.hubspotProductId) && inKit.has(p.hubspotProductId))
            .map(p => ({ hubspotProductId: p.hubspotProductId, qty: inKit.get(p.hubspotProductId)! }))
        );
      }

      // Everything else the plan includes and the rep would otherwise have to
      // add by hand: the Website on a plan listed for it, the three Menu Board
      // Computers on Marketing Only — and on Marketing Partial Ordering, whose
      // marketing line (and so the boards) is no longer optional (2026-10-30).
      // All are held at $0 by the plan comps, so leaving them off doesn't save
      // the merchant anything — it just omits what they were promised.
      const included: ProductPick[] = [];
      if (planIncludesWebsite(next) && allowed.has(WEBSITE_PRODUCT_ID)) {
        included.push({ hubspotProductId: WEBSITE_PRODUCT_ID, qty: 1 });
      }
      if (isPartialOrderingQuote(next)) {
        const marketing = catalog.find(p => allowed.has(p.hubspotProductId) && isNamedProduct(MARKETING_ADDON_PRODUCT, p));
        if (marketing) included.push({ hubspotProductId: marketing.hubspotProductId, qty: 1 });
      }
      if (isMarketingQuote(next) || isPartialOrderingQuote(next)) {
        included.push(
          ...MARKETING_INCLUDED_HARDWARE
            .filter(h => allowed.has(h.hubspotProductId))
            .map(h => ({ hubspotProductId: h.hubspotProductId, qty: h.qty }))
        );
      }

      const have = new Set([...kept, ...fromKit].map(p => p.hubspotProductId));
      const nextPicks = [...kept, ...fromKit, ...included.filter(p => !have.has(p.hubspotProductId))];
      const unchanged =
        nextPicks.length === picks.length &&
        nextPicks.every(p => picks.some(q => q.hubspotProductId === p.hubspotProductId && q.qty === p.qty));
      if (!unchanged) onPicksChange(nextPicks);
    } else {
      // The catalog hasn't loaded, so there is nothing to seed from yet — the
      // effect above finishes the job when it lands. The old plan's cart still
      // must not survive onto the new one in the meantime.
      awaitingCatalog.current = next;
      if (switching && picks.length) onPicksChange([]);
    }

    if (!isProcessingQuote(next) && channels.length) onChannelsChange([]);
  };

  // Picks are kept in catalog order, so the lines the server is asked to price
  // arrive in the same order the rep sees them listed.
  const qtyOf = (id: string) => picks.find(p => p.hubspotProductId === id)?.qty ?? 0;

  // Every POS ships with an AMS1, so the terminal row can't go below the POS count.
  const terminalFloor = minimumTerminalsFor(planned, picks);

  const setQtyFor = (id: string, next: number) => {
    // Payroll's stepper stops at one: off is its toggle's job (see `payrollToggle`).
    const floor = id === AMS1_PRODUCT.hubspotProductId ? terminalFloor : id === PAYROLL_PRODUCT_ID ? 1 : 0;
    const qty = Math.max(floor, next);
    const wanted = new Map(picks.map(p => [p.hubspotProductId, p.qty]));
    if (qty > 0) wanted.set(id, qty);
    else wanted.delete(id);
    // A POS added or taken off moves its companions with it — the terminal it
    // has to ship with, the customer display and the cash drawer — keeping any
    // extras the rep added on top. Only the terminal has a floor under it
    // (`minimumTerminalsFor`); the other two are a convenience the rep can
    // step straight back down.
    const companions = isProcessingQuote(planned) ? companionsFor(id) : [];
    if (companions.length) {
      const delta = qty - qtyOf(id);
      const asPicks = () => [...wanted].map(([hubspotProductId, q]) => ({ hubspotProductId, qty: q }));
      for (const companion of companions) {
        const cid = companion.hubspotProductId;
        const moved = (wanted.get(cid) ?? 0) + delta;
        const n = cid === AMS1_PRODUCT.hubspotProductId
          ? Math.max(moved, minimumTerminalsFor(planned, asPicks()))
          : moved;
        if (n > 0) wanted.set(cid, n);
        else wanted.delete(cid);
      }
    }
    onPicksChange(
      selectable
        .filter(p => wanted.has(p.hubspotProductId))
        .map(p => ({ hubspotProductId: p.hubspotProductId, qty: wanted.get(p.hubspotProductId)! }))
    );
  };

  // ── Marketing Partial Ordering's chips (2026-10-28) ───────────────────────
  // Product owner: "When you select MPO, there should be big chips for kiosk,
  // online ordering, and marketing that will autoselect the stuff
  // accordingly." Each chip is only a shortcut onto the picks — it stores
  // nothing of its own, so it reads lit straight off them and a reopened
  // quote lights the right ones. Kiosk and Online Ordering keep their rows
  // in the list.
  //
  // The Marketing chip is GONE (2026-10-30, product owner: "remove marketing
  // button from MPO (autoselect it, cannot be changed)" — "if someone wants
  // kiosk and online ordering without marketing they can select order and
  // pay and just remove the POS, its still 299"). The plan opens with the
  // marketing line and its three boards (`changeType`), and `buildQuote`
  // forces the line onto every MPO quote whatever the picks say.
  //
  // Several quantities change in one press, so this writes the picks once
  // rather than calling `setQtyFor` per product off a stale `picks`.
  const setPickQtys = (changes: Array<[string, number]>) => {
    const wanted = new Map(picks.map(p => [p.hubspotProductId, p.qty]));
    for (const [id, qty] of changes) {
      if (qty > 0) wanted.set(id, qty);
      else wanted.delete(id);
    }
    onPicksChange(
      selectable
        .filter(p => wanted.has(p.hubspotProductId))
        .map(p => ({ hubspotProductId: p.hubspotProductId, qty: wanted.get(p.hubspotProductId)! }))
    );
  };
  const partialChips = (() => {
    if (!isPartialOrderingQuote(planned) || !kit) return [];
    // The 27" is what a rep would add for the first kiosk (which may be
    // discounted up to 100%), and a 15.6" added by hand lights the chip too.
    const kioskIds = FIRST_KIOSK_PRODUCT_IDS;
    const kiosk = selectable.find(p => p.hubspotProductId === FIRST_KIOSK_PRODUCT_IDS[0]);
    const online = selectable.find(p => isNamedProduct(ONLINE_ORDERING_PRODUCT, p));
    return [
      {
        id: "kiosk", label: "Kiosk", product: kiosk,
        on: kioskIds.some(id => qtyOf(id) > 0),
        // Off takes every kiosk off, whichever size: the chip says "Kiosk".
        toggle: (on: boolean) =>
          setPickQtys(on ? [[kiosk!.hubspotProductId, 1]] : kioskIds.map(id => [id, 0] as [string, number])),
      },
      {
        id: "online", label: "Online Ordering", product: online,
        on: online ? qtyOf(online.hubspotProductId) > 0 : false,
        toggle: (on: boolean) => setPickQtys([[online!.hubspotProductId, on ? 1 : 0]]),
      },
    ];
  })();
  const partialChipRow = partialChips.length > 0 ? (
    <div className={styles.bigChipRow}>
      {partialChips.map(c => (
        <button
          key={c.id}
          type="button"
          className={styles.bigChip}
          data-on={c.on}
          aria-pressed={c.on}
          // A product missing from the catalog can't be picked; the chip
          // says so rather than doing nothing.
          disabled={!c.product}
          title={c.product ? undefined : `"${c.label}" isn't in the HubSpot catalog`}
          onClick={() => c.toggle(!c.on)}
        >
          {c.label}
        </button>
      ))}
    </div>
  ) : null;

  // ── The first kiosk (2026-10-29) ──────────────────────────────────────────
  // Product owner: "Make it charged normally, and then allow the discount to
  // be 100 without affecting commission." It goes on at list like any line;
  // the row just says that its one unit may be discounted past the cap
  // (`QuoteLine.firstKiosk`, see `adjustmentBlockers`).
  const firstKioskId = quoteLines.find(l => l.firstKiosk)?.hubspotProductId ?? null;

  // ── Clearing the cart ─────────────────────────────────────────────────────
  // Starting the hardware over used to mean stepping every row back to zero
  // one press at a time, which on a seeded kit is a dozen rows.
  //
  // It clears the ADJUSTMENTS with the picks, deliberately: they are keyed by
  // product id, so a discount left behind would re-attach itself, silently, to
  // whatever the rep picks next. Behind a confirmation, since it is the one
  // button here that throws work away. The plan, the rates and the declared
  // channels are not the cart and are left alone.
  const clearCart = () => {
    onPicksChange([]);
    onAdjustmentsChange?.({});
    setConfirmClear(false);
    setConfirmKitRemove(null);
  };

  // An adjustment with nothing left in it is DELETED rather than kept as an
  // empty object, so a rep who sets a discount and clears it again leaves no
  // trace on the saved quote.
  const setAdjustments = (ids: string[], patch: LineAdjustment) => {
    if (!onAdjustmentsChange) return;
    const next: QuoteAdjustments = { ...adjustments };
    for (const id of ids) {
      const merged: LineAdjustment = { ...next[id], ...patch };
      // A line in "adjust each unit" mode answers to its units, so a quote-wide
      // sweep has to reach them or it would change nothing on that line. The
      // patch that SWITCHES a line into unit mode carries `units` itself and
      // must not be rewritten by its own blanks.
      if (Array.isArray(merged.units) && !("units" in patch)) {
        const overlay: UnitAdjustment = {};
        if ("discountPercent" in patch) overlay.discountPercent = patch.discountPercent;
        if ("billingStart" in patch) overlay.billingStart = patch.billingStart;
        if (Object.keys(overlay).length) {
          merged.units = merged.units.map(u => cleanUnit({ ...u, ...overlay }));
        }
      }
      if (!merged.units) delete merged.units;
      // An explicit 0 survives on a comped service line only: it is how a rep
      // turns the standing 100% off (see `setDiscount`). Anywhere else 0 is
      // just no discount.
      if (!merged.discountPercent && !(merged.discountPercent === 0 && isCompedService({ hubspotProductId: id }))) {
        delete merged.discountPercent;
      }
      if (!merged.discountAmount) delete merged.discountAmount;
      if (!merged.discountQty) delete merged.discountQty;
      if (!merged.billingStart) delete merged.billingStart;
      if (!merged.excludeFromHardwareCommission) delete merged.excludeFromHardwareCommission;
      if (Object.keys(merged).length) next[id] = merged;
      else delete next[id];
    }
    onAdjustmentsChange(next);
  };

  const setAdjustment = (id: string, patch: LineAdjustment) => setAdjustments([id], patch);

  // Every discount percent goes through this, whoever typed it.
  //
  // ONE DECIMAL PLACE. `hs_discount_percentage`'s own precision was never
  // established and a tenth is unarguably safe — and a percentage a rep
  // chooses is a figure they say out loud, where "33.244326%" is an artifact
  // of dividing. This no longer costs anything, because a rep who wants an
  // exact PRICE types the dollars instead and those are exact (see
  // `setDiscountAmount`); the percent box is for "give them 20% off".
  //
  // CLAMPED to 0–100, not merely reported. `adjustmentBlockers` refuses
  // anything over 100 and always will, but a number input accepts typed values
  // past its own max — so without this a rep types 150, watches the preview go
  // negative, and has to work out what they did wrong from a blocker. A
  // discount can't exceed the price; holding the field at 100 says so.
  const cleanPercent = (pct: number | null): number | null => {
    if (pct === null || Number.isNaN(pct)) return null;
    return Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
  };

  const setDiscount = (id: string, raw: string) => {
    const pct = raw.trim() === "" ? null : Number(raw);
    const next = cleanPercent(pct);
    // Clearing the percent clears the quantity with it. A quantity on its own
    // scopes nothing, and leaving it behind would silently re-scope the next
    // discount the rep types on this row.
    //
    // `discountAmount: null` on every write: the two levers are mutually
    // exclusive, so typing in this box is also how a rep abandons the other.
    //
    // A typed 0 on a comped service (install, onboarding) is KEPT: those lines
    // default to 100% off, and an empty discount would hand them straight back
    // to the comp (`applyServiceComp`), so "0" is the only way to charge them.
    setAdjustment(id, next || (next === 0 && isCompedService({ hubspotProductId: id }))
      ? { discountPercent: next, discountAmount: null }
      : { discountPercent: null, discountAmount: null, discountQty: null });
  };

  const setDiscountQty = (id: string, raw: string) => {
    const qty = raw.trim() === "" ? null : Number(raw);
    setAdjustment(id, { discountQty: qty === null || Number.isNaN(qty) ? null : qty });
  };

  // A discount in DOLLARS — its OWN lever since 2026-10-14, not a percentage
  // in disguise.
  //
  // It was built the other way first, converting the dollars to a percent
  // because that was believed to be the only discount HubSpot would take.
  // It isn't: the line-item `discount` property is a cash amount, and it is
  // PER UNIT (proven by scripts/probe-cash-discount.ts — see
  // `toLineItemProperties`). Converting meant a figure a rep typed could not
  // be billed exactly: $100 off a $749 line became 13.4% and charged
  // $100.37. A cash discount that cannot hit a price is not a cash discount.
  //
  // So the dollars are stored as dollars, `lineNetAmount` subtracts them
  // outright, and nothing rounds anywhere. The amount is the LINE TOTAL, as
  // a rep says it; the per-unit division happens once, at the HubSpot
  // boundary.
  //
  // Scoped by `discountQty` the same way the percentage is: "$200 off,
  // applies to 1 of 3" takes $200 off that one unit's line after the split.
  const setDiscountAmount = (id: string, raw: string) => {
    if (raw.trim() === "") {
      setAdjustment(id, { discountPercent: null, discountAmount: null, discountQty: null });
      return;
    }
    const amount = Number(raw);
    if (Number.isNaN(amount)) return;
    // Rounded to CENTS — the smallest unit anybody is billed in. Not clamped
    // to the line: `adjustmentBlockers` refuses an amount over the line total
    // rather than silently making it free, which is a decision worth more
    // than $0 (see that function).
    const next = Math.round(Math.max(0, amount) * 100) / 100;
    setAdjustment(id, next > 0
      ? { discountAmount: next, discountPercent: null }
      : { discountAmount: null, discountPercent: null, discountQty: null });
  };

  // ── Per-unit editing ──────────────────────────────────────────────────────
  // A line with several units can be edited as one ("2 of 3 free") or unit by
  // unit. The rows are shown for `qty` units whatever the stored array's
  // length, since a unit past its end is simply unadjusted.
  const [openUnits, setOpenUnits] = useState<Set<string>>(new Set());

  const unitsOf = (id: string, qty: number): UnitAdjustment[] => {
    const stored = adjustments[id]?.units;
    return Array.from({ length: qty }, (_, i) => cleanUnit(stored?.[i] ?? {}));
  };

  // Switching in seeds every unit from what the line is doing NOW — read off
  // the built lines rather than the line-level fields, so a "1 of 3 free" or a
  // service comp carries over exactly as the rep sees it. Line-level values are
  // cleared: they're ignored in unit mode, and a stale copy left behind would
  // come back, silently, the moment the rep switched out again.
  const enterUnitMode = (id: string, qty: number) => {
    const seed = unitsFromQuoteLines(quoteLines, id).slice(0, qty);
    while (seed.length < qty) seed.push({});
    setOpenUnits(prev => new Set(prev).add(id));
    setAdjustment(id, { units: seed, discountPercent: null, discountQty: null, billingStart: null });
  };

  const leaveUnitMode = (id: string) => {
    setOpenUnits(prev => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setAdjustment(id, { units: null });
  };

  const setUnit = (id: string, qty: number, index: number, patch: UnitAdjustment) => {
    const units = unitsOf(id, qty);
    units[index] = cleanUnit({ ...units[index], ...patch });
    setAdjustment(id, { units });
  };

  const setUnitDiscount = (id: string, qty: number, index: number, raw: string) => {
    const pct = raw.trim() === "" ? null : Number(raw);
    setUnit(id, qty, index, { discountPercent: cleanPercent(pct) });
  };

  const setUnitStartMode = (id: string, qty: number, index: number, mode: "now" | "date" | "days") => {
    setUnit(id, qty, index, {
      billingStart:
        mode === "now" ? null
        : mode === "date" ? { mode: "date", date: firstOfNextMonth() }
        : { mode: "days", days: PLAN_DEFAULT_BILLING_DELAY_DAYS },
    });
  };

  const setStartMode = (ids: string[], mode: "now" | "date" | "days") => {
    if (mode === "now") return setAdjustments(ids, { billingStart: null });
    // Seeded with the values the portal actually uses — the 1st of next month
    // for a date, the plan default (PLAN_DEFAULT_BILLING_DELAY_DAYS, 45 since 2026-10-29) for a delay; 60 was the portal favourite, 52 of the 72 day-delayed lines.
    const seed: BillingStart = mode === "date"
      ? { mode: "date", date: firstOfNextMonth() }
      : { mode: "days", days: PLAN_DEFAULT_BILLING_DELAY_DAYS };
    setAdjustments(ids, { billingStart: seed });
  };

  // ── The quote-wide billing start ──────────────────────────────────────────
  // Delaying billing is nearly always a whole-quote concession ("first month
  // on us"), and doing it a row at a time means opening every drawer and
  // remembering which lines were recurring in the first place.
  //
  // RECURRING LINES ONLY, and that is not a shortcut. A one-time charge has no
  // billing schedule to move: `applyLineAdjustment` strips the property off
  // one, HubSpot has nothing to apply it to, and the charge lands at checkout
  // either way. Sweeping across everything would write adjustments that change
  // nothing and then read back as edits the rep never made.
  const recurringLines = useMemo(
    () => quoteLines.filter(l => l.billingFrequency !== "one_time"),
    [quoteLines]
  );
  const recurringIds = useMemo(
    () => [...new Set(recurringLines.map(l => l.hubspotProductId))],
    [recurringLines]
  );

  // The plan's own billing start, swept across those recurring lines the first
  // render on which there are any. Declared up with the other plan defaults;
  // applied here, where `recurringIds` finally exists.
  useEffect(() => {
    if (!pendingStart || recurringIds.length === 0) return;
    setPendingStart(null);
    setAdjustments(recurringIds, { billingStart: pendingStart });
    // setAdjustments closes over today's adjustments; re-running this on every
    // change would re-apply a start the rep has since cleared.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingStart, recurringIds]);
  // A recurring line that appears AFTER the plan was chosen (the derived extra
  // software license past 3 screens, Website, any recurring pick) takes the
  // start the other recurring lines share, instead of billing at checkout and
  // flipping the control to "Mixed" (product owner, 2026-11-11: "the billing
  // should always automatically be set to the 45 day delay"). A rep who set
  // everything to "at checkout" keeps that: a shared "now" stays unset. Lines
  // already on the quote when it opened, and any line with a start of its own,
  // are left alone.
  useEffect(() => {
    if (!onAdjustmentsChange || recurringIds.length === 0) return;
    const seen = seenRecurring.current;
    if (!seen) {
      seenRecurring.current = new Set(recurringIds);
      return;
    }
    const fresh = recurringIds.filter(id => !seen.has(id));
    if (fresh.length === 0) return;
    fresh.forEach(id => seen.add(id));
    // `pendingStart` is about to sweep every recurring line, these included.
    if (pendingStart) return;
    const old = recurringLines.filter(l => !fresh.includes(l.hubspotProductId));
    const first = old[0]?.billingStart ?? null;
    const shared = old.length > 0 && old.every(l => startKey(l.billingStart) === startKey(first));
    const seed = shared ? first : quoteType ? planDefaultBillingStart(quoteType) : null;
    if (!seed) return;
    const targets = fresh.filter(id => {
      const a = adjustments[id];
      return !a?.billingStart && !a?.units?.some(u => u.billingStart);
    });
    if (targets.length) setAdjustments(targets, { billingStart: seed });
    // setAdjustments closes over today's adjustments, like the effect above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recurringIds]);
  // One shared start, or null when the lines disagree — a rep who delayed a
  // single line by hand must not be told the whole quote is delayed.
  const sharedStart = useMemo(() => {
    if (recurringLines.length === 0) return { mixed: false, start: null as BillingStart | null };
    const first = recurringLines[0].billingStart ?? null;
    const mixed = recurringLines.some(l => startKey(l.billingStart) !== startKey(first));
    return { mixed, start: mixed ? null : first };
  }, [recurringLines]);
  const globalMode = sharedStart.mixed ? "" : (sharedStart.start?.mode ?? "now");

  // ── No quote-wide discount ────────────────────────────────────────────────
  // There WAS one here, next to the billing start, until 2026-10-09. It is
  // gone at the product owner's request: "they should not be allowed to
  // discount the entire bill, instead only individual line items. Almost no
  // cases where we would have a free quote."
  //
  // A single box that took the whole document to any percentage in one
  // keystroke was the one control on this screen that could give everything
  // away by accident, and it rode onto a quote nobody can amend. Discounting
  // is now a per-line decision taken on the line, where the rep can see what
  // they are giving away — and `quoteSanityBlockers` still refuses a quote
  // that nets to $0 whichever way it got there.

  // A line's price, struck through and restated when it carries a discount.
  // Lifted verbatim out of the old Discounts panel — now that the adjust
  // control lives on the row, the row is where the discounted figure belongs,
  // and the list price alone would contradict the total in the rail.
  const linePriceLabel = (l: QuoteLine) =>
    (l.discountPercent ?? 0) > 0 ? (
      <>
        <span className={styles.strike}>{fmt$(lineListAmount(l))}</span>{" "}
        <strong>{fmt$(lineNetAmount(l))}</strong>
        {l.billingFrequency !== "one_time" && `/${fmtCycle(l.billingFrequency)}`}
      </>
    ) : (
      priceLabel(l.unitPrice, l.billingFrequency)
    );

  // The per-line adjust control, rendered on the row of ANY line that is on the
  // quote — a picked product, one of the always-included services, or the
  // platform fee. It used to be a panel of its own listing every line again,
  // which meant reading the quote twice: once to pick it, once to discount it.
  //
  // It has to reach the DERIVED lines, not just the pickable ones. Comping the
  // install and the onboarding is AIO's single most common discount and both
  // are lines the picker deliberately hides, so attaching this only to catalog
  // rows would have quietly removed the thing it is most used for.
  const lineAdjust = (id: string) => {
    // A product that is only on the quote as package-covered lines has no
    // entry here — applyPackageComp holds those at 100% whatever the rep
    // types, so offering the control would be offering a no-op. The row
    // already says "in the package"; that's the honest answer.
    const l = lineFor.get(id);
    if (!onAdjustmentsChange || !l) return null;
    // Online Ordering on MPO is not adjustable (2026-10-30, product owner): no
    // Adjust / discount / billing-start control on any layout.
    if (planned === "marketing_partial" && isNamedProduct(ONLINE_ORDERING_PRODUCT, l)) return null;

    const open = openAdjust.has(id);
    const start = l.billingStart;
    const mode = start?.mode ?? "now";
    // EITHER lever counts. Scoped to the percentage, a cash discount would
    // show no result line and no "applies to" control — the row would look
    // undiscounted while billing less.
    // Payroll's forced 100% (2026-11-11) is not the rep's discount, so the
    // toggle doesn't claim one.
    const billedSeparately = isBilledSeparately(l);
    const discounted = !billedSeparately && ((l.discountPercent ?? 0) > 0 || (l.discountAmount ?? 0) > 0);
    const delayed = mode !== "now";
    const unitMode = Array.isArray(adjustments[id]?.units) || openUnits.has(id);
    const units = unitMode ? unitsOf(id, l.qty) : [];
    // Which lever this line is on. They are mutually exclusive, so exactly
    // one box ever holds a value and the other sits empty rather than showing
    // a conversion of its twin — a converted figure reads as a second
    // decision the rep did not make, and that is what the first version of
    // this control did (type $100, watch it settle to $100.37).
    const cashDiscount = l.discountAmount ?? null;
    // The plan's own subscription line can never be discounted (product
    // owner, 2026-10-15: "you cannot discount the plan") — so its drawer
    // hides the Discount block and the per-unit mode entirely. The
    // billing-start control stays: this is exactly the line that carries the
    // 45-day delay, and taking the whole drawer away would break that.
    const isPlanLine = platform.line?.hubspotProductId === id;
    // Loaner and Website: no discount inputs either (2026-10-30), billing start stays.
    // Nor payroll (2026-11-11): it is always 100% off, billed outside the quote.
    const noDiscount = isPlanLine || NEVER_DISCOUNTED_PRODUCT_IDS.includes(id) || billedSeparately;

    return (
      <div className={styles.adjustWrap}>
        <button
          type="button"
          className={styles.adjustToggle}
          data-active={discounted || delayed || undefined}
          aria-expanded={open}
          onClick={() => toggleAdjust(id)}
        >
          {discounted || delayed ? (
            <>
              {discounted && <span className={styles.savedTag}>−{fmt$(l.discountGiven)}</span>}
              {delayed && <span className={styles.delayTag}>Starts later</span>}
            </>
          ) : (
            "Adjust"
          )}
          <span className={styles.adjustChevron} aria-hidden="true">▾</span>
        </button>

        {open && (
          <div className={styles.adjustDrawer}>
            {unitMode && !noDiscount && (
              <div className={styles.unitList}>
                {units.map((u, i) => {
                  const us = u.billingStart;
                  const umode = us?.mode ?? "now";
                  return (
                    <div key={i} className={styles.unitRow}>
                      <span className={styles.unitName}>Unit {i + 1}</span>
                      <label className={styles.adjustField}>
                        <span className={styles.adjustLabel}>Discount</span>
                        <span className={styles.pctWrap}>
                          <input
                            type="number" min={0} max={100} step={0.1}
                            className={styles.adjustInput}
                            value={u.discountPercent ?? ""}
                            placeholder="0"
                            onChange={e => setUnitDiscount(id, l.qty, i, e.target.value)}
                            aria-label={`Discount percent for unit ${i + 1} of ${l.name}`}
                          />
                          <span className={styles.pctSign}>%</span>
                        </span>
                      </label>
                      {l.billingFrequency !== "one_time" && (
                        <label className={styles.adjustField}>
                          <span className={styles.adjustLabel}>Billing starts</span>
                          <span className={styles.startWrap}>
                            <select
                              className={styles.adjustSelect}
                              value={umode}
                              onChange={e => setUnitStartMode(id, l.qty, i, e.target.value as "now" | "date" | "days")}
                              aria-label={`When billing starts for unit ${i + 1} of ${l.name}`}
                            >
                              <option value="now">At checkout</option>
                              <option value="date">On a date</option>
                              <option value="days">After N days</option>
                            </select>
                            {us?.mode === "date" && (
                              <input
                                type="date"
                                className={`${styles.adjustInput} ${styles.dateInput}`}
                                value={us.date}
                                onChange={e => setUnit(id, l.qty, i, { billingStart: { mode: "date", date: e.target.value } })}
                                aria-label={`Billing start date for unit ${i + 1} of ${l.name}`}
                              />
                            )}
                            {us?.mode === "days" && (
                              <span className={styles.pctWrap}>
                                <input
                                  type="number" min={1} max={MAX_BILLING_DELAY_DAYS} step={1}
                                  className={styles.adjustInput}
                                  value={us.days}
                                  onChange={e => setUnit(id, l.qty, i, { billingStart: { mode: "days", days: Number(e.target.value) } })}
                                  aria-label={`Billing start delay in days for unit ${i + 1} of ${l.name}`}
                                />
                                <span className={styles.pctSign}>days</span>
                              </span>
                            )}
                          </span>
                        </label>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {l.billingFrequency === "one_time" && !billedSeparately && (
              <label className={styles.adjustCheck} title="Only for Alex-approved discounts. Needs admin approval.">
                <input
                  type="checkbox"
                  checked={l.excludeFromHardwareCommission === true}
                  onChange={e => setAdjustment(id, { excludeFromHardwareCommission: e.target.checked || undefined })}
                />
                <span className={styles.adjustLabel}>Remove from Hardware Commissions</span>
                <span className={styles.adjustNote}>Only for Alex-approved discounts. Needs admin approval.</span>
                {/* A ticked line is a `commission_exclusion` override (2026-12-03).
                    Shown here too, not only on the product row: derived lines
                    (install, training) carry this drawer but no product row. */}
                {l.excludeFromHardwareCommission === true && (
                  <span className={styles.autoTag} data-testid="commission-exclusion-needs-approval">Needs admin approval</span>
                )}
              </label>
            )}

            {/* Discount and billing start are SEPARATED, each in its own
                titled block (2026-10-09). Side by side in one row they read
                as one control with two halves — "discount 50%, billing starts
                after 60 days" looks like the discount is what starts in 60
                days, which is the opposite of what a delayed start does. */}
            {!unitMode && (<>
            {!noDiscount && (
            <div className={styles.adjustBlock}>
              <span className={styles.adjustBlockTitle}>Discount</span>
            <label className={styles.adjustField}>
              <span className={styles.adjustLabel}>Percent off</span>
              <span className={styles.pctWrap}>
                {/* A tenth, matching what `cleanPercent` stores, so the
                    browser's own validation and the saved value agree. */}
                <input
                  type="number" min={0} max={100} step={0.1}
                  className={styles.adjustInput}
                  value={cashDiscount !== null ? "" : l.discountPercent ?? adjustments[id]?.discountPercent ?? ""}
                  placeholder="0"
                  onChange={e => setDiscount(id, e.target.value)}
                  aria-label={`Discount percent for ${l.name}`}
                />
                <span className={styles.pctSign}>%</span>
              </span>
            </label>

            {/* The OTHER lever, not another view of the same one. Typing in
                either box clears the other, because a line carrying both is
                one nobody can say the truth about. Dollars are EXACT — see
                `setDiscountAmount`; the percentage box is for "20% off". */}
            <label className={styles.adjustField}>
              <span className={styles.adjustLabel}>Amount off</span>
              <span className={styles.pctWrap}>
                <span className={styles.pctSign}>$</span>
                <input
                  type="number" min={0} step={0.01}
                  className={`${styles.adjustInput} ${styles.amountInput}`}
                  value={cashDiscount ?? ""}
                  placeholder="0.00"
                  onChange={e => setDiscountAmount(id, e.target.value)}
                  aria-label={`Discount amount in dollars for ${l.name}`}
                />
              </span>
            </label>

            {/* Only worth offering on a line with more than one unit — and
                only alongside a discount, since there is nothing to scope
                otherwise. Blank means the whole line, which is the usual case.
                The quote splits into a discounted line and a full-price one
                rather than averaging the discount across the quantity, which
                wouldn't divide evenly. */}
            {l.qty > 1 && discounted && (
              <label className={styles.adjustField}>
                <span className={styles.adjustLabel}>Applies to</span>
                <span className={styles.pctWrap}>
                  <input
                    type="number" min={1} max={l.qty} step={1}
                    className={styles.adjustInput}
                    value={adjustments[id]?.discountQty ?? ""}
                    placeholder={String(l.qty)}
                    onChange={e => setDiscountQty(id, e.target.value)}
                    aria-label={`How many ${l.name} the discount applies to`}
                  />
                  <span className={styles.pctSign}>of {l.qty}</span>
                </span>
              </label>
            )}

            {/* What the line actually comes to. A dollar figure can't always
                be hit exactly by a percentage, so the rep is shown the real
                result rather than told the number they typed worked. */}
            {discounted && (
              <p className={styles.adjustResult}>
                {l.qty} × {fmt$(l.unitPrice)} →{" "}
                {/* Off the SUMMED real discount, not off the merged line's
                    percent: a split line's halves carry different percentages
                    and only `discountGiven` adds them up correctly. */}
                <strong>{fmt$(lineListAmount(l) - l.discountGiven)}</strong>
                {l.billingFrequency !== "one_time" && `/${fmtCycle(l.billingFrequency)}`}
              </p>
            )}
            </div>
            )}

            {/* One-time charges have no billing schedule to delay. */}
            {l.billingFrequency !== "one_time" && (
              <div className={styles.adjustBlock}>
                <span className={styles.adjustBlockTitle}>When billing starts</span>
              <label className={styles.adjustField}>
                <span className={styles.adjustLabel}>First charge</span>
                <span className={styles.startWrap}>
                  <select
                    className={styles.adjustSelect}
                    value={mode}
                    onChange={e => setStartMode([id], e.target.value as "now" | "date" | "days")}
                    aria-label={`When billing starts for ${l.name}`}
                  >
                    <option value="now">At checkout</option>
                    <option value="date">On a date</option>
                    <option value="days">After N days</option>
                  </select>
                  {start?.mode === "date" && (
                    <input
                      type="date"
                      className={`${styles.adjustInput} ${styles.dateInput}`}
                      value={start.date}
                      onChange={e => setAdjustment(id, { billingStart: { mode: "date", date: e.target.value } })}
                      aria-label={`Billing start date for ${l.name}`}
                    />
                  )}
                  {start?.mode === "days" && (
                    <span className={styles.pctWrap}>
                      <input
                        type="number" min={1} max={MAX_BILLING_DELAY_DAYS} step={1}
                        className={styles.adjustInput}
                        value={start.days}
                        onChange={e => setAdjustment(id, { billingStart: { mode: "days", days: Number(e.target.value) } })}
                        aria-label={`Billing start delay in days for ${l.name}`}
                      />
                      <span className={styles.pctSign}>days</span>
                    </span>
                  )}
                </span>
              </label>
              </div>
            )}
            </>)}

            {/* Several units on one line: the rep may want them treated
                differently — one free, one started later. Offered on any line
                with more than one unit, and always while already in the mode so
                it can be left. Never on the plan line — it carries no discount
                to scope per unit, and it is always qty 1 regardless. */}
            {(l.qty > 1 || unitMode) && !noDiscount && (
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => (unitMode ? leaveUnitMode(id) : enterUnitMode(id, l.qty))}
              >
                {unitMode ? "Use one setting for all units" : `Adjust each of the ${l.qty} units separately`}
              </button>
            )}

            {isPlanLine ? (
              <p className={styles.adjustNote}>
                The plan price is fixed and can&apos;t be discounted — delay when billing starts
                instead.
              </p>
            ) : billedSeparately ? (
              <p className={styles.adjustNote}>
                Payroll is billed separately, outside this quote, so it shows here at $0.
              </p>
            ) : noDiscount ? (
              <p className={styles.adjustNote}>
                This product can&apos;t be discounted.
              </p>
            ) : (
              <p className={styles.adjustNote}>
                A discount on a recurring line is permanent — {maxDiscountPercent}% off a monthly fee is
                that much off every month, for good. To give something away temporarily, delay when
                billing starts instead.
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  // Shared by both layouts — the panels host and the document host render
  // the same controls, so neither can drift from the other.
  const planCards = (
    <div className={styles.typeRow}>
      {types.map(t => {
        const price = planPrice(t.id);
        return (
          <button
            key={t.id}
            type="button"
            className={styles.typeCard}
            data-active={quoteType === t.id}
            onClick={() => changeType(t.id)}
          >
            <span className={styles.typeLabel}>{t.label}</span>
            <span className={styles.typeNote}>{t.note}</span>
            {/* Last, and pushed to the bottom edge, so the four prices
                sit on one line however long each note runs. Rendered
                only once the catalog has loaded — a plan whose product
                is missing shows no price rather than a $0 one. */}
            {price && <span className={styles.typePrice}>{price}</span>}
          </button>
        );
      })}
    </div>
  );

  // ── Nothing chosen yet ────────────────────────────────────────────────────
  // A new quote opens with NO plan highlighted (product owner, 2026-10-12). It
  // used to open on All-in-One, which put an offer on the screen that nobody
  // had made — and, whenever the cart behind that plan failed to seed, left a
  // rep looking at a selected plan with nothing under it. Everything below the
  // plan row is a decision ABOUT a plan: which hardware it carries, what the
  // platform fee is, whether there's a rate at all. So it all waits for one,
  // and the quote document says what the screen is waiting for.
  //
  // Hosts that reopen a saved quote always pass a plan and never reach this.
  if (!quoteType) {
    const prompt = (
      <p className={styles.sectionNote}>
        Pick a plan to start. It decides what can go on the quote, which platform fee applies,
        and whether there&apos;s a processing rate at all.
      </p>
    );
    if (layout === "document") {
      return (
        <div className={styles.docLayout}>
          <div className={styles.buildCol}>
            <section>
              <h3 className={styles.buildHead}>Plan</h3>
              {planCards}
            </section>
          </div>
          <aside className={styles.docCol}>
            <div className={styles.doc}>
              {documentHeader}
              {prompt}
              {documentFooter}
            </div>
          </aside>
        </div>
      );
    }
    return (
      <div className={styles.layout} data-rail={rail === "inline" ? "inline" : undefined}>
        <div className={styles.mainCol}>
          <div className={styles.panel}>
            <div className={styles.sectionHead}>
              <h2 className={styles.sectionTitle}>Quote Type</h2>
            </div>
            {planCards}
            {prompt}
          </div>
        </div>
      </div>
    );
  }

  // Why this quote bills when it bills. Required whenever the first charge
  // sits anywhere other than the plan's own default — product owner,
  // 2026-10-15, widening Elizabeth Phillips' 2026-10-12 "longer than 60 days"
  // rule in both directions (see `quoteNoteBlockers`). It sits with the
  // billing controls rather than near the send button because this is where
  // the rep makes the decision it is asking about.
  //
  // Measured the way the blocker measures it, not independently: recurring
  // lines only, against this plan's default.
  const planDelay = planDefaultBillingDelayDays(planned);
  const longestDelay = longestBillingDelayDays(recurringLines);
  const noteRequired = recurringLines.length > 0 && longestDelay !== planDelay;
  const noteControl = onNoteChange ? (
    <label className={styles.noteField} data-required={noteRequired || undefined}>
      <span className={styles.adjustLabel}>
        {noteRequired
          ? `${longestDelay === 0 ? "Why billing starts at checkout" : `Why billing starts after ${longestDelay} days`} — required`
          : "Note (optional)"}
      </span>
      <textarea
        className={styles.noteInput}
        rows={2}
        value={note}
        placeholder={noteRequired
          ? `The reason this quote doesn't bill on ${planDelay > 0 ? `the plan's ${planDelay} days` : "the plan's start at checkout"}.`
          : "Anything about this quote worth recording."}
        onChange={e => onNoteChange(e.target.value)}
        aria-label="Note on this quote"
      />
      <span className={styles.adjustNote}>
        Posted to the HubSpot deal&rsquo;s Billing Notes for {QUOTE_NOTE_WATCHER.name}.
      </span>
    </label>
  ) : null;

  const globalControls = (
    <div className={styles.globalGrid}>
      <label className={styles.adjustField}>
        <span className={styles.adjustLabel}>Billing starts</span>
        <span className={styles.startWrap}>
          <select
            className={styles.adjustSelect}
            value={globalMode}
            disabled={recurringIds.length === 0}
            onChange={e => setStartMode(recurringIds, e.target.value as "now" | "date" | "days")}
            aria-label="When billing starts for every recurring line"
          >
            {sharedStart.mixed && <option value="">Mixed — set all to…</option>}
            <option value="now">At checkout</option>
            <option value="date">On a date</option>
            <option value="days">After N days</option>
          </select>
          {sharedStart.start?.mode === "date" && (
            <input
              type="date"
              className={`${styles.adjustInput} ${styles.dateInput}`}
              value={sharedStart.start.date}
              onChange={e => setAdjustments(recurringIds, { billingStart: { mode: "date", date: e.target.value } })}
              aria-label="Billing start date for every recurring line"
            />
          )}
          {sharedStart.start?.mode === "days" && (
            <span className={styles.pctWrap}>
              <input
                type="number" min={1} max={MAX_BILLING_DELAY_DAYS} step={1}
                className={styles.adjustInput}
                value={sharedStart.start.days}
                onChange={e => setAdjustments(recurringIds, { billingStart: { mode: "days", days: Number(e.target.value) } })}
                aria-label="Billing start delay in days for every recurring line"
              />
              <span className={styles.pctSign}>days</span>
            </span>
          )}
        </span>
      </label>
      {noteControl}
    </div>
  );

  // The control itself, shared by both layouts so neither can drift.
  const clearCartControl = picks.length > 0 ? (
    confirmClear ? (
      <span className={styles.clearConfirm}>
        Clear {picks.length} {picks.length === 1 ? "line" : "lines"} and any discounts on them?
        <button type="button" className={styles.linkBtn} onClick={clearCart}>Clear it</button>
        <button type="button" className={styles.linkBtn} onClick={() => setConfirmClear(false)}>Keep</button>
      </span>
    ) : (
      <button type="button" className={styles.linkBtn} onClick={() => setConfirmClear(true)}>
        Clear cart
      </button>
    )
  ) : null;

  const productRow = (p: CatalogProduct, withAdjust: boolean) => {
    const n = qtyOf(p.hubspotProductId);
    // Past a unit cap is an admin-approvable override, not a UI clamp
    // (2026-11-02); only a sanity bound remains. The server re-derives
    // `overrides` from the picks and never trusts the browser.
    const max = MAX_PICK_QTY;
    const needsApproval = built.overrides.some(o => o.productId === p.hubspotProductId);
    const covered = coveredQty.get(p.hubspotProductId) ?? 0;
    const planCovered = planCoveredQty.get(p.hubspotProductId) ?? 0;
    // Terminals topped up server-side sit on the quote but not in the
    // stepper. The configurator keeps the stepper at the floor, so this is
    // 0 unless the picks arrived short (a quote saved some other way).
    const toppedUp = p.hubspotProductId === AMS1_PRODUCT.hubspotProductId ? built.requiredTerminals.qty : 0;
    const onQuote = n + toppedUp;
    // Payroll's row only shows while its toggle is on, so its stepper stops at
    // one — and a box typed empty can't take the row away mid-number.
    const min = p.hubspotProductId === AMS1_PRODUCT.hubspotProductId ? terminalFloor
      : p.hubspotProductId === PAYROLL_PRODUCT_ID ? 1 : 0;
    // Which POS products, if any, are currently carrying this one along. The
    // rep needs to see that the terminal, the display and the drawer arrived
    // with the POS rather than wondering who added them — and, for the AMS1,
    // that it is not optional. Read off the picks, so it says so only while
    // the POS is actually on the quote.
    const carriedBy = POS_COMPANIONS
      .filter(c => c.hubspotProductId === p.hubspotProductId)
      .flatMap(c => c.withProductIds.filter(id => qtyOf(id) > 0));
    const autoAdded = isProcessingQuote(planned) && carriedBy.length > 0;
    // A kiosk SKU ships with its own AMS1, so nothing adds one for it — but a
    // rep selling kiosks for ordering still usually needs a terminal, and
    // might not for a marketing-only kiosk. Hence a reminder on the terminal
    // row rather than a quantity nobody asked for.
    const kioskNeedsTerminal =
      p.hubspotProductId === AMS1_PRODUCT.hubspotProductId &&
      isProcessingQuote(planned) &&
      !autoAdded &&
      picks.some(pick => KIOSK_PRODUCT_IDS.includes(pick.hubspotProductId) && pick.qty > 0);
    return (
      <div key={p.hubspotProductId} className={styles.productRow} data-picked={n > 0}>
        <div className={styles.productMain}>
          <div className={styles.productName}>{p.name}</div>
          <div className={styles.productPrice}>
            {priceLabel(p.price, p.billingFrequency)}
          </div>
          {needsApproval && (
            <div className={styles.autoTag} data-testid="needs-admin-approval">Needs admin approval</div>
          )}
          {autoAdded && (
            <div className={styles.autoTag}>
              {p.hubspotProductId === AMS1_PRODUCT.hubspotProductId
                ? "Added with each POS — one ships with every unit"
                : "Added with the POS — remove it if they don't need it"}
            </div>
          )}
          {kioskNeedsTerminal && (
            <div className={styles.autoTag}>
              Kiosks come with their own terminal. Add one here only if they&apos;re taking payments
              somewhere else too.
            </div>
          )}
          {covered > 0 && (
            <div className={styles.coveredTag}>
              {coverageLabel(covered, onQuote, "the package")}
            </div>
          )}
          {p.hubspotProductId === firstKioskId && (
            <div className={styles.autoTag}>
              The first kiosk can be discounted up to 100%.
            </div>
          )}
          {planCovered > 0 && (
            <div className={styles.coveredTag}>
              {planCovered >= onQuote
                ? "Included in the plan"
                : `${planCovered} of ${onQuote} included in the plan`}
            </div>
          )}
        </div>
        <div className={styles.stepper}>
          <button
            type="button" className={styles.stepBtn} disabled={n <= min}
            title={min > 0 && n <= min && p.hubspotProductId === AMS1_PRODUCT.hubspotProductId ? "One per POS unit" : undefined}
            onClick={() =>
              // Taking off a unit the kit is currently covering
              // gives hardware back — ask first, since it is
              // the easiest thing on this screen to do by accident.
              covered > onQuote - 1
                ? setConfirmKitRemove(p.hubspotProductId)
                : setQtyFor(p.hubspotProductId, n - 1)
            }
            aria-label={`Remove one ${p.name}`}
          >−</button>
          {/* A TYPED box, not a read-out (2026-10-09). "Payroll should allow
              type function so you can type 25 employees rather than clicking
              the add button 25 times" — and the same is true of every line a
              multi-site merchant buys. The +/− buttons stay, because one more
              is the common case and the kit's give-it-back confirmation hangs
              off the minus. A box that takes 25 also takes 250, which is what
              the unit caps are for. */}
          <input
            type="number" inputMode="numeric" step={1}
            min={min} max={max}
            className={styles.stepQty}
            value={n}
            onChange={e => {
              const typed = Math.floor(Number(e.target.value));
              setQtyFor(p.hubspotProductId, Number.isFinite(typed) ? Math.min(max, Math.max(0, typed)) : 0);
            }}
            aria-label={`How many ${p.name}`}
          />
          <button
            type="button" className={styles.stepBtn}
            disabled={n >= max}
            onClick={() => setQtyFor(p.hubspotProductId, n + 1)}
            aria-label={`Add one ${p.name}`}
          >+</button>
        </div>
        {confirmKitRemove === p.hubspotProductId && (
          <div className={styles.confirmBox} role="alertdialog" aria-label={`Remove ${p.name}?`}>
            <p>
              <strong>{p.name}</strong> comes free with the {packages.applied[0]?.name ?? "kit"}.
              Take it off and this merchant won&apos;t get it.
            </p>
            <div className={styles.confirmActions}>
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => {
                  setQtyFor(p.hubspotProductId, n - 1);
                  setConfirmKitRemove(null);
                }}
              >
                Remove it
              </button>
              <button type="button" className={styles.linkBtn} onClick={() => setConfirmKitRemove(null)}>
                Keep it
              </button>
            </div>
          </div>
        )}
        {/* Wraps onto its own line under the row. Returns null
            until the product is actually on the quote. */}
        {withAdjust && lineAdjust(p.hubspotProductId)}
      </div>
    );
  };

  // ── Payroll, as a toggle at the top of the picker (2026-10-30) ────────────
  // Product owner: "move payroll line item to the top, as a toggle". On adds
  // one employee and opens the ordinary row beneath it — the same typed box
  // and +/− as any line, and the same adjust control in each layout — for
  // the real headcount; off takes payroll off the quote. Like the MPO chips
  // it stores nothing: it reads on straight off the picks, so a reopened
  // quote opens with it on. Only where the plan offers payroll at all.
  // `payrollBlockers` (payroll needs a counter POS) is unchanged.
  const payrollProduct = selectable.find(p => p.hubspotProductId === PAYROLL_PRODUCT_ID);
  const payrollOn = qtyOf(PAYROLL_PRODUCT_ID) > 0;
  const payrollToggle = (withAdjust: boolean) => payrollProduct ? (
    <div className={styles.payrollBox} data-on={payrollOn}>
      <button
        type="button"
        role="switch"
        aria-checked={payrollOn}
        className={styles.payrollSwitch}
        onClick={() => setPickQtys([[PAYROLL_PRODUCT_ID, payrollOn ? 0 : 1]])}
      >
        <span className={styles.productMain}>
          <span className={styles.productName}>Payroll</span>{" "}
          <span className={styles.productPrice}>
            {priceLabel(payrollProduct.price, payrollProduct.billingFrequency)} per employee
          </span>
        </span>
        <span className={styles.switchTrack} aria-hidden="true" />
      </button>
      {payrollOn && productRow(payrollProduct, withAdjust)}
    </div>
  ) : null;

  if (layout === "document") {
    // Why a line is on the quote, said once beside the line rather than in a
    // panel of its own. Keyed off ids and `coveredByPackage`, never off object
    // identity: buildQuote rebuilds every line as it adjusts and packs them.
    const docTag = (l: QuoteLine): { tag?: string; why?: string } => {
      // A package-covered line (coveredByPackage set to something other than
      // the plan name) never reaches docTag at all — see packageGroupLines
      // below, which pulls those out and groups them under one banner
      // instead of a per-line "In package" chip (2026-10-15, product owner).
      // The derived plan line is a single row, so it keeps its own chip.
      if (l.coveredByPackage === planName) return { tag: "In plan" };
      if (l.firstMega) {
        return { tag: "First Mega", why: `The first Mega Kiosk on a quote is ${fmt$(FIRST_MEGA_PRICE)}; each one after is at list.` };
      }
      if (platform.line && l.hubspotProductId === platform.line.hubspotProductId) return { tag: "Plan" };
      if (isPreAuthProduct(l.hubspotProductId, l.name)) {
        return { tag: "Pre-auth", why: "Nothing else is due at checkout, so the card is pre-authorized. Can't be removed." };
      }
      if (l.hubspotProductId === PROCESSING_DISCLOSURE_PRODUCT.hubspotProductId) return { tag: "Card rates" };
      // $0 here, invoiced outside the sale (2026-11-11) — not "Included".
      if (isBilledSeparately(l)) return { tag: "Billed separately" };
      if (l.hubspotProductId === SOFTWARE_LICENSE_PRODUCT.hubspotProductId) {
        return { tag: "Auto", why: `${built.softwareLicense.screens} screens, ${INCLUDED_SCREEN_COUNT} included in the plan` };
      }
      if (INCLUDED_SERVICE_PRODUCTS.some(s => s.hubspotProductId === l.hubspotProductId)) {
        // ONE word for everything AIO gives away, whatever gave it away: a
        // policy comp at $0 and a service that simply comes with the plan are
        // the same fact to anyone reading the quote, and "Comped" was the one
        // chip on this screen that is AIO vocabulary rather than English
        // (Shaheer, 2026-10-16). `isCompedService` still decides the MONEY —
        // see `applyServiceComp` — this only decides what the line is called.
        // Only while it is actually $0: services are charged at list by
        // default now (2026-11-11), and a charged install must not say
        // "Included".
        if (lineNetAmount(l) === 0) return { tag: "Included" };
      }
      return {};
    };

    // A split line (a scoped discount, or a package covering part of it) is
    // two lines of one product; its adjust control belongs on the first only.
    const adjustShown = new Set<string>();
    const docLine = (l: QuoteLine, i: number, startInHead = false) => {
      const { tag, why } = docTag(l);
      const list = lineListAmount(l);
      const net = lineNetAmount(l);
      const cycle = l.billingFrequency === "one_time" ? "" : `/${fmtCycle(l.billingFrequency)}`;
      const first = !adjustShown.has(l.hubspotProductId);
      adjustShown.add(l.hubspotProductId);
      return (
        <div key={`${l.hubspotProductId}-${i}`} className={styles.docLine}>
          <div className={styles.docLineMain}>
            <div className={styles.docLineName}>
              {l.qty > 1 && <span className={styles.docQty}>{l.qty} ×</span>}
              {l.name.trim()}
              {tag && <span className={styles.docTag} data-tag={tag}>{tag}</span>}
            </div>
            {why && <div className={styles.docWhy}>{why}</div>}
            {/* Suppressed when every line in the group starts together and the
                group's own header says so once — it was printing the same
                sentence under every recurring line (2026-10-15, "too
                cluttered"). Still per-line whenever the starts differ,
                which is the only case where a reader has to compare them. */}
            {l.billingStart && !startInHead && (
              <div className={styles.docWhy}>{describeBillingStart(l.billingStart)}</div>
            )}
          </div>
          {/* The AE's own commission on this line, in its own column beside
              the price rather than stacked under the name (product owner,
              2026-10-14: the preview was getting cluttered). This column
              mirrors what the merchant will see, so the figure is still
              marked as internal in its own right — the hairline rule down
              its left edge and the "Your comm." head — rather than relying
              on the "Internal" header down in the totals: a rep reads a line
              here, not the block boundary it sits inside. */}
          <LineCommissionNote line={l} className={styles.docCommission} compact />
          <div className={styles.docAmount}>
            {list > net && <span className={styles.strike}>{fmt$(list)}</span>}
            <span><strong>{fmt$(net)}</strong>{cycle}</span>
          </div>
          {first && lineAdjust(l.hubspotProductId)}
        </div>
      );
    };

    // Package-covered lines (NOT the derived plan line — that keeps its own
    // "In plan" chip) are lifted out of the interleaved list entirely and
    // grouped under one banner per package, in first-seen order, rather than
    // repeating an "In package" chip on every line (2026-10-15, product
    // owner: "group them all under one 'in package' banner"). Packages cover
    // one-time lines only, so there's nothing to pull from the monthly group.
    const inPackageGroup = (l: QuoteLine) => Boolean(l.coveredByPackage) && l.coveredByPackage !== planName;
    const packageGroupOrder: string[] = [];
    const packageGroupLines = new Map<string, QuoteLine[]>();
    for (const l of quoteLines) {
      if (!inPackageGroup(l)) continue;
      const key = l.coveredByPackage as string;
      if (!packageGroupLines.has(key)) {
        packageGroupOrder.push(key);
        packageGroupLines.set(key, []);
      }
      packageGroupLines.get(key)!.push(l);
    }

    const recurringDoc = quoteLines.filter(l => l.billingFrequency !== "one_time");
    // The merchant's own picks first, then what came with them.
    const oneTimeDoc = quoteLines
      .filter(l => l.billingFrequency === "one_time" && !inPackageGroup(l))
      .map((l, i) => ({ l, i, derived: docTag(l).tag ? 1 : 0 }))
      .sort((a, b) => a.derived - b.derived || a.i - b.i)
      .map(x => x.l);

    // The commission COLUMN only exists where something in the group earns
    // one. A recurring line never does (`hasLineCommissionNote` is false for
    // every one of them), so the monthly group stays two columns and its
    // prices sit where they always did, rather than leaving an empty gutter
    // the width of a column that nothing in that group can ever fill.
    // The one sentence that is true of the WHOLE monthly group, when it is:
    // every recurring line carries a billing start and they all say the same
    // thing. Null when they differ (or when some line has none), and then each
    // line keeps saying it for itself.
    const sharedRecurringStart = (() => {
      if (recurringDoc.length === 0) return null;
      const said = new Set(recurringDoc.map(l => (l.billingStart ? describeBillingStart(l.billingStart) : "")));
      if (said.size !== 1) return null;
      const [only] = [...said];
      return only || null;
    })();

    const recurringComm = recurringDoc.some(hasLineCommissionNote);
    const oneTimeComm = oneTimeDoc.some(hasLineCommissionNote);

    const missingNames = catalogLoading ? [] : [
      ...(platform.status === "unresolved" ? [platform.productName] : []),
      ...includedServices.missing,
      ...processingDisclosure.missing,
      ...built.softwareLicense.missing,
      ...built.requiredTerminals.missing,
    ];

    // Selected ordering channels, named for the merchant — deliberately kept
    // with the rest of the configuration (here, beside the package/line notes)
    // and nowhere near a price or the platform line: order points stopped
    // pricing anything on 2026-10-05, and this used to render nowhere at all.
    // A channel id with no current label (e.g. a saved quote still carrying
    // the retired "website" entry) is dropped rather than printed raw.
    const channelLabels = channels.map(id => CHANNEL_LABELS[id]).filter((label): label is string => Boolean(label));

    return (
      <div className={styles.docLayout}>
        <div className={styles.buildCol}>
          {types.length > 1 && (
            <section>
              <h3 className={styles.buildHead}>Plan</h3>
              {planCards}
            </section>
          )}

          {buildSlot}

          <section>
            <div className={styles.buildHeadRow}>
              <h3 className={styles.buildHead}>Products</h3>
              {rated && built.softwareLicense.screens > 0 && (
                <span className={styles.buildMeta}>
                  {built.softwareLicense.screens} screens · {INCLUDED_SCREEN_COUNT} included
                </span>
              )}
              {clearCartControl}
            </div>
            {catalogLoading && <p className={styles.sectionNote}>Loading catalog…</p>}
            {catalogError && (
              <div className={styles.error}>
                Product catalog unavailable ({catalogError}). You can still send the rate quote — add
                hardware later.
              </div>
            )}
            {payrollToggle(false)}
            {partialChipRow}
            {groups.map(group => (
              <div key={group.type} className={styles.group}>
                <div className={styles.groupTitle}>{group.label}</div>
                <div className={styles.tileGrid}>
                  {group.products.map(p => productRow(p, false))}
                </div>
              </div>
            ))}
          </section>

          {rated && (
            <section>
              <div className={styles.buildHeadRow}>
                <h3 className={styles.buildHead}>Licenses</h3>
                <span className={styles.buildMeta}>{orderPoints.total} licenses</span>
              </div>
              {breakdown.needsReview.map(r => (
                <div key={r.name} className={styles.reviewNote}>
                  <strong>Needs review:</strong> {r.name} ×{r.qty} — {r.reason} Counted as 0 for now.
                </div>
              ))}
              {breakdown.unclassified.length > 0 && (
                <div className={styles.reviewNote}>
                  <strong>Unclassified hardware:</strong>{" "}
                  {breakdown.unclassified.map(u => `${u.name} ×${u.qty}`).join(", ")} — not in the
                  ordering-point rules, counted as 0. Check before sending.
                </div>
              )}
            </section>
          )}
        </div>

        <aside className={styles.docCol}>
          <div className={styles.doc}>
            {documentHeader}

            {onAdjustmentsChange && quoteLines.length > 0 && (
              <div className={styles.docControls}>{globalControls}</div>
            )}

            {documentRate}

            {recurringDoc.length > 0 && (
              <div className={styles.docGroup} data-kind="recurring" data-commission={recurringComm || undefined}>
                <div className={styles.docGroupHead}>
                  <span className={styles.docGroupLabel}>
                    Monthly
                    <span className={styles.docGroupNote}>
                      {sharedRecurringStart ?? "every month, on its own billing start"}
                    </span>
                  </span>
                  {recurringComm && <span className={styles.docCommissionHead}>Your comm.</span>}
                  <span className={styles.docGroupTotal}>{fmt$(totals.monthlyEquivalent)}<span>/mo</span></span>
                </div>
                {recurringDoc.map((l, i) => docLine(l, i, sharedRecurringStart != null))}
              </div>
            )}

            {(oneTimeDoc.length > 0 || packageGroupOrder.length > 0) && (
              <div className={styles.docGroup} data-kind="onetime" data-commission={oneTimeComm || undefined}>
                <div className={styles.docGroupHead}>
                  <span className={styles.docGroupLabel}>
                    One-time <span className={styles.docGroupNote}>invoiced separately</span>
                  </span>
                  {oneTimeComm && <span className={styles.docCommissionHead}>Your comm.</span>}
                  <span className={styles.docGroupTotal}>{fmt$(totals.oneTime)}</span>
                </div>
                {oneTimeDoc.map((l, i) => docLine(l, i))}
                {packageGroupOrder.map(name => (
                  <div key={name} className={styles.packageBanner}>
                    <div className={styles.packageBannerHead}>
                      {name} <span>— already paid for, in the package</span>
                    </div>
                    {packageGroupLines.get(name)!.map((l, i) => (
                      <div key={`${name}-${l.hubspotProductId}-${i}`} className={styles.packageBannerLine}>
                        <span>
                          {l.qty > 1 && <span className={styles.docQty}>{l.qty} ×</span>} {l.name.trim()}
                        </span>
                        <span className={styles.packageBannerAmount}>
                          <span className={styles.strike}>{fmt$(lineListAmount(l))}</span>
                          <span>{fmt$(lineNetAmount(l))}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}

            {/* What each package covers now reads off its own banner above,
                grouped with the lines it actually covers — this used to
                repeat the same sentence here, off the one shared
                coveredSummary string, which named every package's covered
                items under whichever package happened to render first. */}

            {channelLabels.length > 0 && (
              <p className={styles.docWhy}>Ordering channels: {channelLabels.join(", ")}.</p>
            )}

            {quoteLines.length === 0 && !catalogLoading && (
              <p className={styles.sectionNote}>
                {rated
                  ? "Rate-only so far. Add hardware or an ordering channel and the plan fee, install and training appear here."
                  : "Add a marketing product to start the quote."}
              </p>
            )}

            {missingNames.length > 0 && (
              <div className={styles.error}>
                <strong>Can&apos;t price {missingNames.join(", ")}.</strong> Missing from the HubSpot
                catalog (renamed, archived, or it didn&apos;t load) — this quote can&apos;t be sent until
                that&apos;s fixed.
              </div>
            )}

            {quoteLines.length === 0 && (
              <MarginNote pricingPreview={pricingPreview} />
            )}

            {quoteLines.length > 0 && (
              <div className={styles.docTotals}>
                {packages.savings > 0 && (
                  <div className={styles.totalRow}>
                    <span className={styles.totalLabel}>Package savings</span>
                    <span className={styles.totalValue} data-tone="discount">−{fmt$(packages.savings)}</span>
                  </div>
                )}
                {totalDiscount > 0 && (
                  <div className={styles.totalRow}>
                    <span className={styles.totalLabel}>Discounts</span>
                    <span className={styles.totalValue} data-tone="discount">−{fmt$(totalDiscount)}</span>
                  </div>
                )}
                <MarginNote pricingPreview={pricingPreview} lines={quoteLines} />
                <div className={styles.docTotalGrid}>
                  <div>
                    <div className={styles.docTotalValue}>{fmt$(amountDueAtCheckout(quoteLines))}</div>
                    <div className={styles.docTotalLabel}>Due at checkout</div>
                  </div>
                  {recurringDoc.length > 0 && (
                    <div>
                      <div className={styles.docTotalValue}>{fmt$(totals.monthlyEquivalent)}</div>
                      <div className={styles.docTotalLabel}>Per month</div>
                    </div>
                  )}
                  {amountInvoiced(quoteLines) > 0 && (
                    <div>
                      <div className={styles.docTotalValue}>{fmt$(amountInvoiced(quoteLines))}</div>
                      <div className={styles.docTotalLabel}>Invoiced separately</div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {documentFooter}
          </div>
        </aside>
      </div>
    );
  }

  return (
    // One roomy column of decisions. The running total hangs OUTSIDE that
    // column (see .layout) so adding a line never shrinks the catalog. The
    // rail only exists once there is a total to put in it — otherwise an
    // untouched picker would reserve a 17rem gutter of nothing. Hosts with
    // no gutter pass rail="inline" and the totals stay underneath.
    <div
      className={styles.layout}
      data-railed={quoteLines.length > 0 || undefined}
      data-rail={rail === "inline" ? "inline" : undefined}
    >
      <div className={styles.mainCol}>
        {types.length > 1 && (
          <div className={styles.panel}>
            <div className={styles.sectionHead}>
              <h2 className={styles.sectionTitle}>Quote Type</h2>
              <p className={styles.sectionNote}>
                Pick this first — it decides what can go on the quote, which platform fee applies,
                and whether there&apos;s a processing rate at all.
              </p>
            </div>
            {planCards}
          </div>
        )}

        {/* One lever for the whole quote, because that is how the concession is
            actually given. Sits directly above the product list it applies to
            (moved there 2026-10-08, at the product owner's request — it used to
            be last on the page). Always rendered, so the panels below don't
            reflow when the first line lands; with nothing picked yet its
            controls are disabled. The per-line drawers win for exceptions —
            these write the same `discountPercent` / `billingStart` they do. */}
        {onAdjustmentsChange && (
            <div className={styles.panel}>
              <div className={styles.sectionHead}>
                <h2 className={styles.sectionTitle}>When Billing Starts</h2>
                <p className={styles.sectionNote}>
                  {quoteLines.length === 0
                    ? "Pick products below, then push the first charge out for the whole quote here."
                    : "Sets every recurring line at once. Use a line's own Adjust button for exceptions."}
                </p>
              </div>

              {globalControls}

              <p className={styles.adjustNote}>
                Recurring lines only — a one-time charge has no schedule to move and always bills at
                checkout. All-in-One and Order &amp; Pay quotes start at {PLAN_DEFAULT_BILLING_DELAY_DAYS}{" "}
                days; past {limits.maxBillingDelayDays} an admin has to approve it. Discounts are set
                on the individual lines below, not here.
              </p>
            </div>
        )}

        <div className={styles.panel}>
          <div className={styles.sectionHead}>
            <h2 className={styles.sectionTitle}>
              Products &amp; Hardware
              {clearCartControl && <span className={styles.titleAction}>{clearCartControl}</span>}
            </h2>
            <p className={styles.sectionNote}>
              {rated ? (
                <>
                  Priced from the live AIO catalog and snapshotted onto the quote, so a later catalog
                  change never moves what this customer was quoted. The platform fee isn&apos;t in the
                  list — it follows the plan, and is shown below.
                </>
              ) : (
                <>
                  A marketing-only quote carries the marketing products and nothing else — no POS
                  hardware, no platform fee, no install. Switch the quote type above to sell those.
                </>
              )}
            </p>
          </div>

          {catalogLoading && <p className={styles.sectionNote}>Loading catalog…</p>}
          {catalogError && (
            <div className={styles.error}>
              Product catalog unavailable ({catalogError}). You can still send the rate quote — add
              hardware later.
            </div>
          )}

          {payrollToggle(true)}
          {partialChipRow}
          {groups.map(group => (
            <div key={group.type} className={styles.group}>
              <div className={styles.groupTitle}>{group.label}</div>
              {group.products.map(p => productRow(p, true))}
            </div>
          ))}
        </div>

        {/* Derived, exactly like the platform tier: the rep picks the hardware
            and EasyOB works out which pre-made packages that cart adds up to.
            There is nothing to choose here, which is why there is no control. */}
        {packages.applied.length > 0 && (
          <div className={styles.panel}>
            <div className={styles.sectionHead}>
              <h2 className={styles.sectionTitle}>Packages</h2>
              <p className={styles.sectionNote}>
                What this cart breaks down into. Everything a package covers stays on the quote at
                its list price, discounted to $0, so the customer can see what they got — anything
                left over is billed as additional hardware.
              </p>
            </div>

            {packages.applied.map(a => (
              <div key={a.packageId} className={styles.packageRow}>
                <div className={styles.productMain}>
                  <div className={styles.packageName}>
                    {a.name}{a.count > 1 && ` ×${a.count}`}
                  </div>
                  <div className={styles.packageContents}>{coveredSummary}</div>
                </div>
                <span className={styles.packagePrice}>{fmt$(a.price)}</span>
              </div>
            ))}

            {packages.savings > 0 && (
              <p className={styles.sectionNote}>
                {fmt$(packages.coveredListAmount)} of hardware at list, included at no charge.
              </p>
            )}
          </div>
        )}

        {/* What marketing hands over at no cost. The hardware is a PICK
            (2026-10-09) — three Menu Board Computers are included, not
            compulsory, and a merchant who wants five can buy the other two —
            so it lives in the picker above, where its row already says "3 of 5
            included in the plan"; this only says so in words. Shown on
            Marketing Only, and on Marketing Partial Ordering, which always
            carries the marketing line since 2026-10-30. */}
        {withMarketing && (
          <div className={styles.panel}>
            <div className={styles.sectionHead}>
              <h2 className={styles.sectionTitle}>Included With Marketing</h2>
              <p className={styles.sectionNote}>
                The first {MARKETING_INCLUDED_HARDWARE[0].qty} {MARKETING_INCLUDED_HARDWARE[0].name}s
                are free — set the quantity above, and anything past that bills at list. TVs are not
                supplied or installed by AIO.
              </p>
            </div>
          </div>
        )}

        {/* Every quote that puts the system in a restaurant includes these two.
            Shown, priced, and not a decision — hence no stepper. The WiFi
            package used to be a third; it is a picker row since 2026-10-21. */}
        {rated && (includedServices.lines.length > 0 || includedServices.missing.length > 0) && (
          <div className={styles.panel}>
            <div className={styles.sectionHead}>
              <h2 className={styles.sectionTitle}>Always Included</h2>
              <p className={styles.sectionNote}>
                On every quote that has products on it. Take every product off and they come off
                as well, leaving a rate-only quote.
              </p>
            </div>
            {includedServices.lines.map(l => (
              <div key={l.hubspotProductId} className={styles.includedRow}>
                <div className={styles.productMain}>
                  <div className={styles.productName}>{l.name}</div>
                  <div className={styles.productPrice}>{priceLabel(l.unitPrice, l.billingFrequency)}</div>
                </div>
                <span className={styles.includedTag}>
                  {coveredQty.has(l.hubspotProductId) ? "In the package" : "Included ×1"}
                </span>
                {/* The install and the training are the two most-discounted
                    lines in AIO's portal, and the picker hides both — so this
                    is the only place a rep can charge for a re-install. */}
                {lineAdjust(l.hubspotProductId)}
              </div>
            ))}
            {includedServices.missing.length > 0 && (
              <div className={styles.error}>
                <strong>Can&apos;t price a required line.</strong>{" "}
                {includedServices.missing.join(", ")} {includedServices.missing.length === 1 ? "is" : "are"}{" "}
                included on every quote but missing from the HubSpot catalog (renamed, archived, or the
                catalog didn&apos;t load). Fix that before sending this quote.
              </div>
            )}
          </div>
        )}

        {rated && built.softwareLicense.screens > 0 && (
          <div className={styles.panel}>
            <div className={styles.sectionHead}>
              <h2 className={styles.sectionTitle}>Additional Software</h2>
              <p className={styles.sectionNote}>
                {built.softwareLicense.screens} screens on this quote, {INCLUDED_SCREEN_COUNT} included
                {built.softwareLicense.lines[0]
                  ? `, ${built.softwareLicense.lines[0].qty} × ${fmt$(built.softwareLicense.lines[0].unitPrice)}/mo added`
                  : ", so no additional license is added"}
                . A screen is a POS, KDS, kiosk, menu board, mPOS or tablet.
              </p>
            </div>
            {built.softwareLicense.lines.map(l => (
              <div key={l.hubspotProductId} className={styles.includedRow}>
                <div className={styles.productMain}>
                  <div className={styles.productName}>{l.name}</div>
                  <div className={styles.productPrice}>{priceLabel(l.unitPrice, l.billingFrequency)}</div>
                </div>
                <span className={styles.includedTag}>×{l.qty}</span>
                {lineAdjust(l.hubspotProductId)}
              </div>
            ))}
            {built.softwareLicense.missing.length > 0 && (
              <div className={styles.error}>
                <strong>Can&apos;t price the extra screens.</strong>{" "}
                {built.softwareLicense.missing.join(", ")} isn&apos;t in the HubSpot catalog (renamed,
                archived, or the catalog didn&apos;t load). This quote can&apos;t be sent until that&apos;s fixed.
              </div>
            )}
          </div>
        )}

        {rated && (
          <div className={styles.panel}>
            <div className={styles.sectionHead}>
              <h2 className={styles.sectionTitle}>Licenses</h2>
              <p className={styles.sectionNote}>
                Every place an order can be placed, counted from the hardware lines above. Reported
                on the deal — the plan above is what sets the platform fee.
              </p>
            </div>

            <div className={styles.countRow}>
              <span className={styles.countLabel}>Licenses</span>
              <span className={styles.countValue}>{orderPoints.total}</span>
            </div>

            {breakdown.needsReview.map(r => (
              <div key={r.name} className={styles.reviewNote}>
                <strong>Needs review:</strong> {r.name} ×{r.qty} — {r.reason} Counted as 0 for now.
              </div>
            ))}
            {breakdown.unclassified.length > 0 && (
              <div className={styles.reviewNote}>
                <strong>Unclassified hardware:</strong>{" "}
                {breakdown.unclassified.map(u => `${u.name} ×${u.qty}`).join(", ")} — not in the
                ordering-point rules, counted as 0. Check before sending.
              </div>
            )}
          </div>
        )}

      </div>

      {/* Hangs in the page gutter on wide hosts; short by construction, so it
          can follow the page down without becoming its own scroll box. */}
      <aside className={styles.sideCol}>
        {/* The plan's platform fee. Its own panel since 2026-10-05: it used to
            live inside Licenses because the count selected the tier, and
            leaving it there would keep implying a link that no longer exists —
            and would hide it entirely on a marketing-only quote, which now
            carries one too.

            In the side column with the totals, because that is what it is: the
            largest recurring number on the quote, read alongside the rest of
            the money rather than among the things a rep is picking. */}
        <div className={styles.panel}>
          <div className={styles.sectionHead}>
            <h2 className={styles.sectionTitle}>Platform Fee</h2>
            <p className={styles.sectionNote}>
              Derived from the plan, not picked. Change it by changing the quote type above.
            </p>
          </div>

          {platform.line ? (
            <div className={styles.tierBox}>
              <div className={styles.tierName}>{platform.line.name}</div>
              <div className={styles.tierPrice}>{linePriceLabel(platform.line)}</div>
              {lineAdjust(platform.line.hubspotProductId)}
            </div>
          ) : platform.status === "none_needed" ? (
            <p className={styles.sectionNote}>
              No platform fee — this is a rate-only quote. Pick a product or declare an ordering
              channel and the plan&apos;s fee is added automatically.
            </p>
          ) : (
            <div className={styles.error}>
              <strong>Platform fee missing.</strong> This quote requires
              &ldquo;{platform.productName}&rdquo;, which isn&apos;t in the HubSpot catalog (renamed,
              archived, or the catalog didn&apos;t load). This quote can&apos;t be sent until
              that&apos;s fixed — sending it would quote no platform fee at all.
            </div>
          )}
        </div>

        {quoteLines.length > 0 && (
          <QuoteReceipt
            lines={quoteLines}
            totals={totals}
            packageSavings={packages.savings}
            discountTotal={totalDiscount}
            dueAtCheckout={amountDueAtCheckout(quoteLines)}
            preAuthAmount={built.preAuth.lines[0]?.unitPrice ?? null}
            pricingPreview={pricingPreview}
          />
        )}
      </aside>
    </div>
  );
}
