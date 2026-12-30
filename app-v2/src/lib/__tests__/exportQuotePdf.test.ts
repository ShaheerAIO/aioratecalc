import { describe, it, expect, vi, beforeEach } from "vitest";

// exportQuotePdfAction — the builder's "Export PDF": no deal, company or email
// needed, saves nothing, and a rep can't export a quote that needs approval.
// Everything that could write (storage, HubSpot, email) is a spy.

const getEffectiveRole = vi.fn();
const saveApplication = vi.fn();
const hubspot = {
  getCompanyProfile: vi.fn(), updateCompanyMerchantDetails: vi.fn(), ensureQuoteContact: vi.fn(),
  updateContactDetails: vi.fn(), createApprovalTicket: vi.fn(),
};
const email = { sendLeadLinkEmail: vi.fn(), sendQuoteApprovalRequestEmail: vi.fn() };

vi.mock("@/lib/auth/getEffectiveRole", () => ({ getEffectiveRole }));
vi.mock("@/lib/storage/postgresAdapter", () => ({ postgresStorage: { saveApplication } }));
vi.mock("@/lib/adapters/hubspot", () => hubspot);
vi.mock("@/lib/hubspotDeal", () => ({}));
vi.mock("@/lib/adapters/email", () => email);
vi.mock("@/lib/adapters/sms", () => ({}));
vi.mock("@/lib/approvalTicketPolicy", () => ({}));
vi.mock("@/lib/staff", () => ({}));
vi.mock("@/lib/billing/publishBillingQuote", () => ({}));
vi.mock("@/lib/actions/catalog", () => ({ listQuotableProductsAction: vi.fn() }));
vi.mock("@/lib/actions/pricing", () => ({
  getMaxDiscountPercent: vi.fn(), getQuoteLimits: vi.fn(),
  getPricingPreviewAction: vi.fn(async () => ({ belowMarginFloor: false, belowMonthlyRevenueFloor: false })),
}));
vi.mock("@/lib/marginReqsLoader", () => ({
  loadMarginReqs: vi.fn(async () => (await import("@/lib/pricing")).MARGIN_REQS),
}));
// Flat at the standard 2.49% / 2.49%, so the default rates carry no override.
vi.mock("@/lib/actions/rateMatrix", () => ({
  getRateMatrix: vi.fn(async () => ({
    cardPresentBps: Array.from({ length: 9 }, () => Array.from({ length: 9 }, () => 249)),
    cardNotPresentBps: 249,
    perTransactionFeeCents: 15,
  })),
}));

// The real renderer, spied on so a test can read what the PDF was given.
vi.mock("@/lib/quoteSummaryPdf", async importOriginal => {
  const real = await importOriginal<typeof import("@/lib/quoteSummaryPdf")>();
  return { ...real, renderQuoteSummaryPdf: vi.fn(real.renderQuoteSummaryPdf) };
});

const { listQuotableProductsAction } = await import("@/lib/actions/catalog");
const { getMaxDiscountPercent, getQuoteLimits } = await import("@/lib/actions/pricing");
const { renderQuoteSummaryPdf, quoteSummarySections } = await import("@/lib/quoteSummaryPdf");
const { exportQuotePdfAction } = await import("@/lib/actions/prospects");
const { DEFAULT_QUOTE_RATES } = await import("@/types/merchant");

type Input = Parameters<typeof exportQuotePdfAction>[0];
// Rate-only: no picks, so no catalog read.
const input = (over: Partial<Input> = {}): Input => ({
  quoteType: "all_in_one", picks: [], channels: [], pricingModel: "2-tier",
  quoteRates: DEFAULT_QUOTE_RATES, quoteConfig: { monthlyVolume: 100000, avgTicket: 30 },
  ...over,
});
const OFF_POLICY = { ...DEFAULT_QUOTE_RATES, cardNotPresentRate: 0.02, amexCardNotPresentRate: 0.02 };

const expectNoWrites = () => {
  for (const spy of [saveApplication, ...Object.values(hubspot), ...Object.values(email)]) {
    expect(spy).not.toHaveBeenCalled();
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  getEffectiveRole.mockResolvedValue({ userId: "rep-1", role: "rep" });
});

