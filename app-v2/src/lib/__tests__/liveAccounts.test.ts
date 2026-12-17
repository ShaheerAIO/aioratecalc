import { describe, expect, it } from "vitest";
import {
  TENANT_COMPANY_OVERRIDES,
  addressesAgree,
  billingNote,
  buildLiveAccounts,
  namesDisagree,
  subscriptionKinds,
  classifySubscription,
  extractTenantNumber,
  matchTenantById,
  matchTenantByName,
  nameSimilarity,
  marketingDiscovery,
  suggestedFixText,
  tenantsNeedingNameSearch,
  type AioBusiness,
  type CompanyRecord,
  type LiveAccountsInput,
  type MeetingRecord,
  type SubscriptionRecord,
  type TenantActivity,
} from "@/lib/liveAccounts";

const company = (id: string, name: string, props: Record<string, string | null> = {}): CompanyRecord => ({
  id,
  properties: { name, ...props },
});

let subSeq = 0;
const sub = (companyId: string, name: string, status = "active"): SubscriptionRecord => ({
  id: `s${++subSeq}`,
  name,
  status,
  frequency: "monthly",
  lastPaymentDate: null,
  lastPaymentStatus: null,
  companyIds: [companyId],
});

describe("billingNote", () => {
  it("shows the deal's Billing Notes only for delayed or troubled subscriptions", () => {
    const active = { ...sub("c1", "AIO All-in-One Platform"), dealBillingNotes: ["Standard billing"] };
    expect(billingNote([active])).toBeNull();
    const scheduled = { ...sub("c1", "AIO All-in-One Platform", "scheduled"), dealBillingNotes: ["Free first month, bill from Jan 5"] };
    const unpaid = { ...sub("c1", "AIO Marketing Platform", "unpaid"), dealBillingNotes: ["Free first month, bill from Jan 5", "Waiting on new ACH form"] };
    expect(billingNote([active, scheduled, unpaid])).toBe("Free first month, bill from Jan 5\nWaiting on new ACH form");
  });

  it("is null when the deal has no Billing Notes", () => {
    expect(billingNote([sub("c1", "AIO All-in-One Platform", "scheduled")])).toBeNull();
  });
});

const act = (tenantId: string, txCount: number, volume = txCount * 10): TenantActivity => ({
  tenantId,
  txCount,
  volume,
  lastTxDate: "2026-11-16",
});

const meeting = (activityType: string, outcome: string, title = "Call"): MeetingRecord => ({
  id: `${activityType}-${outcome}-${title}`,
  title,
  activityType,
  outcome,
  startTime: "2026-10-01T15:00:00Z",
});

const business = (id: string, businessName: string, restaurants: { name: string; city?: string }[] = []): AioBusiness => ({
  id,
  businessName,
  restaurants: restaurants.map(r => ({ name: r.name, address: null, city: r.city ?? null })),
});

function input(partial: Partial<LiveAccountsInput>): LiveAccountsInput {
  return {
    activity: [],
    companies: [],
    subscriptions: [],
    aioBusinesses: [],
    nameCandidates: new Map(),
    meetingsByCompany: new Map(),
    overrides: {},
    ...partial,
  };
}

describe("classifySubscription", () => {
  it.each([
    ["AIO Platform - Monthly", "ordering"],
    ["All-in-One Bundle", "ordering"],
    ["Order & Pay", "ordering"],
    ["Pre Auth Platform", "ordering"],
    ["Food Truck Plan", "ordering"],
    ["Billing Migration", "ordering"],
    ["Marketing Partial Ordering", "ordering"],
    ["AIO Marketing Platform - Growth", "marketing"],
    ["Payroll - AIO Platform (Per Person)", "other"],
    ["Monthly Hardware Payment", "other"],
    ["AIO App Investor", "other"],
    [null, "other"],
  ])("%s → %s", (name, kind) => {
    expect(classifySubscription(name)).toBe(kind);
  });
});

describe("extractTenantNumber", () => {
  it("reads prod-1024, 1024 and padded values", () => {
    expect(extractTenantNumber("prod-1024")).toBe("1024");
    expect(extractTenantNumber("1024")).toBe("1024");
    expect(extractTenantNumber(" 0042 ")).toBe("42");
  });
  it("ignores stage tenants and blanks", () => {
    expect(extractTenantNumber("4 (Stage)")).toBeNull();
    expect(extractTenantNumber("4 (stage)")).toBeNull();
    expect(extractTenantNumber("")).toBeNull();
    expect(extractTenantNumber(null)).toBeNull();
    expect(extractTenantNumber("n/a")).toBeNull();
  });
});

