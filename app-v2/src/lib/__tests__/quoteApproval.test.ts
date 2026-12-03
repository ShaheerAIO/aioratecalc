import { describe, it, expect, vi, beforeEach } from "vitest";
import type { MerchantApplication, QuoteLine, QuoteRates } from "@/types/merchant";

// approveQuoteAction — the admin half of draft quotes
// + admin override approval (2026-11-02). Under test: admin only, only a
// quote waiting on approval, refused when the quote no longer matches what was
// asked about, the status it lands on (live again with a sent link, approved
// without), and the owning rep's email.

const getEffectiveRole = vi.fn();
const getApplication = vi.fn();
const saveApplication = vi.fn();
const sendQuoteApprovedEmail = vi.fn();
const getStaffRecipient = vi.fn();
const getRateMatrix = vi.fn();
const closeApprovalTicket = vi.fn();

vi.mock("@/lib/auth/getEffectiveRole", () => ({ getEffectiveRole }));
vi.mock("@/lib/storage/postgresAdapter", () => ({ postgresStorage: { getApplication, saveApplication } }));
vi.mock("@/lib/adapters/email", () => ({ sendQuoteApprovedEmail }));
vi.mock("@/lib/staff", () => ({ getStaffRecipient }));
vi.mock("@/lib/adapters/hubspot", () => ({ closeApprovalTicket }));
vi.mock("@/lib/actions/rateMatrix", () => ({ getRateMatrix }));
vi.mock("@/lib/marginReqsLoader", () => ({
  loadMarginReqs: vi.fn(async () => (await import("@/lib/pricing")).MARGIN_REQS),
}));
vi.mock("@/lib/actions/pricing", () => ({
  getMaxDiscountPercent: vi.fn().mockResolvedValue(50),
  getQuoteLimits: vi.fn().mockResolvedValue({ unitCaps: {}, discountCaps: {}, maxBillingDelayDays: 90 }),
  getPricingPreviewAction: vi.fn(),
}));

const { approveQuoteAction } = await import("@/lib/actions/quoteApproval");
const { approvalCovers, evaluateQuoteOverrides, quoteFingerprint } = await import("@/lib/quoteEvaluation");

const RATE_CARD = {
  cardPresentBps: Array.from({ length: 9 }, () => Array.from({ length: 9 }, () => 249)),
  cardNotPresentBps: 249,
  perTransactionFeeCents: 15,
};
// 2.99% card-not-present against a 2.49% policy: one cnp_rate override. No
// volume basis, so nothing card-present is judged.
const RATES: QuoteRates = {
  cardPresentRate: 0.0249, cardNotPresentRate: 0.0299, amexCardPresentRate: 0.0249,
  amexCardNotPresentRate: 0.0299, perTransactionFee: 0.15,
};

const base = (over: Partial<MerchantApplication> = {}): MerchantApplication =>
  ({
    id: "app-1",
    ownerUserId: "rep-1",
    quoteType: "all_in_one",
    quoteLines: null,
    quoteRates: RATES,
    quoteConfig: null,
    analysis: null,
    pricingModel: "2-tier",
    customerLinkToken: null,
    business: { legalName: "Torta Palace LLC", dba: "Torta Palace" },
    ...over,
  }) as MerchantApplication;

