import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HubspotDeal } from "@/lib/adapters/hubspot";
import type { DealAccount } from "@/lib/hubspotDeal";

// openProspectFromDealAction — what the EasyOB Link on a HubSpot deal opens.
// Under test: a deal that already has an EasyOB account opens that account
// instead of a blank quote form, and each way the deal and the account can
// disagree (deal deleted in HubSpot, another rep's account, two accounts on
// one deal) comes back as its own error that names the account.

const getEffectiveRole = vi.fn();
const getDealById = vi.fn();
const getDeletedDeal = vi.fn();
const getCompanyProfile = vi.fn();
const listDealContacts = vi.fn();
const listCompanyContacts = vi.fn();
const findAccountsByDealId = vi.fn();
const resolveDealForCompany = vi.fn();

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/getEffectiveRole", () => ({ getEffectiveRole }));
vi.mock("@/lib/storage/postgresAdapter", () => ({ postgresStorage: {} }));
vi.mock("@/lib/adapters/hubspot", async importOriginal => {
  const real = await importOriginal<typeof import("@/lib/adapters/hubspot")>();
  return {
    parseDealIdInput: real.parseDealIdInput,
    mergeDealAndCompanyContacts: real.mergeDealAndCompanyContacts,
    getDealById, getDeletedDeal, getCompanyProfile, listDealContacts, listCompanyContacts,
  };
});
vi.mock("@/lib/hubspotDeal", () => ({ findAccountsByDealId, resolveDealForCompany }));
vi.mock("@/lib/adapters/email", () => ({}));
vi.mock("@/lib/adapters/sms", () => ({}));
vi.mock("@/lib/actions/catalog", () => ({}));
vi.mock("@/lib/billing/publishBillingQuote", () => ({}));
vi.mock("@/lib/actions/pricing", () => ({}));
vi.mock("@/lib/actions/rateMatrix", () => ({}));
vi.mock("@/lib/staff", () => ({}));
vi.mock("@/lib/db/client", () => ({ db: {} }));

const { openProspectFromDealAction } = await import("@/lib/actions/prospects");

const REP = { role: "rep", userId: "rep-1", name: "Jane Rep", isDebug: false };
const ADMIN = { role: "admin", userId: "admin-1", name: "Cole Admin", isDebug: false };

function deal(over: Partial<HubspotDeal> = {}): HubspotDeal {
  return {
    id: "123", name: "Torta Palace / Deal - 1", pipelineId: "default", stageId: "2717103849",
    stageLabel: "Discovery Meeting", amount: 12000, createdAt: "2026-09-01T00:00:00.000Z",
    closed: false, won: false, companyIds: ["c-1"], ...over,
  };
}

function account(over: Partial<DealAccount> = {}): DealAccount {
  return {
    id: "app-1", name: "Torta Palace", stage: "quote_sent", ownerUserId: "rep-1",
    ownerName: "Jane Rep", createdAt: "2026-12-03T12:00:00.000Z", ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getEffectiveRole.mockResolvedValue(REP);
  findAccountsByDealId.mockResolvedValue([]);
  getDealById.mockResolvedValue(deal());
  getDeletedDeal.mockResolvedValue(null);
});

