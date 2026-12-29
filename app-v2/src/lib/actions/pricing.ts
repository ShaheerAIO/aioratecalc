"use server";

import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { marginPolicy, quoteLimitPolicy, commissionPolicy } from "@/lib/db/schema";
import { getEffectiveRole } from "@/lib/auth/getEffectiveRole";
import { loadMarginReqs } from "@/lib/marginReqsLoader";
import {
  analysisFromQuoteConfig, derivePricingForRole,
  type PaddingConfig, type RoleScopedPricing, type FeeOverrides,
} from "@/lib/pricing";
import {
  DEFAULT_MAX_APPROVED_DELAY_DAYS, DEFAULT_MAX_DISCOUNT_PERCENT, DEFAULT_SHOW_TABLETS,
  DEFAULT_DISCOUNT_CAPS, DEFAULT_UNIT_CAPS, MAX_BILLING_DELAY_DAYS, QUOTE_TYPES, isNeverIncludedProduct,
  type HiddenProducts, type QuoteLimits,
} from "@/lib/quoting";
import { DEFAULT_HARDWARE_COMMISSION_POLICY, type HardwareCommissionPolicy } from "@/lib/commission";
import type { StatementAnalysis, ProcessorTier, QuoteConfig, QuoteRates, QuoteType } from "@/types/merchant";

const DEFAULT_PADDING: PaddingConfig = { paddingAdyenCostHide: true };

/** The caller's role and nothing else, so a client can pick role-appropriate copy. */
export async function getMyRoleAction(): Promise<"rep" | "admin"> {
  const effective = await getEffectiveRole();
  if (!effective) throw new Error("Not authenticated");
  return effective.role === "admin" ? "admin" : "rep";
}

export async function getActivePaddingPolicy(): Promise<PaddingConfig> {
  const [row] = await db.select().from(marginPolicy).where(eq(marginPolicy.isActive, true)).limit(1);
  if (!row) return DEFAULT_PADDING;
  return { paddingAdyenCostHide: row.paddingAdyenCostHide };
}

// ── The quote discount cap ──────────────────────────────────────────────────
// Deliberately NOT folded into PaddingConfig: that type is consumed by
// derivePricingForRole on the pricing hot path and is about what a rep may
// SEE. This is about what a rep may GIVE AWAY, it is read at quote-build and
// publish time, and it is not a secret from anyone. Same row, separate
// accessor.

/**
 * The FALLBACK discount cap for a line whose product has no cap of its own
 * (`quote_limit_policy.discount_caps`, edited per product at
 * /admin/settings/quote-limits). It has no editor since 2026-10-21; the stored
 * value on `margin_policy` is unchanged (default 50).
 *
 * Falls back to the module default when no policy row exists, for the same reason the quote-template
 * policy does: an unseeded settings table must never be able to block a quote.
 * It fails CLOSED — the fallback is the conservative cap, not 100.
 */
export async function getMaxDiscountPercent(): Promise<number> {
  const [row] = await db.select().from(marginPolicy).where(eq(marginPolicy.isActive, true)).limit(1);
  return row?.maxDiscountPercent ?? DEFAULT_MAX_DISCOUNT_PERCENT;
}

/**
 * Set the fallback discount cap (2026-12-21: editable again, at the top of
 * /admin/settings/quote-limits). Admin only. Writes the active margin_policy
 * row; with no row there is nothing to write to, and the default stands.
 */
export async function updateMaxDiscountPercentAction(percent: number): Promise<void> {
  const effective = await getEffectiveRole();
  if (!effective || effective.role !== "admin") throw new Error("Admin only");
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw new Error("The default discount limit has to be a whole percentage between 0 and 100.");
  }
  const updated = await db.update(marginPolicy)
    .set({ maxDiscountPercent: percent, updatedByUserId: effective.userId, updatedAt: new Date() })
    .where(eq(marginPolicy.isActive, true))
    .returning({ id: marginPolicy.id });
  if (!updated.length) throw new Error("There is no active margin policy to save the default discount limit on.");
}