describe("matching", () => {
  it("an override wins over a tenant-id match", () => {
    const companies = [company("A", "Alpha", { tenant_id: "prod-10" })];
    expect(matchTenantById("10", companies, { "10": "B" })).toMatchObject({ kind: "override", companyId: "B" });
  });

  it("matches on tenant_id or the migrated property", () => {
    const companies = [
      company("A", "Alpha", { tenant_id: "prod-10" }),
      company("B", "Beta", { migrated_00nfi00000bnezluan: "20" }),
    ];
    expect(matchTenantById("10", companies, {})).toMatchObject({ kind: "id", companyId: "A" });
    expect(matchTenantById("20", companies, {})).toMatchObject({ kind: "id", companyId: "B" });
  });

  it("tenant_id wins over the migrated property; the migrated one is only a fallback", () => {
    const companies = [company("A", "Alpha", { tenant_id: "prod-1297", migrated_00nfi00000bnezluan: "1252" })];
    expect(matchTenantById("1297", companies, {})).toMatchObject({ kind: "id", companyId: "A" });
    expect(matchTenantById("1252", companies, {}).kind).toBe("none");
    const stage = [company("B", "Beta", { tenant_id: "4 (Stage)", migrated_00nfi00000bnezluan: "9" })];
    expect(matchTenantById("9", stage, {})).toMatchObject({ kind: "id", companyId: "B" });
  });

  it("two companies with the same tenant id are ambiguous", () => {
    const companies = [company("A", "Alpha", { tenant_id: "10" }), company("B", "Beta", { migrated_00nfi00000bnezluan: "prod-10" })];
    const m = matchTenantById("10", companies, {});
    expect(m.kind).toBe("ambiguous");
    expect(m.candidates.map(c => c.id)).toEqual(["A", "B"]);
  });

  it("never matches on Adyen store numbers or other numeric properties", () => {
    const companies = [company("A", "Store 1500", { mid: "1500", store_number: "1500", adyen_store_reference: "1500" })];
    expect(matchTenantById("1500", companies, {}).kind).toBe("none");
  });

  it("a stage tenant id never matches", () => {
    expect(matchTenantById("4", [company("A", "Alpha", { tenant_id: "4 (Stage)" })], {}).kind).toBe("none");
  });

  it("an id match beats a better name match", () => {
    const companies = [company("A", "Something Else", { tenant_id: "10" }), company("B", "Lajevard Eats")];
    const r = buildLiveAccounts(input({
      activity: [act("10", 5)],
      companies,
      aioBusinesses: [business("10", "Lajevard Eats")],
      subscriptions: [sub("A", "AIO Platform"), sub("B", "AIO Platform")],
    }));
    expect(r.buckets.live_ordering.map(x => x.companyId)).toEqual(["A"]);
    expect(r.buckets.paying_no_tenant.map(x => x.companyId)).toEqual(["B"]);
  });

  it("name similarity strips accents, punctuation and filler words", () => {
    expect(nameSimilarity("Café Olé Kitchen, LLC", "cafe ole")).toBe(1);
    expect(nameSimilarity("The Taco Spot", "Taco Spot Grill")).toBe(1);
    expect(nameSimilarity("Joe's Pizza", "Pizza Palace")).toBeLessThan(0.6);
  });

  it("name match prefers the company in the restaurant's city", () => {
    const b = business("10", "Taco Spot", [{ name: "Taco Spot", city: "Austin" }]);
    const m = matchTenantByName(b, [
      company("X", "Taco Spot", { city: "Dallas" }),
      company("Y", "Taco Spot", { city: "Austin" }),
    ]);
    expect(m).toMatchObject({ kind: "name", companyId: "Y", cityMatch: true });
    expect(m.candidates.map(c => c.id)).toEqual(["X"]);
  });

  it("only unclaimed tenants need a name search", () => {
    const companies = [company("A", "Alpha", { tenant_id: "10" })];
    expect(tenantsNeedingNameSearch([act("10", 1), act("11", 1), act("12", 1)], companies, { "12": "Z" })).toEqual(["11"]);
  });

  it("ships the verified overrides", () => {
    expect(TENANT_COMPANY_OVERRIDES["4"]).toBe("249636969203");
    expect(TENANT_COMPANY_OVERRIDES["2105"]).toBe("343255732971");
    expect(Object.keys(TENANT_COMPANY_OVERRIDES)).toHaveLength(11);
  });
});

