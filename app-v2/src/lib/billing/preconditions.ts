// Phase E — the precondition set that guards the one-way door.
//
// Publishing a HubSpot quote is irreversible: a published quote cannot be
// edited (400 LOCKED), deleted (400 PUBLISHED_QUOTE_CANNOT_BE_DELETED) or
// voided through the API at all — voiding is HubSpot-UI-only. And the merchant
// authorizes an ACH mandate against it at checkout.
//
// The original billing spec put a rep confirmation modal in front of that door: a
// rendered document, plain-language irreversibility copy, and a typed-DBA gate.
// That modal is CANCELLED — the build/publish now happens server-side inside the
// customer's acceptance, with no human in the loop at all. This function is
// therefore the ONLY compensating control left, which is why it refuses on
// things a rep would otherwise have been asked to eyeball (an unreviewed tablet
// count, most of all) rather than warning and continuing.
//
// Pure: no DB, no HubSpot, no clock. Everything it needs that lives outside the
// application row — the catalog, the sender, the signer, the template — is
// resolved by the caller and passed in, so every branch is unit-testable.

import { toLineItemProperties } from "@/lib/adapters/hubspot";
import {
  adjustmentBlockers, checkoutAmountBlockers, DEFAULT_DISCOUNT_CAPS, commissionExclusionOverrides, deriveOrderPoints, maxQtyFor,
  quoteTotals, resolvePlatformLine, quoteTypeOf, splitQuoteLines,
} from "@/lib/quoting";
import { overrideFingerprint } from "@/lib/quoteOverrides";
import type {
  CatalogProduct, MerchantApplication, QuoteLine, QuoteOverride, QuoteOverrideKind, QuoteStatus, QuoteTotals,
} from "@/types/merchant";

/** One thing that has to be fixed, in the language of the person who has to fix it. */
export type PublishRefusal = { code: string; message: string };

export type CanPublishResult =
  | {
      ok: true;
      /** Recomputed from app.quoteLines — everything the merchant is buying,
       *  quote and invoice together. */
      totals: QuoteTotals;
      /** Lines that publish on the quote. */
      lineCount: number;
      /** Lines held for the one-time invoice after acceptance. */
      invoiceLineCount: number;
    }
  | {
      ok: false;
      /**
       * TRUE means "this quote is already published" — a no-op, not a failure.
       * Nothing to fix, nothing to report as broken, and no second publish is
       * possible. Callers must not persist this as a sync error.
       */
      alreadyPublished: boolean;
      /** Every problem at once. A one-at-a-time list is a rep making five trips. */
      reasons: PublishRefusal[];
    };

/**
 * Who the published quote comes FROM, resolved against HubSpot's own user list.
 *
 * Three ways it can fail, and they need three different people to fix them —
 * hence three codes rather than one nullable address:
 *  - `no_rep_email`: the owning rep's EasyOB `users` row has no email at all.
 *  - `not_a_portal_owner`: it has one, and HubSpot has never heard of it.
 *    This is the case that shipped broken — see the Owners section in
 *    adapters/hubspot.ts.
 *  - `owner_lookup_failed`: we could not ask. Distinct on purpose: an
 *    unverifiable sender is refused exactly like a bad one, but the fix is a
 *    private-app scope or a retry, not a user record.
 */
export type SenderResolution =
  | { ok: true; email: string; firstName?: string; lastName?: string; ownerId: string }
  | { ok: false; code: "no_rep_email" }
  | { ok: false; code: "not_a_portal_owner"; repEmail: string }
  | { ok: false; code: "owner_lookup_failed"; repEmail: string; detail: string };

