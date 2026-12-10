import { describe, it, expect, vi } from "vitest";
import { planDealOneTimeLines } from "@/lib/billing/dealOneTimeLines";
import type { QuoteLine } from "@/types/merchant";

const line = (hubspotProductId: string) => ({ hubspotProductId, name: hubspotProductId }) as QuoteLine;
const li = (id: string, productId: string | null, recurring = false) => ({ id, productId, recurring });

describe("planDealOneTimeLines", () => {
  it("creates every line on a deal that has none of them", () => {
    const lines = [line("pos"), line("printer")];
    expect(planDealOneTimeLines(lines, [li("a", "platform", true)])).toEqual({ adopted: [], create: lines });
  });

  it("adopts copies already on the deal instead of doubling them", () => {
    expect(planDealOneTimeLines([line("pos"), line("printer")], [li("a", "printer"), li("b", "pos")]))
      .toEqual({ adopted: ["b", "a"], create: [] });
  });

  it("matches one for one, so a second unit of the same product is still created", () => {
    const lines = [line("kds"), line("kds")];
    expect(planDealOneTimeLines(lines, [li("a", "kds")])).toEqual({ adopted: ["a"], create: [lines[1]] });
  });

  it("never adopts a recurring line item for a one-time line", () => {
    const lines = [line("loaner")];
    expect(planDealOneTimeLines(lines, [li("a", "loaner", true)])).toEqual({ adopted: [], create: lines });
  });
});

describe("ensureDealOneTimeLines", () => {
  it("skips a deal that was deleted in HubSpot, without creating anything", async () => {
    vi.resetModules();
    const createDealLineItems = vi.fn();
    vi.doMock("@/lib/adapters/hubspot", () => ({ getDealById: vi.fn().mockResolvedValue(null), listDealLineItems: vi.fn(), createDealLineItems }));
    vi.doMock("@/lib/quoting", () => ({ splitQuoteLines: () => ({ quoteLines: [], invoiceLines: [line("pos")] }) }));
    const { ensureDealOneTimeLines } = await import("@/lib/billing/dealOneTimeLines");
    expect(await ensureDealOneTimeLines({ hubspotDealId: "gone", quoteLines: [] })).toBeNull();
    expect(createDealLineItems).not.toHaveBeenCalled();
  });
});
