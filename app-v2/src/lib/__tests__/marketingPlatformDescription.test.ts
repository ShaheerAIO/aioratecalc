import { describe, it, expect } from "vitest";
import { MARKETING_PLATFORM_NO_KIOSK_DESCRIPTION, marketingPlatformDescription } from "@/lib/quoting";
import type { QuoteLine } from "@/types/merchant";

// The Marketing Platform's HubSpot description promises an in-store kiosk
// display; a quote with no kiosk line overrides it with the kiosk-free text.

function line(hubspotProductId: string, qty = 1): QuoteLine {
  return { hubspotProductId, name: hubspotProductId, qty, unitPrice: 0, billingFrequency: "monthly", productType: "" };
}
const MARKETING = line("332609247965");

describe("marketingPlatformDescription", () => {
  it("drops the kiosk bullet when no kiosk is on the quote", () => {
    const d = marketingPlatformDescription([MARKETING, line("223511653103", 3)]);
    expect(d).toBe(MARKETING_PLATFORM_NO_KIOSK_DESCRIPTION);
    expect(d).not.toMatch(/kiosk/i);
    expect(d).toContain("Social Media Management");
    expect(d).toContain("3 x Menu Board Computers");
  });

  it.each([
    ["Mega Kiosk (bought)", "260674226888"],
    ["Mega Kiosk Loaner", "343373224660"],
    ["Kiosk 27\"", "222497165009"],
    ["Kiosk Mini 15.6\"", "223519571666"],
    ["Marketing Kit - Mega Kiosk", "332617109238"],
    ["Marketing Kit - 27\" Kiosk", "332793212658"],
  ])("keeps the catalog text when the quote carries a %s", (_, id) => {
    expect(marketingPlatformDescription([MARKETING, line(id)])).toBeNull();
  });

  it("treats a zero-quantity kiosk line as no kiosk", () => {
    expect(marketingPlatformDescription([MARKETING, line("260674226888", 0)])).toBe(MARKETING_PLATFORM_NO_KIOSK_DESCRIPTION);
  });

  it("does nothing on a quote without the Marketing Platform", () => {
    expect(marketingPlatformDescription([line("335283119838")])).toBeNull();
  });
});
