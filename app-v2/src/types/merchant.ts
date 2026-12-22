import type { DealChoice } from "@/lib/hubspotDeal";
/** A quote value past an admin-set limit that an admin may approve for this one quote. Units: cp_rate/cnp_rate in whole bps; discount in percent (cash discounts converted against the line's list amount); unit_cap in units; commission_exclusion is 1 (a line of that product removed from hardware commissions) against a limit of 0. */
export type QuoteOverrideKind = "cp_rate" | "cnp_rate" | "discount" | "unit_cap" | "commission_exclusion";
export interface QuoteOverride {
  kind: QuoteOverrideKind;
  productId?: string;
  productName?: string;
  message: string;
  value: number;
  limit: number;
}
/** null on a row = live (every pre-existing row). */
export type QuoteStatus = "draft" | "pending_approval" | "approved";
export interface QuoteApproval {
  overrides: QuoteOverride[];
  fingerprint: string;
  requestedAt: string;        // ISO
  requestedByUserId: string;
  approvedAt?: string | null; // ISO
  approvedByUserId?: string | null;
  /** The HubSpot ticket opened for this request (closed when approved). */
  ticketId?: string | null;
  /**
   * What the admin actually approved, when the approval has since been carried
   * over a rep's edit (`overridesWithin`): `overrides`/`fingerprint` then
   * describe the edited quote, and later edits are still judged against this.
   */
  granted?: QuoteOverride[] | null;
}

export type PricingModel = "flat-rate" | "2-tier" | "interchange-plus";

/**
 * The models a rep may actually sell. 2-tier only — a platform limit (Steve,
 * 2026-07-23), not a UI preference.
 *
 * Flat-rate and interchange-plus stay in the TYPE and in `pricing.ts`, which
 * still computes both: the limit is on what can be sold today, and existing
 * rows carry those values. They were rendered as disabled "Soon" cards until
 * 2026-10-01, when the product owner asked for them hidden outright — a
 * roadmap on a quoting screen invites a merchant to ask for one of the two.
 *
 * Lives here, next to the type, because three separate rep surfaces offer this
 * choice and each used to keep its own copy of the list. Two of them had
 * drifted and were offering all three as selectable.
 */
export const SELECTABLE_PRICING_MODELS: PricingModel[] = ["2-tier"];

/**
 * What a 2-tier quote is priced on: the two card rates and the per-transaction
 * fee, exactly as the merchant reads them off the quote.
 *
 * These are the INPUT as of 2026-10-06. They used to be derived from a margin
 * target the rep set — AIO would decide what it needed to make and the rates
 * fell out of it. That inverted: the rep quotes a rate and whatever margin it
 * leaves is whatever it leaves. The margin matrix in `pricing.ts` is untouched
 * and still computes the floor for the internal panel, but nothing sets a
 * margin and nothing refuses a quote for being under one.
 *
 * The ticket-size × volume matrix now EXISTS (`lib/rateMatrix.ts`,
 * admin-editable at /admin/settings/rate-matrix), and it suggests the rate
 * whenever a merchant's volume and average ticket are both known. This stays
 * as the fallback for when they aren't — a marketing-only quote, or a
 * processing quote whose merchant hasn't produced a statement or a pair of
 * figures. It did NOT get replaced: "no basis to look a rate up on" is a real
 * and common state, and reading the matrix anyway would quote its dearest
 * corner ($0–25K at a $10 ticket) to every merchant nobody has measured.
 *
 * Lives here rather than in `pricing.ts` for the same reason
 * SELECTABLE_PRICING_MODELS does — three rep surfaces need it, and importing
 * pricing.ts into a client bundle would ship AIO's true margin floors to the
 * browser.
 */
export type QuoteRates = {
  /** Visa / Mastercard / Discover, card present. e.g. 0.0249 for 2.49%. */
  cardPresentRate: number;
  /**
   * Visa / Mastercard / Discover, card not present. LOCKED on every rep
   * surface as of 2026-10-13 ("lock cnp rates") — a rep sees whatever this
   * holds but can't type over it. For a quote being built fresh it tracks
   * AIO's rate card (`lib/rateMatrix.ts`'s `DEFAULT_CNP_RATE_BPS`,
   * admin-edited at /admin/settings/rate-matrix) via `RateSuggestion`, which
   * now always applies its suggestion (see that file). For an already-SAVED
   * quote it is whatever was actually quoted — this field is never silently
   * rewritten to match a policy the quote predates; see RateFields.tsx.
   */
  cardNotPresentRate: number;
  /**
   * American Express, card present. RETIRED as a distinct price (2026-10-13,
   * "get rid of the dual rate (amex)" — reverses the 2026-10-06 "AMEX priced
   * apart" decision). AMEX volume now prices at whatever `cardPresentRate`/
   * `cardNotPresentRate` quote — see `derivePricing` in pricing.ts. This field
   * (and its CNP twin below) stay on the type ONLY so a row saved before today
   * still parses, same pattern as `StoredQuoteType`. Nothing on any rep
   * surface offers them any more, and nothing WRITES a value into them that
   * differs from the ordinary rate — every place that builds a fresh
   * `QuoteRates` sets these equal to cardPresentRate/cardNotPresentRate.
   */
  amexCardPresentRate: number;
  /** American Express, card not present. See amexCardPresentRate above. */
  amexCardNotPresentRate: number;
  /** Charged on every transaction, on top of the rate — not folded into it. */
  perTransactionFee: number;
};

/**
 * 2.49% on all four lanes plus $0.15 — the rate a quote prices at when
 * nothing is known about the merchant's volume or ticket (the `ratesFor`
 * fallback for a row with no `quoteRates` at all, and the starting point
 * before any suggestion or stored value has reached the rep's screen).
 *
 * The card-present rate is still rep-editable on every surface. The
 * card-not-present rate is NOT (2026-10-13, "lock cnp rates") — see
 * `cardNotPresentRate`'s doc comment above. The two AMEX fields are no longer
 * priced or offered separately at all (same date, "get rid of the dual rate
 * (amex)") — they stay on this constant equal to the ordinary rates purely so
 * the object still satisfies `QuoteRates`' shape; nothing reads them as a
 * distinct price any more.
 *
 * NOTE for whoever updates these: HubSpot's own rate-card product
 * (`AIO Processing Two Tiered Rate`, the $0 disclosure line) carries its rates
 * in its DESCRIPTION, and as of 2026-10-06 that text still reads 3.50%
 * card-not-present. Until someone edits it in HubSpot, a quote carrying that
 * line states two different CNP rates. Flagged to the product owner; it is a
 * HubSpot-side fix, not a code one.
 */
/**
 * The highest card rate a rep can type. A CEILING AGAINST A TYPO, not a
 * commercial limit — product owner, 2026-10-09: "force card rates to follow
 * decimal points so they can't accidentally make a mistake. Ex rep might write
 * 20.00% instead of 2.0%."
 *
 * 5% because AIO's own rate card tops out at 3.50% card-not-present, so
 * anything past 5 is a decimal point in the wrong place rather than an
 * expensive deal. The LOW side is not here and must not be: a rate that is too
 * low is too low for AIO's MARGIN, which is a server-side question answered
 * against the tier's floor (`belowMarginFloor`) and never a number shipped to
 * a rep's browser.
 *
 * Lives beside DEFAULT_QUOTE_RATES, and in this file rather than pricing.ts,
 * for the same reason that does — the rate fields are client components, and
 * importing pricing.ts into one would ship AIO's true margin floors with it.
 */
export const MAX_PLAUSIBLE_CARD_RATE = 0.05;

export const DEFAULT_QUOTE_RATES: QuoteRates = {
  cardPresentRate: 0.0249,
  cardNotPresentRate: 0.0249,
  amexCardPresentRate: 0.0249,
  amexCardNotPresentRate: 0.0249,
  perTransactionFee: 0.15,
};

/**
 * The assumed card-present share when nobody has measured it yet — a rep's
 * form default (rep/prospects/new's BLANK_PROCESSING, MerchantDetailsForm's
 * placeholder), PricingStep's card-mix fallback before a statement sets one,
 * and `pricing.ts`'s own CONFIG_QUOTE_ASSUMPTIONS / derivePricing /
 * analyzeStatement fallback split all read this ONE constant now.
 *
 * It used to be Steve's 2026-07-23 90/10 blended default (restaurants run
 * overwhelmingly card-present); raised to 95/5 on 2026-10-07 ("Default
 * card-present share to 95% on new prospects", commit 453c588) — but that
 * change only touched the rep form's starting value, leaving `pricing.ts` and
 * `PricingStep.tsx` still quoting 90 under a screen that read 95. The
 * disagreement, not either number, was the defect; 95 is the one the product
 * owner actually asked for.
 *
 * Lives here, next to DEFAULT_QUOTE_RATES, and not in pricing.ts, for the same
 * reason MAX_PLAUSIBLE_CARD_RATE does above — PricingStep and the prospect
 * form are client components, and importing pricing.ts into one would ship
 * AIO's true margin floors with it.
 */
