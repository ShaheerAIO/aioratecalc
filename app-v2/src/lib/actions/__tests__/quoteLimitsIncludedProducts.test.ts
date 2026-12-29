import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_QUOTE_LIMITS, PLATFORM_PRODUCTS, PAYROLL_PRODUCT_ID, WEBSITE_PRODUCT_ID, type QuoteLimits } from "@/lib/quoting";

// The plan-included products setting (2026-12-29, migration 0042): how
// `getQuoteLimits` reads `quote_limit_policy.included_products` and how
// `updateQuoteLimitsAction` validates it. DB and session stubbed, real action
// code — same style as quoteTemplates.test.ts.

const getEffectiveRole = vi.fn();
let row: Record<string, unknown> | null = null;
const writes: Array<Record<string, unknown>> = [];

const db = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (row ? [row] : []) }) }) }),
  insert: () => ({ values: async (values: Record<string, unknown>) => { writes.push(values); } }),
  update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { writes.push(values); } }) }),
};

vi.mock("@/lib/db/client", () => ({ db }));
vi.mock("@/lib/auth/getEffectiveRole", () => ({ getEffectiveRole }));
vi.mock("server-only", () => ({}));

const { getQuoteLimits, updateQuoteLimitsAction } = await import("@/lib/actions/pricing");

const savedRow = (extra: Record<string, unknown>) => ({
  id: "row-1", unitCaps: {}, discountCaps: {}, maxBillingDelayDays: 90, showTablets: false,
  hiddenProducts: null, nonDiscountable: null, isActive: true, ...extra,
});
const input = (includedProducts: unknown): QuoteLimits =>
  ({ ...DEFAULT_QUOTE_LIMITS, includedProducts } as QuoteLimits);

beforeEach(() => {
  row = null;
  writes.length = 0;
  getEffectiveRole.mockResolvedValue({ role: "admin", userId: "admin-1" });
});

describe("getQuoteLimits: included_products", () => {
  it("reads a saved map", async () => {
    row = savedRow({ includedProducts: { [WEBSITE_PRODUCT_ID]: ["all_in_one", "marketing_partial"] } });
    expect((await getQuoteLimits()).includedProducts).toEqual({ [WEBSITE_PRODUCT_ID]: ["all_in_one", "marketing_partial"] });
  });

  it("is null (the code default) when never saved, before 0042 ran, or malformed", async () => {
    for (const includedProducts of [null, undefined, ["all_in_one"], { [WEBSITE_PRODUCT_ID]: "all_in_one" }]) {
      row = savedRow({ includedProducts });
      expect((await getQuoteLimits()).includedProducts ?? null).toBeNull();
    }
  });
});

describe("updateQuoteLimitsAction: included_products", () => {
  it("keeps real plans only and drops a product included on none", async () => {
    await updateQuoteLimitsAction(input({
      [WEBSITE_PRODUCT_ID]: ["marketing_partial", "all_in_one", "not_a_plan", "all_in_one"],
      "223511653103": ["nope"],
    }));
    expect(writes[0].includedProducts).toEqual({ [WEBSITE_PRODUCT_ID]: ["marketing_partial", "all_in_one"] });
  });

  it("saves null when the page sends none, and an empty map as a real answer", async () => {
    await updateQuoteLimitsAction(input(null));
    await updateQuoteLimitsAction(input({}));
    expect(writes.map(w => w.includedProducts)).toEqual([null, {}]);
  });

  it("refuses a derived line or payroll, naming it", async () => {
    for (const id of [PLATFORM_PRODUCTS.marketing_partial.hubspotProductId, PAYROLL_PRODUCT_ID]) {
      await expect(updateQuoteLimitsAction(input({ [id]: ["marketing_partial"] }))).rejects.toThrow(id);
    }
    expect(writes).toEqual([]);
  });

  it("refuses a value that isn't a list of plans per product", async () => {
    await expect(updateQuoteLimitsAction(input({ [WEBSITE_PRODUCT_ID]: "all_in_one" }))).rejects.toThrow(/included-free/);
  });
});