describe("marketing discovery", () => {
  const live = (type: string, outcome: string, title?: string) => marketingDiscovery([meeting(type, outcome, title)]) !== null;

  it("counts a completed Marketing Discovery or Marketing Catchup, whatever the title", () => {
    expect(live("Marketing Discovery", "COMPLETED")).toBe(true);
    expect(live("Marketing Catchup", "COMPLETED", "(no title)")).toBe(true);
    expect(live("Marketing Discovery", "SCHEDULED")).toBe(false);
    expect(live("Marketing Catchup", "NO_SHOW")).toBe(false);
  });

  it("counts completed untyped marketing sessions by title (real titles from HubSpot)", () => {
    expect(live("", "COMPLETED", "AIO Marketing Onboarding | Entre Comales")).toBe(true);
    expect(live("", "COMPLETED", "Marketing Meeting - El Paladar")).toBe(true);
    expect(live("", "COMPLETED", "BrandBook Review Meeting - Pop Haus")).toBe(true);
    expect(live("", "COMPLETED", "Pop Haus - Marketing Catchup")).toBe(true);
    expect(live("", "SCHEDULED", "AIO Marketing Onboarding | Vietnoms")).toBe(false);
  });

  it("does not count pre-sale or generic meetings", () => {
    // The sales discovery, even when its title says marketing.
    expect(live("Discovery Meeting", "COMPLETED", "Fog of London <> AIO Marketing Discovery Meeting")).toBe(false);
    expect(live("", "COMPLETED", "Underdogs Cantina <> AIO Marketing Suite")).toBe(false);
    expect(live("", "COMPLETED", "AIO | Marketing Suite Meeting | Pulcinella Pizza & Pasta")).toBe(false);
    expect(live("Onboarding Call", "COMPLETED", "AIO Onboarding Call for Underdogs Cantina")).toBe(false);
    expect(live("", "COMPLETED", "Declined: AIO Marketing Onboarding | Entre Comales")).toBe(false);
  });

  it("counts the missed calls found 2026-12-11", () => {
    expect(live("Marketing OB Call", "COMPLETED", "Vons Chicken + TOB | AIO Marketing Onboarding")).toBe(true);
    expect(live("Discovery Meeting", "COMPLETED", "Marketing OB Call with Roast & Toast Cafe")).toBe(true);
    expect(live("", "COMPLETED", "Sam's Pita and Kabab Discovery Call X Marketing Expert")).toBe(true);
    expect(live("", "COMPLETED", "Sammy G's Pizzeria X AIO Marketing")).toBe(true);
    expect(live("Marketing OB Call", "NO_SHOW", "Marketing OB Call with Roast & Toast Cafe")).toBe(false);
  });

  it("counts a past recurring catchup with no outcome, not a future one", () => {
    const now = new Date("2026-12-11T00:00:00Z");
    const catchup = (startTime: string) => ({ ...meeting("", "", "LGCRC Marketing Catchup"), outcome: null, startTime });
    expect(marketingDiscovery([catchup("2026-12-08T17:00:00Z")], now)).not.toBeNull();
    expect(marketingDiscovery([catchup("2026-12-22T17:00:00Z")], now)).toBeNull();
    expect(marketingDiscovery([{ ...catchup("2026-12-08T17:00:00Z"), outcome: "SCHEDULED" }], now)).toBeNull();
    expect(marketingDiscovery([{ ...meeting("", "", "AIO | Marketing Suite Meeting | Telua"), outcome: null }], now)).toBeNull();
  });

  it("returns the latest qualifying session", () => {
    const m = marketingDiscovery([
      { ...meeting("Marketing Catchup", "COMPLETED", "first"), startTime: "2026-10-01T00:00:00Z" },
      { ...meeting("Marketing Catchup", "COMPLETED", "second"), startTime: "2026-11-01T00:00:00Z" },
    ]);
    expect(m?.title).toBe("second");
  });
});