export const DEFAULT_CARD_PRESENT_PCT = 0.95;

/**
 * The least AIO will process a merchant's cards for: $10 a month of its own
 * processing revenue (product owner, 2026-10-15 — "dont allow the montly
 * revenue to be less than 10 dollars", and "dont allow rep to change CP rate
 * to make monthly rev less than 10$"). The two are one rule: the rate is the
 * only input a rep moves, so refusing the quote IS refusing the rate.
 *
 * Measured on `commissionMargin × monthlyVolume` — wholesale.ts's Total Take
 * Rate minus the ticket-indexed Wholesale %, the SAME margin
 * `payment_processing_arr` is built from (lib/billing/processingArr.ts), so
 * the figure a rep is held to is the figure their own quote reports and the
 * deal eventually carries. Deliberately NOT `derivePricing`'s
 * `appliedTargetMargin`: that one is revenue over interchange and is what
 * `belowMarginFloor` already refuses against, a separate and still-secret
 * test this one does not replace. A quote has to clear both.
 *
 * Unlike that floor, this one is NOT a secret and is not padded — the dollar
 * figure is shown to the rep live beside the rates, because a refusal they
 * can't see themselves out of is a rate they have to guess at.
 *
 * In this file rather than pricing.ts for the same reason
 * MAX_PLAUSIBLE_CARD_RATE is: the rate surfaces are client components, and
 * importing pricing.ts into one would ship AIO's true margin floors with it.
 */
export const MIN_MONTHLY_PROCESSING_REVENUE = 10;

export type DealStage =
  | "prospect_created"      // rep created a prospect + set a margin target, no link sent yet
  | "lead_link_sent"        // rep sent the tokenized self-serve upload link, awaiting customer
  | "quote_sent"            // link sent with a quote already prepared (rep set configs and/or uploaded the statement)
  | "lead_analysis_pending" // customer clicked the link and uploaded a statement, analyzing
  | "analysis"
  | "pricing"
  | "proposal_ready"
  | "proposal_sent"
  | "quote_accepted"        // customer explicitly accepted the quote on the customer quote view
  | "merchant_link_sent"    // post-proposal Adyen KYC handoff link sent (see customerLinkPurpose)
  | "merchant_filling"
  | "adyen_kyc_pending"
  | "adyen_kyc_complete"
  | "adyen_approved"
  | "closed_lost";

export type StatementAnalysis = {
  merchantName: string;
  processingMonth: string;
  totalVolume: number;
  totalTransactions: number;
  totalFees: number;
  interchangeFees: number;
  processorFees: number;
  otherFees: number;
  effectiveRate: number;
  interchangeRate: number;
  processorMarkup: number;
  statedMarkupRate: number;
  statedPerTxnFee: number;
  interchangeNotShown: boolean;
  averageTicket: number;
  cardPresentVolume: number;
  cardNotPresentVolume: number;
  cardPresentPct: number;
  cardNotPresentPct: number;
  visaVolume: number;
  mastercardVolume: number;
  amexVolume: number;
  discoverVolume: number;
  rewardCardPct: number;
  corporateCardPct: number;
  currentPricingModel: PricingModel | "unknown";
  currentProcessorName: string;
  annualVolume: number;
  confidence: "high" | "medium" | "low";
  notes: string;
  currentMargin: number;
  icEstimated?: boolean;
};

/**
 * The statement's average ticket, derived from the volume and the transaction
 * count when the analyzer didn't read one off the page directly.
 *
 * Not every statement prints an average ticket, and Claude returns 0 rather
 * than inventing one — but volume ÷ transactions is the same number by
 * definition, and both of those are on every statement. Worth having because
 * the ticket is now half of what the rate card is looked up on
 * (`lib/rateMatrix.ts`): without the fallback a statement that omits the line
 * silently falls back to the flat standard rate.
 *
 * Lives here rather than in pricing.ts because the two callers are client
 * components, and importing pricing.ts into one would ship AIO's true margin
 * floors to the browser.
 */
export function averageTicketOf(
  analysis: Pick<StatementAnalysis, "averageTicket" | "totalVolume" | "totalTransactions">
): number {
  if (analysis.averageTicket > 0) return analysis.averageTicket;
  const txns = analysis.totalTransactions || 0;
  const vol = analysis.totalVolume || 0;
  return txns > 0 && vol > 0 ? vol / txns : 0;
}

export type ProposedRatesFlatRate = {
  pricingModel: "flat-rate";
  flatRate: number;
  perTransaction: number;
  monthlyFee: number;
};
export type ProposedRates2Tier = {
  pricingModel: "2-tier";
  cardPresentRate: number;
  cardPresentPerTxn: number;
  cardNotPresentRate: number;
  cardNotPresentPerTxn: number;
  /** AMEX. Absent on proposals generated before 2026-10-06, which quoted two
   *  rates. Proposals generated 2026-10-06 through 2026-10-12 priced AMEX
   *  apart and these can genuinely differ from the ordinary rates above; as
   *  of 2026-10-13 ("get rid of the dual rate (amex)") a NEW proposal always
   *  sets these equal to cardPresentRate/cardNotPresentRate — see
   *  `derivePricing` in pricing.ts — and `ProposalStep` no longer renders
   *  them as separate cards, so an old proposal with genuinely different AMEX
   *  numbers still has them in the data but no longer shows them. */
  amexCardPresentRate?: number;
  amexCardNotPresentRate?: number;
  monthlyFee: number;
};
export type ProposedRatesIcPlus = {
  pricingModel: "interchange-plus";
  basisPoints: number;
  perTransaction: number;
  monthlyFee: number;
};
export type ProposedRates = ProposedRatesFlatRate | ProposedRates2Tier | ProposedRatesIcPlus;

export type ProposalOutput = {
  pricingModel: PricingModel;
  proposedRates: ProposedRates;
  projectedFees: { monthly: number; annual: number; effectiveRate: number };
  currentFees: { monthly: number; annual: number; effectiveRate: number };
  savings: { monthly: number; annual: number; savingsPct: number };
  sellingPoints: string[];
  proposalSummary: string;
};

// HubSpot's own billing-frequency enum, plus "one_time" for catalog items that
// carry no recurringbillingfrequency (hardware, installation). Kept identical to
// HubSpot's values so a quote line maps straight onto a line item.
export type BillingFrequency =
  | "one_time"
  | "weekly"
  | "biweekly"
  | "monthly"
  | "quarterly"
  | "per_six_months"
  | "annually"
  | "per_two_years"
  | "per_three_years"
  | "per_four_years"
  | "per_five_years";

// A product as it exists in AIO's HubSpot catalog. Read-only mirror — the
// catalog is maintained in HubSpot, never here.
// NOTE: `price` is per BILLING CYCLE, not per month. AIO's plans bill monthly
// today, but the weekly platform products they replaced are still on published
// quotes at $99/week (~$429/mo) — never render a catalog price as monthly.
export type CatalogProduct = {
  hubspotProductId: string;
  name: string;
  price: number;
  billingFrequency: BillingFrequency;
  productType: string; // HubSpot hs_product_type: "inventory" | "Software" | "Service" | "AIO Payment Processing"
  /**
   * Hardware commission inputs (2026-10-13), read from HubSpot PRODUCT
   * properties `cost_to_rep` / `rep_commission` / `rsm_commission`. Named
   * away from HubSpot's own names on purpose: the DEAL object has properties
   * spelled `rep_commission`/`rsm_commission` too, but those are DOLLAR
   * amounts, where these are RATES — the product-vs-deal collision this
   * file must never blur. `costToRep` is the product owner's "AE Cost".
   *
   * Optional (not just nullable) so every existing literal `CatalogProduct`
   * in this codebase's tests keeps compiling without the three new fields.
   *
   * null means the property is unset in HubSpot ("nobody has told us yet"),
   * never 0 — see commission.ts for why that distinction matters to the math.
   * The real values landed 2026-10-14: 26 of 39 active products carry both a
   * cost and a rate. The notable holes are POS Unit, Customer Facing Display,
   * mPOS and the two tablets, which have no cost and so earn no commission
   * figure at all until one is entered — surfaced, not guessed at.
   *
   * `repCommissionBps`/`rsmCommissionBps` are stored in BASIS POINTS, matching
   * rateMatrix.ts/wholesale.ts and for the same reason (exact, not a float).
   * HubSpot stores the rate as a DECIMAL FRACTION — 0.6 is 60%, so 6000 bps —
   * confirmed by the product owner 2026-10-14 despite the property being
   * labelled "Rep Commission %". See `commissionRateToBps` in commission.ts,
   * the one place this conversion happens.
   */
  costToRep?: number | null;
  repCommissionBps?: number | null;
  rsmCommissionBps?: number | null;
};