describe("exportQuotePdfAction", () => {
  it("exports a PDF with no deal, company or business name, and writes nothing", async () => {
    const res = await exportQuotePdfAction(input());
    if (!res.ok) throw new Error(res.message);
    expect(Buffer.from(res.pdfBase64, "base64").subarray(0, 4).toString()).toBe("%PDF");
    expect(res.fileName).toMatch(/^AIO-Quote-Summary-Business-.*\.pdf$/);
    expect(Object.keys(res).sort()).toEqual(["fileName", "ok", "pdfBase64"]);
    expectNoWrites();
  });

  it("refuses an unauthenticated caller", async () => {
    getEffectiveRole.mockResolvedValue(null);
    expect(await exportQuotePdfAction(input())).toEqual({ ok: false, message: "Not authenticated" });
  });

  it("refuses a rated quote with no basis on non-standard rates", async () => {
    const res = await exportQuotePdfAction(input({ quoteConfig: null, quoteRates: OFF_POLICY, standardRates: true }));
    expect(res).toMatchObject({ ok: false, message: expect.stringMatching(/monthly volume and average ticket/) });
    expectNoWrites();
  });

  it("refuses a rep's quote with overrides, without quoting a figure, and allows an admin's", async () => {
    const refused = await exportQuotePdfAction(input({ quoteRates: OFF_POLICY }));
    expect(refused).toMatchObject({ ok: false, message: expect.stringMatching(/admin's approval/) });
    expect((refused as { message: string }).message).not.toMatch(/\d/);

    getEffectiveRole.mockResolvedValue({ userId: "admin-1", role: "admin" });
    expect((await exportQuotePdfAction(input({ quoteRates: OFF_POLICY }))).ok).toBe(true);
    expectNoWrites();
  });

  // Rates are optional on the export: products only, and none of the default
  // rates, the disclosure line or the rate overrides.
  describe("with no volume, ticket or standard rates", () => {
    const POS = { hubspotProductId: "217445755632", name: "POS Unit", price: 749, billingFrequency: "one_time", productType: "inventory" };
    const CATALOG = [
      POS,
      { hubspotProductId: "335283119838", name: "All-in-One Platform", price: 399, billingFrequency: "monthly", productType: "" },
      { hubspotProductId: "223511653105", name: "Payment Terminal - AMS1", price: 300, billingFrequency: "one_time", productType: "inventory" },
      { hubspotProductId: "223452690133", name: "Onsite Installation", price: 999, billingFrequency: "one_time", productType: "Service" },
      { hubspotProductId: "223152695032", name: "System Onboarding and Training", price: 499, billingFrequency: "one_time", productType: "Service" },
      { hubspotProductId: "260559288040", name: "AIO Processing Two Tiered Rate", price: 0, billingFrequency: "one_time", productType: "AIO Payment Processing" },
      { hubspotProductId: "281354281678", name: "AIO Pre Auth", price: 0.5, billingFrequency: "one_time", productType: "Service" },
    ];
    const productsOnly = (over: Partial<Input> = {}) => input({
      picks: [{ hubspotProductId: POS.hubspotProductId, qty: 1 }], quoteConfig: null,
      adjustments: { "335283119838": { billingStart: { mode: "days", days: 45 } } },
      ...over,
    });
    beforeEach(() => {
      vi.mocked(listQuotableProductsAction).mockResolvedValue({ products: [POS], all: CATALOG, error: null } as never);
      vi.mocked(getMaxDiscountPercent).mockResolvedValue(20);
      vi.mocked(getQuoteLimits).mockResolvedValue({ unitCaps: {}, discountCaps: {}, maxBillingDelayDays: 90, showTablets: false });
    });
    const exportedSections = () => quoteSummarySections(vi.mocked(renderQuoteSummaryPdf).mock.calls[0][0].quote);

    it("exports the products and no rates, for a rep, whatever rates the form holds", async () => {
      const res = await exportQuotePdfAction(productsOnly({ quoteRates: OFF_POLICY }));
      if (!res.ok) throw new Error(res.message);
      const text = JSON.stringify(exportedSections());
      expect(text).toContain("POS Unit");
      expect(text).toContain("All-in-One Platform");
      expect(text).not.toMatch(/Payment details|Two Tiered Rate|per transaction/);
      expectNoWrites();
    });

    it("still prints the rates once a volume and ticket are entered", async () => {
      const res = await exportQuotePdfAction(productsOnly({ quoteConfig: { monthlyVolume: 100000, avgTicket: 30 } }));
      if (!res.ok) throw new Error(res.message);
      expect(exportedSections().map(s => s.title)).toContain("Payment details");
    });

    it("refuses when there are no products either", async () => {
      expect(await exportQuotePdfAction(productsOnly({ picks: [], adjustments: {} })))
        .toMatchObject({ ok: false, message: expect.stringMatching(/nothing on it yet/) });
    });
  });
});