/** A rep's request, fingerprinted the way the save path fingerprints it. */
async function pending(over: Partial<MerchantApplication> = {}): Promise<MerchantApplication> {
  const row = base(over);
  const overrides = await evaluateQuoteOverrides(row);
  return {
    ...row,
    quoteStatus: "pending_approval",
    quoteApproval: {
      overrides, fingerprint: quoteFingerprint(row, overrides),
      requestedAt: "2026-11-01T00:00:00.000Z", requestedByUserId: "rep-1",
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getEffectiveRole.mockResolvedValue({ userId: "admin-1", role: "admin", name: "Ada Admin" });
  getRateMatrix.mockResolvedValue(RATE_CARD);
  saveApplication.mockResolvedValue(undefined);
  sendQuoteApprovedEmail.mockResolvedValue({ sent: true, devUrl: null });
  getStaffRecipient.mockImplementation(async (id: string) => ({ id, email: `${id}@aioapp.com`, name: `Name ${id}` }));
});

describe("approveQuoteAction", () => {
  it("judges the fixture as one card-not-present override", async () => {
    const row = await pending();
    expect(row.quoteApproval!.overrides).toEqual([expect.objectContaining({ kind: "cnp_rate", value: 299, limit: 249 })]);
  });

  it("approves a never-sent draft as approved and emails the rep to send it", async () => {
    getApplication.mockResolvedValue(await pending());
    const result = await approveQuoteAction("app-1");

    expect(result).toMatchObject({ id: "app-1", quoteStatus: "approved", repNotified: true });
    const saved = saveApplication.mock.calls[0][1] as MerchantApplication;
    expect(saved.quoteStatus).toBe("approved");
    expect(saved.quoteApproval).toMatchObject({ requestedByUserId: "rep-1", approvedByUserId: "admin-1" });
    expect(saved.quoteApproval?.approvedAt).toEqual(expect.any(String));
    expect(sendQuoteApprovedEmail).toHaveBeenCalledWith({
      to: "rep-1@aioapp.com",
      merchantName: "Torta Palace",
      approverName: "Name admin-1",
      url: "http://localhost:3000/rep?account=app-1",
      linkLive: false,
    });
  });

  it("puts a quote whose link is already out back live (null), and says so", async () => {
    getApplication.mockResolvedValue(await pending({ customerLinkToken: "tok-live" }));
    const result = await approveQuoteAction("app-1");
    expect(result.quoteStatus).toBeNull();
    expect((saveApplication.mock.calls[0][1] as MerchantApplication).quoteStatus).toBeNull();
    expect(sendQuoteApprovedEmail.mock.calls[0][0].linkLive).toBe(true);
  });

  it("closes the request's HubSpot ticket, and still approves if that fails", async () => {
    const row = await pending();
    getApplication.mockResolvedValue({ ...row, quoteApproval: { ...row.quoteApproval!, ticketId: "ticket-9" } });
    await approveQuoteAction("app-1");
    expect(closeApprovalTicket).toHaveBeenCalledWith("ticket-9");

    closeApprovalTicket.mockRejectedValue(new Error("MISSING_SCOPES"));
    await expect(approveQuoteAction("app-1")).resolves.toMatchObject({ quoteStatus: "approved" });
  });

  it("refuses when the quote changed since the request (stale fingerprint), saving nothing", async () => {
    const row = await pending();
    getApplication.mockResolvedValue({ ...row, quoteRates: { ...RATES, cardNotPresentRate: 0.0319 } });
    await expect(approveQuoteAction("app-1")).rejects.toThrow(/changed since approval was requested/);
    expect(saveApplication).not.toHaveBeenCalled();
    expect(sendQuoteApprovedEmail).not.toHaveBeenCalled();
  });

  it("refuses a non-admin", async () => {
    getEffectiveRole.mockResolvedValue({ userId: "rep-1", role: "rep", name: "Rita" });
    getApplication.mockResolvedValue(await pending());
    await expect(approveQuoteAction("app-1")).rejects.toThrow("Admin only");
    expect(saveApplication).not.toHaveBeenCalled();
  });

  it("refuses a quote that isn't waiting on approval", async () => {
    getApplication.mockResolvedValue({ ...(await pending()), quoteStatus: "draft" });
    await expect(approveQuoteAction("app-1")).rejects.toThrow(/isn't waiting on an approval/);
    expect(saveApplication).not.toHaveBeenCalled();
  });

  it("still approves when the rep's email fails — it is best-effort", async () => {
    sendQuoteApprovedEmail.mockRejectedValue(new Error("Graph down"));
    getApplication.mockResolvedValue(await pending());
    await expect(approveQuoteAction("app-1")).resolves.toMatchObject({ quoteStatus: "approved", repNotified: false });
    expect(saveApplication).toHaveBeenCalledTimes(1);
  });
});

// "Remove from Hardware Commissions" (2026-12-03, product owner: "It needs to
// be gated by approval"). Judged off the PERSISTED lines, so the save, the
// approval and the publish gate agree.
describe("a line removed from hardware commissions", () => {
  const POS: QuoteLine = {
    hubspotProductId: "217445755632", name: "POS Unit", qty: 1, unitPrice: 749,
    billingFrequency: "one_time", productType: "inventory",
  };
  const ticked = { ...POS, excludeFromHardwareCommission: true };
  // No rates: nothing rate-side is judged, so the line half is all there is.
  const row = (lines: QuoteLine[]) => base({ quoteRates: null, quoteLines: lines });

  it("is a commission_exclusion override on the saved row", async () => {
    expect(await evaluateQuoteOverrides(row([ticked]))).toEqual([{
      kind: "commission_exclusion", productId: "217445755632", productName: "POS Unit",
      message: "POS Unit: removed from hardware commissions", value: 1, limit: 0,
    }]);
    expect(await evaluateQuoteOverrides(row([POS]))).toEqual([]);
  });

  it("changes the fingerprint when ticked or unticked, so an approval stops covering it", async () => {
    const on = row([ticked]);
    const off = row([POS]);
    const onOverrides = await evaluateQuoteOverrides(on);
    expect(quoteFingerprint(on, onOverrides)).not.toBe(quoteFingerprint(off, []));
    // Even with the override list held fixed, the line itself is in the hash.
    expect(quoteFingerprint(on, onOverrides)).not.toBe(quoteFingerprint(off, onOverrides));

    const approval = {
      overrides: onOverrides, fingerprint: quoteFingerprint(on, onOverrides),
      requestedAt: "2026-12-03T00:00:00.000Z", requestedByUserId: "rep-1",
      approvedAt: "2026-12-03T01:00:00.000Z", approvedByUserId: "admin-1",
    };
    expect(approvalCovers({ ...on, quoteApproval: approval }, onOverrides)).toBe(true);
    // Unticked since: the approval no longer covers what is on the row.
    expect(approvalCovers({ ...off, quoteApproval: approval }, await evaluateQuoteOverrides(off))).toBe(false);
    // An approval given before the tick doesn't cover it either.
    const before = { ...approval, overrides: [], fingerprint: quoteFingerprint(off, []) };
    expect(approvalCovers({ ...on, quoteApproval: before }, onOverrides)).toBe(false);
  });

  it("is approved by an admin, and refused if the tick changed after the request", async () => {
    getApplication.mockResolvedValue(await pending({ quoteRates: null, quoteLines: [ticked] }));
    await expect(approveQuoteAction("app-1")).resolves.toMatchObject({ quoteStatus: "approved" });

    vi.clearAllMocks();
    const requested = await pending({ quoteRates: null, quoteLines: [ticked] });
    getApplication.mockResolvedValue({ ...requested, quoteLines: [POS] });
    await expect(approveQuoteAction("app-1")).rejects.toThrow(/changed since approval was requested/);
    expect(saveApplication).not.toHaveBeenCalled();
  });
});