export async function getPricingPreviewAction(input: {
  /**
   * The statement, when there is one. `quoteConfig` is the alternative for a
   * rep who has typed a volume and a ticket instead — the conversion happens
   * HERE rather than in the caller, because `analysisFromQuoteConfig` lives in
   * pricing.ts next to the true MARGIN_REQS table, and a client component that
   * imported it would ship AIO's real floors to the browser.
   */
  analysis?: StatementAnalysis | null;
  quoteConfig?: QuoteConfig | null;
  // The rates the rep has typed. Omitted means "the standard rate" —
  // DEFAULT_QUOTE_RATES — not "work one out from a margin", which is what the
  // omitted targetMargin this replaced used to mean.
  quoteRates?: QuoteRates | null;
  pricingModel: string;
  feeOverrides: FeeOverrides;
  activeTier: ProcessorTier | null;
  /**
   * Annualised recurring (platform fee / subscription hardware) revenue
   * already known for this quote, so the projected commission can include it.
   * See `recurringArr` on `derivePricingForRole` (pricing.ts) — PricingStep
   * has no products configured yet and omits this; EditQuotePanel passes the
   * configurator's live totals.
   */
  recurringArr?: number | null;
  /**
   * The share of volume taken card-present, when the CALLER knows the
   * standing 95% assumption is wrong — 0 for a merchant who takes orders
   * online and has nothing on site (`processesCardNotPresentOnly`). Only
   * reaches the `quoteConfig` path; a statement carries its own measured
   * split. See `analysisFromQuoteConfig`'s own parameter for why it exists.
   */
  cardPresentPct?: number | null;
}): Promise<RoleScopedPricing> {
  const effective = await getEffectiveRole();
  if (!effective) throw new Error("Not authenticated");
  const analysis = input.analysis
    ?? (input.quoteConfig ? analysisFromQuoteConfig(input.quoteConfig, input.cardPresentPct) : null);
  if (!analysis) throw new Error("A statement or a volume and ticket is needed to price a quote.");
  const padding = await getActivePaddingPolicy();
  // The saved margin table (or MARGIN_REQS when none) — loaded here, server-side,
  // so a rep's response is still only ever the role-scoped view of it.
  const marginReqs = await loadMarginReqs();
  return derivePricingForRole(
    analysis, input.quoteRates, input.pricingModel, input.feeOverrides,
    effective.role, input.activeTier, padding, input.recurringArr ?? null,
    marginReqs
  );
}

// ── Hardware commission rate (SUPERSEDED, no UI — kept per the 2026-10-12
//    "three admin pages deleted, none of their policies were" precedent) ────
//
// SUPERSEDED 2026-10-13 by PER-PRODUCT hardware commission rates read from the
// HubSpot product library (`cost_to_rep`/`rep_commission`/`rsm_commission`,
// see CatalogProduct in types/merchant.ts and lib/commission.ts's
// `quoteHardwareCommission`). A single admin-typed global bps rate applied to
// a margin nobody could compute was always a placeholder for that design, not
// a feature to keep running alongside it — `commissionReport.ts` no longer
// calls either function below.
//
// Kept, not deleted: `commission_policy` (migration 0022) is already applied
// in production and dropping the table is a separate, deliberate decision
// nobody has made. These two actions have no caller and no UI — CommissionsPanel's
// rate input/save button were removed with this change — but are left in
// place in case the global rate ever needs re-reading or re-writing by hand.

export async function getHardwareCommissionPolicy(): Promise<HardwareCommissionPolicy> {
  const [row] = await db.select().from(commissionPolicy).where(eq(commissionPolicy.isActive, true)).limit(1);
  if (!row) return DEFAULT_HARDWARE_COMMISSION_POLICY;
  return { hardwareCommissionBps: row.hardwareCommissionBps };
}

export async function updateHardwareCommissionPolicyAction(hardwareCommissionBps: number | null): Promise<void> {
  const effective = await getEffectiveRole();
  if (!effective || effective.role !== "admin") throw new Error("Admin only");
  if (
    hardwareCommissionBps !== null &&
    (!Number.isInteger(hardwareCommissionBps) || hardwareCommissionBps < 0 || hardwareCommissionBps > 10000)
  ) {
    throw new Error(
      "The hardware commission rate has to be a whole number of basis points between 0 and 10000 " +
      "(0%–100%), or cleared to leave it unset."
    );
  }

  const [existing] = await db.select({ id: commissionPolicy.id }).from(commissionPolicy).where(eq(commissionPolicy.isActive, true)).limit(1);
  const values = { hardwareCommissionBps, updatedByUserId: effective.userId, updatedAt: new Date() };
  if (existing) {
    await db.update(commissionPolicy).set(values).where(eq(commissionPolicy.id, existing.id));
  } else {
    await db.insert(commissionPolicy).values(values);
  }
}