describe("buildLiveAccounts buckets", () => {
  const r = buildLiveAccounts(input({
    overrides: { "70": "G" },
    activity: [act("10", 100, 5000), act("20", 3), act("30", 7), act("70", 9), act("80", 4)],
    companies: [
      company("A", "Live Ordering Co", { tenant_id: "prod-10" }),
      company("B", "Live Marketing Co"),
      company("C", "Transacting Free Co", { tenant_id: "20" }),
      company("D", "Paying Idle Co", { tenant_id: "40" }),
      company("E", "No Tenant Co"),
      company("F", "Catchup Co"),
      company("G", "Override Co", { tenant_id: "71" }),
      company("H", "Payroll Only Co"),
      company("I", "No Discovery Co"),
      company("J", "Dup One", { tenant_id: "30" }),
      company("K", "Dup Two", { tenant_id: "prod-30" }),
      company("L", "Bean Counter"),
    ],
    aioBusinesses: [business("80", "Bean Counter Cafe")],
    subscriptions: [
      sub("A", "AIO Platform"),
      sub("B", "AIO Marketing Platform - Pro"),
      sub("D", "Order & Pay"),
      sub("E", "Food Truck"),
      sub("F", "AIO Marketing Platform"),
      sub("G", "AIO Platform"),
      sub("H", "Payroll - AIO Platform (Per Person)"),
      sub("I", "AIO Marketing Platform"),
      sub("C", "AIO Platform", "canceled"),
    ],
    meetingsByCompany: new Map([
      ["B", [meeting("Marketing Discovery", "COMPLETED", "Kickoff")]],
      ["F", [meeting("Marketing Catchup", "COMPLETED")]],
      ["I", [meeting("Discovery Meeting", "COMPLETED", "AIO Marketing discovery")]],
    ]),
  }));
  const ids = (b: keyof typeof r.buckets) => r.buckets[b].map(x => x.companyId ?? `tenant:${x.tenantIds[0]}`);

  it("1 live ordering: paying platform + transactions (incl. via override)", () => {
    expect(ids("live_ordering")).toEqual(["A", "G"]);
    expect(r.buckets.live_ordering.find(x => x.companyId === "G")!.match).toBe("override");
    expect(r.buckets.live_ordering[0]).toMatchObject({ txCount: 100, volume: 5000, match: "tenant id" });
  });
  it("2 live marketing: Marketing Discovery or a later Marketing Catchup", () => {
    expect(ids("live_marketing").sort()).toEqual(["B", "F"]);
    expect(r.buckets.live_marketing.find(x => x.companyId === "B")!.discovery).toContain("Marketing Discovery");
  });
  it("3 transacting, not paying: canceled company, ambiguous and name-only", () => {
    const rows = r.buckets.transacting_not_paying;
    expect(rows.map(x => [x.tenantIds[0], x.match])).toEqual(
      expect.arrayContaining([["20", "tenant id"], ["30", "ambiguous"], ["80", "name match — suggested"]]),
    );
    expect(rows).toHaveLength(3);
    expect(rows.find(x => x.tenantIds[0] === "30")!.candidates.map(c => c.id)).toEqual(["J", "K"]);
    expect(rows.find(x => x.tenantIds[0] === "80")!.companyId).toBe("L");
  });
  it("4 paying, no transactions", () => {
    expect(ids("paying_no_transactions")).toEqual(["D"]);
  });
  it("5 paying, no tenant id", () => {
    expect(ids("paying_no_tenant")).toEqual(["E"]);
  });
  it("6 marketing without discovery (a sales Discovery Meeting doesn't count)", () => {
    expect(ids("marketing_no_discovery")).toEqual(["I"]);
  });
  it("7 other subscription only (Payroll is other)", () => {
    expect(ids("other_only")).toEqual(["H"]);
  });

  it("suggests fixes for override and name matches, not for clean id matches", () => {
    const texts = Object.fromEntries(r.fixes.map(f => [f.companyId, f.text]));
    expect(texts.G).toBe("Tenant Id is 71 → should be 70");
    expect(texts.L).toBe("Set Tenant Id = 80 (name match — verify first)");
    expect(texts.A).toBeUndefined();
    expect(texts.C).toBeUndefined();
  });
});

