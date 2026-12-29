import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { canPublishBillingQuote } from "@/lib/billing/preconditions";
import { buildQuote, DEFAULT_QUOTE_LIMITS, nonDiscountableOf, ORDER_POINT_RULES, WEBSITE_PRODUCT_ID } from "@/lib/quoting";
import { overrideFingerprint } from "@/lib/quoteOverrides";
import type { CatalogProduct, MerchantApplication, QuoteLine, QuoteOverride, QuoteStatus } from "@/types/merchant";

// The only compensating control left after the rep confirmation modal was
// cancelled, so every branch gets its own case with its
// own code — a silently-skipped check here is a published, unamendable quote
// with the wrong numbers on it.

const PLATFORM: CatalogProduct = {
  hubspotProductId: "335283119838",
  name: "All-in-One Platform",
  price: 399,
  billingFrequency: "monthly",
  productType: "",
};

const POS: CatalogProduct = {
  hubspotProductId: "217445755632",
  name: "POS Unit",
  price: 1200,
  billingFrequency: "one_time",
  productType: "inventory",
};

// Both tablets were resolved to a flat 0 points on 2026-09-17, so NO catalog
// product carries `needsReview` any more — and rule 6 still has to work for the
// next product nobody can classify from its record. Registered by name only:
// quoting.ts indexes the rules by product id at module load, so a rule added
// here would never be found by id.
const REVIEWABLE: CatalogProduct = {
  hubspotProductId: "900000000001",
  name: "Mystery Ordering Device",
  price: 400,
  billingFrequency: "one_time",
  productType: "inventory",
};

beforeAll(() => {
  ORDER_POINT_RULES[REVIEWABLE.name] = {
    pointsPerUnit: 0,
    needsReview: "Nobody can tell from the catalog whether this takes orders.",
  };
});
afterAll(() => { delete ORDER_POINT_RULES[REVIEWABLE.name]; });

const CATALOG = [PLATFORM, POS, REVIEWABLE];

function line(p: CatalogProduct, qty = 1): QuoteLine {
  return {
    hubspotProductId: p.hubspotProductId,
    name: p.name,
    qty,
    unitPrice: p.price,
    billingFrequency: p.billingFrequency,
    productType: p.productType,
  };
}

const LINES = [line(PLATFORM), line(POS)];

function app(extra: Partial<MerchantApplication> = {}): MerchantApplication {
  return {
    id: "app-1",
    ownerUserId: "rep-1",
    customerUserId: null,
    createdAt: "2026-08-21T00:00:00.000Z",
    updatedAt: "2026-08-21T00:00:00.000Z",
    stage: "quote_accepted",
    hubspotDealId: "deal-1",
    dealLink: null,
    // Linked by default: an unlinked account is its own refusal
    // (`no_tenant_company`), and leaving it null here would make every other
    // case in this file assert against two reasons instead of the one it tests.
    tenantLink: {
      hubspotCompanyId: "334295287484",
      companyName: "TEST COMPANY",
      tenantRef: "prod-1024",
      adyenAccountHolderId: null,
      linkedAt: "2026-08-21T00:00:00.000Z",
      linkedByUserId: "rep-1",
    },
    adyenIds: null,
    adyenOnboardingUrl: null,
    aioTenant: null,
    checkIds: null,
    foodbuyIds: null,
    hubspotIds: null,
    quoteType: "all_in_one",
    quoteConfig: { avgTicket: 30, monthlyVolume: 40000 },
    quoteLines: LINES,
    orderPoints: { hardware: { "POS Unit": 1 }, channels: [], total: 1 },
    quoteAcceptedAt: "2026-08-21T00:00:00.000Z",
    lastEditedAt: null,
    detailsConfirmedAt: "2026-08-21T00:00:00.000Z",
    quoteNote: null,
    quoteRates: null,
    targetMargin: 0.019,
    pricingModel: "2-tier",
    customerLinkToken: "tok",
    customerLinkPurpose: "lead_upload",
    customerLinkSentAt: null,
    customerLinkExpiresAt: null,
    analysis: null,
    proposal: null,
    business: { legalName: "Torta Palace LLC", dba: "Torta Palace" } as MerchantApplication["business"],
    ownerContact: null,
    processing: null,
    agreement: null,
    ...extra,
  };
}