export type CanPublishInput = {
  app: MerchantApplication;
  /** The full active catalog (including the derived platform/service products the picker hides). */
  catalog: CatalogProduct[];
  /** The outcome of resolving the owning rep to a real HubSpot portal user. */
  sender: SenderResolution;
  /** `ownerContact.email`, else the address the customer accepted with. Becomes the e-sign signer (702). */
  signerEmail: string | null;
  /** The HubSpot quote_template id for this quote's type (association 286). */
  templateId: string | null;
  /**
   * Whether that template is still ACTIVE in HubSpot.
   *
   * Checked here because HubSpot checks it at the association, which is step 4
   * of 5 — by then the contact, the line items and the draft quote all exist.
   * On 2026-10-09 "AIO Quote v3" was retired for v4 and the next build left 13
   * orphan line items and a stranded draft behind before 400ing.
   */
  templateActive: boolean;
  /**
   * The admin discount cap in force NOW, not when the quote was configured.
   *
   * Re-checked here on purpose. `publishBillingQuote` sends `app.quoteLines`
   * VERBATIM — it never re-derives — so a line discounted under an older,
   * looser cap would otherwise publish unchallenged onto a document nobody can
   * amend. Same class of hazard as the stale derivation rules already
   * documented in CLAUDE.md, and this is the only place left to catch it.
   */
  maxDiscountPercent: number;
  /**
   * Per-product discount caps in force NOW (`quote_limit_policy.discount_caps`),
   * re-checked for the same reason as the global above: saved lines publish
   * verbatim, so a discount allowed under an older cap must not reach an
   * unamendable document. A product absent from the map uses the global.
   * Absent → `DEFAULT_DISCOUNT_CAPS`.
   */
  discountCaps?: Record<string, number>;
  /** Products a rep may never discount, in force NOW (`nonDiscountableOf`). Absent → the defaults in code. */
  nonDiscountable?: readonly string[];
  /**
   * The admin billing-delay ceiling in force NOW. Optional, defaulting to the
   * module constant, for the same reason and with the same hazard as the
   * discount cap above: saved lines publish verbatim, so a line delayed under
   * a looser ceiling would otherwise go onto an unamendable document
   * unchallenged.
   */
  maxBillingDelayDays?: number;
  /**
   * Per-product unit caps in force NOW (`quote_limit_policy.unit_caps`).
   * Over a cap stopped refusing the SAVE on 2026-11-02 (it became an
   * admin-approvable override), so publish refuses it unless the quote's
   * approval still holds and covers it. Absent → not checked.
   */
  unitCaps?: Record<string, number>;
};

/** Rep-facing (sendQuoteAction shows them); never reaches a merchant. */
const NOT_LIVE_MESSAGES: Record<QuoteStatus, string> = {
  draft: "This quote is still a draft, so it isn't live for the merchant yet. Finish it and make it live before sending it.",
  pending_approval: "This quote is waiting for an admin to approve what it goes past a limit on. It can be sent once it's approved and live.",
  approved: "This quote's overrides are approved, but it hasn't been made live yet. Make it live before sending it.",
};

/**
 * The overrides an admin approved on this quote, as a lookup — or a lookup
 * that approves nothing when the approval doesn't hold.
 *
 * An approval holds only while it is signed off (`approvedAt`) AND its
 * fingerprint still matches the quote's lines, rates and overrides as saved.
 * Any edit since — a quantity, a rate, a discount — breaks the match, and a
 * stale approval approves nothing. Within a holding approval a breach passes
 * only for the same kind and product, at no more than the approved value: a
 * bigger discount than the one approved, or a product the approval never
 * named, still refuses.
 */
function approvedOverrides(
  app: MerchantApplication,
  lines: QuoteLine[],
): (kind: QuoteOverrideKind, productId: string | undefined, value: number) => boolean {
  const approval = app.quoteApproval;
  const holds =
    !!approval?.approvedAt &&
    approval.fingerprint === overrideFingerprint(lines, app.quoteRates ?? null, approval.overrides);
  if (!holds) return () => false;
  return (kind, productId, value) =>
    approval.overrides.some(o => o.kind === kind && o.productId === productId && o.value >= value);
}

/**
 * Whether this application may be built into a HubSpot quote and published.
 *
 * Bias: refusing is cheap and recoverable (a rep retries from
 * `sendQuoteAction` once the data is fixed); publishing the wrong
 * numbers is neither. Every check below is therefore a hard refusal, not a
 * warning.
 */