// What kind of quote this is — and, since 2026-10-05, WHICH PLAN the merchant
// is on. Chosen BEFORE anything is picked, because every selection rule hangs
// off it: which products a rep may put on the quote, which platform line is
// derived, whether the mandatory network/install/training lines are added, and
// whether a processing rate is quoted at all.
//
// One plan, one monthly platform product. It used to be two of these three
// ("full_pos" picked its platform line off an order-point tier, "food_truck"
// off a flat weekly SKU); AIO retired all three weekly platform products in
// HubSpot and replaced them with these monthly plans.
export type QuoteType =
  // All-in-One (Order & Pay only) — $299/mo. POS hardware and a rate, on the
  // lesser platform plan.
  | "order_pay_only"
  // All-in-One Platform — $399/mo. The full deal.
  | "all_in_one"
  // AIO Marketing Platform — $199/mo. Marketing products alone: no POS
  // hardware, no processing rate, none of the mandatory install lines. The
  // kiosk is sold separately.
  | "marketing_only"
  // Marketing Partial Ordering — $299/mo (2026-10-27, the scenario sheet's
  // "$299 flat tier"). Online and/or kiosk ordering with NO POS: the merchant
  // keeps their own. Marketing is optional on it. It processes, so it is a
  // processing plan, not a marketing one — see `isMarketingQuote`.
  | "marketing_partial";

/**
 * What the `quote_type` column may actually hold. The retired values are still
 * on rows written before they were retired and still have to parse; every read
 * goes through `quoteTypeOf`, which maps them onto a live plan. Nothing may be
 * WRITTEN as one — hence the separate, wider type rather than widening
 * `QuoteType` itself. `marketing_term` (the $299 2-year kiosk-loan plan) was
 * retired 2026-10-27 for the Mega Kiosk Loaner add-on.
 */
export type StoredQuoteType = QuoteType | "full_pos" | "food_truck" | "marketing_term";

// A line on a quote. Price and frequency are SNAPSHOT at quote time rather than
// joined live from the catalog — HubSpot line items work the same way (they
// capture the product at time of sale and don't move when the catalog changes).
export type QuoteLine = {
  hubspotProductId: string;
  name: string;
  qty: number;
  unitPrice: number;
  billingFrequency: BillingFrequency;
  productType: string;
  /**
   * Percent off this line, 0–100 → HubSpot's `hs_discount_percentage`.
   * Absent/null is the overwhelming majority of lines and means full price.
   *
   * On a RECURRING line this is permanent, not a promo: 50% off a $99/wk
   * platform fee is $49.50 every week for the life of the subscription. The
   * "free for a while, then full price" lever is `billingStart`, not this —
   * they are different things and AIO's portal uses both.
   *
   * `unitPrice` stays the LIST price and the discount rides alongside it,
   * matching HubSpot (`price` + `hs_discount_percentage`, with `amount` and
   * `hs_total_discount` derived). Baking it into unitPrice instead would make
   * the quote unable to show what was given away.
   */
  discountPercent?: number | null;
  /**
   * Set by the rep's "Remove from Hardware Commissions" tick (2026-12-03):
   * `lineHardwareCommission` returns status "excluded". Not a HubSpot property.
   */
  excludeFromHardwareCommission?: boolean;
  /**
   * A discount in DOLLARS off this line's total, as an alternative to
   * `discountPercent` (2026-10-14). Mutually exclusive with it — the two are
   * never both set, and `applyLineAdjustment` clears whichever the rep's
   * adjustment didn't carry.
   *
   * THIS IS THE LINE TOTAL, not a per-unit figure, because that is what a rep
   * says: "take $500 off the hardware". HubSpot's own `discount` property is
   * PER UNIT — proven live 2026-10-14, `scripts/probe-cash-discount.ts`:
   * price 100 × qty 3 with `discount: 10` reads back `amount 270.00` /
   * `hs_total_discount 30.00`. So `toLineItemProperties` divides by quantity
   * on the way out, and that division is exact at the two decimals anybody
   * is charged: HubSpot keeps SIX decimals on `discount` and rounds the
   * TOTAL, not the per-unit figure, so $1,000 off 7 × $999.99 comes back
   * `hs_total_discount: 1000.00` and not a cent either side.
   *
   * It exists because a percentage cannot express a price. "$100 off" a
   * 3-unit $749 line is 13.351135%, and at any rounding a rep could read
   * aloud it bills something that is not $100 — which is how this started as
   * a percent-only control and had to be rebuilt.
   */
  discountAmount?: number | null;
  /**
   * When the recurring charges start, if not at checkout. Only ever set on a
   * recurring line — a one-time charge has no billing schedule to delay, and
   * `applyLineAdjustment` strips it rather than emitting a property HubSpot
   * would ignore.
   */
  billingStart?: BillingStart | null;
  /**
   * Set when something else on the quote has already paid for this line: the
   * name of the pre-made package that absorbed it, or of the plan that
   * includes it (the 2-year marketing term includes a kiosk and three menu
   * board computers). Presence is what makes the 100% discount on this line
   * AIO policy rather than a rep's choice — `adjustmentBlockers` exempts it
   * from the discount cap on that basis, exactly as it does a comped service.
   *
   * The NAME rather than an id, because a persisted quote has to render years
   * later whether or not that package is still in `PACKAGES`.
   *
   * A line whose quantity is only partly covered is SPLIT into two lines, one
   * carrying this and one not — never one line at a blended percentage, which
   * would round the discount and make our totals disagree with HubSpot's.
   */
  coveredByPackage?: string | null;
  /**
   * Set on a line `buildQuote` derived AFTER the adjustment pass, on a product
   * a rep can ALSO pick by hand (2026-10-16). It exists for exactly one job:
   * `isDroppedOnReopen` reads it, so the line is re-derived on reopen rather
   * than returning as a pick.
   *
   * The other derived lines are recognised by their product id, because no rep
   * can pick those products at all. The AMS1 charged for a terminal welded
   * into a swapped-in kiosk (`PackageDecomposition.extraTerminals`) is the
   * first that can't be: reps pick AMS1 terminals every day, and without this
   * flag reopening a quote would read the derived one back as a pick, the
   * kit's two terminal seats would fill with loose AMS1s, and the kiosk they
   * were charged for would stop being covered at all.
   *
   * Never sent to HubSpot — `toLineItemProperties` names the properties it
   * emits, and this is not one of them.
   */
  derived?: true;
  /**
   * Set on the line carrying the quote's FIRST KIOSK (2026-10-29, product
   * owner: "Make it charged normally, and then allow the discount to be 100
   * without affecting commission") — at list unless the rep discounts it.
   * `buildQuote` stamps it on ONE line of that product, the one cheapest per
   * unit, so a "1 of 2 at 100%" split marks the discounted unit. Two things
   * read it: the discount cap, which a single marked unit is exempt from, and
   * the flat first-kiosk commission rate.
   *
   * Never sent to HubSpot — `toLineItemProperties` names the properties it
   * emits, and this is not one of them.
   */
  firstKiosk?: true;
  /**
   * Set on the one-unit line carrying the quote's FIRST bought Mega Kiosk
   * (2026-11-24, Elizabeth Phillips: "the mega kiosk is 1500 for the first one
   * and then anything after the 1st one is 2250"). Its `unitPrice` is
   * `FIRST_MEGA_PRICE`, not the catalog's — a price, not a discount, so it is
   * $1,500 on the HubSpot line too. Derived by `buildQuote` and held there:
   * no rep adjustment reaches it.
   *
   * Never sent to HubSpot as a property; `price` carries it.
   */
  firstMega?: true;
  /**
   * Hardware commission inputs, SNAPSHOT from `CatalogProduct` at
   * `toQuoteLine` time — same rule as `unitPrice`/`billingFrequency` above: a
   * saved quote must keep computing the same commission even after the
   * catalog's rates change later, or reopening it would silently recompute
   * someone's pay. See `CatalogProduct` for what each field means and the
   * percent→bps assumption, and commission.ts for the math. Never written to
   * HubSpot — `toLineItemProperties` allow-lists its own properties and does
   * not spread this type.
   */
  costToRep?: number | null;
  repCommissionBps?: number | null;
  rsmCommissionBps?: number | null;
};

/**
 * A delayed billing start. Mirrors the two `hs_billing_start_delay_type` modes
 * AIO actually uses — 286 lines on a custom date, 72 on a day delay (60 days on
 * most of them). The other two modes HubSpot offers are deliberately absent:
 * `hs_billing_start_delay_months` is used on 2 lines portal-wide and
 * `milestone_based` on none, so neither earns a third code path through an
 * irreversible publish.
 */
export type BillingStart =
  /** A fixed calendar date, `yyyy-MM-dd` → `hs_recurring_billing_start_date`. */
  | { mode: "date"; date: string }
  /** N days after checkout → `hs_billing_start_delay_days`. */
  | { mode: "days"; days: number };

