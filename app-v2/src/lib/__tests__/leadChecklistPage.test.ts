import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import type { ChecklistNotice, OnboardingModule } from "@/lib/onboardingModules";
import { withSignInOverride } from "@/components/customer/OnboardingChecklistPanel";
import { EMPTY_HUBSPOT_IDS } from "@/types/merchant";

// The token checklist host (/lead/[token]/page.tsx). Exercised as a plain
// async Server Component: called directly, its return value inspected as a
// React element tree (props), never rendered to HTML/DOM — matching this
// suite's module-boundary-mock idiom (leadAccept.test.ts et al.), not a
// DOM-render one.

const hasQuoteBasis = vi.fn();

type Row = Record<string, unknown> & { id: string };
let row: Row | null = null;

// Same minimal chainable drizzle stand-in as leadAccept.test.ts.
const db = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (row ? [row] : []) }) }) }),
};

vi.mock("@/lib/db/client", () => ({ db }));
vi.mock("@/lib/leadQuote", () => ({ hasQuoteBasis }));

const { default: LeadPage } = await import("@/app/lead/[token]/page");

const TOKEN = "tok-1";
const NOW = new Date("2026-08-21T19:49:38.000Z");

// Pinned, like leadAccept.test.ts's own clock note: the fixture rows carry a
// fixed customerLinkExpiresAt, and against a real clock every case here would
// silently read as expired once that date passes.
vi.useFakeTimers({ toFake: ["Date"], now: NOW });

function baseRow(extra: Partial<Row> = {}): Row {
  return {
    id: "app-1",
    ownerUserId: "rep-1",
    customerUserId: null,
    createdAt: new Date("2026-08-01T00:00:00.000Z"),
    updatedAt: new Date("2026-08-01T00:00:00.000Z"),
    stage: "quote_sent",
    hubspotDealId: null,
    dealLink: null,
    tenantLink: null,
    adyenIds: null,
    adyenOnboardingUrl: null,
    checkIds: null,
    foodbuyIds: null,
    hubspotIds: null,
    quoteType: "full_pos",
    quoteConfig: { monthlyVolume: 1000, avgTicket: 100 },
    quoteLines: null,
    orderPoints: null,
    quoteAcceptedAt: null,
    targetMargin: "0.019000",
    pricingModel: "2-tier",
    customerLinkToken: TOKEN,
    customerLinkPurpose: "lead_upload",
    customerLinkSentAt: new Date("2026-08-01T00:00:00.000Z"),
    customerLinkExpiresAt: new Date("2026-09-04T00:00:00.000Z"),
    analysis: null,
    proposal: null,
    business: { legalName: "Torta Palace LLC", dba: "Torta Palace" },
    ownerContact: null,
    processing: null,
    agreement: null,
    ...extra,
  };
}

// Depth-first search through a returned React element tree for the first
// `modules` prop it finds — i.e. OnboardingChecklistPanel's. Walks
// `.props.children`, which may be a single element, an array, or a string.
type PanelProps = { modules?: OnboardingModule[]; signInHref?: string | null; notice?: ChecklistNotice | null; children?: ReactNode };
function findPanelProps(node: unknown): PanelProps | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findPanelProps(child);
      if (found) return found;
    }
    return null;
  }
  const el = node as { props?: PanelProps };
  if (el.props?.modules) return el.props;
  if (el.props?.children !== undefined) return findPanelProps(el.props.children);
  return null;
}
const findModules = (node: unknown) => findPanelProps(node)?.modules ?? null;

/** The strings in a returned element tree, in order. */
function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join("");
  return node && typeof node === "object" ? textOf((node as { props?: PanelProps }).props?.children) : "";
}

function moduleFor(modules: OnboardingModule[], key: string): OnboardingModule {
  const m = modules.find(mod => mod.key === key);
  if (!m) throw new Error(`no module with key "${key}"`);
  return m;
}

const page = (token = TOKEN, fix?: string, signin?: string) =>
  LeadPage({ params: Promise.resolve({ token }), searchParams: Promise.resolve({ fix, signin }) });

beforeEach(() => {
  hasQuoteBasis.mockReset();
  hasQuoteBasis.mockReturnValue(true);
  row = baseRow();
});

describe("the quote row", () => {
  it("is not-ready, with no CTA, while the rep hasn't configured a quote", async () => {
    hasQuoteBasis.mockReturnValue(false);
    const el = await page();
    const modules = findModules(el);
    expect(modules).not.toBeNull();
    const quote = moduleFor(modules!, "quote");
    expect(quote.locked).toBeUndefined();
    expect(quote.ctaLabel).toBeUndefined();
    expect(quote.description).toBe("Your rep is preparing your quote.");
  });

  it("offers Review & Sign as soon as a quote exists — there is no gate ahead of it", async () => {
    const el = await page();
    const quote = moduleFor(findModules(el)!, "quote");
    expect(quote.locked).toBeUndefined();
    expect(quote.ctaLabel).toBe("Review & Sign");
  });
});