describe("suggested fixes", () => {
  it("formats", () => {
    expect(suggestedFixText("2071", "2033")).toBe("Tenant Id is 2071 → should be 2033");
    expect(suggestedFixText(null, "1987")).toBe("Set Tenant Id = 1987");
  });

  it("flags a company whose tenant id disagrees with its override", () => {
    const r = buildLiveAccounts(input({
      overrides: { "2033": "A" },
      activity: [act("2033", 5)],
      companies: [company("A", "Alpha", { tenant_id: "prod-2071" })],
      subscriptions: [sub("A", "AIO Platform")],
    }));
    expect(r.fixes.map(f => f.text)).toEqual(["Tenant Id is prod-2071 → should be 2033"]);
  });

  it("asks to set a blank tenant id on an override company, and shows a stage value as stored", () => {
    const r = buildLiveAccounts(input({
      overrides: { "1924": "A", "4": "B" },
      activity: [act("1924", 5), act("4", 2)],
      companies: [company("A", "Alpha"), company("B", "Beta", { tenant_id: "4 (Stage)" })],
      subscriptions: [sub("A", "AIO Platform"), sub("B", "AIO Platform")],
    }));
    const texts = Object.fromEntries(r.fixes.map(f => [f.companyId, f.text]));
    expect(texts.A).toBe("Set Tenant Id = 1924");
    expect(texts.B).toBe("Tenant Id is 4 (Stage) → should be 4");
  });
});

describe("transacting without an active platform subscription (2026-12-11)", () => {
  const r = buildLiveAccounts(input({
    activity: [act("1", 10), act("2", 10), act("3", 10), act("4", 10), act("5", 10)],
    companies: [
      company("S", "Signed Co", { tenant_id: "1" }),
      company("U", "Unpaid Co", { tenant_id: "2" }),
      company("P", "Paused Co", { tenant_id: "3" }),
      company("X", "Canceled Co", { tenant_id: "4" }),
      company("B", "Both Co", { tenant_id: "5" }),
    ],
    subscriptions: [
      { ...sub("S", "All-in-One Platform", "scheduled"), startDate: "2027-01-14", paymentMethod: "ACH - 1234" },
      { ...sub("U", "All-in-One Platform", "unpaid"), paymentMethod: "ACH - 9", lastPaymentStatus: "processing" },
      sub("P", "AIO Platform", "paused"),
      sub("X", "AIO Platform", "canceled"),
      sub("B", "AIO Platform", "unpaid"),
      sub("B", "All-in-One Platform", "scheduled"),
    ],
  }));
  const tenants = (b: keyof typeof r.buckets) => r.buckets[b].map(x => x.tenantIds[0]).sort();

  it("scheduled → signed, billing starts later (wins over unpaid)", () => {
    expect(tenants("signed_billing_pending")).toEqual(["1", "5"]);
    expect(r.buckets.signed_billing_pending.find(x => x.tenantIds[0] === "1")!.subscriptions)
      .toBe("All-in-One Platform (scheduled, starts 2027-01-14, monthly, ACH)");
  });
  it("unpaid or paused → payment issue", () => {
    expect(tenants("payment_issue")).toEqual(["2", "3"]);
    expect(r.buckets.payment_issue.find(x => x.tenantIds[0] === "2")!.subscriptions).toContain("last payment processing");
  });
  it("only canceled → not billed", () => {
    expect(tenants("transacting_not_paying")).toEqual(["4"]);
  });
});

describe("churned companies (Company Status, 2026-12-11)", () => {
  const r = buildLiveAccounts(input({
    activity: [act("1", 10), act("2", 10), act("3", 10)],
    companies: [
      company("L", "Lost Co", { tenant_id: "1", company_status: "Lost Merchant" }),
      company("P", "Paying Lost Co", { tenant_id: "2", company_status: "Lost Merchant" }),
      company("A", "Active Co", { tenant_id: "3", company_status: "Active Merchant" }),
      company("O", "Lost Opp Co", { company_status: "Lost Opportunity" }),
    ],
    subscriptions: [
      sub("L", "AIO Platform", "canceled"),
      sub("P", "AIO Platform"),
      sub("A", "AIO Platform"),
      sub("O", "All-in-One Platform"),
    ],
  }));
  const keys = (b: keyof typeof r.buckets) => r.buckets[b].map(x => x.key).sort();

  it("moves Lost Merchant / Lost Opportunity out of every live and attention bucket, one row each", () => {
    expect(keys("churned")).toEqual(["churned:1", "churned:O", "churned:P"]);
    expect(keys("live_ordering")).toEqual(["live_ordering:A"]);
    expect(r.buckets.transacting_not_paying).toHaveLength(0);
    expect(r.buckets.paying_no_tenant).toHaveLength(0);
  });
  it("says when a churned company still transacts or pays", () => {
    const paying = r.buckets.churned.find(x => x.companyId === "P")!;
    expect(paying.notes).toEqual(expect.arrayContaining([
      "HubSpot Company Status: Lost Merchant",
      "Still ran card transactions in the last 30 days",
      "Still has an active subscription",
    ]));
    expect(r.buckets.churned.find(x => x.companyId === "L")!.notes).not.toContain("Still has an active subscription");
  });
});