/**
 * The rep's per-line commercial edits, keyed by HubSpot product id.
 *
 * Kept OUT of the picks and applied to the built quote instead, because the
 * lines reps most often discount — Onsite Installation and System Onboarding
 * and Training, the two most-discounted line names in the portal — are DERIVED
 * lines that are never picked at all. Keying by product id works because a
 * product appears at most once on a quote: picks are already keyed that way and
 * each derived line is a single unit.
 */
export type LineAdjustment = {
  discountPercent?: number | null;
  /**
   * The same discount expressed in DOLLARS off the line total — see
   * `QuoteLine.discountAmount`. Mutually exclusive with `discountPercent`:
   * the configurator clears one when the other is set, and
   * `applyLineAdjustment` is the backstop. Two live levers for one discount
   * is a line nobody can say the truth about.
   */
  discountAmount?: number | null;
  /**
   * How many UNITS the discount applies to. Absent means the whole line, which
   * is the overwhelming majority.
   *
   * This is how "one of the three POS units is free" is expressed. The
   * alternative — a percentage across the whole line — doesn't land on a round
   * number: one of three $749 units is 33.3333%, and at 33.33% HubSpot bills
   * $1,498.07 rather than $1,498.00, on a document nobody can amend.
   *
   * `buildQuote` turns it into two lines, the discounted quantity and the
   * rest, the same shape a package-covered line is split into. It never
   * reaches HubSpot as a property — there is no such thing there.
   */
  discountQty?: number | null;
  billingStart?: BillingStart | null;
  /**
   * "Remove from Hardware Commissions" (2026-12-03): the line earns no rep/rsm
   * hardware commission. Only for Alex-approved discounts. Never sent to HubSpot.
   */
  excludeFromHardwareCommission?: boolean;
  /**
   * Per-UNIT edits, for a line with more than one unit on it: entry `i` is the
   * discount and billing start of the i-th chargeable unit. Present means the
   * line is in "adjust each unit" mode, and then it REPLACES the line-level
   * `discountPercent` / `discountQty` / `billingStart` entirely — two sources
   * for the same figure is how a quote ends up disagreeing with its own screen.
   *
   * `buildQuote` groups units that came out identical back into one line, so
   * three units with two different billing starts become two lines, never
   * three. A unit past the end of the array is unadjusted, which is what a
   * rep who raises the quantity after setting this would expect of the new one.
   * Like `discountQty` it never reaches HubSpot: the split lines are the
   * representation, and `adjustmentsFromQuoteLines` reads it back off them.
   */
  units?: UnitAdjustment[] | null;
  // `outsideKit` (2026-10-28 to 2026-10-29, gone): "Charge for kiosk" on the
  // QSR Kit's kiosk slot. The first kiosk is an ordinary line of its own now
  // (see `QuoteLine.firstKiosk`).
  // `removed` (2026-10-21, gone): it took the derived WiFi package off a quote.
  // The package is an ordinary pick now, so a rep un-picks it instead. Saved
  // adjustments may still carry `removed: true`; nothing reads it any more.
  // `onlineOrdering` (2026-10-08 to 2026-10-27, gone): it made a marketing
  // quote's Website take orders. Online ordering is its own product on the
  // ordering plans now (ONLINE_ORDERING_PRODUCT).
};

/** The two things a rep can set on one unit of a multi-unit line. */
export type UnitAdjustment = {
  discountPercent?: number | null;
  billingStart?: BillingStart | null;
};

/** hubspotProductId → the rep's edits to that line. */
export type QuoteAdjustments = Record<string, LineAdjustment>;

// Quote arithmetic, kept apart by billing cycle on purpose. `oneTime` and
// `recurring` are different units and must never be added together; the
// `monthlyEquivalent` is the only figure comparable to a statement's monthly
// numbers, and it covers the recurring side only.
export type QuoteTotals = {
  oneTime: number;
  recurring: Array<{ frequency: BillingFrequency; amount: number }>;
  monthlyEquivalent: number;
};

// The QUOTED ordering-point count — order-point-bearing hardware lines plus the
// non-hardware channels declared on the deal (a website is an ordering point
// and will never appear in an inventory system). It no longer prices anything
// (the plan does, since 2026-10-05), but it is still part of what we quoted:
// frozen at publish alongside quoteConfig/quoteLines, never overwritten by a
// later sync. The DEPLOYED count is a separate, post-go-live thing that
// comes from aioinventory — don't conflate the two.
// `hardware` maps catalog product name → points that line contributed.
export type OrderPoints = {
  hardware: Record<string, number>;
  channels: string[];
  total: number;
};

// The rep-entered basis for a quote when there's no statement to read it from
// (the "configs"). When an analysis exists its numbers win; this is also
// what Phase G compares trailing actuals against.
export type QuoteConfig = {
  avgTicket: number;
  monthlyVolume: number;
};

// One subscription HubSpot created from a quote's checkout. PLURAL on the
// application, because a quote produces one subscription per distinct
// `recurringbillingfrequency` — verified against 45 of the 46 paid quotes in
// the live portal, two of which produced two each (weekly + monthly).
// AIO's catalog mixes weekly platform lines with
// monthly add-ons, so a mixed quote routinely yields two.
//
// We never create these. HubSpot does, ~1–9 minutes after the buyer finishes
// checkout — which is DAYS before the quote itself flips to `PAID`.
// That ordering is why this snapshot, not the
// quote's `paymentStatus`, is what the customer's Billing module gates on.
export type HubspotSubscriptionSnapshot = {
  subscriptionId: string;
  /** hs_status: active|past_due|unpaid|canceled|expired|scheduled|paused.
   *  `paused` and `canceled` are COMMON here (35 of 91 live subscriptions) —
   *  real billing-ops states the UI must render, not a default to fall through. */
  status: string | null;
  /** hs_payment_method, e.g. "ACH - 1117". Non-null is the proof that the buyer
   *  actually authorized at checkout; a hand-made billing-tool subscription
   *  reads null here. */
  paymentMethod: string | null;
  /** hs_recurring_billing_frequency — weekly vs monthly, i.e. the thing that
   *  split one quote into two subscriptions. */
  billingFrequency: string | null;
  /** hs_recurring_billing_start_date — what to tell the customer ("first charge
   *  on …"). Can be up to 60 days out. */
  billingStartDate: string | null;
  /** hs_mrr — HubSpot's own weekly × 52/12 figure. Cached so EasyOB never
   *  re-derives it and disagrees with the CRM. */
  mrr: number | null;
  nextPaymentDueDate: string | null;
  /** hs_last_payment_status: succeeded|failed|partially_refunded|refunded|processing. */
  lastPaymentStatus: string | null;
  completedPayments: number | null;   // hs_number_of_completed_payments
  totalCollected: number | null;      // hs_total_collected_amount
};

// HubSpot billing linkage. The quote is BOTH the rep-visible CRM artifact and
// the customer's checkout. We never create the subscription
// or its recurring invoices; HubSpot does that when the customer pays the
// quote. The one-time invoice is EasyOB's own — see HubspotInvoice.
export type HubspotIds = {
  // dealId intentionally absent — the canonical home is the flat hubspotDealId
  // column (schema.ts), which is the one actually populated, read by five call
  // sites, and on the customer-writable whitelist. Adopting a JSONB copy would
  // create a SECOND deal per application until a backfill ran.
  quoteId: string | null;
  /** Which quote template this quote was built on (association typeId 286).
   *  Admin-configurable — the portal carries several ("AIO Quote v3",
   *  "Marketing Only Quote", "Hardware Addition Quote") plus inactive ones. */
  quoteTemplateId: string | null;
  /** Quote-side line items, in quoteLines order. Lets a DRAFT re-save reconcile
   *  instead of duplicating. HubSpot clones its own deal-side copies at publish
   *  — those ids are NOT these and are never tracked here. */
  lineItemIds: string[] | null;
  /** The Contact associated (69) and taken as signer (702). */
  contactId: string | null;
  /** hs_quote_link. Populated at publish, ~3s later. NOT a one-time-use link,
   *  so unlike Adyen/Check links it may be stored and re-served
   *  Re-read on null; never authoritative here. */
  quoteLink: string | null;
  /** ISO timestamp of the successful publish. THE one-way-door marker: null
   *  means the quote is still a DRAFT and still editable from EasyOB. A
   *  published quote cannot be edited, deleted, or voided via the API. */
  publishedAt: string | null;
  /** hs_payment_status: PENDING | PROCESSING | PAID | PAYMENT_NOT_ENABLED.
   *  Calculated and read-only in HubSpot. Worth caching as the "the money
   *  actually moved" signal, but it lags checkout by a median 5.7 days (daily
   *  ACH settlement batch) so it must NOT gate module completion. */
  paymentStatus: string | null;
  paymentDate: string | null;
  /** hs_quote_esign_status: NO_ESIGN_STATUS | PENDING_SIGNATURE | SIGNED.
   *  The SIGNATURE half of the hosted quote, tracked separately from payment
   *  because the merchant can do one without the other — see
   *  hasSignedWithoutPaying below. */
  esignStatus: string | null;
  /** Every subscription this quote produced, via association 304. */
  subscriptions: HubspotSubscriptionSnapshot[] | null;
  /** Worst-of roll-up across `subscriptions`, so one broken subscription on a
   *  mixed-frequency quote cannot be hidden by a healthy sibling.
   *  Computed by rollUpSubscriptionStatus below. */
  subscriptionStatus: string | null;
  /** When the snapshot fields above were last refreshed. Mirrors
   *  checkIds.onboardStatusAt — list views read this cache and never call
   *  HubSpot. */
  syncedAt: string | null;
  /** Last swallowed background-sync failure, persisted so it is VISIBLE. The
   *  deal sync failed silently for the entire life of the feature purely
   *  because a console.error was the only record. Cleared on the next success. */
  lastSyncError: string | null;
  lastSyncErrorAt: string | null;
  /** Set when this quote was built under the split-billing rule (2026-10-22):
   *  `lineItemIds` cover only the quote portion of `splitQuoteLines`, and the
   *  invoiced lines go on the one-time invoice after acceptance. Absent on
   *  every quote built before it — those carry their one-time lines on the
   *  quote itself and must never get an invoice as well. */
  splitBilling?: boolean;
  /** The copies of the one-time (invoiced) lines EasyOB put on the DEAL, so
   *  its Hardware Revenue rollups fill (see lib/billing/dealOneTimeLines.ts).
   *  Absent = not done yet (or done before these were recorded); the nightly
   *  billing cron fills it in, adopting copies already on the deal. */
  dealLineItemIds?: string[];
};

