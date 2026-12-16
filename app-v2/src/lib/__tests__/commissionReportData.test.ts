import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  WON_DEAL_STAGE_IDS,
  adjustmentToRow,
  dateRangeMs,
  loadCommissionCatalog,
  loadCommissionLines,
  parseCommissionFilters,
  rowToAdjustment,
  toDealContext,
  toIsoDay,
  toReportLine,
  validateAdjustment,
} from "@/lib/commissionReportData";

const ENV_KEYS = ["HUBSPOT_BILLING_PRIVATE_APP_TOKEN", "HUBSPOT_PRIVATE_APP_TOKEN"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HUBSPOT_BILLING_PRIVATE_APP_TOKEN = "billing-token";
  process.env.HUBSPOT_PRIVATE_APP_TOKEN = "crm-token";
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.unstubAllGlobals();
});

describe("parseCommissionFilters", () => {
  it("defaults to activation_date and closed-won only", () => {
    expect(parseCommissionFilters({ from: "2026-11-01", to: "2026-11-30" })).toEqual({
      ok: true, value: { from: "2026-11-01", to: "2026-11-30", dateField: "activation_date", includeOpenDeals: false },
    });
  });

  it("refuses bad dates, a reversed range and unknown fields", () => {
    expect(parseCommissionFilters({ from: "2026-11-31", to: "2026-12-01" }).ok).toBe(false);
    expect(parseCommissionFilters({ from: "11/01/2026", to: "2026-12-01" }).ok).toBe(false);
    expect(parseCommissionFilters({ from: "2026-12-01", to: "2026-11-01" }).ok).toBe(false);
    expect(parseCommissionFilters({ from: "2026-11-01", to: "2026-11-30", dateField: "createdate" }).ok).toBe(false);
    expect(parseCommissionFilters({ from: "2026-11-01", to: "2026-11-30", dateField: "toString" }).ok).toBe(false);
  });
});