export function canPublishBillingQuote(input: CanPublishInput): CanPublishResult {
  const {
    app, catalog, sender, signerEmail, templateId, templateActive,
    maxDiscountPercent, maxBillingDelayDays, discountCaps, unitCaps, nonDiscountable,
  } = input;

  // 1. Already published — short-circuit before anything else. This is the
  //    one-way-door marker, and once it is set no other precondition matters:
  //    there is no re-publish, no edit and no void, so the only correct
  //    behaviour is to do nothing.
  const publishedAt = app.hubspotIds?.publishedAt;
  if (publishedAt) {
    return {
      ok: false,
      alreadyPublished: true,
      reasons: [{
        code: "already_published",
        message: `This quote was already published to HubSpot on ${publishedAt}. A published quote cannot be edited, replaced or voided from EasyOB — change it in HubSpot.`,
      }],
    };
  }

  const reasons: PublishRefusal[] = [];
  const add = (code: string, message: string) => reasons.push({ code, message });

  // 1b. The quote is live (2026-11-02). A draft, one waiting on an admin's
  //     approval, and one approved but not yet made live by the rep are all
  //     still the rep's — the merchant's link shows none of them — so none of
  //     them may become an unamendable document. Below the already-published
  //     return: a published quote's answer is "nothing to do", whatever its
  //     status says.
  if (app.quoteStatus != null) {
    add("quote_not_approved", NOT_LIVE_MESSAGES[app.quoteStatus] ?? NOT_LIVE_MESSAGES.draft);
  }

  // 2. A deal to hang the quote off. Association 64 (quote → deal) is a hard
  //    publish requirement, so a deal push that just failed leaves nothing to
  //    attach to and there is no point starting the graph.
  if (!app.hubspotDealId) {
    add(
      "no_deal",
      "This deal isn't in HubSpot yet, so there's nothing to attach the quote to. Check the sync error on the account, fix it, and send again."
    );
  }

  // 2b. A HubSpot Company behind the deal. Redundant with `no_deal` on any row
  //     built after this rule shipped — the deal push is gated on the same
  //     link — but stated separately because it names the fix. "There's no
  //     deal, check the sync error" sends a rep hunting a HubSpot outage;
  //     "link the company" is the actual one-click remedy. Same reason
  //     `no_quote_lines` is restated here even though the orchestrator skips
  //     an empty line set before ever calling this.
  if (!app.tenantLink?.hubspotCompanyId?.trim()) {
    add(
      "no_tenant_company",
      "This account isn't linked to a HubSpot company yet, so its deal and quote have nothing to hang off. Link the tenant company on the account, and billing picks up from there."
    );
  }

  // 3. Lines, and a catalog product behind every one of them. A line with no
  //    hs_product_id cannot become a line item.
  const lines = app.quoteLines ?? [];
  if (lines.length === 0) {
    // Reachable only if a caller asks about a rate-only quote directly. The
    // orchestrator treats an empty line set as "nothing to bill" and skips
    // before getting here — see publishBillingQuote.ts.
    add(
      "no_quote_lines",
      "There are no priced lines on this quote, so there is nothing for HubSpot to bill. Add the products the merchant is buying."
    );
  }
  const namelessProducts = lines.filter(l => !l.hubspotProductId.trim()).map(l => l.name || "(unnamed line)");
  if (namelessProducts.length > 0) {
    add(
      "line_missing_product_id",
      `These lines aren't linked to a HubSpot product and can't be billed: ${namelessProducts.join(", ")}. Rebuild the quote against the current catalog.`
    );
  }

  // 4. Every line's billing frequency is one AIO actually quotes
  //    (`one_time` / `weekly` / `monthly`). Checked by RUNNING the real builder
  //    and catching, rather than restating its supported list here — a second
  //    copy of that list is how the two drift apart, and this check has already
  //    survived one change to what the builder emits. Left unchecked, the throw
  //    lands MID-GRAPH, after line items and possibly a quote already exist.
  for (const line of lines) {
    try {
      toLineItemProperties(line);
    } catch (err) {
      add(
        "unsupported_billing_frequency",
        err instanceof Error ? err.message : `Line '${line.name}' has a billing frequency HubSpot quoting doesn't support.`
      );
    }
  }

  // 4b. Discounts and delayed starts are within policy. `adjustmentBlockers`
  //     is the same function the configurator's live preview and the save path
  //     run, so a rep cannot be shown a sendable quote that refuses here — but
  //     the cap it is measured against is today's, which is what makes this a
  //     real check rather than a restatement.
  //     A discount over its cap comes back as an override, which an admin
  //     may approve for this one quote (2026-11-02). It publishes only when
  //     that approval still holds (see `isApproved`); anything else over a
  //     cap refuses exactly as before. The hard blockers — a malformed
  //     discount, a discount on a product an admin marked "can't be discounted"
  //     (the plan lines by default), a delay past the ceiling — are never
  //     approvable and always refuse.
  const isApproved = approvedOverrides(app, lines);
  const overCap: QuoteOverride[] = [];
  for (const message of adjustmentBlockers(lines, maxDiscountPercent, maxBillingDelayDays, discountCaps ?? DEFAULT_DISCOUNT_CAPS, overCap, nonDiscountable)) {
    add("discount_over_policy", message);
  }
  for (const override of overCap) {
    if (isApproved("discount", override.productId, override.value)) continue;
    add(
      "discount_over_policy",
      `${override.message}: over the discount limit. Lower it, or ask an admin to raise the limit in Admin → Quote limits.`
    );
  }
  //     Same for a product over its unit cap, summed per product as buildQuote does.
  if (unitCaps) {
    const qtyByProduct = new Map<string, { name: string; qty: number }>();
    for (const line of lines) {
      const prev = qtyByProduct.get(line.hubspotProductId);
      qtyByProduct.set(line.hubspotProductId, { name: line.name, qty: (prev?.qty ?? 0) + line.qty });
    }
    for (const [productId, { name, qty }] of qtyByProduct) {
      const max = maxQtyFor(productId, unitCaps);
      if (max != null && qty > max && !isApproved("unit_cap", productId, qty)) {
        add(
          "unit_cap_over_policy",
          `This quote has ${qty} × "${name}" on it, over the limit of ${max}. Drop the extras, or ask an admin to raise it in Admin → Quote limits.`
        );
      }
    }
  }
  //     A line removed from hardware commissions (2026-12-03) publishes only
  //     under an approval that still holds and names its product. The tick
  //     never reaches HubSpot, but the commission written to the deal at
  //     publish is computed without that line, so an unapproved one stops here.
  for (const override of commissionExclusionOverrides(lines)) {
    if (isApproved("commission_exclusion", override.productId, override.value)) continue;
    add(
      "commission_exclusion_not_approved",
      `"${override.productName}" is removed from hardware commissions without an admin's approval. Untick it, or save the quote again to ask an admin to approve it.`
    );
  }

  // 4c. Something is actually due at checkout. HubSpot answers a publish with
  //     400 MIN_TOTAL_NOT_REACHED when the checkout total is under $0.50, and
  //     by then the contact, line items and a draft quote already exist. The
  //     configurator now adds a $0.50 pre-authorization whenever it would
  //     otherwise happen, but lines saved before that publish verbatim, so the
  //     saved quote is re-checked here rather than trusted. Skipped for an
  //     empty line set (`no_quote_lines` already says so).
  if (checkoutAmountBlockers(lines).length > 0) {
    add(
      "nothing_due_at_checkout",
      "Nothing is due at checkout — every charge is either free or has a delayed billing start — and HubSpot can't publish a quote that collects less than $0.50 up front. Open the quote and save it again: a $0.50 pre-authorization is added automatically, but only to quotes saved after it existed."
    );
  }

  // 5. The plan's platform line resolved. Re-derived from the saved lines
  //    rather than trusted off the row, so a catalog that no longer yields the
  //    product is caught here instead of at publish. Its own docstring says an
  //    unresolved platform line must block the save: it is the largest
  //    recurring charge on the quote, and quoting without it undercharges by
  //    hundreds a month, permanently.
  //
  //    The saved `lines` stand in for the picks, which is what makes the
  //    rate-only case still read correctly: no lines and no channels means no
  //    plan is being sold, and the platform line is rightly absent.
  const quoteType = quoteTypeOf(app.quoteType);
  const channels = app.orderPoints?.channels ?? [];
  const breakdown = deriveOrderPoints(lines, channels);
  const platform = resolvePlatformLine(quoteType, lines, channels, catalog);
  if (platform.status === "unresolved") {
    add(
      "platform_tier_unresolved",
      `The "${platform.productName}" platform product isn't in the HubSpot catalog (renamed, archived, or the catalog didn't load), so this quote would carry no platform fee at all.`
    );
  }

  // 6. No unreviewed order points. REFUSED, not acknowledged: §6.1 item 9 let a
  //    rep tick these off. Refusing is better: a tablet counted on the wrong
  //    side of the 1–5 / 6+ boundary is a ~$433/mo error on a document nobody
  //    can amend, and the rep sending the quote is not necessarily the person
  //    who can answer what the device does.
  for (const item of breakdown.needsReview) {
    add(
      "order_points_need_review",
      `${item.name} (×${item.qty}) needs a human decision before this quote can be billed: ${item.reason}`
    );
  }

  // 7. A signer. Associations 69 AND 702 are both required once
  //    hs_acceptance_method is forced to `esignature`, and 702 makes this
  //    contact the legal signer — HubSpot mails them the e-signature request.
  if (!signerEmail?.trim()) {
    add(
      "no_signer_email",
      "There's no email address to send the quote to for signature. Add the merchant's contact email to the account."
    );
  }

  // 8. A sender, and a REAL one.
  //
  //    hs_sender_email is a publish-time requirement — the PATCH 400s with no
  //    value at all — but HubSpot never checks WHAT the value is. The
  //    2026-08-24 gate run published with `rep@aioapp.com`, a seeded dev row
  //    that is not a portal user, and HubSpot took it without a murmur. So
  //    this is the only place a wrong sender can be caught, and it is caught
  //    by resolving the address against the portal's own user list
  //    (`findOwnerByEmail`) rather than by trusting our `users` table.
  //
  //    It is the owning rep's own address, never a shared mailbox — verified
  //    against all 46 live paid quotes in the portal.
  if (!sender.ok) {
    switch (sender.code) {
      case "no_rep_email":
        add(
          "no_sender_email",
          "The rep who owns this deal has no email address on their EasyOB user, and HubSpot sends the quote from that address. Fix the user record."
        );
        break;
      case "not_a_portal_owner":
        add(
          "sender_not_hubspot_user",
          `${sender.repEmail} isn't a user in AIO's HubSpot portal, so the merchant would receive this quote from an address nobody owns and nobody can reply to — and a published quote can't be re-sent. Either correct the rep's email on their EasyOB user, or add them to HubSpot.`
        );
        break;
      case "owner_lookup_failed":
        add(
          "sender_unverified",
          `HubSpot wouldn't confirm that ${sender.repEmail} is one of its users, so the sender on this quote can't be verified: ${sender.detail}. If this is a missing scope, grant "crm.objects.owners.read" to the EasyOB Billing private app; otherwise try again.`
        );
        break;
    }
  }

  // 9. A template (association 286). A quote built without one renders as
  //    HubSpot's bare default, which is not a document AIO sends.
  if (!templateId?.trim()) {
    add(
      "no_template",
      `No HubSpot quote template is configured for a ${quoteType} quote. Set one in Admin → Quote templates.`
    );
  } else if (!templateActive) {
    add(
      "template_inactive",
      `The HubSpot quote template configured for a ${quoteType} quote (${templateId}) has been deactivated in HubSpot, which refuses to attach an inactive template to a quote. Point it at the current version in Admin → Quote templates.`
    );
  }

  // 10. Stage sanity. A lost deal must not bill.
  if (app.stage === "closed_lost") {
    add(
      "closed_lost",
      "This deal is marked closed lost. Reopen it before billing anything."
    );
  }

  if (reasons.length > 0) return { ok: false, alreadyPublished: false, reasons };

  // 11. What was quoted is what publishes. §6.1 item 10 had the CLIENT submit
  //     the totals it rendered so the server could refuse on a mismatch. Not
  //     applicable: the trigger is a bare `sendQuoteAction(applicationId)`,
  //     with no client-submitted total to cross-check against. What replaces
  //     it is recomputing here and handing the figures back, so the caller
  //     logs the exact amounts that went onto the unamendable document.
  //     Every line was checked above — including the ones that go on the
  //     invoice, so a line that can't be billed is refused now rather than
  //     after the merchant has accepted.
  const { quoteLines, invoiceLines } = splitQuoteLines(lines);
  return { ok: true, totals: quoteTotals(lines), lineCount: quoteLines.length, invoiceLineCount: invoiceLines.length };
}