describe("basePath", () => {
  it("resolves the quote module's href under /lead/{token}/quote, not the checklist route itself", async () => {
    const el = await page("tok-xyz");
    const quote = moduleFor(findModules(el)!, "quote");
    expect(quote.href).toBe("/lead/tok-xyz/quote");
  });

  it("never produces a module href that nests under the quote route", async () => {
    // The original bug: basePath used to be set to the quote route itself
    // (`/lead/{token}/quote`) so quoteModule's href would resolve, which made
    // every OTHER module's `${basePath}/...` href nest under it —
    // `/lead/{token}/quote/billing`, `/lead/{token}/quote/continue`, none of
    // which are real routes. An accepted quote plus a real HubSpot quote
    // unlocks every module so none of their hrefs are hidden behind a lock
    // message, which is what actually exercises this.
    row = baseRow({
      quoteAcceptedAt: new Date("2026-08-10T00:00:00.000Z"),
      hubspotIds: { ...EMPTY_HUBSPOT_IDS, quoteId: "q1", publishedAt: "2026-08-01T00:00:00.000Z", subscriptionStatus: "active" },
      business: { legalName: "Torta Palace LLC", dba: "Torta Palace" },
      ownerContact: { email: "owner@example.com" },
      processing: {},
      agreement: {},
    });
    const el = await page("tok-xyz");
    const modules = findModules(el)!;
    const quoteRoute = "/lead/tok-xyz/quote";
    for (const m of modules) {
      if (!m.href) continue; // absent is fine
      if (m.key === "quote") {
        expect(m.href).toBe(quoteRoute);
        continue;
      }
      expect(m.href.startsWith(quoteRoute)).toBe(false);
    }
  });
});

describe("the sign-in override", () => {
  it("points at this link's own /continue", async () => {
    row = baseRow({ quoteAcceptedAt: new Date("2026-08-10T00:00:00.000Z") });
    expect(findPanelProps(await page("tok-xyz"))!.signInHref).toBe("/lead/tok-xyz/continue");
  });

  // Foodbuy opens once the quote is signed, before it's paid, but this link
  // can't sign in until acceptance. So here the row is locked, and the banner
  // must not say otherwise.
  it("locks Foodbuy while the quote is signed but not paid", async () => {
    row = baseRow({
      ownerContact: { email: "ana@tortapalace.com" },
      quoteLines: [{ name: "POS", hubspotProductId: "1", qty: 1, unitPrice: 100, billingFrequency: "monthly" }],
      hubspotIds: {
        ...EMPTY_HUBSPOT_IDS, quoteId: "q1", quoteLink: "https://q.test/1",
        publishedAt: "2026-08-01T00:00:00.000Z", esignStatus: "SIGNED", syncedAt: NOW.toISOString(),
      },
    });
    const { modules, signInHref, notice } = findPanelProps(await page())!;
    expect(signInHref).toBeNull();
    expect(moduleFor(modules!, "foodbuy").locked).toBeUndefined(); // open for a signed-in merchant
    const shown = withSignInOverride(modules!, signInHref);
    expect(moduleFor(shown, "foodbuy").locked).toEqual({ reason: "billing", message: "Available once your billing details are in" });
    expect(moduleFor(shown, "quote")).toBe(moduleFor(modules!, "quote"));
    expect(notice!.body).not.toContain("Foodbuy");
  });
});