describe("dates", () => {
  it("closedate days run midnight to midnight in the portal's timezone (LA)", () => {
    const { fromMs, toMs } = dateRangeMs({ from: "2026-11-01", to: "2026-11-30", dateField: "closedate" });
    expect(new Date(fromMs).toISOString()).toBe("2026-11-01T07:00:00.000Z"); // PDT until 2am Nov 1
    expect(new Date(toMs).toISOString()).toBe("2026-12-01T07:59:59.999Z");   // PST
  });

  it("date properties use UTC days", () => {
    const { fromMs, toMs } = dateRangeMs({ from: "2026-11-01", to: "2026-11-30", dateField: "signed_date" });
    expect(new Date(fromMs).toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(new Date(toMs).toISOString()).toBe("2026-11-30T23:59:59.999Z");
  });

  it("reads each HubSpot date shape as a calendar day", () => {
    expect(toIsoDay("2026-12-01T02:00:00Z", "portal")).toBe("2026-11-30");
    expect(toIsoDay("2026-11-30T17:44:08.857Z", "portal")).toBe("2026-11-30");
    expect(toIsoDay("2026-12-15", "utc")).toBe("2026-12-15");
    expect(toIsoDay("2027-01-20T04:00:00Z", "utc")).toBe("2027-01-20");
    expect(toIsoDay("1797379200000", "utc")).toBe("2026-12-16");
    expect(toIsoDay(null, "utc")).toBeNull();
    expect(toIsoDay("not a date", "portal")).toBeNull();
  });
});

describe("won stages", () => {
  it("are Closed Won and the post-win stages, not the lost ones after it", () => {
    expect(WON_DEAL_STAGE_IDS).toContain("closedwon");
    expect(WON_DEAL_STAGE_IDS).toContain("2992070353");   // Onboarding
    expect(WON_DEAL_STAGE_IDS).toContain("3452539597");   // Deal Active
    expect(WON_DEAL_STAGE_IDS).not.toContain("closedlost");
    expect(WON_DEAL_STAGE_IDS).not.toContain("3069369052"); // Churned
    expect(WON_DEAL_STAGE_IDS).not.toContain("3634617027"); // Quote Sent
  });
});

describe("toReportLine", () => {
  const owners = new Map([["165643796", "Alex Hult"]]);
  const deal = toDealContext(
    { id: "349722645222", properties: { dealname: "Baba's", dealstage: "closedwon", dealtype: "newbusiness", hubspot_owner_id: "165643796", closedate: "2026-11-30T17:33:18.366Z" } },
    "closedate",
    { id: "343221575393", name: "Baba’s Cuisine" },
    owners,
  );

  it("fills the deal half", () => {
    expect(deal).toEqual({
      companyId: "343221575393", companyName: "Baba’s Cuisine",
      dealId: "349722645222", dealName: "Baba's", dealType: "newbusiness",
      dealStage: "Closed Won", dealClosedWon: true, closeDate: "2026-11-30",
      ownerId: "165643796", ownerName: "Alex Hult",
    });
  });

  it("parses a discounted one-time line, using HubSpot's amount as net", () => {
    const line = toReportLine(deal, { id: "346218026719", properties: {
      name: "Kiosk 27\" + Payment Terminal (AMS1) and Mount ", hs_product_id: "222497165009",
      price: "2349.00", quantity: "1", amount: "0.00", hs_discount_percentage: "100",
      recurringbillingfrequency: null, hs_recurring_billing_period: null,
    } });
    expect(line).toMatchObject({
      lineItemId: "346218026719", name: "Kiosk 27\" + Payment Terminal (AMS1) and Mount",
      productId: "222497165009", unitPrice: 2349, quantity: 1, netPrice: 0, discountPct: 100, recurring: false,
      companyId: "343221575393", dealId: "349722645222",
    });
  });

  it("parses a recurring line with no discount", () => {
    const line = toReportLine(deal, { id: "1", properties: {
      name: "All-in-One Platform", hs_product_id: "343582047937", price: "399", quantity: "1", amount: "299",
      hs_discount_percentage: null, recurringbillingfrequency: "monthly",
    } });
    expect(line).toMatchObject({ unitPrice: 399, netPrice: 299, discountPct: null, recurring: true });
  });

  it("rebuilds net from price × qty × discount when amount is blank, and copes with missing fields", () => {
    expect(toReportLine(deal, { id: "2", properties: { price: "99", quantity: "3", hs_discount_percentage: "50" } }))
      .toMatchObject({ name: "(unnamed line item)", productId: null, netPrice: 148.5 });
  });

  it("a deal with no company or owner still makes lines", () => {
    const ctx = toDealContext({ id: "9", properties: { dealstage: "3634617027" } }, "closedate", null, owners);
    expect(ctx).toMatchObject({ companyId: "no-company:9", companyName: "(no company on deal)", dealClosedWon: false, dealStage: "Quote Sent", ownerId: null, ownerName: null, closeDate: null });
  });
});

describe("adjustments", () => {
  it("validates each kind and trims text", () => {
    expect(validateAdjustment({ kind: "waive_company", companyId: " 322876121807 ", reason: " Signed Sept ", scope: "hardware" }))
      .toEqual({ ok: true, value: { kind: "waive_company", companyId: "322876121807", reason: "Signed Sept", scope: "hardware" } });
    expect(validateAdjustment({ kind: "waive_line", lineItemId: "346218026719", reason: "Alex approved" }).ok).toBe(true);
    expect(validateAdjustment({ kind: "plan_override", companyId: "344355849939", plan: "marketing_only" }).ok).toBe(true);
    expect(validateAdjustment({ kind: "exclude_company", companyId: "343221575393", reason: "Paid in October" }).ok).toBe(true);
    expect(validateAdjustment({ kind: "flag", companyId: "347865930475", note: "May have churned" }).ok).toBe(true);
  });

  it("requires a reason on waivers and exclusions, a note on flags", () => {
    expect(validateAdjustment({ kind: "waive_company", companyId: "1", reason: "  ", scope: "hardware" })).toEqual({ ok: false, error: "A reason is required to waive commission." });
    expect(validateAdjustment({ kind: "waive_line", lineItemId: "1" }).ok).toBe(false);
    expect(validateAdjustment({ kind: "exclude_company", companyId: "1" }).ok).toBe(false);
    expect(validateAdjustment({ kind: "flag", companyId: "1" }).ok).toBe(false);
  });

  it("validates exclude_rep", () => {
    expect(validateAdjustment({ kind: "exclude_rep", ownerId: " 77 ", ownerName: " Jane Doe ", reason: " Left " }))
      .toEqual({ ok: true, value: { kind: "exclude_rep", ownerId: "77", ownerName: "Jane Doe", reason: "Left" } });
    expect(validateAdjustment({ kind: "exclude_rep", ownerId: "abc", ownerName: "J", reason: "r" }).ok).toBe(false);
    expect(validateAdjustment({ kind: "exclude_rep", ownerId: "77", ownerName: " ", reason: "r" }).ok).toBe(false);
    expect(validateAdjustment({ kind: "exclude_rep", ownerId: "77", ownerName: "J" }).ok).toBe(false);
  });

  it("refuses bad plans, scopes, ids and kinds", () => {
    expect(validateAdjustment({ kind: "plan_override", companyId: "1", plan: "everything" }).ok).toBe(false);
    expect(validateAdjustment({ kind: "plan_override", companyId: "1", plan: "toString" }).ok).toBe(false);
    expect(validateAdjustment({ kind: "waive_company", companyId: "1", reason: "x", scope: "platform" }).ok).toBe(false);
    expect(validateAdjustment({ kind: "flag", companyId: "abc", note: "x" }).ok).toBe(false);
    expect(validateAdjustment({ kind: "delete_everything" }).ok).toBe(false);
    expect(validateAdjustment(null).ok).toBe(false);
  });

  it("round-trips every kind through a row", () => {
    const adjustments = [
      { kind: "waive_company", companyId: "1", reason: "r", scope: "hardware_and_platform" },
      { kind: "waive_line", lineItemId: "2", reason: "r" },
      { kind: "plan_override", companyId: "3", plan: "marketing_partial" },
      { kind: "exclude_company", companyId: "4", reason: "r" },
      { kind: "flag", companyId: "5", note: "n" },
      { kind: "exclude_rep", ownerId: "77", ownerName: "Jane Doe", reason: "Left the company" },
    ] as const;
    const createdAt = new Date("2026-12-16T12:00:00Z");
    for (const adj of adjustments) {
      const row = { id: "00000000-0000-0000-0000-000000000001", ...adjustmentToRow(adj), createdBy: "seed", createdAt, deletedAt: null };
      expect(rowToAdjustment(row)).toEqual({ ...adj, id: row.id, createdBy: "seed", createdAt: createdAt.toISOString() });
    }
    expect(adjustmentToRow(adjustments[4])).toEqual({ kind: "flag", companyId: "5", lineItemId: null, plan: null, scope: null, reason: "n", ownerId: null, ownerName: null });
  });

  it("drops a stored row that no longer validates", () => {
    const row = { id: "x", kind: "plan_override", companyId: "1", lineItemId: null, plan: "retired_plan", scope: null, reason: null, ownerId: null, ownerName: null, createdBy: "seed", createdAt: new Date(), deletedAt: null };
    expect(rowToAdjustment(row)).toBeNull();
  });
});

// ── Loader, with fetch mocked ───────────────────────────────────────────────

type Call = { url: string; method: string; body: Record<string, unknown> | null };

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function mockHubspot(route: (c: Call) => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const c = { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(c);
    return route(c);
  }));
  return calls;
}

