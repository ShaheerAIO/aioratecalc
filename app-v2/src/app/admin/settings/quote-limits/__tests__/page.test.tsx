// @vitest-environment jsdom
//
// Quote Rules: the three-way discount control's mapping onto the saved fields,
// and the unsaved-changes bar.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";

const update = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/actions/pricing", () => ({
  getQuoteLimits: vi.fn().mockResolvedValue({
    unitCaps: {}, discountCaps: {}, maxBillingDelayDays: 90, showTablets: false,
    hiddenProducts: null, nonDiscountable: null,
  }),
  updateQuoteLimitsAction: (...args: unknown[]) => update(...args),
  getMaxDiscountPercent: vi.fn().mockResolvedValue(50),
  updateMaxDiscountPercentAction: vi.fn(),
}));
vi.mock("@/lib/actions/catalog", () => ({
  listQuotableProductsAction: vi.fn().mockResolvedValue({
    products: [], error: null,
    all: [
      { hubspotProductId: "k1", name: "Test Printer", price: 249, billingFrequency: "one_time", productType: "inventory" },
      { hubspotProductId: "333275576048", name: "Website", price: 50, billingFrequency: "monthly", productType: "service" },
    ],
  }),
}));

const { default: Page } = await import("../page");

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("Quote Rules page", () => {
  it("maps None / Any / Up to onto nonDiscountable and discountCaps", async () => {
    render(<Page />);
    const group = await screen.findByRole("group", { name: "Discount for Test Printer" });
    const pct = screen.getByLabelText("Maximum discount percent for Test Printer");
    const saveButton = screen.getByRole("button", { name: "Save rules" });
    const save = async () => {
      fireEvent.click(saveButton);
      await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved"));
      return update.mock.lastCall![0];
    };
    expect(saveButton).toHaveProperty("disabled", true);

    fireEvent.click(within(group).getByRole("button", { name: "Any" }));
    expect(screen.getByRole("status").textContent).toBe("1 unsaved change");
    expect((await save()).discountCaps.k1).toBe(100);

    fireEvent.click(within(group).getByRole("button", { name: "None" }));
    let sent = await save();
    expect(sent.nonDiscountable).toContain("k1");
    expect(sent.discountCaps).not.toHaveProperty("k1");

    fireEvent.change(pct, { target: { value: "25" } });
    sent = await save();
    expect(sent.nonDiscountable).not.toContain("k1");
    expect(sent.discountCaps.k1).toBe(25);
  });

  it("cycles a plan pill Shown → Free → Hidden → Shown", async () => {
    render(<Page />);
    const pill = await screen.findByRole("button", { name: /^Website: shown on MPO/ });
    const id = "333275576048";
    const click = async () => {
      fireEvent.click(pill);
      // Back to the saved state disables Save, so only save when something changed.
      const saveButton = screen.getByRole("button", { name: "Save rules" });
      fireEvent.click(saveButton);
      await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved"));
      const sent = update.mock.lastCall![0];
      return {
        free: (sent.includedProducts[id] ?? []).includes("marketing_partial"),
        hidden: (sent.hiddenProducts[id] ?? []).includes("marketing_partial"),
      };
    };

    expect(await click()).toEqual({ free: true, hidden: false });
    expect(pill.getAttribute("aria-label")).toBe("Website: free on MPO — click to hide");
    expect(await click()).toEqual({ free: false, hidden: true });
    expect(pill.getAttribute("aria-pressed")).toBe("false");
    expect(await click()).toEqual({ free: false, hidden: false });
    expect(pill.getAttribute("aria-pressed")).toBe("true");
  });

  it("offers no Free state on a plan-fee row", async () => {
    render(<Page />);
    await screen.findByRole("group", { name: "Discount for Test Printer" });
    const section = screen.getByRole("heading", { name: "Plan fees" }).closest("section")!;
    expect(within(section).queryByRole("button", { name: /click to/ })).toBeNull();
  });

  it("Discard puts the saved state back", async () => {
    render(<Page />);
    const cap = await screen.findByLabelText("Maximum quantity of Test Printer on one quote");
    fireEvent.change(cap, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(cap).toHaveProperty("value", "");
    expect(screen.getByRole("status").textContent).toBe("No unsaved changes");
  });
});
