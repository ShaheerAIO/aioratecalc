import { describe, it, expect } from "vitest";
import {
  generateSlots, isOfferableStart, obCallAttendees, obCallBodyHtml, obCallSubject, zonedTimeToUtc,
} from "@/lib/obCall";

// Monday 2026-12-14, 10:00 ET (15:00Z).
const MON = new Date("2026-12-14T15:00:00Z");
const ms = (iso: string) => Date.parse(iso);

describe("zonedTimeToUtc", () => {
  it("handles both sides of the March 2027 DST change in New York", () => {
    expect(new Date(zonedTimeToUtc(2027, 3, 12, 9, 0, "America/New_York")).toISOString()).toBe("2027-03-12T14:00:00.000Z");
    expect(new Date(zonedTimeToUtc(2027, 3, 15, 9, 0, "America/New_York")).toISOString()).toBe("2027-03-15T13:00:00.000Z");
  });
});

describe("generateSlots", () => {
  it("never offers tomorrow: starts the day after, 9:00–16:00 ET starts, eight a day", () => {
    const slots = generateSlots([], MON);
    expect(slots.some(s => s.startIso.startsWith("2026-12-15"))).toBe(false); // Tuesday
    expect(slots[0]).toEqual({ startIso: "2026-12-16T14:00:00.000Z", endIso: "2026-12-16T15:00:00.000Z" });
    const wed = slots.filter(s => s.startIso.startsWith("2026-12-16"));
    expect(wed).toHaveLength(8);
    expect(wed.at(-1)!.startIso).toBe("2026-12-16T21:00:00.000Z"); // 16:00 ET, ends 17:00
  });

  it("keeps every slot more than 24 hours out, even late in the day", () => {
    const lateMon = new Date("2026-12-14T21:59:00Z"); // 16:59 ET
    const slots = generateSlots([], lateMon);
    expect(ms(slots[0].startIso) - lateMon.getTime()).toBeGreaterThan(24 * 3_600_000);
  });

  it("skips weekends, both for the lead day and in the range", () => {
    const thu = new Date("2026-12-17T15:00:00Z");
    expect(generateSlots([], thu)[0].startIso).toBe("2026-12-21T14:00:00.000Z"); // Friday skipped → Monday
    const fri = new Date("2026-12-18T15:00:00Z");
    const slots = generateSlots([], fri);
    expect(slots[0].startIso).toBe("2026-12-21T14:00:00.000Z"); // Monday
    const days = new Set(slots.map(s => new Date(s.startIso).getUTCDay()));
    expect(days.has(0) || days.has(6)).toBe(false);
  });

  it("stops at the 21-day horizon", () => {
    const slots = generateSlots([], MON);
    expect(ms(slots.at(-1)!.startIso)).toBeLessThanOrEqual(ms("2027-01-04T23:59:59Z"));
    expect(slots.some(s => s.startIso.startsWith("2027-01-04"))).toBe(true);
  });

  it("drops slots overlapping a busy interval, and keeps ones that only touch it", () => {
    const busy = [{ start: ms("2026-12-16T14:30:00Z"), end: ms("2026-12-16T16:00:00Z") }];
    const wed = generateSlots(busy, MON).filter(s => s.startIso.startsWith("2026-12-16")).map(s => s.startIso);
    expect(wed).not.toContain("2026-12-16T14:00:00.000Z");
    expect(wed).not.toContain("2026-12-16T15:00:00.000Z");
    expect(wed).toContain("2026-12-16T16:00:00.000Z");
  });

  it("only offers starts the policy allows", () => {
    expect(isOfferableStart("2026-12-16T14:00:00.000Z", MON)).toBe(true);
    expect(isOfferableStart("2026-12-16T14:30:00.000Z", MON)).toBe(false); // off the hour
    expect(isOfferableStart("2026-12-14T19:00:00.000Z", MON)).toBe(false); // today
    expect(isOfferableStart("2026-12-15T19:00:00.000Z", MON)).toBe(false); // tomorrow
    expect(isOfferableStart("2026-12-19T14:00:00.000Z", MON)).toBe(false); // Saturday
  });
});

describe("obCallAttendees", () => {
  it("is growth@, the rep and the customer, lowercased and deduped, never the buddy", () => {
    expect(obCallAttendees({
      growth: "growth@aioapp.com",
      repEmail: "Sam.Rep@aioapp.com",
      customerEmail: "owner@tortas.com",
      buddyEmail: "buddy@aioapp.com",
    })).toEqual(["growth@aioapp.com", "sam.rep@aioapp.com", "owner@tortas.com"]);

    expect(obCallAttendees({
      growth: "growth@aioapp.com",
      repEmail: "BUDDY@aioapp.com",
      customerEmail: "growth@aioapp.com",
      buddyEmail: "buddy@aioapp.com",
    })).toEqual(["growth@aioapp.com"]);
  });

  it("leaves out an unverified rep and junk addresses", () => {
    expect(obCallAttendees({ growth: "growth@aioapp.com", repEmail: null, customerEmail: "not an email", buddyEmail: "b@aioapp.com" }))
      .toEqual(["growth@aioapp.com"]);
  });
});

describe("invite text", () => {
  it("escapes every value", () => {
    const html = obCallBodyHtml({ merchantName: "<b>Tacos</b>", buddyName: "A & B", repName: null, customerName: null });
    expect(html).toContain("&lt;b&gt;Tacos&lt;/b&gt;");
    expect(html).toContain("A &amp; B");
    expect(html).not.toContain("Sales rep");
  });

  it("names the business in the subject", () => {
    expect(obCallSubject(" Torta Palace ")).toBe("AIO Onboarding Call: Torta Palace");
    expect(obCallSubject("")).toBe("AIO Onboarding Call");
  });
});