// The starting value for the conditional-claim lock that guards quote creation
// against a concurrent double-click: claiming the row
// means writing a non-null hubspotIds, so it has to be writable as a whole.
export const EMPTY_HUBSPOT_IDS: HubspotIds = {
  quoteId: null,
  quoteTemplateId: null,
  lineItemIds: null,
  contactId: null,
  quoteLink: null,
  publishedAt: null,
  paymentStatus: null,
  paymentDate: null,
  esignStatus: null,
  subscriptions: null,
  subscriptionStatus: null,
  syncedAt: null,
  lastSyncError: null,
  lastSyncErrorAt: null,
};

/**
 * The one-time invoice (2026-10-22, product owner): hardware, install and
 * training, billed on a HubSpot invoice instead of the quote. Built as a DRAFT
 * by lib/billing/oneTimeInvoice.ts right after acceptance; AIO staff open and
 * charge it in HubSpot against the payment method stored at checkout. ONLY
 * written by that file and the billing cron — its own column
 * (`hubspot_invoice`), deliberately left out of `appToRow`, so a full-row
 * `saveApplication` holding a stale copy can never erase the invoice id and
 * let a retry build a second invoice.
 */
export type HubspotInvoice = {
  invoiceId: string | null;
  /** Invoice-side line items, in `splitQuoteLines(...).invoiceLines` order.
   *  Separate HubSpot objects from the quote's: a line item has one parent. */
  lineItemIds: string[] | null;
  /** Net total of the invoiced lines, computed by EasyOB. A draft's own
   *  `hs_balance_due` reads $0.00 (observed on draft 878578016996), so the
   *  customer's "upcoming invoice" is shown from this, not from HubSpot. */
  amount: number | null;
  /** hs_invoice_status: draft | open | paid | voided. */
  status: string | null;
  /** hs_payment_status: unpaid | partially_paid | paid | refunded | partially_refunded. */
  paymentStatus: string | null;
  balanceDue: number | null;
  /** hs_invoice_link — the merchant's view-and-pay page. Live once the
   *  invoice is opened (2026-10-23). Never nulled by a refresh that reads none. */
  invoiceLink: string | null;
  /** When EasyOB set hs_invoice_status: open. */
  openedAt: string | null;
  /** When the invoice was fully built, associated AND opened. Nothing is built again after this. */
  builtAt: string | null;
  /** Doubles as the build lease, like `HubspotIds.syncedAt`. */
  syncedAt: string | null;
  lastSyncError: string | null;
  lastSyncErrorAt: string | null;
};

export const EMPTY_HUBSPOT_INVOICE: HubspotInvoice = {
  invoiceId: null,
  lineItemIds: null,
  amount: null,
  status: null,
  paymentStatus: null,
  balanceDue: null,
  invoiceLink: null,
  openedAt: null,
  builtAt: null,
  syncedAt: null,
  lastSyncError: null,
  lastSyncErrorAt: null,
};

// Worst-of first. A presentation choice, not a HubSpot concept: a mixed-frequency
// quote has two subscriptions and the account is only as healthy as its sickest
// one, so a canceled weekly platform line must not be masked by an active
// monthly add-on.
const SUBSCRIPTION_STATUS_SEVERITY = [
  "canceled",
  "unpaid",
  "past_due",
  "paused",
  "expired",
  "scheduled",
  "active",
] as const;

/**
 * Pure: the single `subscriptionStatus` shown on an application, given every
 * subscription its quote produced. Null for no subscriptions — that is a
 * distinct state from any status (checkout hasn't happened, or the quote was
 * one-time charges only) and must not collapse into one.
 *
 * An unrecognised status sorts WORST, ahead of `canceled`: a value this build
 * doesn't know about is a reason to look, not a reason to reassure.
 */
export function rollUpSubscriptionStatus(subs: HubspotSubscriptionSnapshot[]): string | null {
  let worst: string | null = null;
  let worstRank = Number.POSITIVE_INFINITY;
  for (const sub of subs) {
    const status = (sub.status ?? "").trim();
    if (status === "") continue;
    const known = (SUBSCRIPTION_STATUS_SEVERITY as readonly string[]).indexOf(status);
    const rank = known === -1 ? -1 : known;
    if (rank < worstRank) {
      worstRank = rank;
      worst = status;
    }
  }
  return worst;
}

/** Display names for `BusinessInfo.bizType`. "LLC" is an initialism: title-casing the value rendered it "Llc". */
export const BIZ_TYPE_LABELS: Record<Exclude<BusinessInfo["bizType"], "">, string> = {
  "llc": "LLC",
  "corp": "Corporation",
  "s-corp": "S-Corp",
  "sole-prop": "Sole Prop",
  "partnership": "Partnership",
  "non-profit": "Non-Profit",
};

export const bizTypeLabel = (t: BusinessInfo["bizType"] | string | null | undefined): string =>
  (t && BIZ_TYPE_LABELS[t as keyof typeof BIZ_TYPE_LABELS]) || (t ?? "");

export type BusinessInfo = {
  legalName: string;
  dba: string;
  bizType: "" | "llc" | "corp" | "s-corp" | "sole-prop" | "partnership" | "non-profit";
  address: string;
  city: string;
  state: string;
  zip: string;
  /**
   * The DBA address — where the business actually operates (the location),
   * as opposed to `address`/`city`/`state`/`zip` above, which are the legal
   * (registered) address Adyen/Check/Foodbuy want. Often the same, which is why
   * these are all optional: a blank DBA address means "same as the legal one",
   * and every consumer falls back (see `locationAddress`). Optional also means
   * rows saved before this existed still parse — `business` is a jsonb column,
   * so there is no migration.
   */
  dbaAddress?: string;
  dbaCity?: string;
  dbaState?: string;
  dbaZip?: string;
  phone: string;
  website: string;
  yearsInBusiness: string;
  annualRevenue: string;
  /**
   * The business's federal EIN, collected ONCE — on the merchant's own
   * confirmation step at `/lead/[token]/confirm` (2026-10-15, product owner).
   *
   * This is the one narrow exception to the no-tax-id rule stated throughout
   * this codebase, and the rest of that rule is UNCHANGED: AIO still never
   * collects an SSN, a bank account or a routing number, and Adyen and Check
   * still collect their own EIN on their own hosted pages — we neither send
   * them this one nor read theirs back. It goes to the HubSpot Company record
   * (`updateCompanyEin`), so the sales org has it on file.
   *
   * It also pre-fills the Foodbuy form's "Federal ID #" line, still editable
   * (2026-10-29, product owner: "the EIN should save after you input it the
   * first time"; `foodbuyForm.ts`). An EIN first typed on the Foodbuy form is
   * saved here when none was held (the Foodbuy send route).
   *
   * Optional, so every row written before this existed still parses —
   * `business` is a jsonb column, so there is no migration for it.
   */
  ein?: string;
};

/**
 * The address the business OPERATES from: the DBA address when one was given,
 * otherwise the legal address. Per-consumer fallback is on the street line —
 * a half-filled DBA address (city but no street) is not a location, so it
 * doesn't override anything.
 */
