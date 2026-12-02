import { describe, it, expect } from "vitest";
import {
  emptyHandoffSurvey, handoffAttachmentIds, handoffCompleteness, handoffNoteHtml, handoffPhotoFileName,
  imageTypeOf, sanitizeHandoffSurvey, soldProducts,
} from "@/lib/handoffSurvey";
import {
  INCLUDED_SERVICE_PRODUCTS, PLATFORM_PRODUCTS, PRE_AUTH_PRODUCT, PROCESSING_DISCLOSURE_PRODUCT,
} from "@/lib/quoting";
import type { HandoffSurvey, QuoteLine } from "@/types/merchant";

// The pure half of the "Stage 1: Sales handoff" survey: products sold,
// sanitising the browser's copy, completeness, and the HubSpot note body.

const line = (hubspotProductId: string, name: string, over: Partial<QuoteLine> = {}): QuoteLine => ({
  hubspotProductId, name, qty: 1, unitPrice: 100, billingFrequency: "one_time", productType: "inventory", ...over,
});

const complete = (): HandoffSurvey => ({
  ...emptyHandoffSurvey(),
  install: {
    description: "Two counters and a kitchen line.",
    areas: [{
      id: "a1", name: "Front counter", hardwiresRun: "no", wiringBy: "Their electrician", wiringByDate: "2027-01-10",
      photos: [{ fileId: "f1", name: "counter.jpg" }], mediaLinks: ["https://drive.google.com/x"],
    }],
  },
  why: { reasons: "Fees", excitedAbout: "Kiosks", focusFirst: "Online ordering" },
  people: [{ id: "p1", name: "Ana", role: "GM", phone: "555-0100", email: "ana@example.com", isContact: true, needsTraining: true }],
  dates: { idealInstallDate: "2027-01-12", goLiveDate: "2027-01-20", productTimelines: { k1: "At install" } },
  expectations: { processExplained: true, trainingExplained: true, onSiteExplained: true },
  uploads: [{ fileId: "f1", name: "counter.jpg" }],
});

describe("soldProducts", () => {
  it("keeps the rep's products, once each, and drops derived, service, disclosure and pre-auth lines", () => {
    const lines: QuoteLine[] = [
      line(PLATFORM_PRODUCTS.all_in_one.hubspotProductId, PLATFORM_PRODUCTS.all_in_one.name, { billingFrequency: "monthly" }),
      line(INCLUDED_SERVICE_PRODUCTS[0].hubspotProductId, INCLUDED_SERVICE_PRODUCTS[0].name),
      line(PROCESSING_DISCLOSURE_PRODUCT.hubspotProductId, PROCESSING_DISCLOSURE_PRODUCT.name),
      line(PRE_AUTH_PRODUCT.hubspotProductId, PRE_AUTH_PRODUCT.name),
      line("k1", "Kiosk"),
      line("k1", "Kiosk", { coveredByPackage: "Starter" }),
      line("t1", "AMS1 terminal", { derived: true }),
      line("oo", "Online Ordering", { billingFrequency: "monthly" }),
    ];
    expect(soldProducts(lines, "all_in_one")).toEqual([
      { hubspotProductId: "k1", name: "Kiosk" },
      { hubspotProductId: "oo", name: "Online Ordering" },
    ]);
    expect(soldProducts(null, null)).toEqual([]);
  });
});

describe("sanitizeHandoffSurvey", () => {
  it("allows a partial save", () => {
    const r = sanitizeHandoffSurvey({ why: { reasons: "  Fees  " } }, null);
    expect(r.ok && r.survey.why).toEqual({ reasons: "Fees", excitedAbout: "", focusFirst: "" });
  });

  it("takes server-owned fields from the stored survey, never the browser", () => {
    const stored = { ...complete(), hubspot: { noteId: "n1", dealId: "d1", postedAt: "x", postedByUserId: "u1" } };
    const r = sanitizeHandoffSurvey({
      ...complete(),
      uploads: [{ fileId: "evil", name: "x" }],
      hubspot: { noteId: "forged", dealId: "d9", postedAt: "y", postedByUserId: "u9" },
      updatedByUserId: "forged",
    }, stored);
    if (!r.ok) throw new Error(r.error);
    expect(r.survey.uploads).toEqual(stored.uploads);
    expect(r.survey.hubspot?.noteId).toBe("n1");
    expect(r.survey.updatedByUserId).toBe(stored.updatedByUserId);
  });

  it("keeps only photos the upload action stored, so no arbitrary file can be attached", () => {
    const input = complete();
    input.install.areas[0].photos = [{ fileId: "f1", name: "renamed" }, { fileId: "someone-elses", name: "x" }];
    const r = sanitizeHandoffSurvey(input, complete());
    if (!r.ok) throw new Error(r.error);
    expect(r.survey.install.areas[0].photos).toEqual([{ fileId: "f1", name: "counter.jpg" }]);
  });

  it("refuses a link that isn't http(s), drops blank lines, and clears wiring answers when wires are run", () => {
    const bad = complete();
    bad.install.areas[0].mediaLinks = ["javascript:alert(1)"];
    const r1 = sanitizeHandoffSurvey(bad, null);
    expect(r1.ok).toBe(false);

    const ok = complete();
    ok.install.areas[0] = { ...ok.install.areas[0], hardwiresRun: "yes", mediaLinks: ["", " https://a.com/v ", ""] };
    const r2 = sanitizeHandoffSurvey(ok, null);
    if (!r2.ok) throw new Error(r2.error);
    expect(r2.survey.install.areas[0]).toMatchObject({ mediaLinks: ["https://a.com/v"], wiringBy: "", wiringByDate: "" });
  });

  it("drops malformed dates and non-boolean acknowledgements", () => {
    const r = sanitizeHandoffSurvey({
      dates: { idealInstallDate: "next tuesday", goLiveDate: "2027-02-01", productTimelines: { k1: " soon ", "../x": "no" } },
      expectations: { processExplained: "true", trainingExplained: true },
    }, null);
    if (!r.ok) throw new Error(r.error);
    expect(r.survey.dates).toEqual({ idealInstallDate: "", goLiveDate: "2027-02-01", productTimelines: { k1: "soon" } });
    expect(r.survey.expectations).toEqual({ processExplained: false, trainingExplained: true, onSiteExplained: false });
  });
});