/** Every HubSpot call is a GET, a /search POST or a batch /read POST. */
function expectReadOnly(calls: Call[]) {
  for (const c of calls) {
    const ok = c.method === "GET" || (c.method === "POST" && (/\/search$/.test(c.url) || /\/batch\/read(\?|$)/.test(c.url)));
    expect(ok, `${c.method} ${c.url}`).toBe(true);
  }
}

describe("loadCommissionLines", () => {
  it("searches won deals in range, joins company, owner and line items, read-only", async () => {
    const calls = mockHubspot(c => {
      if (c.url.endsWith("/crm/v3/objects/deals/search")) {
        return json({
          total: 2,
          results: [
            { id: "d1", properties: { dealname: "Deal 1", dealstage: "closedwon", dealtype: "newbusiness", hubspot_owner_id: "o1", closedate: "2026-11-10T18:00:00Z" } },
            { id: "d2", properties: { dealname: "Deal 2", dealstage: "2992070353", dealtype: "Upsell", hubspot_owner_id: "o2", closedate: "2026-11-11T18:00:00Z" } },
          ],
        });
      }
      if (c.url.includes("/crm/v4/associations/deals/companies/batch/read")) {
        return json({ results: [
          { from: { id: "d1" }, to: [{ toObjectId: 11, associationTypes: [{ typeId: 341 }] }, { toObjectId: 12, associationTypes: [{ typeId: 5 }, { typeId: 341 }] }] },
          { from: { id: "d2" }, to: [{ toObjectId: 13, associationTypes: [{ typeId: 341 }] }] },
        ] }, 207);
      }
      if (c.url.includes("/crm/v4/associations/deals/line_items/batch/read")) {
        return json({ results: [{ from: { id: "d1" }, to: [{ toObjectId: 101 }, { toObjectId: 102 }] }, { from: { id: "d2" }, to: [{ toObjectId: 201 }] }] });
      }
      if (c.url.includes("/crm/v3/owners/")) {
        const archived = c.url.includes("archived=true");
        return json({ results: archived ? [{ id: "o2", email: "gone@aioapp.com", firstName: null, lastName: null }] : [{ id: "o1", email: "a@aioapp.com", firstName: "Alex", lastName: "Hult" }] });
      }
      if (c.url.endsWith("/crm/v3/properties/deals/dealtype")) {
        return json({ options: [{ value: "newbusiness", label: "New Customer" }, { value: "Upsell", label: "Upsell" }, { value: "old", label: "Old", hidden: true }] });
      }
      if (c.url.endsWith("/crm/v3/objects/companies/batch/read")) {
        return json({ results: [{ id: "12", properties: { name: "Primary Co" } }, { id: "13", properties: { name: "Other Co" } }] });
      }
      if (c.url.endsWith("/crm/v3/objects/line_items/batch/read")) {
        return json({ results: [
          { id: "101", properties: { name: "POS", hs_product_id: "p1", price: "749", quantity: "1", amount: "749" } },
          { id: "102", properties: { name: "Platform", hs_product_id: "p2", price: "399", quantity: "1", amount: "399", recurringbillingfrequency: "monthly" } },
          { id: "201", properties: { name: "KDS", hs_product_id: "p3", price: "399", quantity: "2", amount: "399", hs_discount_percentage: "50" } },
        ] });
      }
      return json({ message: "unexpected" }, 500);
    });

    const result = await loadCommissionLines({ from: "2026-11-01", to: "2026-11-30", dateField: "closedate", includeOpenDeals: false });

    expectReadOnly(calls);
    const search = calls.find(c => c.url.endsWith("/deals/search"))!;
    const filters = (search.body as { filterGroups: Array<{ filters: Array<Record<string, unknown>> }> }).filterGroups[0].filters;
    expect(filters[0]).toMatchObject({ propertyName: "closedate", operator: "BETWEEN", value: String(Date.parse("2026-11-01T07:00:00Z")) });
    expect(filters[1]).toMatchObject({ propertyName: "dealstage", operator: "IN" });
    expect(filters[1].values).toContain("closedwon");
    expect(filters[2]).toEqual({ propertyName: "dealtype", operator: "IN", values: ["newbusiness"] });
    expect((search.body as { limit: number }).limit).toBe(200);

    expect(result.lines.map(l => [l.dealId, l.lineItemId, l.companyId, l.companyName, l.ownerName, l.recurring])).toEqual([
      ["d1", "101", "12", "Primary Co", "Alex Hult", false],
      ["d1", "102", "12", "Primary Co", "Alex Hult", true],
      ["d2", "201", "13", "Other Co", "gone@aioapp.com", false],
    ]);
    expect(result.lines[2]).toMatchObject({ dealStage: "Onboarding", dealClosedWon: true, netPrice: 399, discountPct: 50, closeDate: "2026-11-11" });
    expect(result.dealTypes).toEqual([{ value: "newbusiness", label: "New Customer" }, { value: "Upsell", label: "Upsell" }]);
    expect(result.owners).toEqual([{ id: "o1", name: "Alex Hult" }, { id: "o2", name: "gone@aioapp.com" }]);
  });

  it("with open deals: no stage filter, but lost deals are still dropped", async () => {
    const calls = mockHubspot(c => {
      if (c.url.endsWith("/deals/search")) {
        return json({ total: 2, results: [
          { id: "open", properties: { dealstage: "3634617027" } },
          { id: "lost", properties: { dealstage: "closedlost" } },
        ] });
      }
      if (c.url.includes("/properties/deals/dealtype")) return json({ options: [] });
      return json({ results: [] });
    });
    await loadCommissionLines({ from: "2026-11-01", to: "2026-11-30", dateField: "signed_date", includeOpenDeals: true });
    expectReadOnly(calls);
    const search = calls.find(c => c.url.endsWith("/deals/search"))!;
    expect((search.body as { filterGroups: Array<{ filters: unknown[] }> }).filterGroups[0].filters).toEqual([
      expect.objectContaining({ propertyName: "signed_date", operator: "BETWEEN" }),
      { propertyName: "dealtype", operator: "IN", values: ["newbusiness"] },
    ]);
    const assoc = calls.find(c => c.url.includes("deals/companies/batch/read"))!;
    expect(assoc.body).toEqual({ inputs: [{ id: "open" }] });
  });

  it("pages search results and refuses past HubSpot's 10,000 cap", async () => {
    let page = 0;
    mockHubspot(c => {
      if (c.url.endsWith("/deals/search")) {
        page++;
        return page === 1
          ? json({ total: 2, results: [{ id: "a", properties: { dealstage: "closedwon" } }], paging: { next: { after: "1" } } })
          : json({ total: 2, results: [{ id: "b", properties: { dealstage: "closedwon" } }] });
      }
      if (c.url.includes("/properties/deals/dealtype")) return json({ options: [] });
      return json({ results: [] });
    });
    await loadCommissionLines({ from: "2026-11-01", to: "2026-11-30", dateField: "closedate", includeOpenDeals: false });
    expect(page).toBe(2);

    mockHubspot(() => json({ total: 10_001, results: [] }));
    await expect(loadCommissionLines({ from: "2020-01-01", to: "2026-11-30", dateField: "closedate", includeOpenDeals: false }))
      .rejects.toThrow(/Narrow the range/);
  });
});

