// @vitest-environment jsdom
//
// "Remove from Hardware Commissions" needs admin approval (2026-12-03, product
// owner: "It needs to be gated by approval"). A ticked line is a
// `commission_exclusion` override, so it shows the same "Needs admin approval"
// the over-cap discount does, and the helper text says so.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { useState } from "react";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { PACKAGES } from "@/lib/quotePackages";
import type { CatalogProduct, QuoteAdjustments } from "@/types/merchant";

const { listQuotableProductsAction } = vi.hoisted(() => ({ listQuotableProductsAction: vi.fn() }));
vi.mock("@/lib/actions/catalog", () => ({ listQuotableProductsAction }));
vi.mock("@/lib/actions/pricing", () => ({
  getMaxDiscountPercent: () => Promise.resolve(50),
  getQuoteLimits: () => Promise.resolve({ unitCaps: {}, maxBillingDelayDays: 90, showTablets: false }),
}));

import ProductConfigurator from "@/components/quoting/ProductConfigurator";

// The free hardware kit would cover the POS, and a package-covered line has no
// adjust drawer to tick in.
beforeAll(() => { for (const pkg of PACKAGES) pkg.active = false; });

const POS = "217445755632";
const P: Array<[string, string, number, CatalogProduct["billingFrequency"], string]> = [
  ["335283119838", "All-in-One Platform", 399, "monthly", "Software"],
  [POS, "POS Unit", 749, "one_time", "inventory"],
  ["223511653105", "Payment Terminal - AMS1", 300, "one_time", "inventory"],
  ["338690209525", "AIO Wifi Network Package - Unifi", 698, "one_time", "inventory"],
  ["223452690133", "Onsite Installation", 999, "one_time", "Service"],
  ["223152695032", "System Onboarding and Training", 499, "one_time", "Service"],
  ["281354281678", "AIO Pre Auth", 0.5, "one_time", "Service"],
  ["260559288040", "AIO Processing Two Tiered Rate", 0, "one_time", "AIO Payment Processing"],
];
const CATALOG: CatalogProduct[] = P.map(([hubspotProductId, name, price, billingFrequency, productType]) => ({
  hubspotProductId, name, price, billingFrequency, productType,
}));

function Host({ initial }: { initial: QuoteAdjustments }) {
  const [adjustments, setAdjustments] = useState<QuoteAdjustments>(initial);
  return (
    <ProductConfigurator
      layout="document"
      quoteType="all_in_one"
      picks={[{ hubspotProductId: POS, qty: 1 }]}
      channels={[]}
      adjustments={adjustments}
      onQuoteTypeChange={() => {}}
      onPicksChange={() => {}}
      onChannelsChange={() => {}}
      onAdjustmentsChange={setAdjustments}
      onDerivedChange={() => {}}
    />
  );
}

async function openAllDrawers() {
  await waitFor(() => expect(listQuotableProductsAction).toHaveBeenCalled());
  const toggles = await screen.findAllByRole("button", { name: /Adjust/ });
  for (const t of toggles) fireEvent.click(t);
}

beforeEach(() => {
  listQuotableProductsAction.mockReset();
  listQuotableProductsAction.mockResolvedValue({ products: CATALOG, all: CATALOG, error: null });
});
afterEach(cleanup);

describe("Remove from Hardware Commissions needs admin approval", () => {
  it("says so in the helper text, ticked or not", async () => {
    render(<Host initial={{}} />);
    await openAllDrawers();
    expect((await screen.findAllByText("Only for Alex-approved discounts. Needs admin approval.")).length)
      .toBeGreaterThan(0);
    expect(screen.queryByText(/Should be very rare/)).toBeNull();
    expect(screen.queryByTestId("commission-exclusion-needs-approval")).toBeNull();
    expect(screen.queryByTestId("needs-admin-approval")).toBeNull();
  });

  it("shows 'Needs admin approval' while ticked, and drops it when unticked", async () => {
    render(<Host initial={{ [POS]: { excludeFromHardwareCommission: true } }} />);
    await openAllDrawers();
    expect(await screen.findByTestId("commission-exclusion-needs-approval")).toHaveProperty(
      "textContent", "Needs admin approval"
    );
    // The product row carries the same tag an over-cap discount gets.
    expect(screen.getByTestId("needs-admin-approval")).toBeTruthy();

    const ticked = screen.getAllByRole("checkbox").filter(c => (c as HTMLInputElement).checked);
    expect(ticked).toHaveLength(1);
    fireEvent.click(ticked[0]);
    await waitFor(() => expect(screen.queryByTestId("commission-exclusion-needs-approval")).toBeNull());
    expect(screen.queryByTestId("needs-admin-approval")).toBeNull();
  });
});