function check(extra: Partial<MerchantApplication> = {}, overrides: Partial<Parameters<typeof canPublishBillingQuote>[0]> = {}) {
  return canPublishBillingQuote({
    app: app(extra),
    catalog: CATALOG,
    sender: { ok: true, email: "rita@aioapp.com", ownerId: "71234567" },
    signerEmail: "ana@tortapalace.com",
    templateId: "854670598854",
    templateActive: true,
    maxDiscountPercent: 50,
    ...overrides,
  });
}

function codes(result: ReturnType<typeof canPublishBillingQuote>): string[] {
  return result.ok ? [] : result.reasons.map(r => r.code);
}

describe("canPublishBillingQuote", () => {
  it("passes a complete quote and carries the recomputed totals", () => {
    const result = check();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The platform publishes on the quote; the POS is held for the one-time
    // invoice. The totals still cover both — that is what was sold.
    expect(result.lineCount).toBe(1);
    expect(result.invoiceLineCount).toBe(1);
    expect(result.totals.oneTime).toBe(1200);
    expect(result.totals.recurring).toEqual([{ frequency: "monthly", amount: 399 }]);
    // The figure that reaches the log line, not a summed-together single number.
    expect(result.totals.monthlyEquivalent).toBe(399);
  });

  it("reports an already-published quote as a no-op, not a failure", () => {
    const result = check({
      hubspotIds: {
        quoteId: "q-1", quoteTemplateId: null, lineItemIds: null, contactId: null, quoteLink: null,
        publishedAt: "2026-08-20T10:00:00.000Z", paymentStatus: "PENDING", paymentDate: null,
        esignStatus: null, subscriptions: null, subscriptionStatus: null, syncedAt: null, lastSyncError: null, lastSyncErrorAt: null,
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.alreadyPublished).toBe(true);
    expect(codes(result)).toEqual(["already_published"]);
  });

  it("refuses with no HubSpot deal — association 64 is a publish requirement", () => {
    const result = check({ hubspotDealId: null });
    expect(codes(result)).toContain("no_deal");
    expect(result.ok ? true : result.alreadyPublished).toBe(false);
  });

  it("refuses an empty line set", () => {
    expect(codes(check({ quoteLines: [] }))).toContain("no_quote_lines");
    expect(codes(check({ quoteLines: null }))).toContain("no_quote_lines");
  });

  it("refuses a line with no HubSpot product behind it", () => {
    const orphan: QuoteLine = { ...line(POS), hubspotProductId: "  " };
    const result = check({ quoteLines: [line(PLATFORM), orphan] });
    expect(codes(result)).toContain("line_missing_product_id");
    if (!result.ok) expect(result.reasons.find(r => r.code === "line_missing_product_id")!.message).toContain("POS Unit");
  });

  it("refuses a frequency toLineItemProperties would throw on mid-graph", () => {
    const quarterly: QuoteLine = { ...line(POS), billingFrequency: "quarterly" };
    expect(codes(check({ quoteLines: [line(PLATFORM), quarterly] }))).toContain("unsupported_billing_frequency");
  });

  it("refuses when the plan's platform product is missing from the catalog", () => {
    // The largest recurring line on the quote. Publishing without it undercharges
    // permanently, so the catalog not yielding it must block.
    const result = check({}, { catalog: [POS, REVIEWABLE] });
    expect(codes(result)).toContain("platform_tier_unresolved");
  });

  it("resolves a RETIRED quote type's platform line on today's plan", () => {
    // A row saved as "full_pos" reads as All-in-One — its own weekly product
    // is deactivated in HubSpot, so holding it there would refuse forever.
    const result = check({ quoteType: "full_pos" });
    expect(result.ok).toBe(true);
  });

  it("passes a marketing-only quote on its own platform product", () => {
    const marketing: CatalogProduct = {
      hubspotProductId: "332609247965", name: "AIO Marketing Platform",
      price: 199, billingFrequency: "monthly", productType: "Software",
    };
    const result = check(
      { quoteType: "marketing_only", quoteLines: [line(marketing)], orderPoints: null },
      { catalog: [marketing] }
    );
    expect(result.ok).toBe(true);
  });

  it("REFUSES an unreviewed order-point line rather than letting it through", () => {
    // §6.1 item 9 allowed a rep to acknowledge these. Under auto-publish there
    // is no rep at acceptance time, and an unclassified ordering device is a
    // number on the deal nobody can correct once the quote is published.
    const result = check({ quoteLines: [line(PLATFORM), line(POS), line(REVIEWABLE)] });
    expect(codes(result)).toContain("order_points_need_review");
    if (!result.ok) {
      expect(result.reasons.find(r => r.code === "order_points_need_review")!.message).toContain("Mystery Ordering Device");
    }
  });

  it("does NOT refuse a quote carrying either tablet — both resolved to 0 points", () => {
    // The live failure this rule caused: a real deal picked "Clock in Tablet",
    // auto-publish refused, and nothing a rep could click cleared it because the
    // flag was re-derived from the line every time.
    const clockIn: CatalogProduct = {
      hubspotProductId: "276754193118", name: "Clock in Tablet",
      price: 400, billingFrequency: "one_time", productType: "inventory",
    };
    const ordersHub: CatalogProduct = {
      hubspotProductId: "276751313619", name: "Orders Hub Tablet",
      price: 400, billingFrequency: "one_time", productType: "inventory",
    };
    const result = check(
      { quoteLines: [line(PLATFORM), line(POS), line(clockIn), line(ordersHub)] },
      { catalog: [PLATFORM, POS, clockIn, ordersHub] }
    );
    expect(codes(result)).not.toContain("order_points_need_review");
    expect(result.ok).toBe(true);
  });

  it("refuses with no signer email — 702 makes that contact the legal signer", () => {
    expect(codes(check({}, { signerEmail: null }))).toContain("no_signer_email");
    expect(codes(check({}, { signerEmail: "   " }))).toContain("no_signer_email");
  });

  it("refuses with no sender email — the publish PATCH 400s without hs_sender_email", () => {
    expect(codes(check({}, { sender: { ok: false, code: "no_rep_email" } }))).toContain("no_sender_email");
  });

  // The blocker this whole check exists for. HubSpot accepts any string in
  // hs_sender_email without complaint — the 2026-08-24 gate run published with
  // a seeded dev address and nothing anywhere objected — so a rep whose email
  // is not a portal user must be stopped HERE or not at all.
  it("refuses a sender HubSpot has never heard of, even though HubSpot would accept it", () => {
    const result = check({}, { sender: { ok: false, code: "not_a_portal_owner", repEmail: "rep@aioapp.com" } });
    expect(codes(result)).toContain("sender_not_hubspot_user");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // The offending address is in the message: "fix the user record" is not
    // actionable when a rep owns several accounts.
    expect(result.reasons.find(r => r.code === "sender_not_hubspot_user")!.message).toContain("rep@aioapp.com");
  });

  // An unverifiable sender is refused exactly like a bad one — "we couldn't
  // check" must never fall through to publishing, because the door is one-way.
  it("refuses when the owner lookup itself failed, and names the scope that fixes it", () => {
    const result = check({}, {
      sender: { ok: false, code: "owner_lookup_failed", repEmail: "rita@aioapp.com", detail: "403 missing scope" },
    });
    expect(codes(result)).toContain("sender_unverified");
    if (result.ok) return;
    expect(result.reasons.find(r => r.code === "sender_unverified")!.message).toContain("crm.objects.owners.read");
  });

  it("refuses with no quote template configured", () => {
    expect(codes(check({}, { templateId: null }))).toContain("no_template");
  });

  // HubSpot refuses association 286 to an inactive template, and it refuses it
  // at step 4 of 5 — after the line items and the draft quote exist. Caught
  // here instead, before the first write.
  it("refuses a template that HubSpot has deactivated", () => {
    const result = check({}, { templateActive: false });
    expect(codes(result)).toContain("template_inactive");
    if (result.ok) return;
    expect(result.reasons.find(r => r.code === "template_inactive")!.message).toContain("854670598854");
  });

  it("refuses a closed-lost deal", () => {
    expect(codes(check({ stage: "closed_lost" }))).toContain("closed_lost");
  });

  it("refuses an account with no linked HubSpot company", () => {
    expect(codes(check({ tenantLink: null }))).toEqual(["no_tenant_company"]);
    expect(codes(check({ tenantLink: { ...app().tenantLink!, hubspotCompanyId: "  " } })))
      .toEqual(["no_tenant_company"]);
  });

  // Rule 4b. The publish path sends app.quoteLines VERBATIM, so this is the
  // only place a discount is measured against the cap that is in force NOW
  // rather than the one the rep configured under.
  it("allows a discount within the cap", () => {
    const discounted = [LINES[0], { ...LINES[1], discountPercent: 50 }];
    expect(codes(check({ quoteLines: discounted }))).toEqual([]);
  });

  it("refuses a line discounted past today's cap, even though it saved under an older one", () => {
    const discounted = [LINES[0], { ...LINES[1], discountPercent: 90 }];
    // Saved when the cap was 90 …
    expect(codes(check({ quoteLines: discounted }, { maxDiscountPercent: 90 }))).toEqual([]);
    // … and refused now that an admin has lowered it to 50.
    const result = check({ quoteLines: discounted }, { maxDiscountPercent: 50 });
    expect(codes(result)).toContain("discount_over_policy");
  });

  it("re-checks the per-product cap at publish, not just the global one", () => {
    const discounted = [LINES[0], { ...LINES[1], discountPercent: 40 }];
    expect(codes(check({ quoteLines: discounted }))).toEqual([]); // global 50 allows it
    const result = check({ quoteLines: discounted }, { discountCaps: { [LINES[1].hubspotProductId]: 25 } });
    expect(codes(result)).toContain("discount_over_policy");
  });

  // 2026-12-22: the plan line is governed by the saved "can't be discounted"
  // list like any product. It is on that list by default.
  it("refuses a discounted plan line while it is on the can't-discount list (the default)", () => {
    const discounted = [{ ...LINES[0], discountPercent: 10 }, LINES[1]];
    expect(codes(check({ quoteLines: discounted }))).toEqual(["discount_over_policy"]);
    expect(codes(check({ quoteLines: discounted }, { nonDiscountable: [LINES[0].hubspotProductId] })))
      .toEqual(["discount_over_policy"]);
  });

  it("publishes a discounted plan line once an admin takes it off the list", () => {
    const discounted = [{ ...LINES[0], discountPercent: 10 }, LINES[1]];
    expect(codes(check({ quoteLines: discounted }, { nonDiscountable: [] }))).toEqual([]);
  });

  // Over the cap became an admin-approvable override on 2026-11-02. With no
  // approval on the quote it must still refuse, on either lever.
  it("still refuses an over-cap discount, percent or cash, now that it is an override", () => {
    const pct = check({ quoteLines: [LINES[0], { ...LINES[1], discountPercent: 60 }] });
    expect(codes(pct)).toEqual(["discount_over_policy"]);
    if (!pct.ok) expect(pct.reasons[0].message).toMatch(/POS Unit: 60% off \(cap 50%\)/);

    const cash = check({ quoteLines: [LINES[0], { ...LINES[1], discountAmount: 900 }] });
    expect(codes(cash)).toEqual(["discount_over_policy"]);
  });

  it("refuses a product over today's unit cap, summed across its lines", () => {
    expect(codes(check({}, { unitCaps: { [POS.hubspotProductId]: 2 } }))).toEqual([]);
    const over = [LINES[0], line(POS), line(POS, 2)];
    expect(codes(check({ quoteLines: over }, { unitCaps: { [POS.hubspotProductId]: 2 } })))
      .toContain("unit_cap_over_policy");
  });

  // ── Draft quotes + admin override approval (2026-11-02) ────────────────
  describe("a quote that isn't live", () => {
    for (const status of ["draft", "pending_approval", "approved"] as QuoteStatus[]) {
      it(`refuses quote_not_approved while the status is ${status}`, () => {
        const result = check({ quoteStatus: status });
        expect(codes(result)).toEqual(["quote_not_approved"]);
        if (!result.ok) expect(result.reasons[0].message.length).toBeGreaterThan(20);
      });
    }

    it("publishes a live quote (status null) exactly as before", () => {
      expect(check({ quoteStatus: null }).ok).toBe(true);
    });

    it("still answers already_published first, whatever the status", () => {
      const result = check({
        quoteStatus: "pending_approval",
        hubspotIds: { publishedAt: "2026-11-01T00:00:00.000Z" } as MerchantApplication["hubspotIds"],
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.alreadyPublished).toBe(true);
      expect(codes(result)).toEqual(["already_published"]);
    });
  });

  describe("an admin-approved override", () => {
    const POS_ID = POS.hubspotProductId;
    const discountOverride = (value: number, productId = POS_ID): QuoteOverride => ({
      kind: "discount", productId, productName: "POS Unit", message: `POS Unit: ${value}% off (cap 50%)`, value, limit: 50,
    });
    const unitOverride = (value: number, productId = POS_ID): QuoteOverride => ({
      kind: "unit_cap", productId, productName: "POS Unit", message: `POS Unit: ${value} units (cap 2)`, value, limit: 2,
    });
    // A signed-off approval whose fingerprint matches `lines` as they stand,
    // unless `fingerprintLines` says what it was taken over instead.
    const approvedFor = (
      lines: QuoteLine[],
      overrides: QuoteOverride[],
      opts: { fingerprintLines?: QuoteLine[]; approvedAt?: string | null } = {},
    ): Partial<MerchantApplication> => ({
      quoteLines: lines,
      quoteStatus: null,
      quoteApproval: {
        overrides,
        fingerprint: overrideFingerprint(opts.fingerprintLines ?? lines, null, overrides),
        requestedAt: "2026-11-01T00:00:00.000Z",
        requestedByUserId: "rep-1",
        approvedAt: opts.approvedAt === undefined ? "2026-11-01T01:00:00.000Z" : opts.approvedAt,
        approvedByUserId: "admin-1",
      },
    });

    const pct60 = [LINES[0], { ...LINES[1], discountPercent: 60 }];
    const threePos = [LINES[0], line(POS), line(POS, 2)];
    const caps = { unitCaps: { [POS_ID]: 2 } };

    it("lets an approved over-cap discount publish", () => {
      expect(check(approvedFor(pct60, [discountOverride(60)])).ok).toBe(true);
    });

    it("lets an approved over-cap CASH discount publish (value in percent of list)", () => {
      const cash = [LINES[0], { ...LINES[1], discountAmount: 900 }]; // 75% of $1,200
      expect(check(approvedFor(cash, [discountOverride(75)])).ok).toBe(true);
    });

    it("lets an approved unit-cap breach publish", () => {
      expect(codes(check(approvedFor(threePos, [unitOverride(3)]), caps))).toEqual([]);
    });

    it("refuses when the fingerprint is stale — the quote changed after approval", () => {
      // Approved over a 55% discount; the rep has since saved 60%, and the
      // approval was carried over with its value bumped but its fingerprint not.
      const at55 = [LINES[0], { ...LINES[1], discountPercent: 55 }];
      const stale = approvedFor(pct60, [discountOverride(60)], { fingerprintLines: at55 });
      expect(codes(check(stale))).toEqual(["discount_over_policy"]);

      const staleUnits = approvedFor(threePos, [unitOverride(3)], { fingerprintLines: [LINES[0], line(POS, 3)] });
      expect(codes(check(staleUnits, caps))).toEqual(["unit_cap_over_policy"]);
    });

    it("refuses an approval nobody has signed off yet", () => {
      expect(codes(check(approvedFor(pct60, [discountOverride(60)], { approvedAt: null })))).toEqual(["discount_over_policy"]);
    });

    it("refuses a breach larger than the approved value", () => {
      const pct70 = [LINES[0], { ...LINES[1], discountPercent: 70 }];
      expect(codes(check(approvedFor(pct70, [discountOverride(60)])))).toEqual(["discount_over_policy"]);

      const fourPos = [LINES[0], line(POS, 2), line(POS, 2)];
      expect(codes(check(approvedFor(fourPos, [unitOverride(3)]), caps))).toEqual(["unit_cap_over_policy"]);
    });

    it("refuses a breach on a product, or of a kind, the approval doesn't name", () => {
      // Approval for a different product.
      expect(codes(check(approvedFor(pct60, [discountOverride(60, PLATFORM.hubspotProductId)]))))
        .toEqual(["discount_over_policy"]);
      // Right product, wrong kind: a unit-cap approval doesn't cover a discount.
      expect(codes(check(approvedFor(pct60, [unitOverride(60)])))).toEqual(["discount_over_policy"]);
      // Covers the discount, not the units.
      const both = [LINES[0], { ...line(POS), discountPercent: 60 }, line(POS, 2)];
      expect(codes(check(approvedFor(both, [discountOverride(60)]), caps))).toEqual(["unit_cap_over_policy"]);
    });

    it("never waives a hard blocker, approval or not", () => {
      const bad = [LINES[0], { ...LINES[1], discountPercent: 140 }];
      expect(codes(check(approvedFor(bad, [discountOverride(140)])))).toEqual(["discount_over_policy"]);
    });

    it("still refuses quote_not_approved on an approved quote the rep hasn't made live", () => {
      const result = check({ ...approvedFor(pct60, [discountOverride(60)]), quoteStatus: "approved" });
      expect(codes(result)).toEqual(["quote_not_approved"]);
    });

    // "Remove from Hardware Commissions" (2026-12-03, product owner: "It
    // needs to be gated by approval").
    describe("a line removed from hardware commissions", () => {
      const excluded = [LINES[0], { ...LINES[1], excludeFromHardwareCommission: true }];
      const exclusionOverride = (productId = POS_ID): QuoteOverride => ({
        kind: "commission_exclusion", productId, productName: "POS Unit",
        message: "POS Unit: removed from hardware commissions", value: 1, limit: 0,
      });

      it("refuses quote_not_approved while it waits on an admin", () => {
        const result = check({ quoteLines: excluded, quoteStatus: "pending_approval" });
        expect(codes(result)).toContain("quote_not_approved");
      });

      it("refuses a live quote whose tick has no approval at all", () => {
        const result = check({ quoteLines: excluded, quoteStatus: null });
        expect(codes(result)).toEqual(["commission_exclusion_not_approved"]);
        if (!result.ok) expect(result.reasons[0].message).toMatch(/"POS Unit" is removed from hardware commissions/);
      });

      it("publishes once an admin's approval covers it", () => {
        expect(check(approvedFor(excluded, [exclusionOverride()])).ok).toBe(true);
      });

      it("refuses when the approval was given before the tick (stale fingerprint)", () => {
        const stale = approvedFor(excluded, [exclusionOverride()], { fingerprintLines: LINES });
        expect(codes(check(stale))).toEqual(["commission_exclusion_not_approved"]);
      });

      it("refuses an approval nobody has signed off yet", () => {
        const unsigned = approvedFor(excluded, [exclusionOverride()], { approvedAt: null });
        expect(codes(check(unsigned))).toEqual(["commission_exclusion_not_approved"]);
      });

      it("refuses an approval of another kind or another product", () => {
        expect(codes(check(approvedFor(excluded, [discountOverride(60)]))))
          .toEqual(["commission_exclusion_not_approved"]);
        expect(codes(check(approvedFor(excluded, [exclusionOverride(PLATFORM.hubspotProductId)]))))
          .toEqual(["commission_exclusion_not_approved"]);
      });
    });
  });

  it("nets discounts into the totals it hands back for logging", () => {
    // POS at $1,200 comped entirely; the platform line is untouched.
    // Needs a cap that permits it — the default fixture cap is 50.
    const result = check(
      { quoteLines: [LINES[0], { ...LINES[1], discountPercent: 100 }] },
      { maxDiscountPercent: 100 }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.totals.oneTime).toBe(0);
    expect(result.totals.recurring).toEqual([{ frequency: "monthly", amount: 399 }]);
  });

  it("refuses a malformed billing start rather than publishing a delay HubSpot will reject", () => {
    const bad = [{ ...LINES[0], billingStart: { mode: "date" as const, date: "next month" } }, LINES[1]];
    expect(codes(check({ quoteLines: bad }))).toContain("discount_over_policy");
  });

  it("refuses a quote that collects nothing at checkout, before any HubSpot write", () => {
    // Saved before the configurator enforced it: a delayed plan, hardware comped.
    const delayedPlan = [
      { ...LINES[0], billingStart: { mode: "days" as const, days: 60 } },
      { ...LINES[1], discountPercent: 100 },
    ];
    const result = check({ quoteLines: delayedPlan }, { maxDiscountPercent: 100 });
    expect(codes(result)).toContain("nothing_due_at_checkout");
  });

  it("returns every problem at once, not the first one", () => {
    const result = check(
      { hubspotDealId: null, tenantLink: null, stage: "closed_lost", quoteLines: [] },
      { sender: { ok: false, code: "no_rep_email" }, signerEmail: null, templateId: null, templateActive: false }
    );
    expect(codes(result).sort()).toEqual(
      ["closed_lost", "no_deal", "no_quote_lines", "no_sender_email", "no_signer_email", "no_template", "no_tenant_company"].sort()
    );
  });

  it("gives every refusal a message that names what to fix", () => {
    const result = check({ hubspotDealId: null }, { sender: { ok: false, code: "no_rep_email" } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    for (const reason of result.reasons) {
      expect(reason.message.length).toBeGreaterThan(20);
    }
  });
});

// Plan-included products (2026-12-29): the publish gate never re-derives, it
// re-checks the SAVED lines — so the line `buildQuote` marks as covered by the
// plan has to pass it, and the same unit without the marker must not.
describe("a product the plan includes free (the Website on MPO)", () => {
  const mpo = (id: string, name: string, price: number, billingFrequency: CatalogProduct["billingFrequency"], productType = ""): CatalogProduct =>
    ({ hubspotProductId: id, name, price, billingFrequency, productType });
  const MPO_CATALOG = [
    mpo("343582047937", "AIO Marketing Partial Ordering", 299, "monthly", "Software"),
    mpo("343374665412", "Online Ordering", 0, "monthly", "Software"),
    mpo("343579168455", "Marketing (Partial Ordering)", 0, "monthly"),
    mpo(WEBSITE_PRODUCT_ID, "Website", 50, "monthly"),
    mpo("281354281678", "AIO Pre Auth", 0.5, "one_time", "Service"),
    mpo("260559288040", "AIO Processing Two Tiered Rate", 0, "one_time", "AIO Payment Processing"),
  ];
  const picks = MPO_CATALOG.filter(p => ["Online Ordering", "Website"].includes(p.name)).map(p => line(p));
  const limits = { ...DEFAULT_QUOTE_LIMITS, includedProducts: { [WEBSITE_PRODUCT_ID]: ["marketing_partial" as const] } };
  const gate = (quoteLines: QuoteLine[]) => {
    const built = buildQuote("marketing_partial", picks, [], MPO_CATALOG, {}, 50, limits);
    return canPublishBillingQuote({
      app: app({ quoteType: "marketing_partial", quoteLines, orderPoints: built.orderPoints }),
      catalog: MPO_CATALOG,
      sender: { ok: true, email: "rita@aioapp.com", ownerId: "71234567" },
      signerEmail: "ana@tortapalace.com",
      templateId: "854670598854",
      templateActive: true,
      maxDiscountPercent: 50,
      discountCaps: limits.discountCaps,
      unitCaps: limits.unitCaps,
      nonDiscountable: nonDiscountableOf(limits),
    });
  };

  it("passes the covered Website buildQuote saved, at 100% off", () => {
    const built = buildQuote("marketing_partial", picks, [], MPO_CATALOG, {}, 50, limits);
    expect(built.blockers).toEqual([]);
    expect(built.overrides).toEqual([]);
    expect(built.quoteLines.find(l => l.hubspotProductId === WEBSITE_PRODUCT_ID))
      .toMatchObject({ discountPercent: 100, coveredByPackage: "AIO Marketing Partial Ordering" });
    expect(codes(gate(built.quoteLines))).toEqual([]);
  });

  it("refuses the same 100% without the plan's marker, as buildQuote would", () => {
    const built = buildQuote("marketing_partial", picks, [], MPO_CATALOG, {}, 50, limits);
    const forged = built.quoteLines.map(l => {
      if (l.hubspotProductId !== WEBSITE_PRODUCT_ID) return l;
      const copy = { ...l };
      delete copy.coveredByPackage;
      return copy;
    });
    expect(codes(gate(forged))).toContain("discount_over_policy");
  });
});