describe("loadCommissionCatalog", () => {
  it("adds products a line references that listProducts leaves out, trying archived last", async () => {
    const product = (id: string, name: string, status: string) => ({ id, properties: { name, price: "10", hs_status: status, cost_to_rep: "5", rep_commission: "0.6" } });
    const calls = mockHubspot(c => {
      if (c.url.includes("/crm/v3/objects/products?")) return json({ results: [product("p1", "Active", "active"), product("p9", "Inactive", "inactive")] });
      if (c.url.includes("/products/batch/read?archived=false")) return json({ results: [product("p9", "Inactive", "inactive")] }, 207);
      if (c.url.includes("/products/batch/read?archived=true")) return json({ results: [product("p8", "Archived", "active")] }, 207);
      return json({}, 500);
    });
    const catalog = await loadCommissionCatalog(["p1", "p9", "p8", "p9"]);
    expectReadOnly(calls);
    expect(catalog.map(p => p.hubspotProductId)).toEqual(["p1", "p9", "p8"]);
    expect(catalog[1]).toMatchObject({ name: "Inactive", costToRep: 5, repCommissionBps: 6000 });
    expect(calls.find(c => c.url.includes("archived=false"))!.body).toMatchObject({ inputs: [{ id: "p9" }, { id: "p8" }] });
    expect(calls.find(c => c.url.includes("archived=true"))!.body).toMatchObject({ inputs: [{ id: "p8" }] });
  });

  it("makes no extra call when every product is active", async () => {
    const calls = mockHubspot(() => json({ results: [{ id: "p1", properties: { name: "A", price: "1", hs_status: "active" } }] }));
    await loadCommissionCatalog(["p1"]);
    expect(calls).toHaveLength(1);
  });
});