// The missing-details repair dialog (2026-10-14). A merchant who has PAID can
// be holding provisioning open on one blank field with no account to sign in
// with — prospect_1792016501714 was exactly that. This host is their only way
// in, so the CTA has to survive the sign-in override and point at the dialog.
describe("the missing-details repair", () => {
  // Paid, accepted, and one field short of what AIO's create needs.
  const paid = (extra: Partial<Row> = {}) => baseRow({
    quoteAcceptedAt: new Date("2026-08-15T00:00:00.000Z"),
    stage: "quote_accepted",
    quoteLines: [{ name: "POS", hubspotProductId: "1", qty: 1, unitPrice: 100, billingFrequency: "one-time" }],
    business: {
      legalName: "Torta Palace LLC", dba: "Torta Palace", address: "1 Main St",
      city: "LA", state: "CA", zip: "90017", phone: "555-000-0000",
    },
    ownerContact: { firstName: "Ana", lastName: "Reyes", title: "", email: "ana@t.com", phone: "" },
    ...extra,
  });

  it("points the Adyen row at the dialog, NOT at the sign-in", async () => {
    row = paid();
    const modules = findModules(await page())!;
    const adyen = moduleFor(modules, "adyen");
    expect(adyen.href).toBe(`/lead/${TOKEN}?fix=details`);
    expect(adyen.ctaLabel).toBe("Finish Your Details");
  });

  it("renders the dialog with exactly the missing field, closed until ?fix=details", async () => {
    row = paid();
    const closed = JSON.stringify(await page());
    expect(closed).toContain("ownerContact.phone");
    expect(closed).toContain('"open":false');
    const opened = JSON.stringify(await page(TOKEN, "details"));
    expect(opened).toContain('"open":true');
  });

  it("offers nothing when the row is complete", async () => {
    row = paid({
      ownerContact: { firstName: "Ana", lastName: "Reyes", title: "", email: "ana@t.com", phone: "555-000-0001" },
    });
    const modules = findModules(await page())!;
    expect(moduleFor(modules, "adyen").href).not.toContain("fix=details");
  });

  // A row missing something the dialog can't touch would get a CTA that leaves
  // it exactly as stuck, so it falls through to the signed-in path instead.
  it("does NOT offer the dialog when something unrepairable is also missing", async () => {
    row = paid({
      business: {
        legalName: "Torta Palace LLC", dba: "Torta Palace", address: "1 Main St",
        city: "LA", state: "CA", zip: "", phone: "555-000-0000",
      },
    });
    const modules = findModules(await page())!;
    expect(moduleFor(modules, "adyen").href).not.toContain("fix=details");
  });
});

describe("invalid / expired links", () => {
  it("shows Invalid Link for an unknown token", async () => {
    row = null;
    const el = await page();
    expect(JSON.stringify(el)).toContain("Invalid Link");
  });

  it("shows Link Expired for an expired token", async () => {
    row = baseRow({ customerLinkExpiresAt: new Date("2020-01-01T00:00:00.000Z") });
    const el = await page();
    expect(JSON.stringify(el)).toContain("Link Expired");
  });

  it("never expires once the quote is accepted", async () => {
    row = baseRow({
      customerLinkExpiresAt: new Date("2020-01-01T00:00:00.000Z"),
      quoteAcceptedAt: new Date("2019-12-20T00:00:00.000Z"),
    });
    expect(findModules(await page())).not.toBeNull();
  });
});

// Where /lead/[token]/continue sends a merchant it didn't sign in.
describe("the sign-in outcomes", () => {
  const accepted = () => baseRow({
    quoteAcceptedAt: new Date("2026-08-15T00:00:00.000Z"),
    ownerContact: { email: "ana@tortapalace.com" },
  });

  it("says a link was emailed, with the address masked", async () => {
    row = accepted();
    const el = await page(TOKEN, undefined, "sent");
    expect(textOf(el)).toContain("a•••@tortapalace.com");
    expect(textOf(el)).not.toContain("ana@tortapalace.com");
    expect(findModules(el)).toBeNull();
  });

  it("explains each refusal", async () => {
    row = accepted();
    expect(textOf(await page(TOKEN, undefined, "no_email"))).toContain("Ask your AIO representative to add one");
    expect(textOf(await page(TOKEN, undefined, "unavailable"))).toContain("Contact your AIO representative");
    expect(textOf(await page(TOKEN, undefined, "failed"))).toContain("Try again in a minute");
  });

  it("ignores an unknown outcome, and any outcome before acceptance", async () => {
    row = accepted();
    expect(findModules(await page(TOKEN, undefined, "constructor"))).not.toBeNull();
    row = baseRow();
    expect(findModules(await page(TOKEN, undefined, "sent"))).not.toBeNull();
  });
});

// THE DRAFT LOCK (2026-11-02). A draft, or a quote a rep has sent back for an
// admin's approval after the merchant already had the link: nothing on it is
// final, so the page shows only a calm notice — no checklist, no quote row,
// no CTA that leads to checkout.
describe("a quote that isn't live", () => {
  for (const status of ["draft", "pending_approval", "approved"]) {
    it(`shows only the being-updated notice while the status is ${status}`, async () => {
      row = baseRow({ quoteStatus: status, quoteLines: [{ name: "POS", hubspotProductId: "1", qty: 1, unitPrice: 100, billingFrequency: "one_time" }] });
      const el = await page();
      expect(findModules(el)).toBeNull();
      const json = JSON.stringify(el);
      expect(json).toContain("Your Quote Is Being Updated");
      expect(json).toContain("Your AIO rep will let you know when it");
      expect(json).not.toContain("$");
    });
  }

  it("renders the checklist as before when the status is null", async () => {
    row = baseRow({ quoteStatus: null });
    expect(findModules(await page())).not.toBeNull();
  });
});