export function locationAddress(
  biz: Pick<BusinessInfo, "address" | "city" | "state" | "zip"> & Partial<Pick<BusinessInfo, "dbaAddress" | "dbaCity" | "dbaState" | "dbaZip">>
): { address: string; city: string; state: string; zip: string } {
  if ((biz.dbaAddress ?? "").trim()) {
    return {
      address: biz.dbaAddress!.trim(),
      city: (biz.dbaCity ?? "").trim(),
      state: (biz.dbaState ?? "").trim(),
      zip: (biz.dbaZip ?? "").trim(),
    };
  }
  return { address: biz.address ?? "", city: biz.city ?? "", state: biz.state ?? "", zip: biz.zip ?? "" };
}

export type OwnerContact = {
  firstName: string;
  lastName: string;
  title: string;
  email: string;
  phone: string;
  /**
   * A second address the quote link also goes to — a partner, a bookkeeper,
   * the owner's other inbox. Optional, and never the signer: billing goes to
   * `email` only. Optional also so rows saved before it existed still parse.
   */
  altEmail?: string;
};

export type ProcessingInfo = {
  monthlyVolume: string;
  avgTicket: string;
  cardPresentPct: string;
  mcc: string;
  businessDescription: string;
  previouslyTerminated: "yes" | "no";
  bankruptcy: "yes" | "no";
  currentProcessor: string;
};

export type AgreementInfo = {
  sigName: string;
  sigDate: string;
  termsAccepted: boolean;
  electronicConsentAccepted: boolean;
  // WHO performed this legal act. "customer" is the only value there is, because
  // the merchant is the only party who may consent on their own behalf — a rep
  // preparing the form has nothing it could write here. OPTIONAL because this is
  // a stored JSON column: rows written before the field existed carry no actor,
  // and an agreement whose origin can't be established is not the customer's.
  // See lib/consent.ts — the rule, and why absence must read as "not consent".
  actor?: "customer";
};

export type ProcessorTier = {
  id: string;
  name: string;
  isDefault: boolean;
  processingBps: number;
  perTxnFee: number;
  schemeBps: number;
  monthlyFee: number;
};

export type Processor = {
  id: string;
  name: string;
  isDefault: boolean;
  tiers: ProcessorTier[];
};

export type AppSettings = {
  processors: Processor[];
  adyenConfig?: {
    environment: "test" | "live";
    companyId: string;
    lemApiKey: string;
    managementApiKey: string;
    balancePlatformApiKey: string;
    corsProxy?: string;
  };
};

// The AIO platform tenant graph this merchant was provisioned into, and the
// bookkeeping the provisioning cron needs to be safely re-runnable.
//
// EasyOB used to create its own Adyen legal entity, which produced accounts
// that were misnamed and unlinked from the AIO platform. Since 2026-09-23 the
// AIO dashboard API is the ONLY way we obtain an Adyen account: it creates the
// tenant ("business"), the location ("restaurant"), and mints a KYC link
// already wired to the right tenant.
//
// Everything here is IRREVERSIBLE on AIO's side. A business alias is globally
// unique and a delete is soft — it never frees the alias — so a duplicate
// create is permanent debris in a database shared with other AIO teams. That
// is why `alias` is deterministic (easyob_{app.id}), why `claimedAt` exists,
// and why the provisioner reconciles by alias before it ever creates.
export type AioTenantIds = {
  // AIO "business" id — ALSO the AIO tenant number, which is what
  // adyenIds.tenantNumber and therefore the prod-{n} settlement attribution in
  // src/lib/adyen/paymentsAccountingParser.ts is built from.
  businessId: number;
  locationId: number | null;     // AIO "restaurant" — the physical site
  companyId: string | null;      // Check company the PLATFORM auto-creates ("com_…")
  workplaceId: string | null;    // Check workplace the platform auto-creates ("wrk_…")
  alias: string;                 // globally unique and permanently burned
  businessName: string;          // what we actually named it (may carry a dedupe suffix)
  environment: string;           // which AIO deployment holds it, e.g. "internal-dev"
  createdAt: string;             // the business landed
  provisionedAt: string | null;  // all three steps landed — the gate the UI reads
  claimedAt: string | null;      // cron lease; stale after 15 minutes
  attempts: number;
  lastAttemptAt: string | null;
  /**
   * The earliest the LOCATION step may be attempted — AIO's tenant schema is
   * provisioned asynchronously after `business/create`, and
   * `restaurant/post/create` 500s with `relation "tenant_N.state" does not
   * exist` until it lands. Observed live 2026-10-14: ~100 seconds.
   *
   * It exists because that 500 is NOT a no-op. The restaurant row IS inserted
   * and then left half-created: it shows in the tenant's restaurant list
   * forever and `GET /api/restaurant/{id}` answers 404 for it permanently
   * (checked on 2080 and 2081 fifteen minutes later). So every premature
   * attempt is one undeletable junk row in AIO's shared database, and the
   * cure is to wait rather than to retry — the product owner's goal is ONE
   * location per tenant.
   */
  locationNotBefore: string | null;
  // Persisted, not merely logged. Provisioning is a cron with no human in the
  // loop, and the repo has already been bitten once by a failure that lived
  // only in a Vercel log (see HubspotIds.lastSyncError).
  lastError: string | null;
  lastErrorAt: string | null;
};

// Check's own read of how far a company got through payroll onboarding.
// "needs_attention" still allows payroll to run; "blocking" does not.
export type CheckOnboardStatus = "completed" | "needs_attention" | "blocking";

// Check (checkhq.com) payroll onboarding state — the payroll-side counterpart
// to adyenIds. We persist the company id and the signer, never the onboard
// link: Check links are one-time use and expire after 24h, so they're minted
// per click (same rule as Adyen's, just a longer fuse).
export type CheckIds = {
  companyId: string;
  environment: "sandbox" | "production";
  startDate: string;                          // first payday on Check (YYYY-MM-DD)
  signer: { name: string; title: string; email: string };
  createdAt: string;
  // Snapshot of Check's onboard status, refreshed when the customer views the
  // application detail page. Cached rather than fetched everywhere so the
  // dashboard/list views don't fan out one Check API call per application.
  onboardStatus: CheckOnboardStatus | null;
  onboardStatusAt: string | null;
};

// The Foodbuy participation agreement as the customer fills it in on the
// Foodbuy step (components/customer/FoodbuyOnboardStep.tsx). lib/foodbuyPdf.ts
// renders it onto a copy of Foodbuy's 5-page form; lib/foodbuyForm.ts
// validates it. Every value is a plain string so the PDF prints exactly what
// was typed.
export type FoodbuyContact = { name: string; title: string; phone: string; fax: string; email: string };
export type FoodbuyLocation = {
  name: string; address: string; city: string; state: string; zip: string;
  distributor: string; // distributor name/location, e.g. "Sysco San Francisco"
  acct: string;        // the customer's account number with that distributor
};
export type FoodbuyDirectAgreement = { manufacturer: string; category: string; start: string; end: string };
export type FoodbuyFormData = {
  business: {
    legalName: string; ein: string; dba: string; bizType: string;
    address: string; suite: string; city: string; state: string; zip: string;
  };
  contacts: [FoodbuyContact, FoodbuyContact]; // the second is optional
  gpo: { participates: boolean | null; name: string };
  locations: FoodbuyLocation[];
  directAgreements: FoodbuyDirectAgreement[];
  sysco: { name: string; phone: string; email: string }; // the customer's Sysco rep (page 5)
  accept: boolean;
  printName: string;
  printTitle: string;
  signature: string;  // drawn signature, a data:image/png;base64 URL
  signedDate: string; // MM/DD/YYYY, the customer's local date
};
// What is kept between visits so a corrected copy doesn't mean retyping every
// location. Never the signature: it is drawn fresh each time, on the document
// the customer is attesting to. Never the EIN either: it lives on
// `business.ein`, which pre-fills it.
export type FoodbuySavedForm = Omit<FoodbuyFormData, "business" | "accept" | "signature" | "signedDate"> & {
  business: Omit<FoodbuyFormData["business"], "ein">;
};