// ── Deal-list source (2026-12-16) ───────────────────────────────────────────

describe("parseCommissionFilters with dealIds", () => {
  it("accepts ids and deal URLs, dedupes, and needs no dates", () => {
    expect(parseCommissionFilters({
      dealIds: [" 349722645222 ", "https://app-na2.hubspot.com/contacts/244508708/record/0-3/353846376154", "349722645222", ""],
    })).toEqual({
      ok: true,
      value: { from: "", to: "", dateField: "activation_date", includeOpenDeals: false, dealIds: ["349722645222", "353846376154"] },
    });
  });

  it("ignores a bad date range when a list is given", () => {
    expect(parseCommissionFilters({ from: "junk", to: "2026-01-01", dealIds: ["1"] }).ok).toBe(true);
  });

  it("an empty list falls back to the date range", () => {
    expect(parseCommissionFilters({ dealIds: [] })).toEqual({ ok: false, error: "Dates must be YYYY-MM-DD." });
  });

  it("refuses an entry that is neither an id nor a deal URL, and a non-list", () => {
    expect(parseCommissionFilters({ dealIds: ["123", "Baba's"] })).toEqual({ ok: false, error: `"Baba's" is not a HubSpot deal id or deal URL.` });
    expect(parseCommissionFilters({ dealIds: "123" }).ok).toBe(false);
  });

  it("caps the list at 500 distinct deals", () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => String(1000 + i));
    expect(parseCommissionFilters({ dealIds: ids(500) }).ok).toBe(true);
    expect(parseCommissionFilters({ dealIds: ids(501) })).toEqual({ ok: false, error: "At most 500 deals at a time (got 501)." });
    expect(parseCommissionFilters({ dealIds: [...ids(500), "1000"] }).ok).toBe(true); // a repeat isn't a 501st deal
  });
});