// ── Quantity caps and the billing-delay ceiling ─────────────────────────────
// Their own table (`quote_limit_policy`) rather than more columns on
// margin_policy: that row is about AIO's margin — what a rep may see of it and
// give away of it. A quantity ceiling catches a typo in a quantity box, and a
// delay ceiling is a question about commitment. Neither is a margin secret;
// both are shown to the rep in the blocker that refuses the quote.

/**
 * The active limits, or the module defaults when nothing has been saved yet.
 *
 * Fails to the DEFAULTS, not to "no limit": an unseeded settings table must
 * never be able to block a quote, and must not silently uncap one either. Same
 * posture as `getMaxDiscountPercent` and the quote-template policy.
 */
export async function getQuoteLimits(): Promise<QuoteLimits> {
  const fallback = {
    unitCaps: DEFAULT_UNIT_CAPS,
    discountCaps: DEFAULT_DISCOUNT_CAPS,
    maxBillingDelayDays: DEFAULT_MAX_APPROVED_DELAY_DAYS,
    showTablets: DEFAULT_SHOW_TABLETS,
  };
  // The READ is wrapped, not just the empty case. `saveQuoteConfigurationAction`
  // awaits this alongside the discount cap with no catch of its own, so a
  // database that has not run migration 0019 yet — a preview branch, a local
  // DB, the window between deploy and migrate — would otherwise take the whole
  // save down rather than falling back to the limits in code.
  let row;
  try {
    [row] = await db.select().from(quoteLimitPolicy).where(eq(quoteLimitPolicy.isActive, true)).limit(1);
  } catch (err) {
    console.error("[quote-limits] could not read quote_limit_policy; using the defaults in code", err);
    return fallback;
  }
  if (!row) return fallback;
  // An empty map is a real answer ("an admin removed every cap"), so it is
  // kept rather than falling through to the defaults — but a row written
  // before this column existed, or one whose jsonb came back as something
  // other than an object, is not an answer at all.
  const caps = row.unitCaps;
  // Same posture for discount_caps: a saved map is used as-is (a product
  // absent from it gets the global margin_policy cap, see discountCapFor), and
  // a value that isn't a map falls back to DEFAULT_DISCOUNT_CAPS, like the
  // missing row above.
  const discountCaps = row.discountCaps;
  return {
    unitCaps: caps && typeof caps === "object" && !Array.isArray(caps) ? caps : DEFAULT_UNIT_CAPS,
    discountCaps: discountCaps && typeof discountCaps === "object" && !Array.isArray(discountCaps) ? discountCaps : DEFAULT_DISCOUNT_CAPS,
    maxBillingDelayDays: row.maxBillingDelayDays || DEFAULT_MAX_APPROVED_DELAY_DAYS,
    // A row written before migration 0020 reads undefined, which is the same
    // answer as "an admin left them hidden" — the default either way.
    showTablets: row.showTablets ?? DEFAULT_SHOW_TABLETS,
    // Null until an admin saves the page (migration 0039): the code defaults apply.
    hiddenProducts: isStringListMap(row.hiddenProducts) ? (row.hiddenProducts as HiddenProducts) : null,
    nonDiscountable: isStringList(row.nonDiscountable) ? row.nonDiscountable : null,
    // Null until an admin saves it (migration 0042): DEFAULT_INCLUDED_PRODUCTS applies.
    // A row read before 0042 ran comes back undefined, the same answer.
    includedProducts: isStringListMap(row.includedProducts) ? (row.includedProducts as Record<string, QuoteType[]>) : null,
  };
}

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");
const isStringListMap = (v: unknown): v is Record<string, string[]> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every(isStringList);