describe("tenant id pointing at a differently named company (2026-12-11)", () => {
  it("namesDisagree ignores spacing and accepts partial names", () => {
    expect(namesDisagree(business("1944", "House of Bagels"), "Falafelland")).toBe(true);
    expect(namesDisagree(business("2034", "Mom's Biriyani"), "MomsBiriyani")).toBe(false);
    expect(namesDisagree(business("1", "Falafelland"), "Falafelland - SF")).toBe(false);
    expect(namesDisagree(undefined, "Anything")).toBe(false);
  });

  it("addressesAgree: same street address means the same restaurant under another name", () => {
    const b: AioBusiness = { id: "1929", businessName: "Brundavan", restaurants: [{ name: "Brundavan", address: "2798 EL CAMINO REAL, SANTA CLARA, CA - 95051, USA", city: null }] };
    expect(addressesAgree(b, "2798 El Camino Real")).toBe(true);
    expect(addressesAgree(b, "2799 El Camino Real")).toBe(false);
    expect(addressesAgree(b, null)).toBe(false);
    expect(addressesAgree(b, "Suite 4")).toBe(false);
  });

  const r = buildLiveAccounts(input({
    activity: [act("44", 10), act("8", 10)],
    companies: [company("F", "Falafelland", { tenant_id: "44" }), company("G", "Good Co", { tenant_id: "8" })],
    subscriptions: [sub("F", "AIO Platform"), sub("G", "AIO Platform")],
    aioBusinesses: [business("44", "House of Bagels", [{ name: "House of Bagels" }]), business("8", "Good Co")],
  }));

  it("flags it on the row and in the fixes, without undoing the match", () => {
    const row = r.buckets.live_ordering.find(x => x.companyId === "F")!;
    expect(row.notes.join(" ")).toContain('AIO calls tenant 44 "House of Bagels"');
    expect(r.fixes.filter(f => f.source === "mismatch").map(f => [f.companyId, f.tenantId])).toEqual([["F", "44"]]);
    expect(r.buckets.live_ordering.find(x => x.companyId === "G")!.notes).toEqual([]);
  });
});

describe("customer count (2026-12-11)", () => {
  const r = buildLiveAccounts(input({
    activity: [act("1", 50), act("2", 20), act("9", 5)],
    companies: [
      company("FREE", "Free Month Co", { tenant_id: "1" }),        // live, billing delayed
      company("NEW", "New Signing Co"),                            // signed, not live yet
      company("BILLED", "Billed Co", { tenant_id: "2" }),
      company("UNPAID", "Unpaid Co"),
      company("PAUSED", "Paused Co"),
      company("LOST", "Lost Co", { company_status: "Lost Merchant" }),
      company("PAYROLL", "Payroll Co"),
      company("MKT", "Marketing Co"),
      company("GONE", "Canceled Co"),
    ],
    aioBusinesses: [business("9", "Unknown Bistro")],
    subscriptions: [
      { ...sub("FREE", "All-in-One Platform", "scheduled"), startDate: "2027-01-10" },
      { ...sub("NEW", "All-in-One Platform", "scheduled"), startDate: "2027-01-20" },
      sub("BILLED", "AIO Platform"),
      sub("BILLED", "AIO Marketing Platform"),
      sub("UNPAID", "AIO Platform", "unpaid"),
      sub("PAUSED", "AIO Platform", "paused"),
      sub("LOST", "AIO Platform"),
      sub("PAYROLL", "Payroll - AIO Platform (Per Person)"),
      sub("MKT", "AIO Marketing Platform", "scheduled"),
      sub("GONE", "AIO Platform", "canceled"),
    ],
    meetingsByCompany: new Map([["MKT", [meeting("Marketing Discovery", "COMPLETED")]]]),
  }));
  const row = (key: string) => r.customers.find(c => c.key === `customer:${key}`);

  it("counts live customers only, once each; not signed-but-not-live, paused, churned, payroll-only or canceled", () => {
    expect(r.customers.map(c => c.key.replace("customer:", "")).sort())
      .toEqual(["BILLED", "FREE", "MKT", "tenant:9"]);
    expect(r.paused.map(c => c.companyId)).toEqual(["PAUSED"]);
  });
  it("a free month (scheduled) with transactions counts, billing starts later", () => {
    expect(row("FREE")).toMatchObject({ billing: "billing_starts", billingStarts: "2027-01-10", products: ["ordering"] });
  });
  it("billed beats every other billing status", () => {
    expect(row("BILLED")).toMatchObject({ billing: "billed", products: ["ordering", "marketing"] });
  });
  it("marketing counts once a marketing session is completed, billed or not", () => {
    expect(row("MKT")).toMatchObject({ billing: "billing_starts", products: ["marketing"] });
    expect(row("MKT")!.marketingSession).toContain("Marketing Discovery");
    expect(row("BILLED")!.marketingSession).toBeNull(); // marketing subscription, no session
  });
  it("a transacting tenant with no company is its own not-billed customer", () => {
    expect(row("tenant:9")).toMatchObject({ billing: "not_billed", aioBusinessName: "Unknown Bistro" });
  });
});