// Foodbuy enrollment: there is no API — it's a paper participation agreement
// (AIO_Foodbuy_Enrollment_Form_V1). The customer fills it in on the Foodbuy
// step, the server renders it as a PDF, and "Send to Foodbuy" emails that PDF
// to the Foodbuy rep. So there's nothing to poll for status; this records
// when the customer first previewed their agreement and when it was sent.
export type FoodbuyIds = {
  // First time the customer opened the Foodbuy page (set once, never
  // overwritten). Feeds the deal's `foodbuy_page_opened` checkbox.
  openedAt?: string;
  // Optional since 2026-12-03: a row can now exist with only `openedAt`.
  generatedAt?: string;
  // The customer's exported PDF, filed on their HubSpot Company (Files API
  // upload + a note carrying it as an attachment). All optional: the upload is
  // best-effort and a row that never got one is normal. `hubspotFileSha256`
  // is what makes a re-export of the SAME content a no-op; a corrected export
  // hashes differently and is filed as a new version.
  hubspotFileId?: string;
  hubspotNoteId?: string;
  hubspotFileSha256?: string;
  hubspotUploadedAt?: string;
  // Set when the customer pressed "Send to Foodbuy" and the email went out
  // (api/customer/applications/[id]/foodbuy/send). The hash makes a second
  // press with the same PDF a no-op; a corrected export sends again.
  sentAt?: string;
  // The date the customer signed the agreement. Equal to sentAt today (the
  // signing date printed on the form is the day it is sent); kept separate so
  // the deal property can diverge later.
  signedAt?: string;
  sentSha256?: string;
  // The answers from the last send, minus the EIN (kept on business.ein) and
  // signature (see FoodbuySavedForm). Pre-fills the form on the next visit.
  form?: FoodbuySavedForm;
};

// The HubSpot deal an application is currently backed by, captured at the
// moment a rep attaches it — either by ADOPTING a deal that already existed
// in the rep's own pipeline, or by EasyOB CREATING a brand-new one. Mirrors
// TenantLink's self-describing-snapshot shape below: it lets the app answer
// "how did we get this deal" without a live HubSpot call.
//
// `origin` is what `buildDealProperties` (adapters/hubspot.ts) gates on to
// decide whether `dealname`/`amount` may be written back:
//   - "created" — EasyOB minted this deal itself, so it owns those fields.
//   - "adopted" — the deal existed first; a rep has had it in the pipeline
//     for weeks, with their own forecast in `amount` and a name a HubSpot
//     portal workflow renames on its own schedule. EasyOB must never write
//     either back onto an adopted deal.
//
// `dealName` is what the deal was called AT LINK TIME — for display only,
// NEVER written back (see the "adopted" case above for why).
//
// A NULL `dealLink` is every row written before deal adoption existed. It is
// read as "adopted" — the conservative default, since we genuinely don't
// know whether EasyOB created this deal, and writing nothing is the only
// safe assumption when we don't know what we own.
export type DealLink = {
  origin: "adopted" | "created";
  dealName: string;
  pipelineStageAtLink: string | null;
  linkedAt: string;
  linkedByUserId: string;
};

// The onboarding (OB) call, booked from EasyOB (2026-12-15). The Outlook event
// lives on the AIO buddy's calendar (Graph, app permission); HubSpot gets a
// logged meeting on the deal. See docs/claude/ob-call.md.
export type ObCallPerson = { email: string; name: string | null };
export type ObCall = {
  status: "booked" | "cancelled";
  startIso: string; // UTC
  endIso: string;
  buddy: ObCallPerson & { ownerId: string };
  attendees: string[]; // everyone invited besides the buddy (the organizer)
  graph: { eventId: string; iCalUId: string | null; joinUrl: string | null };
  // The logged HubSpot meeting. Null when that step failed; `hubspotError` says why.
  hubspot: { meetingId: string; dealId: string } | null;
  hubspotError?: string | null;
  bookedBy: { kind: "staff" | "customer"; userId: string };
  bookedAt: string;
  updatedAt: string;
};

// "Stage 1: Sales handoff" pre-onboarding survey (2026-12-03, product owner).
// Filled by the salesperson, posted as one pinned note on the HubSpot deal.
// Partial saves are allowed; completeness is computed (lib/handoffSurvey.ts),
// never stored, and gates nothing. See docs/claude/handoff-survey.md.

/** A photo uploaded to HubSpot Files (PRIVATE), attached to the note by id. */
export type HandoffPhoto = { fileId: string; name: string };

export type HandoffInstallArea = {
  /** Client-generated, stable across saves. */
  id: string;
  name: string;
  /** Are the hardwires already run to this area? null = not answered yet. */
  hardwiresRun: "yes" | "no" | null;
  /** When hardwiresRun is "no": who will run them, and by when (YYYY-MM-DD). */
  wiringBy: string;
  wiringByDate: string;
  photos: HandoffPhoto[];
  /** Video (and any photo) links: a shared Drive/Photos/Dropbox URL. Videos are never uploaded. */
  mediaLinks: string[];
};

export type HandoffPerson = {
  id: string;
  name: string;
  role: string;
  phone: string;
  email: string;
  /** A contact person for onboarding. */
  isContact: boolean;
  needsTraining: boolean;
};

export type HandoffSurvey = {
  install: { description: string; areas: HandoffInstallArea[] };
  why: { reasons: string; excitedAbout: string; focusFirst: string };
  people: HandoffPerson[];
  dates: {
    idealInstallDate: string;
    goLiveDate: string;
    /** Go-live timeline per product sold, keyed by HubSpot product id. */
    productTimelines: Record<string, string>;
  };
  /** One acknowledgement per expectation the salesperson set on the call. */
  expectations: { processExplained: boolean; trainingExplained: boolean; onSiteExplained: boolean };
  // ── Server-owned: never taken from the browser on save. ──
  /** Every photo the upload action stored; a saved photo must be one of these. */
  uploads: HandoffPhoto[];
  updatedAt: string | null;
  updatedByUserId: string | null;
  /** The HubSpot note, once posted. A re-post updates this note rather than creating another. */
  hubspot: { noteId: string; dealId: string; postedAt: string; postedByUserId: string } | null;
};