describe("loadCommissionLines with dealIds", () => {
  it("batch-reads exactly those deals, in order, whatever their stage; no search", async () => {
    const calls = mockHubspot(c => {
      if (c.url.endsWith("/crm/v3/objects/deals/batch/read")) {
        return json({ results: [
          { id: "d2", properties: { dealname: "Lost one", dealstage: "closedlost", dealtype: "Upsell", signed_date: "2026-10-01" } },
          { id: "d1", properties: { dealname: "Open one", dealstage: "3634617027", dealtype: "newbusiness", signed_date: "2026-09-15" } },
        ] }, 207);
      }
      if (c.url.includes("deals/companies/batch/read")) return json({ results: [{ from: { id: "d1" }, to: [{ toObjectId: 7, associationTypes: [{ typeId: 5 }] }] }] });
      if (c.url.includes("deals/line_items/batch/read")) return json({ results: [{ from: { id: "d1" }, to: [{ toObjectId: 71 }] }, { from: { id: "d2" }, to: [{ toObjectId: 72 }] }] });
      if (c.url.endsWith("/companies/batch/read")) return json({ results: [{ id: "7", properties: { name: "Co" } }] });
      if (c.url.endsWith("/line_items/batch/read")) {
        return json({ results: [
          { id: "71", properties: { name: "POS", price: "749", quantity: "1", amount: "749" } },
          { id: "72", properties: { name: "KDS", price: "399", quantity: "1", amount: "0" } },
        ] });
      }
      if (c.url.includes("/properties/deals/dealtype")) return json({ options: [] });
      return json({ results: [] });
    });

    const result = await loadCommissionLines({
      from: "", to: "", dateField: "signed_date", includeOpenDeals: false, dealIds: ["d1", "d2", "missing"],
    });

    expectReadOnly(calls);
    expect(calls.some(c => c.url.endsWith("/search"))).toBe(false);
    const read = calls.find(c => c.url.endsWith("/deals/batch/read"))!;
    expect(read.body).toEqual({
      properties: ["dealname", "dealstage", "pipeline", "dealtype", "hubspot_owner_id", "signed_date"],
      inputs: [{ id: "d1" }, { id: "d2" }, { id: "missing" }],
    });
    expect(result.lines.map(l => [l.dealId, l.lineItemId, l.dealStage, l.dealClosedWon, l.closeDate, l.companyName])).toEqual([
      ["d1", "71", "Quote Sent", false, "2026-09-15", "Co"],
      ["d2", "72", "Closed Lost", false, "2026-10-01", "(no company on deal)"],
    ]);
  });

  it("reads more than 100 deals in chunks of 100", async () => {
    const calls = mockHubspot(c => {
      if (c.url.includes("/properties/deals/dealtype")) return json({ options: [] });
      return json({ results: [] });
    });
    const dealIds = Array.from({ length: 250 }, (_, i) => String(i + 1));
    await loadCommissionLines({ from: "", to: "", dateField: "closedate", includeOpenDeals: false, dealIds });
    const reads = calls.filter(c => c.url.endsWith("/deals/batch/read"));
    expect(reads.map(r => (r.body as { inputs: unknown[] }).inputs.length)).toEqual([100, 100, 50]);
  });
});