export async function updateQuoteLimitsAction(input: QuoteLimits): Promise<void> {
  const effective = await getEffectiveRole();
  if (!effective || effective.role !== "admin") throw new Error("Admin only");

  if (
    !Number.isInteger(input.maxBillingDelayDays) ||
    input.maxBillingDelayDays < 1 ||
    input.maxBillingDelayDays > MAX_BILLING_DELAY_DAYS
  ) {
    throw new Error(
      `The billing-delay limit has to be a whole number of days between 1 and ${MAX_BILLING_DELAY_DAYS} — ` +
      `HubSpot will not accept a start further out than that.`
    );
  }
  // A cap of 0 or a fraction would refuse every quote carrying the product,
  // with a blocker reading "a merchant can only have 0". Removing the entry is
  // how you uncap something.
  const unitCaps: Record<string, number> = {};
  for (const [productId, cap] of Object.entries(input.unitCaps ?? {})) {
    if (!Number.isInteger(cap) || cap < 1) {
      throw new Error(`The cap on product ${productId} has to be a whole number of 1 or more, or removed entirely.`);
    }
    unitCaps[productId] = cap;
  }

  // Same validation shape as unitCaps, but 0–100: this is a PERCENTAGE, and
  // unlike a quantity, 0 is a real answer ("this product can never be
  // discounted") rather than a value nobody would choose. Removing the entry
  // is how you fall back to the global `maxDiscountPercent` for this product.
  const discountCaps: Record<string, number> = {};
  for (const [productId, cap] of Object.entries(input.discountCaps ?? {})) {
    if (!Number.isInteger(cap) || cap < 0 || cap > 100) {
      throw new Error(`The discount cap on product ${productId} has to be a whole percentage between 0 and 100, or removed entirely.`);
    }
    discountCaps[productId] = cap;
  }

  // Visibility: only real plans, and a product hidden on none is dropped.
  const plans = new Set<string>(QUOTE_TYPES.map(t => t.id));
  let hiddenProducts: HiddenProducts | null = null;
  if (input.hiddenProducts != null) {
    if (!isStringListMap(input.hiddenProducts)) throw new Error("The product visibility didn't come through as a list of plans per product.");
    hiddenProducts = {};
    for (const [productId, list] of Object.entries(input.hiddenProducts)) {
      const valid = [...new Set(list)].filter(p => plans.has(p)) as QuoteType[];
      if (valid.length) hiddenProducts[productId] = valid;
    }
  }
  let nonDiscountable: string[] | null = null;
  if (input.nonDiscountable != null) {
    if (!isStringList(input.nonDiscountable)) throw new Error("The can't-be-discounted list didn't come through as a list of products.");
    nonDiscountable = [...new Set(input.nonDiscountable)];
  }
  // Plan inclusions (2026-12-29): only real plans, a product included on none
  // is dropped, and a derived line (plan fee, install/training, license,
  // pre-auth, rate disclosure) or payroll is REFUSED rather than dropped — a
  // silent drop would show the admin a saved tick that does nothing.
  let includedProducts: Record<string, QuoteType[]> | null = null;
  if (input.includedProducts != null) {
    if (!isStringListMap(input.includedProducts)) throw new Error("The included-free products didn't come through as a list of plans per product.");
    includedProducts = {};
    for (const [productId, list] of Object.entries(input.includedProducts)) {
      const valid = [...new Set(list)].filter(p => plans.has(p)) as QuoteType[];
      if (!valid.length) continue;
      if (isNeverIncludedProduct(productId)) {
        throw new Error(
          `Product ${productId} can't be included free on a plan: it's a plan fee, a mandatory service, ` +
          `the screen license, the checkout pre-auth, the rate disclosure or payroll, which EasyOB prices itself.`
        );
      }
      includedProducts[productId] = valid;
    }
  }

  const [existing] = await db.select({ id: quoteLimitPolicy.id }).from(quoteLimitPolicy).where(eq(quoteLimitPolicy.isActive, true)).limit(1);
  const values = {
    unitCaps,
    discountCaps,
    maxBillingDelayDays: input.maxBillingDelayDays,
    showTablets: input.showTablets === true,
    hiddenProducts,
    nonDiscountable,
    includedProducts,
    updatedByUserId: effective.userId,
    updatedAt: new Date(),
  };
  if (existing) {
    await db.update(quoteLimitPolicy).set(values).where(eq(quoteLimitPolicy.id, existing.id));
  } else {
    await db.insert(quoteLimitPolicy).values(values);
  }
}