describe("subscription kind from line items (2026-12-11)", () => {
  const kinds = (name: string, lineItemNames?: string[]) => [...subscriptionKinds({ name, lineItemNames })].sort();
  it("ignores the $0.50 placeholder line HubSpot names the subscription after", () => {
    expect(kinds("Billing Migration Placeholder + 1 more", ["AIO Marketing Platform", "Billing Migration Placeholder"])).toEqual(["marketing"]);
    expect(kinds("AIO Pre Auth + 2 more", ["AIO Marketing Platform", "AIO Pre Auth", "Website"])).toEqual(["marketing"]);
  });
  it("can sell both, and falls back to the name", () => {
    expect(kinds("x", ["All-in-One Platform", "AIO Marketing Platform"])).toEqual(["marketing", "ordering"]);
    expect(kinds("Billing Migration Placeholder", ["Billing Migration Placeholder"])).toEqual(["ordering"]);
    expect(kinds("AIO Platform")).toEqual(["ordering"]);
    expect(kinds("Payroll - AIO Platform (Per Person)", ["Payroll - AIO Platform (Per Person)"])).toEqual(["other"]);
  });

  it("a marketing-only company with a placeholder-named subscription is marketing, not ordering", () => {
    const r = buildLiveAccounts(input({
      companies: [company("C", "Centonove", { tenant_id: "1123" })],
      subscriptions: [{ ...sub("C", "Billing Migration Placeholder + 1 more"), lineItemNames: ["AIO Marketing Platform", "Billing Migration Placeholder"] }],
    }));
    expect(r.buckets.paying_no_transactions).toHaveLength(0);
    expect(r.buckets.marketing_no_discovery.map(x => x.companyId)).toEqual(["C"]);
    expect(r.buckets.marketing_no_discovery[0].subscriptions).toBe("AIO Marketing Platform (active, monthly)");
  });
});

describe("marketing means marketing-only (2026-12-11)", () => {
  const r = buildLiveAccounts(input({
    activity: [act("5", 100)],
    companies: [company("BOTH", "Bundle Co", { tenant_id: "5" }), company("MO", "Marketing Only Co")],
    subscriptions: [
      { ...sub("BOTH", "AIO Platform + 1 more"), lineItemNames: ["AIO Platform (1 to 3 order points)", "AIO Marketing Platform"] },
      sub("MO", "AIO Marketing Platform"),
    ],
    meetingsByCompany: new Map([
      ["BOTH", [meeting("Marketing Catchup", "COMPLETED")]],
      ["MO", [meeting("Marketing Catchup", "COMPLETED")]],
    ]),
  }));
  const row = (id: string) => r.customers.find(c => c.companyId === id)!;

  it("a transacting restaurant that also pays for marketing is ordering only, flagged as an add-on", () => {
    expect(row("BOTH")).toMatchObject({ marketingSession: null, marketingAddOn: true });
    expect(r.buckets.live_ordering.map(x => x.companyId)).toEqual(["BOTH"]);
    expect(r.buckets.live_marketing.map(x => x.companyId)).toEqual(["MO"]);
    expect(r.buckets.marketing_no_discovery).toHaveLength(0);
  });
  it("a marketing-only restaurant is marketing", () => {
    expect(row("MO")).toMatchObject({ marketingAddOn: false });
    expect(row("MO").marketingSession).toContain("Marketing Catchup");
  });
});