describe("loadCommissionCatalog: November's inactive products", () => {
  it("returns AIO Platform (1 to 5), QSR POS Hardware Bundle and Monthly Hardware Payment by id", async () => {
    const product = (id: string, name: string, status: string, freq: string | null = null) =>
      ({ id, properties: { name, price: "1", hs_status: status, recurringbillingfrequency: freq } });
    const inactive = [
      product("217526517443", "AIO Platform (1 to 5 Order Points)", "inactive", "weekly"),
      product("252941875920", "QSR POS Hardware Bundle", "inactive"),
      product("337947817678", "Monthly Hardware Payment", "inactive", "monthly"),
    ];
    const calls = mockHubspot(c => {
      // listProducts sees them too, and drops them for being inactive.
      if (c.url.includes("/crm/v3/objects/products?")) return json({ results: [product("223511653103", "Menu Board Computer", "active"), ...inactive] });
      if (c.url.includes("/products/batch/read?archived=false")) return json({ results: inactive });
      return json({ results: [] }, 207);
    });
    const catalog = await loadCommissionCatalog(["223511653103", "217526517443", "252941875920", "337947817678"]);
    expectReadOnly(calls);
    expect(catalog.map(p => [p.hubspotProductId, p.name, p.billingFrequency])).toEqual([
      ["223511653103", "Menu Board Computer", "one_time"],
      ["217526517443", "AIO Platform (1 to 5 Order Points)", "weekly"],
      ["252941875920", "QSR POS Hardware Bundle", "one_time"],
      ["337947817678", "Monthly Hardware Payment", "monthly"],
    ]);
    // All three resolved without the archived pass.
    expect(calls.some(c => c.url.includes("archived=true"))).toBe(false);
  });
});