describe("openProspectFromDealAction — the deal already has an account", () => {
  it("sends the owning rep to the account on the rep dashboard", async () => {
    findAccountsByDealId.mockResolvedValue([account()]);
    const res = await openProspectFromDealAction("https://app.hubspot.com/contacts/1/record/0-3/123");
    expect(findAccountsByDealId).toHaveBeenCalledWith("123");
    expect(res).toMatchObject({ ok: false, code: "existing_account", redirectTo: "/rep?account=app-1" });
    expect(resolveDealForCompany).not.toHaveBeenCalled();
  });

  it("sends an admin to the admin dashboard, whoever owns the account", async () => {
    getEffectiveRole.mockResolvedValue(ADMIN);
    findAccountsByDealId.mockResolvedValue([account({ ownerUserId: "rep-2" })]);
    const res = await openProspectFromDealAction("123");
    expect(res).toMatchObject({ code: "existing_account", redirectTo: "/admin?view=accounts&account=app-1" });
  });

  it("still opens the account when HubSpot is down", async () => {
    findAccountsByDealId.mockResolvedValue([account()]);
    getDealById.mockRejectedValue(new Error("HubSpot 503"));
    const res = await openProspectFromDealAction("123");
    expect(res).toMatchObject({ code: "existing_account", redirectTo: "/rep?account=app-1" });
  });

  it("tells a rep whose account it is instead of redirecting them to one they can't see", async () => {
    findAccountsByDealId.mockResolvedValue([account({ ownerUserId: "rep-2", ownerName: "Sam Other" })]);
    const res = await openProspectFromDealAction("123");
    expect(res).toMatchObject({ ok: false, code: "not_your_account" });
    expect(res.ok === false && res.redirectTo).toBeFalsy();
    expect(res.ok === false && res.message).toContain("Sam Other");
    expect(res.ok === false && res.message).toContain("Torta Palace");
  });

  it("refuses to pick between two accounts on one deal and names both", async () => {
    findAccountsByDealId.mockResolvedValue([account(), account({ id: "app-2", name: "Torta Palace 2" })]);
    const res = await openProspectFromDealAction("123");
    expect(res).toMatchObject({ ok: false, code: "duplicate_accounts" });
    expect(res.ok === false && res.message).toMatch(/Torta Palace'.*Torta Palace 2'/);
  });
});

describe("openProspectFromDealAction — the deal is gone from HubSpot", () => {
  it("names the deleted deal, the date, and the account still pointing at it, with a link", async () => {
    getDealById.mockResolvedValue(null);
    getDeletedDeal.mockResolvedValue({ id: "123", name: "Torta Palace / Deal - 1", archivedAt: "2026-12-15T15:00:00.000Z" });
    findAccountsByDealId.mockResolvedValue([account()]);
    const res = await openProspectFromDealAction("123");
    expect(res).toMatchObject({ ok: false, code: "deal_deleted", accountUrl: "/rep?account=app-1" });
    const message = res.ok === false ? res.message : "";
    expect(message).toContain("was deleted on Dec 15, 2026");
    expect(message).toContain("'Torta Palace' (Jane Rep's account, stage quote sent");
    expect(message).toContain("Restore the deal");
  });

  it("gives no link to a rep who doesn't own the orphaned account", async () => {
    getDealById.mockResolvedValue(null);
    findAccountsByDealId.mockResolvedValue([account({ ownerUserId: "rep-2" })]);
    const res = await openProspectFromDealAction("123");
    expect(res).toMatchObject({ code: "deal_deleted" });
    expect(res.ok === false && res.accountUrl).toBeUndefined();
    expect(res.ok === false && res.message).toContain("not even a deleted one");
  });

  it("says when neither HubSpot nor EasyOB has anything for the deal", async () => {
    getDealById.mockResolvedValue(null);
    const res = await openProspectFromDealAction("123");
    expect(res).toMatchObject({ ok: false, code: "not_found" });
    expect(res.ok === false && res.message).toContain("No EasyOB account uses this deal either");
  });
});

describe("openProspectFromDealAction — other failures", () => {
  it("explains a paste that isn't a deal link", async () => {
    const res = await openProspectFromDealAction("torta palace");
    expect(res).toMatchObject({ ok: false, code: "not_found" });
    expect(res.ok === false && res.message).toContain("/record/0-3/");
    expect(findAccountsByDealId).not.toHaveBeenCalled();
  });

  it("reports a database failure without guessing", async () => {
    findAccountsByDealId.mockRejectedValue(new Error("connection reset"));
    const res = await openProspectFromDealAction("123");
    expect(res).toMatchObject({ ok: false, code: "storage_error" });
    expect(res.ok === false && res.message).toContain("connection reset");
  });

  it("reports HubSpot's own error when there's no account to fall back on", async () => {
    getDealById.mockRejectedValue(new Error("HubSpot 503"));
    const res = await openProspectFromDealAction("123");
    expect(res).toMatchObject({ ok: false, code: "hubspot_error" });
    expect(res.ok === false && res.message).toContain("HubSpot 503");
  });
});