export type MerchantApplication = {
  id: string;
  ownerUserId: string; // the rep who owns this deal — distinct from ownerContact (merchant's contact)
  customerUserId: string | null; // set once the customer completes magic-link signup
  createdAt: string;
  updatedAt: string;
  stage: DealStage;
  hubspotDealId: string | null;
  // See DealLink above. Null (every pre-adoption row) reads as "adopted".
  dealLink: DealLink | null;
  tenantLink: TenantLink | null; // Phase 3 — HubSpot Company (AIO tenant) this ezacc is linked to
  adyenIds: {
    legalEntityId: string | null;
    accountHolderId: string | null;
    balanceAccountId: string | null;
    merchantAccountId: string | null; // the shared POS merchant account the store lives under (e.g. AIOAppIncPOS)
    storeId: string | null;           // Adyen store id (ST…) — created only once the tenant number is known
    businessLineId: string | null;    // this restaurant's business line; links the store to the legal entity
    tenantNumber: string | null;      // AIO tenant number (from the AIO dashboard); drives the AH reference and store ref prod-{n}
    environment: "test" | "live";
  } | null;
  adyenOnboardingUrl: string | null;
  // The AIO platform tenant this merchant was provisioned into. Null until
  // billing is paid and the provisioning cron runs. See AioTenantIds.
  aioTenant: AioTenantIds | null;
  checkIds: CheckIds | null; // Check payroll onboarding — null until the customer opts in
  foodbuyIds: FoodbuyIds | null; // Foodbuy enrollment — null until the customer opts in
  hubspotIds: HubspotIds | null; // HubSpot deal/quote/subscription — null until a quote is built
  // The one-time invoice — null until one is built after acceptance. Optional
  // because only rowToApp populates it; see HubspotInvoice.
  hubspotInvoice?: HubspotInvoice | null;
  // The sales handoff survey (migration 0034). Optional for the same reason:
  // only rowToApp populates it, and only actions/handoffSurvey.ts writes it.
  handoffSurvey?: HandoffSurvey | null;
  // The onboarding call (migration 0036). Optional for the same reason: only
  // rowToApp populates it, and only actions/obCall.ts writes it.
  obCall?: ObCall | null;
  // Draft quotes + admin override approval. quoteStatus null = live.
  quoteStatus?: QuoteStatus | null;
  quoteApproval?: QuoteApproval | null;
  // The deal choice a draft quote deferred until it goes live.
  pendingDealChoice?: DealChoice | null;
  // Which plan this quote is on. Frozen with the rest of the quote, because
  // it's what the lines were derived UNDER: re-reading a marketing-only quote
  // as an All-in-One one would imply a platform fee that was never quoted.
  // `StoredQuoteType`, not `QuoteType` — rows written before 2026-10-05 carry a
  // retired value, and null on rows written before quote types existed at all.
  // Read it through `quoteTypeOf`, never directly.
  quoteType: StoredQuoteType | null;
  quoteConfig: QuoteConfig | null; // rep-entered ticket/volume basis when there's no statement
  quoteLines: QuoteLine[] | null;  // hardware/platform/service lines; priced at quote time
  orderPoints: OrderPoints | null; // the quoted order-point count — reported, no longer priced on
  // When the customer explicitly accepted the quote on the customer quote view.
  // Distinct from stage: stage keeps moving through onboarding, this doesn't —
  // it's the moment the quote was agreed, and it belongs with the frozen
  // quoteConfig/quoteLines rather than with the live deal state.
  quoteAcceptedAt: string | null;
  /** Last staff (rep/admin) edit of the quote or details; not bumped by webhooks, provisioning, link sends or customer actions. */
  lastEditedAt: string | null;
  /**
   * When the MERCHANT confirmed their own details and so authorised the
   * HubSpot quote to be built (2026-10-15, product owner). A moment, not a
   * stage — same reasoning as `quoteAcceptedAt` above, and it belongs beside
   * it rather than with the live deal state.
   *
   * THIS IS THE LOCK. Until it is set, nothing has been published, and the rep
   * may keep editing the quote; once it is set, the quote has been published
   * to HubSpot and the one-way door has shut. It is therefore the EARLIEST of
   * the three freeze markers (this → `hubspotIds.publishedAt` →
   * `quoteAcceptedAt`) and the one `saveQuoteConfigurationAction` and
   * `EditQuotePanel` check first.
   *
   * It is also the precondition on both public merchant doors
   * (`/api/lead/[token]/checkout` and `.../accept`): a merchant who has not
   * confirmed has not told us the details that end up on a document nobody
   * can amend, and — for a rate-only quote, which builds no document at all —
   * the details AIO's tenant create refuses to run without.
   */
  detailsConfirmedAt: string | null;
  // The rep's own note on this quote, mirrored onto the HubSpot deal as a
  // note owned by QUOTE_NOTE_WATCHER. Optional in general, and REQUIRED when a
  // first charge doesn't sit on the plan's own default — see
  // `quoteNoteBlockers`. Frozen with the rest of the quote at acceptance,
  // like everything else `saveQuoteConfigurationAction` writes.
  quoteNote: string | null;
  // The rates this quote is priced on. Null on rows written before 2026-10-06
  // and read through `ratesFor()`, which falls back to DEFAULT_QUOTE_RATES.
  quoteRates: QuoteRates | null;
  // SUPERSEDED by quoteRates as the pricing input (2026-10-06). Still on every
  // row written before then, and still the column the margin work will come
  // back to — so it is kept and read, not dropped. Nothing writes it now and
  // nothing prices off it.
  targetMargin: number | null;
  pricingModel: PricingModel | null; // rep's pre-selected model for the prospect
  // Generalized token slot — serves both the pre-analysis self-serve upload
  // link (purpose "lead_upload") and the post-proposal Adyen KYC handoff
  // link (purpose "kyc_handoff"); these are different moments in the deal
  // lifecycle and can't share one unqualified token.
  customerLinkToken: string | null;
  customerLinkPurpose: "lead_upload" | "kyc_handoff" | null;
  customerLinkSentAt: string | null;
  customerLinkExpiresAt: string | null;
  analysis: StatementAnalysis | null;
  proposal: ProposalOutput | null;
  business: BusinessInfo | null;
  ownerContact: OwnerContact | null;
  /**
   * Who AIO bills and sends subscription paperwork to, if different from the
   * owner contact above (2026-10-13, "add billing contact"). Same shape and
   * same no-PII rule as OwnerContact — no SSN and no bank details, Adyen and
   * Check collect those on their own hosted pages. (The merchant's EIN IS held,
   * on `BusinessInfo` — it belongs to the business, not to a contact person.) Optional (`?:`, not just `| null`) so
   * this stays additive: every pre-existing literal `MerchantApplication` in
   * the codebase (tests, other action files) is still valid without being
   * touched, which a required field would have forced across every one of
   * them for a feature none of them exercise.
   *
   * Deliberately NOT read anywhere near billing/publishBillingQuote.ts: the
   * quote's signer is `ownerContact.email` only (CLAUDE.md is explicit that
   * `acceptedByEmail` was removed on purpose), and this field must never
   * become a second candidate for that. It exists purely so a rep can tell
   * AIO's own CRM who to loop in on invoices/paperwork — see
   * `syncBillingContact` in actions/prospects.ts for the HubSpot side.
   */
  billingContact?: OwnerContact | null;
  processing: ProcessingInfo | null;
  agreement: AgreementInfo | null;
};

// Phase 3 — the "tenant ↔ ezacc equivalency". Links this easyob account
// (ezacc) to the HubSpot Company that represents the AIO tenant. HubSpot is
// the system of record for the AIO-dashboard-created Adyen objects (AIOad),
// so we snapshot the tenant's identifiers here at link time: it makes the
// link self-describing in the dashboard without a live HubSpot call on every
// render, and pre-captures exactly the AIOad identifiers the LATER
// "replace AIOad with ezad" work will need. Recording only — no Adyen call.
export type TenantLink = {
  hubspotCompanyId: string;
  companyName: string;
  tenantRef: string | null;             // HubSpot "tenant_id" value, e.g. "prod-1024" (store ref format)
  adyenAccountHolderId: string | null;  // AIOad account holder, e.g. "AH32..."
  linkedAt: string;
  linkedByUserId: string;
};

export type CustomerSubmission = {
  id: number;
  submittedAt: string;
  contactInfo: { dba: string; name: string; email: string; phone: string };
  analysis: StatementAnalysis;
  quote: {
    type: "quote" | "referral";
    flatRate?: number;
    monthlyCost?: number;
    annualCost?: number;
    savings?: { monthly: number; annual: number; pct: number };
  };
};

// The only shape a customer is ever allowed to see (enforced server-side at
// the API response boundary) — no cost breakdown, no margin, no raw analysis.
// The bar for adding a field here: would we print it on the quote we hand the
// merchant? Their own volume/ticket and the rate we're quoting pass; AIO's
// cost, margin, floor, or interchange assumptions do not.
// Phase C: quote lines and the order-point count are customer-safe — they are
// literally what's printed on the paper quote. Costs, margins and floors are
// not, and never join this shape.
// The priced-lines half, present on every basis.
type CustomerSafeLines = {
  // Hardware / platform / service lines as quoted, price and cycle snapshotted.
  // Empty (not null) when nothing was configured, so the view has one shape.
  lines: QuoteLine[];
  // Totals for those lines. Null when there are none. Never one number: the
  // one-time and recurring halves are different units.
  lineTotals: QuoteTotals | null;
  // Stated on the quote as the basis for the platform-fee line.
  orderPoints: OrderPoints | null;
  // The Payment Details card. On EVERY basis, because the rates are what the
  // merchant signs up to whether or not a rate basis exists — a quote with no
  // average ticket has no effective rate to compute, but its card rates are
  // just as real. Null only when AIO processes nothing for this merchant.
  payment: CustomerSafePayment | null;
  // Whether this quote's one-time lines are billed on the separate invoice
  // (2026-10-22). False ONLY for a quote already published without split
  // billing: its one-time lines are on the HubSpot quote and are paid at
  // checkout, so showing them as "invoiced separately" would be untrue.
  oneTimeInvoiced: boolean;
  // The one-time invoice once EasyOB has opened it (2026-10-23): its HubSpot
  // view-and-pay link, and whether it is paid. Null until then. Nothing else
  // from `hubspotInvoice` — sync errors, ids — ever reaches the merchant.
  invoice: { link: string | null; paid: boolean } | null;
};

// The rates the rep quoted — the same figures written onto the HubSpot
// disclosure line — and the volume they were quoted on.
export type CustomerSafePayment = {
  // Null for a merchant who has nothing on site and so never takes a card in
  // person (processesCardNotPresentOnly).
  cardPresentRate: number | null;
  cardNotPresentRate: number;
  perTransactionFee: number;
  // The merchant's monthly card volume as the rep entered it. Null when nobody
  // has. Read off the processing record when there is no rate basis, which is
  // the usual case for a volume entered without an average ticket.
  monthlyVolume: number | null;
};

// The processing-rate half. A discriminated union rather than nullable fields
// because a marketing-only quote has no rate at ALL — no volume, no effective
// rate, no projected cost — and zeros there would render as a real 0.00% quote.
// The `basis` tag is what the view branches on.
type CustomerSafeRate = {
  // "statement" — read off the merchant's own statement (theirs or the rep's upload).
  // "config"    — derived from the rep-entered quoteConfig, no statement in hand.
  basis: "statement" | "config";
  monthlyVolume: number;
  averageTicket: number;
  effectiveRate: number;          // AIO's quoted all-in effective rate on that volume
  projectedMonthlyCost: number;
  projectedAnnualCost: number;
  // Savings need a CURRENT cost to compare against, and only a statement
  // supplies one. These are null on the config path on purpose — we quote a
  // rate there rather than invent what the merchant pays today.
  currentMonthlyCost: number | null;
  currentEffectiveRate: number | null;
  monthlySavings: number | null;
  annualSavings: number | null;
  savingsPct: number | null;
};

export type CustomerSafeQuote =
  | (CustomerSafeRate & CustomerSafeLines)
  // "products" — priced lines with no processing rate behind them. A
  // marketing-only quote (QuoteType "marketing_only"): AIO isn't processing for
  // this merchant, so there is nothing to quote a rate on.
  | ({ basis: "products" } & CustomerSafeLines);