describe("handoffCompleteness", () => {
  const products = [{ hubspotProductId: "k1", name: "Kiosk" }];

  it("is complete when every section is answered", () => {
    expect(handoffCompleteness(complete(), products).every(s => s.complete)).toBe(true);
  });

  it("names what is missing, per section", () => {
    const s = handoffCompleteness(emptyHandoffSurvey(), products);
    expect(s.map(x => x.complete)).toEqual([false, false, false, false, false]);
    expect(s.find(x => x.key === "dates")?.missing).toContain("Go-live timeline for Kiosk");
    expect(s.find(x => x.key === "people")?.missing).toEqual(["At least one person"]);
  });

  it("asks who runs the wires only when they aren't run, and wants photos or video per area", () => {
    const survey = complete();
    survey.install.areas[0] = { ...survey.install.areas[0], wiringBy: "", photos: [], mediaLinks: [] };
    const install = handoffCompleteness(survey, products).find(x => x.key === "install")!;
    expect(install.missing).toEqual(["Front counter: photos or video", "Front counter: who will run the hardwires"]);
  });

  it("needs a contact, someone to train, and a valid email for each person", () => {
    const survey = complete();
    survey.people = [{ ...survey.people[0], isContact: false, needsTraining: false, email: "ana" }];
    expect(handoffCompleteness(survey, products).find(x => x.key === "people")!.missing).toEqual([
      "A contact person", "Who needs to be trained", "Ana: a valid email",
    ]);
  });
});

describe("handoffNoteHtml", () => {
  const ctx = {
    merchantName: "Torta <Palace>",
    products: [{ hubspotProductId: "k1", name: "Kiosk" }],
    postedByName: "Sam Rep",
    postedAt: new Date("2026-12-03T18:00:00Z"),
  };

  it("renders every section with headings and lists", () => {
    const html = handoffNoteHtml(complete(), ctx);
    for (const h of ["Installation setup", "Why they are switching", "People", "Dates", "Expectations set on the call"]) {
      expect(html).toContain(`<p><strong>${h}</strong></p>`);
    }
    expect(html).toContain("All sections complete.");
    expect(html).toContain("Posted from EasyOB by Sam Rep on Dec 3, 2026.");
    expect(html).toContain("No. To be run by Their electrician by Sun, Jan 10, 2027");
    expect(html).toContain('<a href="https://drive.google.com/x">https://drive.google.com/x</a>');
    expect(html).toContain("<strong>Kiosk:</strong> At install");
    expect(html).toContain("Contact person · Needs training");
    expect(html).toContain("Photos attached:</strong> counter.jpg");
  });

  it("escapes everything the rep typed", () => {
    const survey = complete();
    survey.why.reasons = `<script>alert("x")</script>\nline two`;
    const html = handoffNoteHtml(survey, ctx);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;<br>line two");
    expect(html).toContain("Torta &lt;Palace&gt;");
  });

  it("says which sections are incomplete and flags unconfirmed expectations", () => {
    const html = handoffNoteHtml(emptyHandoffSurvey(), ctx);
    expect(html).toContain("<strong>Incomplete:</strong> Installation setup, Why they are switching, People, Dates, Expectations set on the call.");
    expect(html).toContain("<strong>NOT confirmed</strong>: Everyone who needs training must be on site");
    expect(html).toContain("<em>Not answered</em>");
  });
});

describe("photos", () => {
  it("attaches each area photo once, semicolon-separated", () => {
    const survey = complete();
    survey.install.areas.push({ ...survey.install.areas[0], id: "a2", photos: [{ fileId: "f1", name: "x" }, { fileId: "f2", name: "y" }] });
    expect(handoffAttachmentIds(survey)).toBe("f1;f2");
    expect(handoffAttachmentIds(emptyHandoffSurvey())).toBe("");
  });

  it("types an image by its bytes", () => {
    expect(imageTypeOf(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))?.contentType).toBe("image/jpeg");
    expect(imageTypeOf(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]))?.contentType).toBe("image/png");
    const webp = new Uint8Array(12);
    webp.set([0x52, 0x49, 0x46, 0x46]);
    webp.set([0x57, 0x45, 0x42, 0x50], 8);
    expect(imageTypeOf(webp)?.ext).toBe("webp");
    expect(imageTypeOf(new TextEncoder().encode("%PDF-1.7"))).toBeNull();
  });

  it("names the HubSpot file without anything path-like", () => {
    expect(handoffPhotoFileName("../Torta Palace/ & Co", "jpg", new Date("2026-12-03T01:02:03.456Z")))
      .toBe("AIO-Handoff-Torta-Palace-Co-20261203T010203Z.jpg");
  });
});
